import "../test-utils/hermetic-home.js";

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FsStore, type StepRecord } from "@rightmodeler/core";
import { GATE_IDS, type FamilyVerdict } from "@rightmodeler/kernel";
import {
  resolveCurrentModel,
  resolveStepModel,
  type ModelCatalogEntry,
} from "@rightmodeler/replay";
import { createMatcherRegistry, scan } from "@rightmodeler/scanner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { captureConventions } from "../enrich/index.js";
import { createGithubClient } from "../github/index.js";
import {
  execFileAsync,
  initializeFixtureRepository,
  removeTemporaryDirectories,
  startGithubStub,
  temporaryDirectories,
} from "../test-utils/e2e.js";
import { buildSwapDiff } from "./diff.js";
import { applySwaps, type ApplyVerdict } from "./orchestrator.js";

// Exhaustive over the resolver table of the lookup key: the model written in the code is
// an exact catalog id, an id the catalog resolves by its suffix, an id two catalog models
// share, a lookup key the catalog does not know, or unknown; the step's cases ran no model,
// one model the catalog lists, one it resolves, one it does not know, or two models. A
// family reaches apply only when the step's current model resolves; apply is then given
// the swap the way prepareApply builds it. When the current model came from the traces,
// apply refuses with model_outside_call, and no diff ever replaces the lookup key.

const tokenEnv = "RIGHTMODELER_TRACED_MODEL_GITHUB_TOKEN";
const token = "traced-model-github-token";
const toModel = "acme/tiny-1";

function model(id: string, price: number): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength: 1_000,
    pricing: { input: price / 1e6, output: price / 1e6 },
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt: 1,
  };
}

const catalog = [
  model("acme/large-1", 3),
  model("acme/small-1", 2),
  model("acme/tiny-1", 1),
  model("beta/mid-1", 2),
  model("gamma/mid-1", 2),
];

const scannedModels = {
  exact: "acme/large-1",
  suffix: "large-1",
  ambiguous: "mid-1",
  absent: "router",
  null: null,
} as const;

const tracedRuns = {
  none: [],
  "in catalog": ["acme/small-1"],
  resolvable: ["small-1"],
  absent: ["enricher"],
  "two models": ["acme/small-1", "acme/tiny-1"],
} as const;

type ScannedKind = keyof typeof scannedModels;

// The plan writes a traced model only when every case ran one model and it differs.
function tracedModel(
  currentModel: string | null,
  models: readonly string[],
): string | undefined {
  return models.length === 1 && models[0] !== currentModel
    ? models[0]
    : undefined;
}

// A model the catalog may know is written as a literal; the lookup key and the unknown model
// go through the table.
const modelExpressions: Record<ScannedKind, string> = {
  exact: '"acme/large-1"',
  suffix: '"large-1"',
  ambiguous: '"mid-1"',
  absent: 'modelFor("router")',
  null: "modelFor(layer)",
};

const source = (expression: string) => `import { generateText } from "ai";

import { modelFor } from "./models";

export async function run(layer: string, prompt: string) {
  const { text } = await generateText({
    model: ${expression},
    prompt,
  });
  return text;
}
`;

function verdict(familyId: string): FamilyVerdict {
  return {
    decision: "recommend",
    evidenceQuestionId: "evidence-question-1",
    corpusSplit: "holdout",
    familyId,
    candidateId: toModel,
    candidateFamily: "acme",
    caseIds: [],
    candidateCostUsd: 0,
    gatePolicyVersion: "gate-policy-7",
    referenceCeilingMultiplier: 1,
    evaluatorKinds: [],
    weakestEvaluatorKind: "judge",
    nExecutions: 20,
    nReviewTrials: 20,
    nTrajectories: 20,
    nDistinctSteps: 1,
    excludedExecutions: 0,
    excludedFraction: 0,
    assessmentAbsent: 0,
    assessmentAbsentReasons: [],
    worstCaseBound: 0.91,
    availability: {
      availableExecutions: 20,
      executions: 20,
      rate: 1,
      lowerBound: 0.9,
    },
    unsafeSubstitutions: 0,
    coveredEvidenceCases: 20,
    requiredAbstentions: 0,
    satisfiedRequiredAbstentions: 0,
  };
}

let repoDir: string;
let head: string;
let records: Map<ScannedKind, StepRecord>;
let run: (verdicts: readonly ApplyVerdict[]) => ReturnType<typeof applySwaps>;

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-traced-model-"));
  temporaryDirectories.push(root);
  repoDir = join(root, "app");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await writeFile(
    join(repoDir, "package.json"),
    JSON.stringify({
      name: "app",
      private: true,
      dependencies: { ai: "7.0.110" },
    }),
  );
  await writeFile(
    join(repoDir, "src", "models.ts"),
    'import { gateway } from "ai";\n\nexport function modelFor(key: string) {\n  return gateway(key);\n}\n',
  );
  const tree: Record<string, string> = {};
  for (const [kind, expression] of Object.entries(modelExpressions)) {
    const text = source(expression);
    tree[`${kind}.ts`] = text;
    await writeFile(join(repoDir, "src", `${kind}.ts`), text);
  }
  await initializeFixtureRepository(repoDir);
  head = (
    await execFileAsync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    })
  ).stdout.trim();
  const scanned = scan(repoDir, createMatcherRegistry(), "project");
  records = new Map(
    (Object.keys(scannedModels) as ScannedKind[]).map((kind) => [
      kind,
      scanned.find(({ callSite }) => callSite.path === `src/${kind}.ts`)!,
    ]),
  );
  for (const [kind, written] of Object.entries(scannedModels)) {
    expect(records.get(kind as ScannedKind)!.currentModel, kind).toBe(written);
  }

  const github = await startGithubStub(token);
  const baseUrl = `http://127.0.0.1:${github.port}`;
  const seeded = await fetch(`${baseUrl}/__test/seed`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
      sha: head,
      tree: { src: tree },
    }),
  });
  expect(seeded.status).toBe(201);
  process.env[tokenEnv] = token;
  const conventions = await captureConventions({ repoDir });
  const store = new FsStore(join(root, "store"));
  const githubClient = createGithubClient({ baseUrl, tokenEnv });
  run = (verdicts) =>
    applySwaps({
      store,
      repoDir,
      githubClient,
      owner: "acme",
      repo: "app",
      conventions,
      verdicts,
      dryRun: true,
    });
  return async () => {
    delete process.env[tokenEnv];
    await github.close();
  };
});

afterAll(removeTemporaryDirectories);

describe("apply never edits a lookup key (exhaustive)", () => {
  for (const scannedKind of Object.keys(scannedModels) as ScannedKind[]) {
    it(`refuses every swap whose current model came from the traces: written model ${scannedKind}`, async () => {
      const stepRecord = records.get(scannedKind)!;
      const written = scannedModels[scannedKind];
      let reachedApply = 0;
      for (const [tracedKind, models] of Object.entries(tracedRuns)) {
        const context = `${scannedKind} x ${tracedKind}`;
        const traced = tracedModel(written, models);
        const resolution = resolveStepModel(catalog, {
          currentModel: written,
          ...(traced === undefined ? {} : { tracedModel: traced }),
        });
        if (resolution.kind !== "exact" && resolution.kind !== "resolved") {
          // The shortlist abstains on this step, so its family never reaches apply.
          expect(["absent", "ambiguous"], context).toContain(resolution.kind);
          continue;
        }
        reachedApply += 1;
        const swap = {
          stepRecord,
          fromModel: stepRecord.currentModel!,
          toModel,
          ...(resolution.source === "traces"
            ? { currentModelFromTraces: true as const }
            : {}),
        };
        const applyVerdict: ApplyVerdict = {
          verdict: verdict(`family-${scannedKind}`),
          releaseGates: GATE_IDS.map((id) => ({ id, pass: true, reason: id })),
          cascadeStatus: "not-required",
          evidence: { revision: head, corpusVersionId: "corpus-1" },
          swaps: [swap],
          blastRadius: {
            familyId: `family-${scannedKind}`,
            files: [],
            downstreamFiles: [],
            owners: [],
          },
          caps: [],
          receipts: {
            winnerCostPerCaseUsd: null,
            incumbentCostPerCaseUsd: null,
            costDeltaPct: null,
            winnerLatencyP50Ms: null,
          },
          listPrices: {
            candidateId: toModel,
            candidate: 1e-6,
            callSites: [
              {
                stepId: stepRecord.stepId,
                recorded: resolution.model.pricing!.input,
              },
            ],
          },
        };
        const result = await run([applyVerdict]);
        const diffs = buildSwapDiff({
          repoDir,
          projectId: "project",
          swaps: [swap],
        });
        // No diff ever replaces a value the catalog does not resolve, such as the key.
        for (const diff of diffs) {
          if ("reason" in diff) continue;
          for (const { from } of diff.hunks.flatMap(
            ({ replacements }) => replacements,
          )) {
            expect(
              ["exact", "resolved"],
              `${context} replaced ${from}`,
            ).toContain(resolveCurrentModel(catalog, from).kind);
          }
        }
        if (resolution.source === "traces") {
          const line = stepRecord.callSite.line;
          const path = `src/${scannedKind}.ts`;
          expect(result, context).toEqual({
            status: "refused",
            reasons: [
              {
                code: "model_outside_call",
                message: `The model for ${path}:${line} is set outside the call (a lookup table, a helper or a variable), so rightmodeler cannot edit it. Change the model identifier where it is defined.`,
                detail: { path, line },
              },
            ],
          });
          expect(diffs, context).toEqual([
            { path, reason: "model_outside_call", line },
          ]);
        } else {
          expect(result, context).toMatchObject({ status: "dry_run" });
          expect(diffs, context).toHaveLength(1);
          expect(diffs[0], context).not.toHaveProperty("reason");
        }
      }
      expect(reachedApply).toBe(
        { exact: 5, suffix: 5, ambiguous: 0, absent: 2, null: 0 }[scannedKind],
      );
    });
  }
});

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  costsMoreThanRecorded,
  type ModelPricing,
  type StepRecord,
} from "@rightmodeler/core";
import { GATE_IDS, type FamilyVerdict } from "@rightmodeler/kernel";
import { afterAll, describe, expect, it } from "vitest";

import { createGithubClient } from "../github/index.js";
import { reportOnlyFor, runApply } from "../pipeline.js";
import {
  execFileAsync,
  fixtureCopy,
  jsonOutput,
  narrowDemoFixtureForApply,
  removeTemporaryDirectories,
  rewriteStageArtifact,
  runCli,
  secret,
  startGithubStub,
  startStub,
} from "../test-utils/e2e.js";
import {
  applicableVerdicts,
  applyListPrices,
  type ApplyCascadeStatus,
  type ApplyVerdict,
} from "./orchestrator.js";

afterAll(removeTemporaryDirectories);

const candidateId = "acme/large-2";
const decisions = ["recommend", "reject", "abstain", "inconclusive"] as const;
const cascadeStatuses: readonly ApplyCascadeStatus[] = [
  "confirmed",
  "not-required",
  "blocked",
  "isolated",
  "inconclusive",
];
const selectionStatuses = [
  "selected",
  "holdout_failed",
  "no_shortlist_passer",
  "confirmation_required",
] as const;
// USD per million tokens; null is a price the catalog does not give.
const prices = [0.5, 1, 2, null] as const;

type Price = (typeof prices)[number];

interface FamilyCase {
  readonly recorded: readonly Price[];
  readonly candidate: Price;
  readonly decision: (typeof decisions)[number];
  readonly gatesPass: boolean;
  readonly cascadeStatus: ApplyCascadeStatus;
  readonly selection: (typeof selectionStatuses)[number];
}

function pricing(price: Price): ModelPricing | null {
  return price === null ? null : { input: price / 1e6, output: price / 1e6 };
}

function familyPricing(familyCase: FamilyCase) {
  return {
    candidateId,
    candidate: pricing(familyCase.candidate),
    callSites: familyCase.recorded.map((price, index) => ({
      stepId: `step-${index}`,
      recordedPricing: pricing(price),
    })),
  };
}

function stepRecord(familyId: string, stepId: string): StepRecord {
  return {
    stepId,
    callSite: { path: `src/${stepId}.ts`, line: 1, matcherSlug: "literal" },
    family: familyId,
    replayMode: "single_shot",
    prefixProvenance: "external",
    riskTier: "low",
    capabilityRequirements: [],
    evaluatorLadder: ["deterministic"],
    currentModel: "acme/max-1",
    observedCostUsd: 0.01,
    downstreamStepIds: [],
    candidates: [],
    analysisHistory: [],
    status: "replayed",
    contentHash: "content-hash-1",
  };
}

function familyVerdict(
  familyId: string,
  decision: FamilyCase["decision"],
): FamilyVerdict {
  const common = {
    evidenceQuestionId: "evidence-question-1",
    corpusSplit: "holdout",
    familyId,
    candidateId,
    candidateFamily: "acme-large",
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
  } as const;
  return decision === "abstain"
    ? {
        ...common,
        decision,
        abstainReason: {
          reason: "excluded_fraction_exceeded",
          observed: 1,
          required: 0,
        },
      }
    : { ...common, decision };
}

// Built the way prepareApply builds it: the swap goes to the selected
// candidate only, and the list prices come from the same helper.
function applyVerdict(familyId: string, familyCase: FamilyCase): ApplyVerdict {
  const prices = familyPricing(familyCase);
  return {
    verdict: familyVerdict(familyId, familyCase.decision),
    releaseGates: GATE_IDS.map((id) => ({
      id,
      pass: familyCase.gatesPass,
      reason: id,
    })),
    cascadeStatus: familyCase.cascadeStatus,
    evidence: { revision: "a".repeat(40), corpusVersionId: "corpus-1" },
    swaps:
      familyCase.selection === "selected"
        ? prices.callSites.map(({ stepId }) => ({
            stepRecord: stepRecord(familyId, stepId),
            fromModel: "acme/max-1",
            toModel: candidateId,
          }))
        : [],
    blastRadius: { familyId, files: [], downstreamFiles: [], owners: [] },
    caps: [],
    receipts: {
      winnerCostPerCaseUsd: null,
      incumbentCostPerCaseUsd: null,
      costDeltaPct: null,
      winnerLatencyP50Ms: null,
    },
    listPrices: applyListPrices(
      prices.candidateId,
      prices.candidate,
      prices.callSites,
    ),
  };
}

function* recordedPrices(): Generator<readonly Price[]> {
  for (const first of prices) {
    yield [first];
    for (const second of prices) yield [first, second];
  }
}

function* familyCases(): Generator<FamilyCase> {
  for (const recorded of recordedPrices())
    for (const candidate of prices)
      for (const decision of decisions)
        for (const gatesPass of [true, false])
          for (const cascadeStatus of cascadeStatuses)
            for (const selection of selectionStatuses)
              yield {
                recorded,
                candidate,
                decision,
                gatesPass,
                cascadeStatus,
                selection,
              };
}

// A smaller status set for the second family, so the two-family product
// stays bounded while every price pairing is still covered.
function* pairedFamilyCases(): Generator<FamilyCase> {
  for (const recorded of recordedPrices())
    for (const candidate of prices)
      for (const [decision, cascadeStatus, selection] of [
        ["recommend", "confirmed", "selected"],
        ["recommend", "not-required", "holdout_failed"],
        ["recommend", "blocked", "selected"],
        ["reject", "confirmed", "selected"],
      ] as const)
        yield {
          recorded,
          candidate,
          decision,
          gatesPass: true,
          cascadeStatus,
          selection,
        };
}

function checkInvariant(cases: readonly FamilyCase[]): void {
  const verdicts = cases.map((familyCase, index) =>
    applyVerdict(`family-${index}`, familyCase),
  );
  const split = applicableVerdicts(verdicts);
  const selectedIds = new Set(
    split.selected.map(({ verdict }) => verdict.familyId),
  );
  const reportOnlyIds = new Set(
    split.reportOnly.map(({ verdict }) => verdict.familyId),
  );
  const unknownIds = new Set(
    split.unknownPrice.map(({ verdict }) => verdict.familyId),
  );
  cases.forEach((familyCase, index) => {
    const familyId = `family-${index}`;
    const comparisons = familyPricing(familyCase).callSites.map(
      ({ recordedPricing }) =>
        costsMoreThanRecorded(pricing(familyCase.candidate), recordedPricing),
    );
    const pricier = comparisons.some((comparison) => comparison === true);
    const unknown = comparisons.some((comparison) => comparison === undefined);
    const applicable =
      familyCase.decision === "recommend" &&
      (familyCase.cascadeStatus === "confirmed" ||
        familyCase.cascadeStatus === "not-required");
    const context = JSON.stringify({ familyId, cases });

    // I2: a pricier or unpriced candidate never reaches a pull request.
    if (pricier || unknown)
      expect(selectedIds.has(familyId), context).toBe(false);
    // The outcome label and apply agree on what costs more.
    expect(
      reportOnlyFor(familyPricing(familyCase)) !== undefined,
      context,
    ).toBe(pricier);
    expect(selectedIds.has(familyId), context).toBe(
      applicable && !pricier && !unknown,
    );
    expect(reportOnlyIds.has(familyId), context).toBe(applicable && pricier);
    expect(unknownIds.has(familyId), context).toBe(
      applicable && !pricier && unknown,
    );
  });
}

describe("report-only apply guard (I2)", () => {
  it("exhaustive: no pricier or unpriced candidate is selected for one family", () => {
    let checked = 0;
    for (const familyCase of familyCases()) {
      checkInvariant([familyCase]);
      checked += 1;
    }
    expect(checked).toBe(20 * 4 * 4 * 2 * 5 * 4);
  });

  it("exhaustive: no pricier or unpriced candidate is selected for two families", () => {
    const paired = [...pairedFamilyCases()];
    let checked = 0;
    for (const first of paired) {
      for (const second of paired) {
        checkInvariant([first, second]);
        checked += 1;
      }
    }
    expect(checked).toBe((20 * 4 * 4) ** 2);
  });

  it("refuses through runApply with a real store and opens no branch or pull request", async () => {
    const { root, repo } = await fixtureCopy("report-only-apply");
    const traces = await narrowDemoFixtureForApply(root, repo);
    const provider = await startStub();
    const githubToken = "github-report-only-token";
    const tokenEnv = "RIGHTMODELER_REPORT_ONLY_GITHUB_TOKEN";
    const apiKeyEnv = "RIGHTMODELER_REPORT_ONLY_API_KEY";
    const github = await startGithubStub(githubToken);
    const githubBaseUrl = `http://127.0.0.1:${github.port}`;
    const storeRoot = join(repo, ".rightmodeler");
    process.env[tokenEnv] = githubToken;
    try {
      const head = (
        await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
          encoding: "utf8",
        })
      ).stdout.trim();
      const seeded = await fetch(`${githubBaseUrl}/__test/seed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${githubToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          owner: "acme",
          repo: "demo-app",
          defaultBranch: "main",
          sha: head,
          tree: {
            src: {
              "extract.ts": await readFile(
                join(repo, "src/extract.ts"),
                "utf8",
              ),
              "summarize.ts": await readFile(
                join(repo, "src/summarize.ts"),
                "utf8",
              ),
            },
          },
        }),
      });
      expect(seeded.status).toBe(201);
      const initialized = await runCli(
        [
          "init",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${provider.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: { [apiKeyEnv]: secret } },
      );
      expect(initialized.code, initialized.stderr).toBe(1);
      expect(jsonOutput(initialized)).toMatchObject({
        recommendationExists: true,
        reportOnlyExists: false,
      });
      const apply = (dryRun: boolean) =>
        runApply({
          repo,
          githubClient: createGithubClient({
            baseUrl: githubBaseUrl,
            tokenEnv,
          }),
          owner: "acme",
          githubRepo: "demo-app",
          dryRun,
        });
      const githubWrites = () =>
        github
          .getHits()
          .filter(
            ({ method, path }) =>
              !path.startsWith("/__test/") &&
              ["POST", "PUT", "PATCH", "DELETE"].includes(method),
          );

      // The untouched evidence would open a pull request.
      await expect(apply(true)).resolves.toMatchObject({
        status: "dry_run",
        reportOnlyFamilies: [],
      });

      // Lower one call site's recorded price below the candidate's. The stored
      // family outcome still says effectiveRecommendation and carries no
      // reportOnly, so the refusal comes from the list prices alone.
      await rewriteStageArtifact(storeRoot, "replay", (artifact) => ({
        ...artifact,
        candidates: (artifact.candidates as Array<Record<string, unknown>>).map(
          (assignment, index) =>
            index === 0
              ? {
                  ...assignment,
                  currentPricing: { input: 1e-12, output: 1e-12 },
                }
              : assignment,
        ),
      }));
      for (const dryRun of [true, false]) {
        await expect(apply(dryRun)).resolves.toMatchObject({
          status: "refused",
          reasons: [
            {
              code: "candidate_costs_more",
              detail: {
                families: [
                  { familyId: "summarize", recordedUsdPerMillion: 0.000_001 },
                ],
              },
            },
          ],
        });
      }
      const cliDryRun = await runCli([
        "apply",
        "--owner",
        "acme",
        "--github-repo",
        "demo-app",
        "--github-base-url",
        githubBaseUrl,
        "--github-token-env",
        tokenEnv,
        "--dry-run",
        "--output",
        "json",
        "--repo",
        repo,
      ]);
      expect(cliDryRun.code).toBe(1);
      expect(jsonOutput(cliDryRun)).toMatchObject({
        status: "refused",
        reasons: [{ code: "candidate_costs_more" }],
      });

      await rewriteStageArtifact(storeRoot, "replay", (artifact) => ({
        ...artifact,
        candidates: (artifact.candidates as Array<Record<string, unknown>>).map(
          (assignment, index) =>
            index === 0 ? { ...assignment, currentPricing: null } : assignment,
        ),
      }));
      await expect(apply(false)).resolves.toMatchObject({
        status: "refused",
        reasons: [{ code: "candidate_price_unknown" }],
      });

      expect(githubWrites()).toEqual([]);
      expect(
        github
          .getHits()
          .filter(
            ({ method, path }) =>
              method === "POST" &&
              (path.endsWith("/git/refs") || path.endsWith("/pulls")),
          ),
      ).toEqual([]);
    } finally {
      delete process.env[tokenEnv];
      await Promise.all([provider.close(), github.close()]);
    }
  });
});

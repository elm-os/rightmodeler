import "./test-utils/hermetic-home.js";

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  aiSdkFixtureCopy,
  fixtureCopy,
  langgraphFixtureCopy,
  lookupTableFixtureCopy,
  readStageArtifact,
  removeTemporaryDirectories,
  runCli,
  traceFixtures,
  traceFixturesDir,
} from "./test-utils/e2e.js";

// Pins what `init --through shortlist` plans for every fixture app and trace file pairing the
// end to end tests use. Nothing here depends on the machine or the clock: no content hashes,
// timestamps, release window, git revision or absolute path. RIGHTMODELER_WRITE_GOLDEN=1 rewrites
// the entry of each pairing that runs; without it a missing or changed entry fails.

const goldenPath = fileURLToPath(
  new URL("./plan.golden.json", import.meta.url),
);
const referenceCasesPath = fileURLToPath(
  new URL(
    "../../../fixtures/reference-cases/lookup-table-app.jsonl",
    import.meta.url,
  ),
);
const writeGolden = process.env.RIGHTMODELER_WRITE_GOLDEN === "1";

interface Pairing {
  name: string;
  prepare(label: string): Promise<{ repo: string; traces: string }>;
}

const pairings: Pairing[] = [
  ...traceFixtures.map((trace): Pairing => ({
    name: `demo-app + traces/${trace}`,
    prepare: async (label) => ({
      repo: (await fixtureCopy(label)).repo,
      traces: join(traceFixturesDir, trace),
    }),
  })),
  ...["ai-sdk-v7-legacy.jsonl", "ai-sdk-v7-genai.jsonl"].map(
    (trace): Pairing => ({
      name: `ai-sdk-app + traces/${trace}`,
      prepare: async (label) => ({
        repo: (await aiSdkFixtureCopy(label)).repo,
        traces: join(traceFixturesDir, trace),
      }),
    }),
  ),
  {
    name: "langgraph-app + traces/langgraph-otel.json (40 copies of trace-langgraph-01)",
    prepare: async (label) => {
      const { repo, traces } = await langgraphFixtureCopy(label);
      return { repo, traces };
    },
  },
  {
    name: "lookup-table-app + reference-cases/lookup-table-app.jsonl",
    prepare: async (label) => ({
      repo: (await lookupTableFixtureCopy(label)).repo,
      traces: referenceCasesPath,
    }),
  },
];

interface ScanRecord {
  stepId: string;
  callSite: { path: string; matcherSlug: string };
  traceKey?: string;
  currentModel: string | null;
  capabilityRequirements: string[];
  prefixProvenance: string;
  downstreamStepIds: string[];
}

function count(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of [...values].sort()) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

async function recordPlan(pairing: Pairing, index: number) {
  const { repo, traces } = await pairing.prepare(`plan-golden-${index}`);
  const result = await runCli([
    "init",
    "--through",
    "shortlist",
    "--traces",
    traces,
    "--output",
    "json",
    "--repo",
    repo,
  ]);
  expect(result.code, result.stderr).toBe(0);
  const warnings = result.stderr
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event?: string; code: string })
    .filter(({ event }) => event === "warning")
    .map(({ code }) => code);
  const storeRoot = join(repo, ".rightmodeler");
  const scan = (await readStageArtifact(storeRoot, "scan")) as {
    records: ScanRecord[];
  };
  const reconcile = (await readStageArtifact(storeRoot, "reconcile")) as {
    records: ScanRecord[];
    traceStepBindings: Array<{ stepIds: string[]; via?: string }>;
  };
  const corpus = (await readStageArtifact(storeRoot, "corpus")) as {
    corpusVersionId: string;
  };
  const shortlist = (await readStageArtifact(storeRoot, "shortlist")) as {
    familyPlans: Array<Record<string, unknown>>;
    steps: Array<Record<string, unknown>>;
    cases: Array<Record<string, unknown>>;
  };
  const pick = (value: Record<string, unknown>, keys: readonly string[]) =>
    Object.fromEntries(
      keys.flatMap((key) =>
        value[key] === undefined ? [] : [[key, value[key]]],
      ),
    );
  return JSON.parse(
    JSON.stringify({
      warnings: count(warnings),
      scanRecords: scan.records.map((record) => ({
        stepId: record.stepId,
        path: record.callSite.path,
        slug: record.callSite.matcherSlug,
        traceKey: record.traceKey ?? null,
        currentModel: record.currentModel,
        capabilityRequirements: record.capabilityRequirements,
      })),
      reconcileRecords: reconcile.records.map((record) => ({
        stepId: record.stepId,
        currentModel: record.currentModel,
        prefixProvenance: record.prefixProvenance,
        downstreamStepIds: record.downstreamStepIds,
      })),
      traceBindings: count(
        reconcile.traceStepBindings.map(
          ({ via, stepIds }) =>
            `${via ?? "unbound"} ${[...stepIds].sort().join(",")}`,
        ),
      ),
      corpusVersionId: corpus.corpusVersionId,
      familyPlans: shortlist.familyPlans.map((plan) =>
        pick(plan, [
          "familyId",
          "cases",
          "holdoutCases",
          "stepIds",
          "binding",
          "abstainReason",
          "leftOutCases",
          "evidenceQuestionId",
        ]),
      ),
      steps: shortlist.steps.map((step) =>
        pick(step, [
          "stepId",
          "family",
          "currentModel",
          "needsTools",
          "needsStructuredOutput",
          "observedContextTokens",
          "recordedMaxOutputTokens",
        ]),
      ),
      cases: shortlist.cases.map((plannedCase) =>
        pick(plannedCase, [
          "caseId",
          "stepId",
          "family",
          "corpusSplit",
          "contextTokens",
          "maxOutputTokens",
        ]),
      ),
    }),
  ) as Record<string, unknown>;
}

function readGolden(): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(goldenPath, "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
}

afterAll(removeTemporaryDirectories);

describe("plan golden", () => {
  it("has an entry for every pairing and no other", () => {
    expect(Object.keys(readGolden()).sort()).toEqual(
      pairings.map(({ name }) => name).sort(),
    );
  });

  it.each(pairings.map((pairing, index) => [pairing.name, pairing, index]))(
    "plans %s through shortlist as recorded",
    async (name, pairing, index) => {
      const fresh = await recordPlan(pairing as Pairing, index as number);
      if (writeGolden) {
        const golden = readGolden();
        golden[name as string] = fresh;
        writeFileSync(goldenPath, `${JSON.stringify(golden, null, 2)}\n`);
      }
      const recorded = readGolden()[name as string];
      expect(recorded, `plan.golden.json has no entry "${name}"`).toBeDefined();
      for (const key of Object.keys({ ...recorded, ...fresh })) {
        expect(fresh[key], `"${name}" changed ${key}`).toEqual(recorded![key]);
      }
    },
  );
});

import {
  blendedPrice,
  type Assessment,
  type Execution,
  type Ledger,
  type ModelPricing,
  type PreferenceJudgment,
  type StepRecord,
} from "@rightmodeler/core";
import { PREFERENCE_RUBRIC_VERSION } from "@rightmodeler/kernel";
import {
  shortlist,
  type ModelCatalogEntry,
  type ReplayStep,
  type ShortlistOptions,
} from "@rightmodeler/replay";
import { describe, expect, it } from "vitest";

import { familyOutcomesFromLedger, releasePolicy } from "../pipeline.js";
import {
  applicableVerdicts,
  applyListPrices,
  type ApplyCascadeStatus,
  type ApplyVerdict,
} from "./orchestrator.js";

// Swarm: each seeded run builds a random catalog and one or two families, and
// switches on a random subset of allow, deny, free models, a release window,
// includeNewer, named models, a top cut, -fast and batch service tiers,
// several vendors, call sites whose recorded price the catalog does not give,
// and preference facts. Each family goes through the real shortlist, a ledger
// with random gate outcomes, familyOutcomesFromLedger and applicableVerdicts.
// I1, I2 and I3 are checked against prices read from the catalog.
// RIGHTMODELER_SWARM_RUNS raises the number of seeds for a long run.
const runs = Number(process.env.RIGHTMODELER_SWARM_RUNS ?? 50);

type Plan = Parameters<typeof familyOutcomesFromLedger>[1];
type Replay = Parameters<typeof familyOutcomesFromLedger>[2];
type Outcome = Awaited<
  ReturnType<typeof familyOutcomesFromLedger>
>["families"][number];

const policy = releasePolicy(undefined).gate;
const SHORTLIST_CASES = 12;
// Enough held-out cases to clear the floor adjusted for eight candidates.
const HOLDOUT_CASES = 48;
const cascadeStatuses: readonly ApplyCascadeStatus[] = [
  "confirmed",
  "not-required",
  "blocked",
  "isolated",
  "inconclusive",
];
const preferenceOutcomes: readonly PreferenceJudgment["outcome"][] = [
  "candidate",
  "accepted",
  "no_preference",
  "inconsistent",
];

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface FamilyRun {
  readonly familyId: string;
  readonly steps: readonly ReplayStep[];
  // How the replay output records each call site's price: as the catalog
  // gives it, left out, or null (a model the catalog does not resolve).
  readonly recorded: readonly ("catalog" | "omitted" | "null")[];
}

interface Run {
  readonly catalog: ModelCatalogEntry[];
  readonly families: readonly FamilyRun[];
  readonly options: ShortlistOptions;
  readonly automatic: boolean;
  readonly preferences: boolean;
  readonly random: () => number;
}

function buildRun(seed: number): Run {
  const random = mulberry32(seed);
  const chance = (p: number): boolean => random() < p;
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)]!;
  const features = {
    allow: chance(0.3),
    deny: chance(0.3),
    free: chance(0.5),
    window: chance(0.4),
    newer: chance(0.5),
    named: chance(0.5),
    top: chance(0.5),
    tiers: chance(0.5),
    vendors: chance(0.5),
    unresolved: chance(0.4),
    preferences: chance(0.5),
  };
  const vendors = features.vendors ? ["acme", "zeta", "nova"] : ["acme"];
  const prices = [null, 0, 0.5, 1, 1.5, 2, 3, 5];
  const releases = [null, 1, 2, 3, 4, 5, 6];
  const catalog: ModelCatalogEntry[] = [];
  const size = 3 + Math.floor(random() * 9);
  for (let index = 0; index < size; index += 1) {
    const vendor = pick(vendors);
    const price = pick(prices);
    const entry: ModelCatalogEntry = {
      id: `${vendor}/model-${index}`,
      family: vendor,
      contextLength: 10_000,
      pricing: price === null ? null : { input: price, output: price },
      supportsTools: true,
      supportsStructuredOutput: true,
      releasedAt: pick(releases),
    };
    catalog.push(entry);
    if (features.tiers && chance(0.4)) {
      const tierPrice = pick(prices);
      catalog.push({
        ...entry,
        id: `${entry.id}${pick(["-fast", "-batch", ":batch"])}`,
        pricing:
          tierPrice === null ? null : { input: tierPrice, output: tierPrice },
      });
    }
  }
  const ids = catalog.map(({ id }) => id);
  const families = Array.from(
    { length: 1 + Math.floor(random() * 2) },
    (_, familyIndex): FamilyRun => {
      // Two call sites: a family needs two distinct steps to be decided.
      const steps = Array.from({ length: 2 }, (_, index): ReplayStep => ({
        stepId: `family-${familyIndex}-step-${index}`,
        evidenceQuestionId: `question-${familyIndex}`,
        currentModel: pick(ids),
        needsTools: false,
        needsStructuredOutput: false,
        observedContextTokens: 64,
        corpusSplit: "shortlist",
      }));
      return {
        familyId: `family-${familyIndex}`,
        steps,
        recorded: steps.map(() =>
          features.unresolved && chance(0.5)
            ? pick(["omitted", "null"] as const)
            : "catalog",
        ),
      };
    },
  );
  const subset = (): string[] => ids.filter(() => chance(0.6));
  const named = features.named ? subset() : [];
  const since = pick([1, 2, 3]);
  const options: ShortlistOptions = {
    ...(features.allow ? { allow: subset() } : {}),
    ...(features.deny ? { deny: ids.filter(() => chance(0.2)) } : {}),
    ...(features.free ? { includeFreeModels: true } : {}),
    ...(features.window
      ? {
          releasedWithin: chance(0.5)
            ? { since }
            : { since, before: since + pick([1, 2, 3]) },
        }
      : {}),
    ...(features.top ? { top: pick([1, 2, 3]) } : {}),
    ...(named.length > 0 ? { named } : {}),
    ...(features.newer && named.length === 0 ? { includeNewer: true } : {}),
  };
  return {
    catalog,
    families,
    options,
    automatic: named.length === 0 && !features.newer,
    preferences: features.preferences,
    random,
  };
}

function stepRecord(step: ReplayStep, familyId: string): StepRecord {
  return {
    stepId: step.stepId,
    callSite: {
      path: `src/${step.stepId}.ts`,
      line: 1,
      matcherSlug: "literal",
    },
    family: familyId,
    replayMode: "single_shot",
    prefixProvenance: "external",
    riskTier: "low",
    capabilityRequirements: [],
    evaluatorLadder: ["deterministic"],
    currentModel: step.currentModel,
    observedCostUsd: 0.01,
    downstreamStepIds: [],
    candidates: [],
    analysisHistory: [],
    status: "replayed",
    contentHash: "content-hash-1",
  };
}

const coverage = {
  selected: 0,
  reportOnly: 0,
  unknownPrice: 0,
  mixed: 0,
  unresolvedSelected: 0,
  preferenceFacts: 0,
};

async function checkRun(seed: number): Promise<string[]> {
  const run = buildRun(seed);
  const { catalog, options, random } = run;
  const chance = (p: number): boolean => random() < p;
  const failures: string[] = [];
  const fail = (message: string): void => {
    failures.push(`seed ${seed}: ${message}`);
  };
  const byId = new Map(catalog.map((model) => [model.id, model]));
  const price = (id: string): number | null =>
    blendedPrice(byId.get(id) ?? { pricing: null });

  const plan: Plan = {
    top: options.top ?? 8,
    includeFreeModels: options.includeFreeModels === true,
    includeNewer: options.includeNewer === true,
    allowModels: [...(options.allow ?? [])],
    denyModels: [...(options.deny ?? [])],
    releasedSince: null,
    releasedUntil: null,
    namedCandidates: [...(options.named ?? [])],
    sampleSizes: {},
    familyPlans: [],
    steps: [],
    cases: [],
  };
  const replay: Replay = {
    completed: 0,
    skipped: 0,
    candidates: [],
    evaluation: {
      evaluatorKind: "judge",
      gateMetric: "replacement-quality",
      assessmentAbsences: [],
    },
    familyBlocks: [],
  };
  const executions: Execution[] = [];
  const assessments: Assessment[] = [];
  const preferences: PreferenceJudgment[] = [];
  // The recorded price each family's call sites carry in the replay output.
  const recordedPrices = new Map<string, (number | null)[]>();

  for (const family of run.families) {
    const lists = shortlist(family.steps, catalog, options);
    if (lists.some(({ abstention }) => abstention !== undefined)) continue;
    // The family replays the candidates every call site admits.
    const candidates = lists[0]!.candidates.filter(({ id }) =>
      lists.every((list) => list.candidates.some((entry) => entry.id === id)),
    );
    if (candidates.length === 0) continue;
    const recorded = family.steps.map((step, index) =>
      family.recorded[index] === "catalog" ? price(step.currentModel!) : null,
    );
    recordedPrices.set(family.familyId, recorded);

    // I1: without includeNewer and named models, every candidate costs less
    // than the recorded model at every call site.
    if (run.automatic) {
      family.steps.forEach((step) => {
        const current = price(step.currentModel!);
        for (const { id } of candidates) {
          if (current === null || price(id)! >= current) {
            fail(
              `${family.familyId}: automatic candidate ${id} is not cheaper`,
            );
          }
        }
      });
    }

    family.steps.forEach((step, index) => {
      plan.steps.push({
        family: family.familyId,
        stepId: step.stepId,
        evidenceQuestionId: step.evidenceQuestionId,
        currentModel: step.currentModel!,
        needsTools: false,
        needsStructuredOutput: false,
        observedContextTokens: 64,
      });
      const pricing = byId.get(step.currentModel!)?.pricing ?? null;
      replay.candidates.push({
        stepId: step.stepId,
        droppedByTop: 0,
        droppedFreeModels: 0,
        droppedByOutputCeiling: 0,
        droppedByReleaseWindow: 0,
        // The catalog here sets no output modalities.
        candidates: candidates.map(
          ({ outputModalities: _, ...entry }) => entry,
        ),
        ...(family.recorded[index] === "omitted"
          ? {}
          : {
              currentPricing:
                family.recorded[index] === "null"
                  ? null
                  : (pricing as ModelPricing | null),
            }),
      });
    });
    const caseIds = [
      ...Array.from({ length: SHORTLIST_CASES }, (_, index) => ({
        caseId: `${family.familyId}-s${index}`,
        split: "shortlist" as const,
      })),
      ...Array.from({ length: HOLDOUT_CASES }, (_, index) => ({
        caseId: `${family.familyId}-h${index}`,
        split: "holdout" as const,
      })),
    ];
    plan.sampleSizes[family.familyId] = caseIds.length;
    // Most candidates pass every case, so families reach every decision.
    const failRates = new Map(
      candidates.map(({ id }) => [
        id,
        chance(0.6) ? 0 : chance(0.5) ? 0.05 : 0.5,
      ]),
    );
    caseIds.forEach(({ caseId, split }, index) => {
      const step = family.steps[index % family.steps.length]!;
      plan.cases.push({
        family: family.familyId,
        caseId,
        stepId: step.stepId,
        trajectoryId: `t-${caseId}`,
        corpusSplit: split,
        task: "task",
        messages: [{ role: "user", content: "question" }],
        contextTokens: 10,
        maxOutputTokens: 64,
        referenceOutput: "accepted answer",
      });
      for (const { id } of candidates) {
        const executionId = `x-${caseId}-${id}`;
        const passed = !chance(failRates.get(id)!);
        executions.push({
          executionId,
          evidenceQuestionId: step.evidenceQuestionId,
          caseId,
          stepId: step.stepId,
          candidateId: id,
          trajectoryId: `t-${caseId}`,
          corpusSplit: split,
          selectionStage: split,
          terminalOutcome: "success",
          finalOutput: chance(0.5)
            ? "candidate answer"
            : "a longer candidate answer",
          attribution: "ok",
        });
        assessments.push({
          assessmentId: `a-${executionId}`,
          executionId,
          evaluatorId: "judge",
          metricName: "replacement-quality",
          score: passed ? 1 : 0,
          passed,
          rubricVersion: "equivalence-v1",
          artifactRef: { judgeModel: "gamma/judge", orderConsistent: true },
        });
        if (run.preferences && chance(0.6)) {
          preferences.push({
            preferenceId: `p-${executionId}`,
            executionId,
            judgeModel: "gamma/judge",
            judgeProvider: "stub",
            rubricVersion: chance(0.2)
              ? "preference-swap-v0"
              : PREFERENCE_RUBRIC_VERSION,
            outcome: preferenceOutcomes[Math.floor(random() * 4)]!,
            artifactRef: {},
          });
        }
      }
    });
  }
  if (recordedPrices.size === 0) return failures;
  if (preferences.length > 0) coverage.preferenceFacts += 1;

  const ceilings = [...recordedPrices.keys()].map((family) => ({
    family,
    multiplier: 1,
    baseMultiplier: 1,
    baseSource: "default" as const,
    referenceCount: 0,
    verifiedCuratedReferences: 0,
  }));
  const ledger = (facts: readonly PreferenceJudgment[]): Ledger => ({
    executions,
    requestAttempts: [],
    assessments,
    preferences: facts,
    spendEvents: [],
    cascadeFindings: [],
    lifecycleEvents: [],
    droppedRows: 0,
  });
  const decisionView = (families: readonly Outcome[]) =>
    families.map((family) => ({
      familyId: family.familyId,
      verdict: family.verdict,
      gates: family.gates,
      selection: family.selection,
      decisionDisplay: family.decisionDisplay,
      effectiveRecommendation: family.effectiveRecommendation,
      reportOnly: family.reportOnly,
    }));
  const without = await familyOutcomesFromLedger(
    ledger([]),
    plan,
    replay,
    ceilings,
    policy,
  );
  const withFacts = await familyOutcomesFromLedger(
    ledger(preferences),
    plan,
    replay,
    ceilings,
    policy,
  );
  // I3: preference facts change no verdict, gate, selection or display.
  if (
    JSON.stringify(decisionView(withFacts.families)) !==
      JSON.stringify(decisionView(without.families)) ||
    JSON.stringify(withFacts.allVerdicts) !==
      JSON.stringify(without.allVerdicts)
  ) {
    fail("preference facts changed a decision");
  }

  // Each outcome as prepareApply hands it to apply, with the list prices from
  // the replay output, and a random cascade status (the first two are the
  // ones apply accepts).
  const winner = (family: Outcome): string | undefined =>
    family.selection.status === "selected"
      ? family.selection.selectedCandidateId
      : undefined;
  const verdicts: ApplyVerdict[] = withFacts.families.map((family) => {
    const toModel = winner(family);
    const candidateId = toModel ?? family.verdict.candidateId;
    const steps = plan.steps.filter(({ family: id }) => id === family.familyId);
    const assignments = replay.candidates.filter(({ stepId }) =>
      steps.some((step) => step.stepId === stepId),
    );
    return {
      verdict: family.verdict,
      releaseGates: family.gates,
      // Mostly a status apply accepts, so mixed runs are reached.
      cascadeStatus: chance(0.7)
        ? cascadeStatuses[Math.floor(random() * 2)]!
        : cascadeStatuses[Math.floor(random() * 5)]!,
      evidence: { revision: "a".repeat(40), corpusVersionId: "corpus-1" },
      swaps:
        toModel === undefined
          ? []
          : run.families
              .find(({ familyId }) => familyId === family.familyId)!
              .steps.map((step) => ({
                stepRecord: stepRecord(step, family.familyId),
                fromModel: step.currentModel!,
                toModel,
              })),
      blastRadius: {
        familyId: family.familyId,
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
      listPrices: applyListPrices(
        candidateId,
        byId.get(candidateId)?.pricing ?? null,
        assignments.map(({ stepId, currentPricing }) => ({
          stepId,
          recordedPricing: currentPricing ?? null,
        })),
      ),
    };
  });
  const split = applicableVerdicts(verdicts);
  const selected = new Set(
    split.selected.map(({ verdict }) => verdict.familyId),
  );

  withFacts.families.forEach((family) => {
    const recorded = recordedPrices.get(family.familyId)!;
    const known = recorded.filter((value) => value !== null);
    const candidateId = winner(family) ?? family.verdict.candidateId;
    const candidate = price(candidateId);
    // The rule, read from the catalog: compare only with known recorded prices.
    const pricier =
      candidate !== null && known.some((value) => candidate > value);
    const unknown = candidate === null || known.length === 0;
    // I2: no pull request for a candidate above a known recorded price, or for
    // one that cannot be compared with any.
    if (selected.has(family.familyId) && (pricier || unknown)) {
      fail(
        `${family.familyId}: apply selected ${candidateId} at ${candidate} over ${recorded.join(",")}`,
      );
    }
    if (family.effectiveRecommendation && pricier) {
      fail(
        `${family.familyId}: effective recommendation for pricier ${candidateId}`,
      );
    }
    if (
      family.selection.status === "selected" &&
      (family.reportOnly !== undefined) !== pricier
    ) {
      fail(`${family.familyId}: reportOnly does not match the list prices`);
    }
    if (selected.has(family.familyId) && recorded.includes(null)) {
      coverage.unresolvedSelected += 1;
    }
  });
  if (split.selected.length > 0) coverage.selected += 1;
  if (split.reportOnly.length > 0) coverage.reportOnly += 1;
  if (split.unknownPrice.length > 0) coverage.unknownPrice += 1;
  if (split.selected.length > 0 && split.reportOnly.length > 0) {
    coverage.mixed += 1;
  }
  return failures;
}

describe("report-only apply guard (swarm)", () => {
  it(`holds I1, I2 and I3 over ${runs} seeded random catalogs, families and option sets`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= runs && failures.length < 20; seed += 1) {
      failures.push(...(await checkRun(seed)));
      // Yield now and then to keep the test runner's worker responsive.
      if (seed % 50 === 0)
        await new Promise((resolve) => setImmediate(resolve));
    }
    expect(failures).toEqual([]);
    // Each outcome of the apply guard was reached, so the checks were not vacuous.
    expect(coverage).toEqual({
      selected: expect.any(Number),
      reportOnly: expect.any(Number),
      unknownPrice: expect.any(Number),
      mixed: expect.any(Number),
      unresolvedSelected: expect.any(Number),
      preferenceFacts: expect.any(Number),
    });
    for (const [name, count] of Object.entries(coverage)) {
      expect(count, name).toBeGreaterThan(0);
    }
  });
});

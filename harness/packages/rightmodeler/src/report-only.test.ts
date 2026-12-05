import {
  GATE_IDS,
  type FamilyVerdict,
  type GateResult,
  type WinnerSelection,
} from "@rightmodeler/kernel";
import { describe, expect, it } from "vitest";

import type { Ledger, ModelPricing } from "@rightmodeler/core";

import {
  applicableVerdicts,
  applyListPrices,
  pricierThanRecorded,
  type ApplyVerdict,
} from "./apply/orchestrator.js";
import {
  approvableFamilies,
  blockedFamilyDiagnosis,
  clearedEveryGate,
  familyDecision,
  familyOutcomesFromLedger,
  isReportOnlyRecommendation,
  releasePolicy,
  reportOnlyFor,
} from "./pipeline.js";

type Family = Parameters<typeof blockedFamilyDiagnosis>[0];

const candidateId = "acme/large-2";

function verdict(
  familyId: string,
  decision: FamilyVerdict["decision"] = "recommend",
): FamilyVerdict {
  const common = {
    evidenceQuestionId: "evidence-question-1",
    corpusSplit: "holdout",
    familyId,
    candidateId,
    candidateFamily: "acme-large",
    caseIds: ["a".repeat(64)],
    candidateCostUsd: 0.000_002,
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
          observed: 0,
          required: 1,
        },
      }
    : { ...common, decision };
}

const selected: WinnerSelection = {
  status: "selected",
  shortlistedCandidateIds: [candidateId],
  confirmedCandidateId: candidateId,
  selectedCandidateId: candidateId,
  selectionAdjustedEstimate: {
    point: 0.95,
    lower: 0.9,
    upper: 0.99,
    confidence: 0.95,
    comparisons: 1,
    evaluatorKind: "judge",
    method: "wilson",
  },
  holdoutRequired: false,
};
const holdoutFailed: WinnerSelection = {
  ...selected,
  status: "holdout_failed",
};

function gates(pass = true): GateResult[] {
  return GATE_IDS.map((id) => ({ id, pass, reason: `${id}` }));
}

const pricier = {
  reason: "candidate_costs_more",
  candidateId,
  candidateUsdPerMillion: 2,
  recordedUsdPerMillion: 1,
} as const;

function family(
  familyId: string,
  options: {
    readonly reportOnly?: boolean;
    readonly confirmation?: NonNullable<Family["confirmation"]>["status"];
  } = {},
): Family {
  const reportOnly = options.reportOnly === true ? pricier : undefined;
  const familyVerdict = verdict(familyId);
  const decision = familyDecision(familyVerdict, selected, gates(), reportOnly);
  const blocked = options.confirmation === "blocked";
  return {
    familyId,
    verdict: familyVerdict,
    referenceCeiling: {
      family: familyId,
      multiplier: 1,
      baseMultiplier: 1,
      baseSource: "default",
      referenceCount: 0,
      verifiedCuratedReferences: 0,
    },
    selection: selected,
    gates: gates(),
    ...decision,
    ...(blocked
      ? {
          decisionDisplay: "recommend (unconfirmed)" as const,
          effectiveRecommendation: false,
        }
      : {}),
    ...(reportOnly === undefined ? {} : { reportOnly }),
    ...(options.confirmation === undefined
      ? {}
      : {
          confirmation: {
            status: options.confirmation,
            runSetsUsed: 0,
            culprits: [],
            cascadeSeedStepId: null,
          },
        }),
  };
}

describe("report-only family decision", () => {
  it("applies the display precedence abstain, gated, report only", () => {
    expect(
      familyDecision(verdict("f", "abstain"), selected, gates(), pricier),
    ).toEqual({ decisionDisplay: "abstain", effectiveRecommendation: false });
    expect(
      familyDecision(verdict("f", "reject"), selected, gates(), pricier),
    ).toEqual({ decisionDisplay: "reject", effectiveRecommendation: false });
    expect(
      familyDecision(verdict("f", "inconclusive"), selected, gates(), pricier),
    ).toEqual({
      decisionDisplay: "inconclusive",
      effectiveRecommendation: false,
    });
    expect(
      familyDecision(verdict("f"), selected, gates(false), pricier),
    ).toEqual({
      decisionDisplay: "recommend (gated)",
      effectiveRecommendation: false,
    });
    expect(
      familyDecision(verdict("f"), holdoutFailed, gates(), pricier),
    ).toEqual({
      decisionDisplay: "recommend (gated)",
      effectiveRecommendation: false,
    });
    expect(familyDecision(verdict("f"), selected, gates(), pricier)).toEqual({
      decisionDisplay: "recommend (report only)",
      effectiveRecommendation: false,
    });
    expect(familyDecision(verdict("f"), selected, gates(), undefined)).toEqual({
      decisionDisplay: "recommend",
      effectiveRecommendation: true,
    });
  });

  it("labels a family report only when the candidate costs more at any call site", () => {
    const cheap = { input: 0.000_000_5, output: 0.000_000_5 };
    const mid = { input: 0.000_001, output: 0.000_001 };
    const dear = { input: 0.000_002, output: 0.000_002 };
    const pricing = (
      candidate: typeof mid | null,
      recorded: ReadonlyArray<typeof mid | null>,
    ) => ({
      candidateId,
      candidate,
      callSites: recorded.map((recordedPricing, index) => ({
        stepId: `step-${index}`,
        recordedPricing,
      })),
    });

    expect(reportOnlyFor(pricing(mid, [dear, cheap]))).toEqual({
      reason: "candidate_costs_more",
      candidateId,
      candidateUsdPerMillion: 1,
      recordedUsdPerMillion: 0.5,
    });
    expect(reportOnlyFor(pricing(dear, [mid, cheap]))).toMatchObject({
      candidateUsdPerMillion: 2,
      recordedUsdPerMillion: 0.5,
    });
    expect(reportOnlyFor(pricing(mid, [mid, dear]))).toBeUndefined();
    expect(reportOnlyFor(pricing(mid, [null, cheap]))).toMatchObject({
      recordedUsdPerMillion: 0.5,
    });
    // An unknown price never labels a family report only, so a 0.6.5 store
    // keeps its recommendation.
    expect(reportOnlyFor(pricing(mid, [null]))).toBeUndefined();
    expect(reportOnlyFor(pricing(null, [cheap]))).toBeUndefined();
    expect(reportOnlyFor(pricing(mid, []))).toBeUndefined();
  });

  it("keeps a report-only family eligible for confirmation", () => {
    expect(clearedEveryGate(family("f", { reportOnly: true }))).toBe(true);
    expect(clearedEveryGate(family("f"))).toBe(true);
    expect(
      clearedEveryGate(
        family("f", { reportOnly: true, confirmation: "blocked" }),
      ),
    ).toBe(false);
    expect(
      clearedEveryGate({
        decisionDisplay: "recommend (gated)",
        effectiveRecommendation: false,
      }),
    ).toBe(false);
    expect(isReportOnlyRecommendation(family("f", { reportOnly: true }))).toBe(
      true,
    );
    expect(isReportOnlyRecommendation(family("f"))).toBe(false);
  });

  it("does not list a report-only family as blocked, but still lists an unconfirmed one", () => {
    expect(
      blockedFamilyDiagnosis(family("f", { reportOnly: true }), []),
    ).toBeUndefined();
    expect(blockedFamilyDiagnosis(family("f"), [])).toBeUndefined();
    expect(
      blockedFamilyDiagnosis(
        family("f", { reportOnly: true, confirmation: "blocked" }),
        [],
      ),
    ).toBeDefined();
  });

  it("matches the approved swap set of a mixed run without its report-only families", () => {
    const families = [
      family("summarize", { reportOnly: true, confirmation: "not_required" }),
      family("extract", { confirmation: "confirmed" }),
      family("classify"),
      family("triage", { confirmation: "blocked" }),
    ];

    expect(
      approvableFamilies(families).map(({ familyId }) => familyId),
    ).toEqual(["classify", "extract"]);
  });
});

describe("unknown recorded prices", () => {
  type Plan = Parameters<typeof familyOutcomesFromLedger>[1];
  type Replay = Parameters<typeof familyOutcomesFromLedger>[2];
  type Recorded = "known" | "omitted" | "null";

  const familyId = "fam";
  const evidenceQuestionId = "eq-1";
  const steps = ["step-a", "step-b", "step-c"];
  const knownPricing = { input: 0.000_001, output: 0.000_001 };
  // Enough passing cases to clear the default floor on the held-out half.
  const cases = [
    ...Array.from({ length: 12 }, (_, index) => ({
      caseId: `s${String(index).padStart(2, "0")}`,
      split: "shortlist" as const,
    })),
    ...Array.from({ length: 24 }, (_, index) => ({
      caseId: `h${String(index).padStart(2, "0")}`,
      split: "holdout" as const,
    })),
  ].map((item, index) => ({ ...item, stepId: steps[index % 3]! }));

  const plan: Plan = {
    top: 1,
    includeFreeModels: false,
    includeNewer: false,
    allowModels: [],
    denyModels: [],
    releasedSince: null,
    releasedUntil: null,
    namedCandidates: [],
    sampleSizes: { [familyId]: cases.length },
    familyPlans: [],
    steps: steps.map((stepId) => ({
      family: familyId,
      stepId,
      evidenceQuestionId,
      currentModel: "acme/large-1",
      needsTools: false,
      needsStructuredOutput: false,
      observedContextTokens: 10,
    })),
    cases: cases.map(({ caseId, split, stepId }) => ({
      family: familyId,
      caseId,
      stepId,
      trajectoryId: `t-${caseId}`,
      corpusSplit: split,
      task: "task",
      messages: [{ role: "user", content: "question" }],
      contextTokens: 10,
      maxOutputTokens: 64,
      referenceOutput: "accepted answer",
    })),
  };

  // One call site with a recorded price, one where the replay output leaves
  // currentPricing out (the catalog has no single entry for its model) and
  // one where it is null (the entry has no price).
  function replay(
    candidatePricing: ModelPricing,
    recorded: readonly Recorded[] = ["known", "omitted", "null"],
  ): Replay {
    return {
      completed: cases.length,
      skipped: 0,
      candidates: steps.map((stepId, index) => ({
        stepId,
        candidates: [
          {
            id: candidateId,
            family: "acme",
            contextLength: 100_000,
            pricing: candidatePricing,
            supportsTools: true,
            supportsStructuredOutput: true,
          },
        ],
        droppedByTop: 0,
        droppedFreeModels: 0,
        droppedByOutputCeiling: 0,
        droppedByReleaseWindow: 0,
        ...(recorded[index] === "known"
          ? { currentPricing: knownPricing }
          : recorded[index] === "null"
            ? { currentPricing: null }
            : {}),
      })),
      evaluation: {
        evaluatorKind: "judge",
        gateMetric: "replacement-quality",
        assessmentAbsences: [],
      },
      familyBlocks: [],
    };
  }

  const executions = cases.map(({ caseId, split, stepId }) => ({
    executionId: `x-${caseId}`,
    evidenceQuestionId,
    caseId,
    stepId,
    candidateId,
    trajectoryId: `t-${caseId}`,
    corpusSplit: split,
    selectionStage: split,
    terminalOutcome: "success" as const,
    finalOutput: "accepted answer",
    attribution: "ok" as const,
  }));
  const ledger: Ledger = {
    executions,
    requestAttempts: [],
    assessments: executions.map(({ executionId }) => ({
      assessmentId: `a-${executionId}`,
      executionId,
      evaluatorId: "judge",
      metricName: "replacement-quality",
      score: 1,
      passed: true,
      rubricVersion: "equivalence-v1",
      artifactRef: { judgeModel: "gamma/judge", orderConsistent: true },
    })),
    preferences: [],
    spendEvents: [],
    cascadeFindings: [],
    lifecycleEvents: [],
    droppedRows: 0,
  };

  async function outcome(replayOutput: Replay) {
    const { families } = await familyOutcomesFromLedger(
      ledger,
      plan,
      replayOutput,
      [
        {
          family: familyId,
          multiplier: 1,
          baseMultiplier: 1,
          baseSource: "default",
          referenceCount: 0,
          verifiedCuratedReferences: 0,
        },
      ],
      releasePolicy(undefined).gate,
    );
    expect(families).toHaveLength(1);
    const family = families[0]!;
    // The apply verdict carries the list prices from the same replay output,
    // a missing currentPricing read as null, as prepareApply reads it.
    const applyVerdict: ApplyVerdict = {
      verdict: family.verdict,
      releaseGates: family.gates,
      cascadeStatus: "not-required",
      evidence: { revision: "a".repeat(40), corpusVersionId: "corpus-1" },
      swaps: [],
      blastRadius: { familyId, files: [], downstreamFiles: [], owners: [] },
      caps: [],
      receipts: {
        winnerCostPerCaseUsd: null,
        incumbentCostPerCaseUsd: null,
        costDeltaPct: null,
        winnerLatencyP50Ms: null,
      },
      listPrices: applyListPrices(
        candidateId,
        replayOutput.candidates[0]!.candidates[0]!.pricing ?? null,
        replayOutput.candidates.map(({ stepId, currentPricing }) => ({
          stepId,
          recordedPricing: currentPricing ?? null,
        })),
      ),
    };
    const split = applicableVerdicts([applyVerdict]);
    return {
      family,
      split: {
        selected: split.selected.length,
        reportOnly: split.reportOnly.length,
        unknownPrice: split.unknownPrice.length,
      },
    };
  }

  it("recommends a candidate cheaper than the one known recorded price of three call sites", async () => {
    const { family, split } = await outcome(
      replay({ input: 0.000_000_5, output: 0.000_000_5 }),
    );
    expect(family.verdict.decision).toBe("recommend");
    expect(family.decisionDisplay).toBe("recommend");
    expect(family.effectiveRecommendation).toBe(true);
    expect(family.reportOnly).toBeUndefined();
    expect(split).toEqual({ selected: 1, reportOnly: 0, unknownPrice: 0 });
  });

  it("labels report only a candidate above the one known recorded price of three call sites", async () => {
    const { family, split } = await outcome(
      replay({ input: 0.000_002, output: 0.000_002 }),
    );
    expect(family.decisionDisplay).toBe("recommend (report only)");
    expect(family.effectiveRecommendation).toBe(false);
    expect(family.reportOnly).toEqual({
      reason: "candidate_costs_more",
      candidateId,
      candidateUsdPerMillion: 2,
      recordedUsdPerMillion: 1,
    });
    expect(split).toEqual({ selected: 0, reportOnly: 1, unknownPrice: 0 });
  });

  it("cannot apply when no call site has a known recorded price", async () => {
    const { split } = await outcome(
      replay({ input: 0.000_000_5, output: 0.000_000_5 }, [
        "null",
        "omitted",
        "null",
      ]),
    );
    expect(split).toEqual({ selected: 0, reportOnly: 0, unknownPrice: 1 });
  });

  // Real price points where two models share one list price and their raw
  // blends differ only by floating-point noise.
  const samePricePairs = [
    [
      { input: 0.000_000_14, output: 0.000_000_28 },
      { input: 0.000_000_1, output: 0.000_000_4 },
    ],
    [
      { input: 0.000_000_5, output: 0.000_002_5 },
      { input: 0.000_000_6, output: 0.000_002_2 },
    ],
    [
      { input: 0.000_001, output: 0.000_005 },
      { input: 0.000_001_5, output: 0.000_003_5 },
    ],
  ] as const;
  const recordedAt = (candidate: ModelPricing, recorded: ModelPricing) => {
    const output = replay(candidate, ["known", "known", "known"]);
    return {
      ...output,
      candidates: output.candidates.map((assignment) => ({
        ...assignment,
        currentPricing: recorded,
      })),
    };
  };
  const listPricing = (candidate: ModelPricing, recorded: ModelPricing) => ({
    candidateId,
    candidate,
    callSites: steps.map((stepId) => ({ stepId, recordedPricing: recorded })),
  });

  it("recommends a candidate at the same list price as the recorded model, in both directions", async () => {
    let checked = 0;
    for (const pair of samePricePairs) {
      for (const [candidate, recorded] of [pair, [pair[1], pair[0]]]) {
        const { family, split } = await outcome(
          recordedAt(candidate, recorded),
        );
        expect(family.decisionDisplay).toBe("recommend");
        expect(family.reportOnly).toBeUndefined();
        expect(split).toEqual({ selected: 1, reportOnly: 0, unknownPrice: 0 });
        expect(reportOnlyFor(listPricing(candidate, recorded))).toBeUndefined();
        expect(
          pricierThanRecorded(
            applyListPrices(
              candidateId,
              candidate,
              listPricing(candidate, recorded).callSites,
            ),
          ),
        ).toBeUndefined();
        checked += 1;
      }
    }
    expect(checked).toBe(6);
  });

  it("still labels report only a candidate at 0.1938 against 0.175 per million", async () => {
    const candidate = { input: 0.000_000_193_8, output: 0.000_000_193_8 };
    const recorded = { input: 0.000_000_1, output: 0.000_000_4 };
    const { family, split } = await outcome(recordedAt(candidate, recorded));
    expect(family.decisionDisplay).toBe("recommend (report only)");
    expect(family.reportOnly).toEqual({
      reason: "candidate_costs_more",
      candidateId,
      candidateUsdPerMillion: 0.1938,
      recordedUsdPerMillion: 0.175,
    });
    expect(split).toEqual({ selected: 0, reportOnly: 1, unknownPrice: 0 });
  });
});

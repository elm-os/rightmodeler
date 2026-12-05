import type {
  Assessment,
  CascadeFinding,
  Execution,
  Ledger,
  PreferenceJudgment,
} from "@rightmodeler/core";
import { PREFERENCE_RUBRIC_VERSION } from "@rightmodeler/kernel";
import { describe, expect, it } from "vitest";

import {
  candidateSections,
  familyOutcomesFromLedger,
  formatPreferenceCell,
  releasePolicy,
  reportCandidates,
} from "./pipeline.js";

type Plan = Parameters<typeof familyOutcomesFromLedger>[1];
type Replay = Parameters<typeof familyOutcomesFromLedger>[2];
type PreferenceReadout = Parameters<typeof formatPreferenceCell>[0];

const policy = releasePolicy(undefined).gate;
const familyId = "fam";
const evidenceQuestionId = "eq-1";
const candidateId = "beta/cand";
const recordedPricing = { input: 0.000_001, output: 0.000_001 };
const prices = {
  cheaper: { input: 0.000_000_5, output: 0.000_000_5 },
  pricier: { input: 0.000_002, output: 0.000_002 },
} as const;
const accepted = "accepted answer";
// Long enough to clear the default 0.85 floor on the held-out half.
const SHORTLIST_CASES = 12;
const HOLDOUT_CASES = 24;
const steps = ["step-a", "step-b"];

const cases = [
  ...Array.from({ length: SHORTLIST_CASES }, (_, index) => ({
    caseId: `s${String(index).padStart(2, "0")}`,
    split: "shortlist" as const,
  })),
  ...Array.from({ length: HOLDOUT_CASES }, (_, index) => ({
    caseId: `h${String(index).padStart(2, "0")}`,
    split: "holdout" as const,
  })),
].map((item, index) => ({ ...item, stepId: steps[index % 2]! }));

function plan(named: boolean): Plan {
  return {
    top: 1,
    includeFreeModels: false,
    includeNewer: false,
    allowModels: [],
    denyModels: [],
    releasedSince: null,
    releasedUntil: null,
    namedCandidates: named ? [candidateId] : [],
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
      referenceOutput: accepted,
    })),
  };
}

const cheaperId = "delta/cheap";

function replay(
  price: keyof typeof prices,
  evaluatorKind: string = "judge",
  models: readonly { id: string; price: keyof typeof prices }[] = [
    { id: candidateId, price },
  ],
): Replay {
  return {
    completed: cases.length,
    skipped: 0,
    candidates: steps.map((stepId) => ({
      stepId,
      candidates: models.map((model) => ({
        id: model.id,
        family: model.id.split("/")[0]!,
        contextLength: 100_000,
        pricing: prices[model.price],
        supportsTools: true,
        supportsStructuredOutput: true,
      })),
      droppedByTop: 0,
      droppedFreeModels: 0,
      droppedByOutputCeiling: 0,
      droppedByReleaseWindow: 0,
      currentPricing: recordedPricing,
    })),
    evaluation: {
      evaluatorKind,
      gateMetric: "replacement-quality",
      assessmentAbsences: [],
    },
    familyBlocks: [],
  };
}

const ceilings = [
  {
    family: familyId,
    multiplier: 1,
    baseMultiplier: 1,
    baseSource: "default" as const,
    referenceCount: 0,
    verifiedCuratedReferences: 0,
  },
];

function execution(
  caseId: string,
  options: {
    selectionStage?: string;
    output?: string;
    candidate?: string;
  } = {},
): Execution {
  const item = cases.find((entry) => entry.caseId === caseId)!;
  const selectionStage = options.selectionStage ?? item.split;
  const candidate = options.candidate ?? candidateId;
  return {
    executionId: `x-${selectionStage}-${caseId}${candidate === candidateId ? "" : `-${candidate}`}`,
    evidenceQuestionId,
    caseId,
    stepId: item.stepId,
    candidateId: candidate,
    trajectoryId: `t-${caseId}`,
    corpusSplit: item.split,
    selectionStage,
    terminalOutcome: "success",
    finalOutput: options.output ?? "candidate answer",
    attribution: "ok",
  };
}

function gate(executionId: string, passed: boolean): Assessment {
  return {
    assessmentId: `a-${executionId}`,
    executionId,
    evaluatorId: "judge",
    metricName: "replacement-quality",
    score: passed ? 1 : 0,
    passed,
    rubricVersion: "equivalence-v1",
    artifactRef: { judgeModel: "gamma/judge", orderConsistent: true },
  };
}

type PreferenceState = "absent" | PreferenceJudgment["outcome"] | "old_rubric";
const PREFERENCE_STATES: readonly PreferenceState[] = [
  "absent",
  "candidate",
  "accepted",
  "no_preference",
  "inconsistent",
  "old_rubric",
];

function preference(
  executionId: string,
  state: Exclude<PreferenceState, "absent">,
): PreferenceJudgment {
  return {
    preferenceId: `p-${executionId}`,
    executionId,
    judgeModel: "gamma/judge",
    judgeProvider: "stub",
    rubricVersion:
      state === "old_rubric" ? "preference-swap-v0" : PREFERENCE_RUBRIC_VERSION,
    outcome: state === "old_rubric" ? "candidate" : state,
    artifactRef: {},
  };
}

function ledger(input: {
  readonly executions: readonly Execution[];
  readonly assessments: readonly Assessment[];
  readonly preferences?: readonly PreferenceJudgment[];
  readonly cascadeFindings?: readonly CascadeFinding[];
}): Ledger {
  return {
    executions: input.executions,
    requestAttempts: [],
    assessments: input.assessments,
    preferences: input.preferences ?? [],
    spendEvents: [],
    cascadeFindings: input.cascadeFindings ?? [],
    lifecycleEvents: [],
    droppedRows: 0,
  };
}

const isolated: CascadeFinding = {
  cascadeId: "cascade-1",
  familyId,
  evidenceQuestionId,
  swapSetKey: "swap",
  verdict: "isolated",
  culprits: [["step-a"]],
  cascadeSeedStepId: "step-a",
  uncertainStepIds: [],
  runSetsUsed: 1,
  createdAt: "2026-12-03T00:00:00.000Z",
};

// The executions whose gate outcome and preference fact the test varies:
// two on the shortlist half and two on the held-out half.
const VARIABLE = ["s00", "s01", "h00", "h01"];

function decisionView(
  families: Awaited<ReturnType<typeof familyOutcomesFromLedger>>["families"],
) {
  return families.map((family) => ({
    familyId: family.familyId,
    verdict: family.verdict,
    gates: family.gates,
    selection: family.selection,
    decisionDisplay: family.decisionDisplay,
    effectiveRecommendation: family.effectiveRecommendation,
    reportOnly: family.reportOnly,
  }));
}

describe("judge preference isolation (I3)", () => {
  // Domain: candidate list price {cheaper, pricier} x cascade finding
  // {none, isolated} x gate outcome {pass, fail} on each of 4 executions x
  // preference fact {absent, candidate, accepted, no_preference,
  // inconsistent, old rubric version} on each of those 4 executions. One
  // test per (price, cascade) pair keeps each well inside the timeout on a
  // slow runner.
  const displays = new Set<string>();
  const pairsRun = new Set<string>();

  async function exhaustivePair(
    price: keyof typeof prices,
    cascade: boolean,
  ): Promise<void> {
    let checked = 0;
    let measured = 0;
    for (let gates = 0; gates < 16; gates += 1) {
      const executions = cases.map(({ caseId }) => execution(caseId));
      const failed = new Set(
        VARIABLE.filter((_, index) => (gates >> index) & 1),
      );
      const assessments = executions.map(({ executionId, caseId }) =>
        gate(executionId, !failed.has(caseId)),
      );
      const base = {
        executions,
        assessments,
        ...(cascade ? { cascadeFindings: [isolated] } : {}),
      };
      const without = await familyOutcomesFromLedger(
        ledger(base),
        plan(true),
        replay(price),
        ceilings,
        policy,
      );
      // The loop awaits only resolved promises, so yield to the event
      // loop now and then to keep the test runner's worker responsive.
      await new Promise((resolve) => setImmediate(resolve));
      const expected = decisionView(without.families);
      displays.add(expected[0]!.decisionDisplay);
      for (let mask = 0; mask < 6 ** VARIABLE.length; mask += 1) {
        const states = VARIABLE.map(
          (_, index) => PREFERENCE_STATES[Math.floor(mask / 6 ** index) % 6]!,
        );
        const preferences = VARIABLE.flatMap((caseId, index) => {
          const state = states[index]!;
          return state === "absent"
            ? []
            : [preference(execution(caseId).executionId, state)];
        });
        const withFacts = await familyOutcomesFromLedger(
          ledger({ ...base, preferences }),
          plan(true),
          replay(price),
          ceilings,
          policy,
        );
        expect(decisionView(withFacts.families)).toEqual(expected);
        expect(withFacts.allVerdicts).toEqual(without.allVerdicts);
        const readout = withFacts.families[0]!.preference;
        if (price === "pricier") {
          // The facts are linked: every differing held-out case is asked
          // and only current-rubric facts on them count.
          expect(readout?.status).toBe("measured");
          if (readout?.status === "measured") {
            const differing = ["h00", "h01"].filter((caseId) =>
              failed.has(caseId),
            );
            expect(readout.asked).toBe(differing.length);
            const answered = differing.filter((caseId) => {
              const state = states[VARIABLE.indexOf(caseId)]!;
              return state !== "absent" && state !== "old_rubric";
            }).length;
            expect(readout.asked - readout.unanswered).toBe(answered);
            if (answered > 0) measured += 1;
          }
          expect(
            withFacts.families[0]!.screening?.[0]?.preference,
          ).toMatchObject({
            split: "shortlist",
            asked: ["s00", "s01"].filter((caseId) => failed.has(caseId)).length,
          });
        } else {
          expect(readout).toBeUndefined();
        }
        checked += 1;
      }
    }
    expect(checked).toBe(16 * 6 ** 4);
    if (price === "pricier") expect(measured).toBeGreaterThan(0);
    pairsRun.add(`${price}/${cascade}`);
  }

  for (const price of ["cheaper", "pricier"] as const) {
    for (const cascade of [false, true]) {
      it(`exhaustive (${price} candidate, ${cascade ? "isolated cascade" : "no cascade"}): verdicts, gates, selection and display never change with preference facts`, async () => {
        await exhaustivePair(price, cascade);
      });
    }
  }

  it("exhaustive: the four price and cascade pairs together reach every decision", () => {
    // Reads the displays the four tests above filled (tests in a file run in
    // order), so it fails unless all four ran, for example under a filter.
    expect([...pairsRun].sort()).toEqual([
      "cheaper/false",
      "cheaper/true",
      "pricier/false",
      "pricier/true",
    ]);
    // The domain reaches every decision the gates can give here.
    expect([...displays].sort()).toEqual([
      "inconclusive",
      "recommend",
      "recommend (report only)",
      "reject",
    ]);
  });
});

describe("judge preference readout", () => {
  // Held-out cases h00..h07 differ; the rest of the ledger passes the gate.
  function differingLedger(
    outcomes: readonly (PreferenceState | undefined)[],
    extra: { executions?: Execution[]; assessments?: Assessment[] } = {},
  ) {
    const differing = new Set(
      outcomes.map((_, index) => `h${String(index).padStart(2, "0")}`),
    );
    const executions = cases.map(({ caseId }, index) =>
      execution(caseId, {
        // Every other differing answer is longer than the accepted one.
        output: index % 2 === 0 ? "a much longer candidate answer" : "short",
      }),
    );
    return ledger({
      executions: [...executions, ...(extra.executions ?? [])],
      assessments: [
        ...executions.map(({ executionId, caseId }) =>
          gate(executionId, !differing.has(caseId)),
        ),
        ...(extra.assessments ?? []),
      ],
      preferences: outcomes.flatMap((state, index) =>
        state === undefined || state === "absent"
          ? []
          : [
              preference(
                execution(`h${String(index).padStart(2, "0")}`).executionId,
                state,
              ),
            ],
      ),
    });
  }

  it("counts every bucket over the differing held-out cases and adds the interval from six decisive cases", async () => {
    const { families } = await familyOutcomesFromLedger(
      differingLedger([
        "candidate",
        "candidate",
        "candidate",
        "candidate",
        "candidate",
        "accepted",
        "no_preference",
        "inconsistent",
        "old_rubric",
        "absent",
      ]),
      plan(false),
      replay("pricier"),
      ceilings,
      policy,
    );
    const readout = families[0]!.preference;
    expect(readout).toMatchObject({
      status: "measured",
      split: "holdout",
      judgeModels: ["gamma/judge"],
      asked: 10,
      candidate: 5,
      accepted: 1,
      noPreference: 1,
      inconsistent: 1,
      unanswered: 2,
      // Of the preferred h00..h04, the longer answers are h00, h02 and h04.
      candidateLongerWhenPreferred: 3,
    });
    expect(readout?.status === "measured" && readout.interval).toEqual({
      lower: expect.closeTo(0.4365, 3),
      upper: expect.closeTo(0.9699, 3),
    });
    expect(readout?.status === "measured" && readout.cases).toEqual([
      { caseId: "h00", outcome: "candidate" },
      { caseId: "h01", outcome: "candidate" },
      { caseId: "h02", outcome: "candidate" },
      { caseId: "h03", outcome: "candidate" },
      { caseId: "h04", outcome: "candidate" },
      { caseId: "h05", outcome: "accepted" },
      { caseId: "h06", outcome: "no_preference" },
      { caseId: "h07", outcome: "inconsistent" },
      { caseId: "h08", outcome: "unanswered" },
      { caseId: "h09", outcome: "unanswered" },
    ]);
  });

  it("gives no interval below six decisive cases", async () => {
    const { families } = await familyOutcomesFromLedger(
      differingLedger([
        "candidate",
        "candidate",
        "candidate",
        "accepted",
        "accepted",
      ]),
      plan(false),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(families[0]!.preference).toMatchObject({
      asked: 5,
      candidate: 3,
      accepted: 2,
    });
    expect(families[0]!.preference).not.toHaveProperty("interval");
  });

  it("ignores Mode B confirmation executions", async () => {
    const confirmExecution = execution("h20", { selectionStage: "confirm" });
    const plain = await familyOutcomesFromLedger(
      differingLedger(["candidate", "accepted"]),
      plan(true),
      replay("pricier"),
      ceilings,
      policy,
    );
    const withModeB = await familyOutcomesFromLedger(
      differingLedger(["candidate", "accepted"], {
        executions: [confirmExecution],
        assessments: [gate(confirmExecution.executionId, false)],
      }),
      plan(true),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(withModeB.families[0]!.preference).toEqual(
      plain.families[0]!.preference,
    );
    expect(withModeB.families[0]!.screening).toEqual(
      plain.families[0]!.screening,
    );
  });

  it("is not measured under an external evaluator", async () => {
    const graded = differingLedger(["candidate"]);
    const { families } = await familyOutcomesFromLedger(
      {
        ...graded,
        assessments: graded.assessments.map((assessment) => ({
          ...assessment,
          evaluatorId: "promptfoo",
        })),
      },
      plan(true),
      replay("pricier", "promptfoo"),
      ceilings,
      policy,
    );
    expect(families[0]!.preference).toEqual({
      status: "not_measured",
      reason: "external_evaluator",
    });
  });

  it("is absent for a winner that does not cost more", async () => {
    const { families } = await familyOutcomesFromLedger(
      differingLedger(["candidate"]),
      plan(true),
      replay("cheaper"),
      ceilings,
      policy,
    );
    expect(families[0]).not.toHaveProperty("preference");
    expect(families[0]!.screening).toEqual([
      {
        candidateId,
        usdPerMillion: 0.5,
        costsMore: false,
        passes: SHORTLIST_CASES,
        trials: SHORTLIST_CASES,
        passedScreen: true,
        outcome: "winner",
      },
    ]);
  });

  it("writes screening rows with the shortlist-half readout only when candidates were named or newer models included", async () => {
    const named = await familyOutcomesFromLedger(
      differingLedger(["candidate"]),
      plan(true),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(named.families[0]!.screening).toEqual([
      {
        candidateId,
        usdPerMillion: 2,
        costsMore: true,
        passes: SHORTLIST_CASES,
        trials: SHORTLIST_CASES,
        passedScreen: true,
        outcome: "winner",
        preference: {
          status: "measured",
          split: "shortlist",
          judgeModels: [],
          asked: 0,
          candidate: 0,
          accepted: 0,
          noPreference: 0,
          inconsistent: 0,
          unanswered: 0,
          candidateLongerWhenPreferred: 0,
          cases: [],
        },
      },
    ]);
    const automatic = await familyOutcomesFromLedger(
      differingLedger(["candidate"]),
      plan(false),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(automatic.families[0]).not.toHaveProperty("screening");
    const newer = await familyOutcomesFromLedger(
      differingLedger(["candidate"]),
      { ...plan(false), includeNewer: true },
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(newer.families[0]!.screening).toEqual(named.families[0]!.screening);
  });

  it("reads a screened-out candidate on the shortlist half and gives the family no held-out readout", async () => {
    const executions = cases
      .filter(({ split }) => split === "shortlist")
      .map(({ caseId }) => execution(caseId));
    const failed = new Set(["s00", "s01", "s02", "s03"]);
    const { families } = await familyOutcomesFromLedger(
      ledger({
        executions,
        assessments: executions.map(({ executionId, caseId }) =>
          gate(executionId, !failed.has(caseId)),
        ),
        preferences: [
          preference(execution("s00").executionId, "candidate"),
          preference(execution("s01").executionId, "accepted"),
        ],
      }),
      plan(true),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(families[0]).not.toHaveProperty("preference");
    expect(families[0]!.screening).toEqual([
      {
        candidateId,
        usdPerMillion: 2,
        costsMore: true,
        passes: SHORTLIST_CASES - failed.size,
        trials: SHORTLIST_CASES,
        passedScreen: false,
        outcome: "screened_out",
        preference: expect.objectContaining({
          split: "shortlist",
          asked: 4,
          candidate: 1,
          accepted: 1,
          unanswered: 2,
        }),
      },
    ]);
  });

  it("lists a pricier candidate that passed behind a cheaper winner as not sent to the held-out half", async () => {
    const shortlist = cases.filter(({ split }) => split === "shortlist");
    const executions = [
      ...cases.map(({ caseId }) => execution(caseId, { candidate: cheaperId })),
      ...shortlist.map(({ caseId }) => execution(caseId)),
    ];
    const pricierDiffers = execution("s00").executionId;
    const { families } = await familyOutcomesFromLedger(
      ledger({
        executions,
        assessments: executions.map(({ executionId }) =>
          gate(executionId, executionId !== pricierDiffers),
        ),
        preferences: [preference(pricierDiffers, "candidate")],
      }),
      plan(true),
      replay("pricier", "judge", [
        { id: candidateId, price: "pricier" },
        { id: cheaperId, price: "cheaper" },
      ]),
      ceilings,
      policy,
    );
    expect(families[0]).not.toHaveProperty("preference");
    expect(families[0]).not.toHaveProperty("reportOnly");
    expect(families[0]!.screening).toEqual([
      {
        candidateId: cheaperId,
        usdPerMillion: 0.5,
        costsMore: false,
        passes: SHORTLIST_CASES,
        trials: SHORTLIST_CASES,
        passedScreen: true,
        outcome: "winner",
      },
      {
        candidateId,
        usdPerMillion: 2,
        costsMore: true,
        passes: SHORTLIST_CASES - 1,
        trials: SHORTLIST_CASES,
        passedScreen: true,
        outcome: "not_sent_to_holdout",
        preference: expect.objectContaining({
          split: "shortlist",
          asked: 1,
          candidate: 1,
          unanswered: 0,
        }),
      },
    ]);
  });
});

describe("judge preference report sections", () => {
  const screeningCaption = (adjustment: string) =>
    `Screening results, not release gates. Each candidate's agreement on the shortlist half must reach 0.75 to stay in the running. Only the cheapest candidate by list price that passes goes on to the held-out half, where the release gates apply with a lower bound adjusted for ${adjustment}. A candidate that passed the screen but was not sent to the held-out half has no release verdict; name it alone with --candidate to get one.`;
  const costsMoreCaption =
    "Report only. These candidates have a higher list price than the recorded model, so rightmodeler replays, judges and reports them but does not open a pull request for them, and apply refuses with candidate_costs_more. To make the change, edit the model identifier by hand. List prices are blended USD per million tokens, input weighted three to one over output. Measured cost is per case over the cases that candidate was replayed on: both halves for a candidate that ran on the held-out half, the shortlist half otherwise. The judge preference is the judge's opinion: on each case where the candidate's answer was not judged equivalent to the accepted output, a judge from another vendor was shown the request and both answers under neutral labels, in both orders, and asked which serves the request better. It is asked only on those cases, so it says nothing about the rest. It is not ground truth and not a release gate.";
  const screeningHeader = [
    "| Family | Candidate | List price (USD per million tokens) | Agreement | Screen | Outcome | Judge preference on differing cases |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  const costsMoreHeader = [
    "| Family | Candidate | Recorded model (list price) | Decision | Candidate list price | Measured $/case, candidate vs recorded | Judge | Judge preference on differing cases (held-out half) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const receipt = {
    familyId,
    winnerCostPerCaseUsd: 0.000_002,
    incumbentCostPerCaseUsd: 0.000_001,
    costDeltaPct: 100,
    winnerLatencyP50Ms: null,
  };
  // The pricier candidate's shortlist-half receipt, for a row that did not run
  // on the held-out half.
  const screenedReceipt = {
    ...receipt,
    candidateId,
    winnerCostPerCaseUsd: 0.000_003,
  };
  const measuredReadout = (
    counts: Partial<Extract<PreferenceReadout, { status: "measured" }>>,
  ): PreferenceReadout => ({
    status: "measured",
    split: "holdout",
    judgeModels: ["gamma/judge"],
    asked: 0,
    candidate: 0,
    accepted: 0,
    noPreference: 0,
    inconsistent: 0,
    unanswered: 0,
    candidateLongerWhenPreferred: 0,
    cases: [],
    ...counts,
  });

  // The held-out cases h00..h(n-1) differ, with the given preference states.
  function heldOutDiffering(states: readonly PreferenceState[]): Ledger {
    const differing = new Set(
      states.map((_, index) => `h${String(index).padStart(2, "0")}`),
    );
    const executions = cases.map(({ caseId }, index) =>
      execution(caseId, {
        output: index % 2 === 0 ? "a much longer candidate answer" : "short",
      }),
    );
    return ledger({
      executions,
      assessments: executions.map(({ executionId, caseId }) =>
        gate(executionId, !differing.has(caseId)),
      ),
      preferences: states.flatMap((state, index) =>
        state === "absent"
          ? []
          : [
              preference(
                execution(`h${String(index).padStart(2, "0")}`).executionId,
                state,
              ),
            ],
      ),
    });
  }

  it("formats the preference cell for every branch", () => {
    expect(
      formatPreferenceCell({
        status: "not_measured",
        reason: "external_evaluator",
      }),
    ).toBe("not measured: an external evaluator grades this run");
    expect(formatPreferenceCell(measuredReadout({}))).toBe(
      "no differing cases",
    );
    // Too few decisive cases, nothing unanswered, a preferred candidate.
    expect(
      formatPreferenceCell(
        measuredReadout({
          asked: 5,
          candidate: 3,
          accepted: 2,
          candidateLongerWhenPreferred: 2,
        }),
      ),
    ).toBe(
      "prefers candidate 3 of 5 (accepted 2, no preference 0, changed with order 0); too few decisive cases to indicate a preference; candidate answer longer in 2 of the 3",
    );
    // No preferred candidate: no length clause.
    expect(
      formatPreferenceCell(
        measuredReadout({
          asked: 3,
          accepted: 1,
          noPreference: 1,
          inconsistent: 1,
        }),
      ),
    ).toBe(
      "prefers candidate 0 of 3 (accepted 1, no preference 1, changed with order 1); too few decisive cases to indicate a preference",
    );
    // Unanswered cases follow the parenthesis.
    expect(
      formatPreferenceCell(
        measuredReadout({ asked: 4, candidate: 1, unanswered: 3 }),
      ),
    ).toBe(
      "prefers candidate 1 of 4 (accepted 0, no preference 0, changed with order 0), unanswered 3; too few decisive cases to indicate a preference; candidate answer longer in 0 of the 1",
    );
    // An interval whose bound sits on 0.5 contains it.
    expect(
      formatPreferenceCell(
        measuredReadout({
          asked: 6,
          candidate: 4,
          accepted: 2,
          candidateLongerWhenPreferred: 4,
          interval: { lower: 0.5, upper: 0.9 },
        }),
      ),
    ).toBe(
      "prefers candidate 4 of 6 (accepted 2, no preference 0, changed with order 0); 4 of 6 decisive, 95% Wilson 0.50 to 0.90, consistent with no preference; candidate answer longer in 4 of the 4",
    );
  });

  it("formats the cell from real readouts with and without a preference the interval rules out", async () => {
    const mixed = await familyOutcomesFromLedger(
      heldOutDiffering([
        "candidate",
        "candidate",
        "candidate",
        "candidate",
        "candidate",
        "accepted",
        "no_preference",
        "inconsistent",
        "old_rubric",
        "absent",
      ]),
      plan(false),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(formatPreferenceCell(mixed.families[0]!.preference!)).toBe(
      "prefers candidate 5 of 10 (accepted 1, no preference 1, changed with order 1), unanswered 2; 5 of 6 decisive, 95% Wilson 0.44 to 0.97, consistent with no preference; candidate answer longer in 3 of the 5",
    );
    const decided = await familyOutcomesFromLedger(
      heldOutDiffering(Array.from({ length: 10 }, () => "candidate" as const)),
      plan(false),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(formatPreferenceCell(decided.families[0]!.preference!)).toBe(
      "prefers candidate 10 of 10 (accepted 0, no preference 0, changed with order 0); 10 of 10 decisive, 95% Wilson 0.72 to 1.00; candidate answer longer in 5 of the 10",
    );
  });

  it("renders both sections for a named candidate that costs more and won the held-out half", async () => {
    const { families } = await familyOutcomesFromLedger(
      heldOutDiffering(["candidate", "candidate", "accepted", "absent"]),
      plan(true),
      replay("pricier"),
      ceilings,
      policy,
    );
    expect(families[0]!.decisionDisplay).toBe("inconclusive");
    // The caption's candidate count is the one the lower bound used.
    expect(families[0]!.selection).toMatchObject({
      selectionAdjustedEstimate: { comparisons: 1 },
    });
    const data = reportCandidates(
      families,
      plan(true),
      replay("pricier").candidates,
      [receipt],
      [],
      policy.passFraction,
    );
    expect(candidateSections(families, data!)).toEqual([
      "## Candidate screening (shortlist half)",
      "",
      screeningCaption("1 candidate"),
      "",
      ...screeningHeader,
      `| fam | beta/cand | 2 | 12/12 (100.0%) | pass | winner on held-out cases: inconclusive | no differing cases |`,
      "",
      "## Candidates that cost more than the recorded model",
      "",
      costsMoreCaption,
      "",
      ...costsMoreHeader,
      "| fam | beta/cand | acme/large-1 (1) | inconclusive | 2 | $0.000002 vs $0.000001 | gamma/judge | prefers candidate 2 of 4 (accepted 1, no preference 0, changed with order 0), unanswered 1; too few decisive cases to indicate a preference; candidate answer longer in 1 of the 2 |",
      "",
      "- fam, beta/cand (held-out half): prefers candidate h00, h01; accepted h02; unanswered h03",
      "",
    ]);
  });

  it("shows a report-only recommendation with no differing cases", async () => {
    const { families } = await familyOutcomesFromLedger(
      heldOutDiffering([]),
      plan(false),
      replay("pricier"),
      ceilings,
      policy,
    );
    const data = reportCandidates(
      families,
      plan(false),
      replay("pricier").candidates,
      [receipt],
      [],
      policy.passFraction,
    );
    const sections = candidateSections(families, data!);
    expect(sections).not.toContain("## Candidate screening (shortlist half)");
    expect(sections.slice(-4)).toEqual([
      "| fam | beta/cand | acme/large-1 (1) | recommend (report only) | 2 | $0.000002 vs $0.000001 | none | no differing cases |",
      "",
      "- fam, beta/cand (held-out half): no differing cases",
      "",
    ]);
  });

  it("names each recorded model beside its own list price", async () => {
    const { families } = await familyOutcomesFromLedger(
      heldOutDiffering([]),
      plan(false),
      replay("pricier"),
      ceilings,
      policy,
    );
    // step-b records another model; its price is known, null, or left out.
    const twoModels = {
      ...plan(false),
      steps: plan(false).steps.map((step) =>
        step.stepId === "step-b"
          ? { ...step, currentModel: "acme/small-1" }
          : step,
      ),
    };
    const row = (stepB: object) => {
      const data = reportCandidates(
        families,
        twoModels,
        replay("pricier").candidates.map(({ currentPricing, ...assignment }) =>
          assignment.stepId === "step-b"
            ? { ...assignment, ...stepB }
            : { ...assignment, currentPricing },
        ),
        [receipt],
        [],
        policy.passFraction,
      );
      return candidateSections(families, data!).at(-4);
    };
    expect(
      row({ currentPricing: { input: 0.000_000_5, output: 0.000_000_1 } }),
    ).toBe(
      "| fam | beta/cand | acme/large-1 (1), acme/small-1 (0.4) | recommend (report only) | 2 | $0.000002 vs $0.000001 | none | no differing cases |",
    );
    for (const unpriced of [{ currentPricing: null }, {}]) {
      expect(row(unpriced)).toBe(
        "| fam | beta/cand | acme/large-1 (1), acme/small-1 (no list price) | recommend (report only) | 2 | $0.000002 vs $0.000001 | none | no differing cases |",
      );
    }
  });

  it("lists a screened-out candidate that costs more with its shortlist-half preference", async () => {
    const executions = cases
      .filter(({ split }) => split === "shortlist")
      .map(({ caseId }) => execution(caseId));
    const failed = new Set(["s00", "s01", "s02", "s03"]);
    const { families } = await familyOutcomesFromLedger(
      ledger({
        executions,
        assessments: executions.map(({ executionId, caseId }) =>
          gate(executionId, !failed.has(caseId)),
        ),
        preferences: [
          preference(execution("s00").executionId, "candidate"),
          preference(execution("s01").executionId, "accepted"),
        ],
      }),
      plan(true),
      replay("pricier"),
      ceilings,
      policy,
    );
    const data = reportCandidates(
      families,
      plan(true),
      replay("pricier").candidates,
      [],
      [screenedReceipt],
      policy.passFraction,
    );
    const cell =
      "prefers candidate 1 of 4 (accepted 1, no preference 0, changed with order 0), unanswered 2; too few decisive cases to indicate a preference; candidate answer longer in 1 of the 1";
    expect(candidateSections(families, data!)).toEqual([
      "## Candidate screening (shortlist half)",
      "",
      screeningCaption("1 candidate"),
      "",
      ...screeningHeader,
      `| fam | beta/cand | 2 | 8/12 (66.7%) | fail | screened out | ${cell} |`,
      "",
      "## Candidates that cost more than the recorded model",
      "",
      costsMoreCaption,
      "",
      ...costsMoreHeader,
      `| fam | beta/cand | acme/large-1 (1) | screened out | 2 | $0.000003 vs $0.000001 | gamma/judge | not run on the held-out half; shortlist half: ${cell} |`,
      "",
      "- fam, beta/cand (shortlist half): prefers candidate s00; accepted s01; unanswered s02, s03",
      "",
    ]);
  });

  it("does not ask about a candidate that does not cost more and names the one sent behind it", async () => {
    const shortlist = cases.filter(({ split }) => split === "shortlist");
    const executions = [
      ...cases.map(({ caseId }) => execution(caseId, { candidate: cheaperId })),
      ...shortlist.map(({ caseId }) => execution(caseId)),
    ];
    const pricierDiffers = execution("s00").executionId;
    const models = [
      { id: candidateId, price: "pricier" as const },
      { id: cheaperId, price: "cheaper" as const },
    ];
    const { families } = await familyOutcomesFromLedger(
      ledger({
        executions,
        assessments: executions.map(({ executionId }) =>
          gate(executionId, executionId !== pricierDiffers),
        ),
        preferences: [preference(pricierDiffers, "candidate")],
      }),
      plan(true),
      replay("pricier", "judge", models),
      ceilings,
      policy,
    );
    const data = reportCandidates(
      families,
      plan(true),
      replay("pricier", "judge", models).candidates,
      [receipt],
      [screenedReceipt],
      policy.passFraction,
    );
    const cell =
      "prefers candidate 1 of 1 (accepted 0, no preference 0, changed with order 0); too few decisive cases to indicate a preference; candidate answer longer in 1 of the 1";
    const display = families[0]!.decisionDisplay;
    expect(families[0]!.selection).toMatchObject({
      selectionAdjustedEstimate: { comparisons: 2 },
    });
    expect(candidateSections(families, data!)).toEqual([
      "## Candidate screening (shortlist half)",
      "",
      screeningCaption("2 candidates"),
      "",
      ...screeningHeader,
      `| fam | delta/cheap | 0.5 | 12/12 (100.0%) | pass | winner on held-out cases: ${display} | not asked: does not cost more |`,
      `| fam | beta/cand | 2 | 11/12 (91.7%) | pass | passed; not sent to the held-out half: a cheaper candidate passed | ${cell} |`,
      "",
      "## Candidates that cost more than the recorded model",
      "",
      costsMoreCaption,
      "",
      ...costsMoreHeader,
      `| fam | beta/cand | acme/large-1 (1) | passed; not sent to the held-out half: a cheaper candidate passed | 2 | $0.000003 vs $0.000001 | gamma/judge | not run on the held-out half; shortlist half: ${cell} |`,
      "",
      "- fam, beta/cand (shortlist half): prefers candidate s00",
      "",
    ]);
  });

  it("reads not measured under an external evaluator", async () => {
    const graded = heldOutDiffering(["candidate"]);
    const { families } = await familyOutcomesFromLedger(
      {
        ...graded,
        assessments: graded.assessments.map((assessment) => ({
          ...assessment,
          evaluatorId: "promptfoo",
        })),
      },
      plan(false),
      replay("pricier", "promptfoo"),
      ceilings,
      policy,
    );
    const data = reportCandidates(
      families,
      plan(false),
      replay("pricier", "promptfoo").candidates,
      [receipt],
      [],
      policy.passFraction,
    );
    const sections = candidateSections(families, data!);
    expect(sections).not.toContain("## Candidate screening (shortlist half)");
    expect(sections.slice(-4)).toEqual([
      `| fam | beta/cand | acme/large-1 (1) | ${families[0]!.decisionDisplay} | 2 | $0.000002 vs $0.000001 | external evaluator | not measured: an external evaluator grades this run |`,
      "",
      "- fam, beta/cand (held-out half): not measured: an external evaluator grades this run",
      "",
    ]);
  });

  it("names each family's candidate count when the families differ", async () => {
    const { families } = await familyOutcomesFromLedger(
      heldOutDiffering([]),
      plan(true),
      replay("cheaper"),
      ceilings,
      policy,
    );
    const family = families[0]!;
    const other = {
      ...family,
      familyId: "other",
      screening: [
        ...family.screening!,
        { ...family.screening![0]!, candidateId: "delta/cheap" },
      ],
    };
    const sections = candidateSections([family, other], {
      passFraction: policy.passFraction,
      costsMore: [],
    });
    expect(sections[2]).toBe(
      screeningCaption(
        "the number of candidates in the family (fam: 1; other: 2)",
      ),
    );
    expect(sections).not.toContain(
      "## Candidates that cost more than the recorded model",
    );
  });

  it("has neither section for a default run", async () => {
    const { families } = await familyOutcomesFromLedger(
      heldOutDiffering(["candidate"]),
      plan(false),
      replay("cheaper"),
      ceilings,
      policy,
    );
    expect(
      reportCandidates(
        families,
        plan(false),
        replay("cheaper").candidates,
        [receipt],
        [],
        policy.passFraction,
      ),
    ).toBeUndefined();
  });
});

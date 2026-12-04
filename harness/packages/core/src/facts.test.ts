import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  assessmentSchema,
  attributionSchema,
  cascadeFindingSchema,
  cascadeFindingVerdictSchema,
  executionSchema,
  factSchema,
  lifecycleEventKindSchema,
  lifecycleEventSchema,
  preferenceJudgmentSchema,
  preferenceOutcomeSchema,
  requestAttemptSchema,
  spendEventSchema,
  streamOutcomeSchema,
  terminalOutcomeSchema,
} from "./facts.js";

const execution = {
  executionId: "execution-1",
  evidenceQuestionId: "question-1",
  caseId: "case-1",
  stepId: "step-1",
  candidateId: "candidate-1",
  trajectoryId: "trajectory-1",
  corpusSplit: "validation",
  selectionStage: "replay",
  terminalOutcome: "success",
  finalOutput: { answer: "done", citations: [1, 2] },
  attribution: "ok",
};

const requestAttempt = {
  attemptId: "attempt-1",
  logicalCallId: "call-1",
  executionId: "execution-1",
  streamOutcome: "completed",
  usage: { inputTokens: 100, outputTokens: 25 },
  costUsd: 0.0025,
  costIsEstimate: false,
};

const assessment = {
  assessmentId: "assessment-1",
  executionId: "execution-1",
  evaluatorId: "evaluator-1",
  metricName: "correctness",
  score: 0.95,
  passed: true,
  rubricVersion: "rubric-2",
  artifactRef: {
    providerRunId: "provider-run-1",
    path: "artifacts/result.json",
  },
};

const preferenceJudgment = {
  preferenceId: "preference-1",
  executionId: "execution-1",
  judgeModel: "zeta/judge",
  judgeProvider: "openrouter",
  rubricVersion: "preference-swap-v1",
  outcome: "no_preference",
  artifactRef: { orders: ["accepted_first", "candidate_first"] },
};

const spendEvent = {
  actor: "judge",
  phase: "revalidate",
  costUsd: 0.04,
  provider: "provider-1",
  reconcilableTo: { executionId: "execution-1" },
};

const cascadeFinding = {
  cascadeId: "cascade-1",
  familyId: "family-1",
  evidenceQuestionId: "question-1",
  swapSetKey: "classify+lookup",
  verdict: "isolated",
  culprits: [["classify", "lookup"]],
  cascadeSeedStepId: "classify",
  uncertainStepIds: ["lookup"],
  runSetsUsed: 4,
  createdAt: "2026-08-13T12:00:00.000Z",
};

const lifecycleEvent = {
  eventId: "event-1",
  prNumber: null,
  repo: "elm-os/rightmodeler",
  familyIds: ["summarize", "extract"],
  kind: "apply_started",
  evidence: {
    revision: "4c67904ae514c592333d8ccdbbee6c0af6eef8131",
    corpusVersionId: "corpus-3",
    gatePolicyVersion: "gate-2",
  },
  runSpecDigest:
    "4c67904ae514c592333d8ccdbbee6c0af6eef8131d6bde32aba72eb4f31ef6d6",
  createdAt: "2026-08-13T12:00:00.000Z",
  detail: { branch: "rightmodeler/swap-summarize-4c67904a" },
};

const fixtures: ReadonlyArray<{
  name: string;
  schema: z.ZodType;
  value: Record<string, unknown>;
}> = [
  { name: "Execution", schema: executionSchema, value: execution },
  {
    name: "RequestAttempt",
    schema: requestAttemptSchema,
    value: requestAttempt,
  },
  { name: "Assessment", schema: assessmentSchema, value: assessment },
  {
    name: "PreferenceJudgment",
    schema: preferenceJudgmentSchema,
    value: preferenceJudgment,
  },
  { name: "SpendEvent", schema: spendEventSchema, value: spendEvent },
  {
    name: "CascadeFinding",
    schema: cascadeFindingSchema,
    value: cascadeFinding,
  },
  {
    name: "LifecycleEvent",
    schema: lifecycleEventSchema,
    value: lifecycleEvent,
  },
];

describe("fact schemas", () => {
  it.each(fixtures)(
    "round-trips a valid $name fixture",
    ({ schema, value }) => {
      const roundTripped = JSON.parse(JSON.stringify(value));
      expect(schema.parse(roundTripped)).toEqual(value);
      expect(factSchema.parse(roundTripped)).toEqual(value);
    },
  );

  it.each(fixtures)(
    "rejects every missing $name field",
    ({ schema, value }) => {
      for (const key of Object.keys(value)) {
        const incomplete = { ...value };
        delete incomplete[key];
        expect(schema.safeParse(incomplete).success, `missing ${key}`).toBe(
          false,
        );
      }
    },
  );

  it.each(fixtures)("rejects extra $name fields", ({ schema, value }) => {
    expect(schema.safeParse({ ...value, unexpected: true }).success).toBe(
      false,
    );
  });

  it.each(fixtures)(
    "parses $name as an immutable value object",
    ({ schema, value }) => {
      expect(Object.isFrozen(schema.parse(value))).toBe(true);
    },
  );

  it("defines the ledger outcome enums", () => {
    expect(terminalOutcomeSchema.options).toEqual([
      "success",
      "failure",
      "abstain",
    ]);
    expect(streamOutcomeSchema.options).toEqual([
      "completed",
      "provider_error",
      "client_cancelled",
      "truncated",
    ]);
    expect(attributionSchema.options).toEqual([
      "ok",
      "ambiguous",
      "lost",
      "silent-failure",
      "substituted",
    ]);
    expect(cascadeFindingVerdictSchema.options).toEqual([
      "confirmed",
      "isolated",
      "inconclusive",
    ]);
    expect(preferenceOutcomeSchema.options).toEqual([
      "candidate",
      "accepted",
      "no_preference",
      "inconsistent",
    ]);
    expect(lifecycleEventKindSchema.options).toEqual([
      "apply_started",
      "pr_opened",
      "review_requested",
      "comment_posted",
      "reproof_started",
      "pr_closed_rejected",
      "pr_merged",
      "watch_ended",
    ]);
  });

  it("keeps a preference judgment apart from an assessment", () => {
    expect(
      preferenceJudgmentSchema.safeParse({
        ...preferenceJudgment,
        outcome: "tie",
      }).success,
    ).toBe(false);
    expect(
      preferenceJudgmentSchema.safeParse({
        ...preferenceJudgment,
        judgeModel: "",
      }).success,
    ).toBe(false);
    expect(assessmentSchema.safeParse(preferenceJudgment).success).toBe(false);
    expect(preferenceJudgmentSchema.safeParse(assessment).success).toBe(false);
    expect(factSchema.parse(preferenceJudgment)).toEqual(preferenceJudgment);
  });

  it("rejects negative costs", () => {
    expect(
      requestAttemptSchema.safeParse({ ...requestAttempt, costUsd: -0.01 })
        .success,
    ).toBe(false);
    expect(
      spendEventSchema.safeParse({ ...spendEvent, costUsd: -0.01 }).success,
    ).toBe(false);
  });

  it("accepts bounded provider error detail without requiring it on historical attempts", () => {
    expect(requestAttemptSchema.parse(requestAttempt)).toEqual(requestAttempt);
    expect(
      requestAttemptSchema.parse({
        ...requestAttempt,
        streamOutcome: "provider_error",
        errorDetail: {
          status: 400,
          bodyExcerpt: "Invalid messages[0].parts",
        },
      }),
    ).toMatchObject({
      errorDetail: {
        status: 400,
        bodyExcerpt: "Invalid messages[0].parts",
      },
    });
  });

  it("accepts an optional provider response id and finish reason", () => {
    expect(
      requestAttemptSchema.parse({
        ...requestAttempt,
        providerResponseId: "gen-1",
        finishReason: "length",
      }),
    ).toMatchObject({
      providerResponseId: "gen-1",
      finishReason: "length",
    });
    expect(
      requestAttemptSchema.safeParse({
        ...requestAttempt,
        providerResponseId: "",
      }).success,
    ).toBe(false);
  });

  it("accepts an optional attempt latency and rejects a negative one", () => {
    expect(
      requestAttemptSchema.parse({ ...requestAttempt, latencyMs: 1234 })
        .latencyMs,
    ).toBe(1234);
    expect(requestAttemptSchema.safeParse(requestAttempt).success).toBe(true);
    expect(
      requestAttemptSchema.safeParse({ ...requestAttempt, latencyMs: -1 })
        .success,
    ).toBe(false);
  });

  it("accepts an optional served model and substitution on an attempt", () => {
    const substitution = {
      kind: "model",
      evidence: "served acme/large-1 for requested acme/small-1",
    } as const;
    expect(
      requestAttemptSchema.parse({
        ...requestAttempt,
        servedModel: "acme/large-1",
        substitution,
      }),
    ).toMatchObject({ servedModel: "acme/large-1", substitution });
    expect(requestAttemptSchema.safeParse(requestAttempt).success).toBe(true);
    for (const invalid of [
      { servedModel: "" },
      { substitution: { ...substitution, evidence: "" } },
      { substitution: { ...substitution, evidence: "e".repeat(201) } },
      { substitution: { ...substitution, kind: "other" } },
    ]) {
      expect(
        requestAttemptSchema.safeParse({ ...requestAttempt, ...invalid })
          .success,
      ).toBe(false);
    }
  });

  it("keeps an assessment's evaluator identity optional and never empty", () => {
    const evaluatorIdentity = "a".repeat(64);
    expect(
      assessmentSchema.parse({ ...assessment, evaluatorIdentity })
        .evaluatorIdentity,
    ).toBe(evaluatorIdentity);
    expect(assessmentSchema.safeParse(assessment).success).toBe(true);
    expect(
      assessmentSchema.safeParse({ ...assessment, evaluatorIdentity: "" })
        .success,
    ).toBe(false);
  });

  it("accepts an optional candidate id on cascade findings", () => {
    expect(
      cascadeFindingSchema.parse({
        ...cascadeFinding,
        candidateId: "acme/small-1",
      }),
    ).toMatchObject({ candidateId: "acme/small-1" });
    expect(
      cascadeFindingSchema.safeParse({ ...cascadeFinding, candidateId: "" })
        .success,
    ).toBe(false);
  });

  it("rejects provider error excerpts over 500 characters", () => {
    expect(
      requestAttemptSchema.safeParse({
        ...requestAttempt,
        streamOutcome: "provider_error",
        errorDetail: { status: 400, bodyExcerpt: "x".repeat(501) },
      }).success,
    ).toBe(false);
  });

  it("accepts a null provider status for transport errors", () => {
    expect(
      requestAttemptSchema.parse({
        ...requestAttempt,
        streamOutcome: "provider_error",
        errorDetail: { status: null, bodyExcerpt: "fetch failed" },
      }),
    ).toMatchObject({
      errorDetail: { status: null, bodyExcerpt: "fetch failed" },
    });
  });

  it("rejects invalid cascade counts and timestamps", () => {
    expect(
      cascadeFindingSchema.safeParse({ ...cascadeFinding, runSetsUsed: -1 })
        .success,
    ).toBe(false);
    expect(
      cascadeFindingSchema.safeParse({ ...cascadeFinding, runSetsUsed: 1.5 })
        .success,
    ).toBe(false);
    expect(
      cascadeFindingSchema.safeParse({
        ...cascadeFinding,
        createdAt: "not-a-timestamp",
      }).success,
    ).toBe(false);
  });

  it("accepts a positive pull request number after the pull request opens", () => {
    expect(
      lifecycleEventSchema.parse({
        ...lifecycleEvent,
        kind: "pr_opened",
        prNumber: 42,
      }),
    ).toEqual({ ...lifecycleEvent, kind: "pr_opened", prNumber: 42 });
  });

  it("rejects invalid lifecycle identities, pull numbers, evidence, and timestamps", () => {
    const invalidEvents = [
      { ...lifecycleEvent, eventId: "" },
      { ...lifecycleEvent, prNumber: 0 },
      { ...lifecycleEvent, prNumber: -1 },
      { ...lifecycleEvent, prNumber: 1.5 },
      { ...lifecycleEvent, repo: "" },
      { ...lifecycleEvent, familyIds: [""] },
      { ...lifecycleEvent, kind: "opened" },
      {
        ...lifecycleEvent,
        evidence: { ...lifecycleEvent.evidence, revision: "" },
      },
      {
        ...lifecycleEvent,
        evidence: { ...lifecycleEvent.evidence, corpusVersionId: "" },
      },
      {
        ...lifecycleEvent,
        evidence: { ...lifecycleEvent.evidence, gatePolicyVersion: "" },
      },
      { ...lifecycleEvent, runSpecDigest: "" },
      { ...lifecycleEvent, createdAt: "not-a-timestamp" },
    ];

    for (const event of invalidEvents) {
      expect(lifecycleEventSchema.safeParse(event).success).toBe(false);
    }
  });

  it("rejects extra lifecycle evidence fields", () => {
    expect(
      lifecycleEventSchema.safeParse({
        ...lifecycleEvent,
        evidence: { ...lifecycleEvent.evidence, unexpected: true },
      }).success,
    ).toBe(false);
  });
});

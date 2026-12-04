import { z } from "zod";

const requiredStringSchema = z.string().min(1);

export const jsonValueSchema = z.json();
export type JsonValue = z.infer<typeof jsonValueSchema>;

export const terminalOutcomeSchema = z.enum(["success", "failure", "abstain"]);

export const streamOutcomeSchema = z.enum([
  "completed",
  "provider_error",
  "client_cancelled",
  "truncated",
]);

export const attributionSchema = z.enum([
  "ok",
  "ambiguous",
  "lost",
  "silent-failure",
  "substituted",
]);

export const substitutionSchema = z
  .strictObject({
    kind: z.enum(["model", "cache", "request"]),
    evidence: z.string().min(1).max(200),
  })
  .readonly();
export type Substitution = z.infer<typeof substitutionSchema>;

export const executionSchema = z
  .strictObject({
    executionId: requiredStringSchema,
    evidenceQuestionId: requiredStringSchema,
    caseId: requiredStringSchema,
    stepId: requiredStringSchema,
    candidateId: requiredStringSchema,
    trajectoryId: requiredStringSchema,
    corpusSplit: requiredStringSchema,
    selectionStage: requiredStringSchema,
    terminalOutcome: terminalOutcomeSchema,
    finalOutput: jsonValueSchema,
    attribution: attributionSchema,
  })
  .readonly();
export type Execution = z.infer<typeof executionSchema>;

export const requestAttemptSchema = z
  .strictObject({
    attemptId: requiredStringSchema,
    logicalCallId: requiredStringSchema,
    executionId: requiredStringSchema,
    streamOutcome: streamOutcomeSchema,
    usage: jsonValueSchema,
    costUsd: z.number().nonnegative(),
    costIsEstimate: z.boolean(),
    errorDetail: z
      .strictObject({
        status: z.number().int().min(100).max(599).nullable(),
        bodyExcerpt: z.string().max(500),
      })
      .readonly()
      .optional(),
    providerResponseId: requiredStringSchema.optional(),
    finishReason: requiredStringSchema.optional(),
    latencyMs: z.number().nonnegative().optional(),
    servedModel: requiredStringSchema.optional(),
    substitution: substitutionSchema.optional(),
  })
  .readonly();
export type RequestAttempt = z.infer<typeof requestAttemptSchema>;

export const assessmentSchema = z
  .strictObject({
    assessmentId: requiredStringSchema,
    executionId: requiredStringSchema,
    evaluatorId: requiredStringSchema,
    metricName: requiredStringSchema,
    score: z.number(),
    passed: z.boolean(),
    rubricVersion: requiredStringSchema,
    evaluatorIdentity: requiredStringSchema.optional(),
    artifactRef: jsonValueSchema,
  })
  .readonly();
export type Assessment = z.infer<typeof assessmentSchema>;

// A judge's opinion on which of two answers serves the request better. It is
// deliberately not an Assessment, so nothing that reads assessments (gates,
// resume, judge disagreement, export) can ever see it.
export const preferenceOutcomeSchema = z.enum([
  "candidate",
  "accepted",
  "no_preference",
  "inconsistent",
]);

export const preferenceJudgmentSchema = z
  .strictObject({
    preferenceId: requiredStringSchema,
    executionId: requiredStringSchema,
    judgeModel: requiredStringSchema,
    judgeProvider: requiredStringSchema,
    rubricVersion: requiredStringSchema,
    outcome: preferenceOutcomeSchema,
    artifactRef: jsonValueSchema,
  })
  .readonly();
export type PreferenceJudgment = z.infer<typeof preferenceJudgmentSchema>;

export const spendEventSchema = z
  .strictObject({
    actor: requiredStringSchema,
    phase: requiredStringSchema,
    costUsd: z.number().nonnegative(),
    provider: requiredStringSchema,
    reconcilableTo: jsonValueSchema,
  })
  .readonly();
export type SpendEvent = z.infer<typeof spendEventSchema>;

export const cascadeFindingVerdictSchema = z.enum([
  "confirmed",
  "isolated",
  "inconclusive",
]);

export const cascadeFindingSchema = z
  .strictObject({
    cascadeId: requiredStringSchema,
    familyId: requiredStringSchema,
    evidenceQuestionId: requiredStringSchema,
    swapSetKey: requiredStringSchema,
    verdict: cascadeFindingVerdictSchema,
    culprits: z.array(z.array(requiredStringSchema)),
    cascadeSeedStepId: requiredStringSchema.nullable(),
    uncertainStepIds: z.array(requiredStringSchema),
    runSetsUsed: z.number().int().nonnegative(),
    candidateId: requiredStringSchema.optional(),
    createdAt: z.string().datetime(),
  })
  .readonly();
export type CascadeFinding = z.infer<typeof cascadeFindingSchema>;

export const lifecycleEventKindSchema = z.enum([
  "apply_started",
  "pr_opened",
  "review_requested",
  "comment_posted",
  "reproof_started",
  "pr_closed_rejected",
  "pr_merged",
  "watch_ended",
]);

export const lifecycleEventSchema = z
  .strictObject({
    eventId: requiredStringSchema,
    prNumber: z.number().int().positive().nullable(),
    repo: requiredStringSchema,
    familyIds: z.array(requiredStringSchema),
    kind: lifecycleEventKindSchema,
    evidence: z
      .strictObject({
        revision: requiredStringSchema,
        corpusVersionId: requiredStringSchema,
        gatePolicyVersion: requiredStringSchema,
      })
      .readonly(),
    runSpecDigest: requiredStringSchema,
    createdAt: z.string().datetime(),
    detail: jsonValueSchema,
  })
  .readonly();
export type LifecycleEvent = z.infer<typeof lifecycleEventSchema>;

export const factSchema = z.union([
  executionSchema,
  requestAttemptSchema,
  assessmentSchema,
  preferenceJudgmentSchema,
  spendEventSchema,
  cascadeFindingSchema,
  lifecycleEventSchema,
]);
export type Fact = z.infer<typeof factSchema>;

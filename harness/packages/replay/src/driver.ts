import { randomUUID } from "node:crypto";

import {
  assessmentSchema,
  executionSchema,
  factKey,
  factSchema,
  mintAssessmentId,
  mintAttemptId,
  mintExecutionId,
  readLedger,
  requestAttemptSchema,
  spendEventSchema,
  type Fact,
  type Execution,
  type JsonValue,
  type Store,
} from "@rightmodeler/core";
import {
  judgeExecution,
  judgePreference,
  PREFERENCE_RUBRIC_VERSION,
  type CorpusSplit,
  type JudgeChat,
  type JudgeChatResult,
} from "@rightmodeler/kernel";

import {
  BudgetRefusalError,
  reserveWhenFree,
  type Budget,
  type BudgetReservation,
} from "./budget.js";
import {
  BlockedError,
  estimateInputTokens,
  isUsageLimit,
  type ChatMessage,
  type ModelCatalogEntry,
  type ModelPricing,
  ProviderConfigurationError,
  ProviderRequestError,
  ProviderResponseError,
  type ProviderAttempt,
  type ProviderClient,
} from "./provider.js";
import type { SubstitutedResponse } from "./provenance.js";
import type { ReplayStep, StepShortlist } from "./shortlist.js";

const BUDGET_HEARTBEAT_INTERVAL_MS = 30_000;
const JUDGE_CONCURRENCY = 8;
const PREFERENCE_RAW_RESPONSE_CAP = 4_000;

export interface RecordedCase {
  caseId: string;
  stepId: string;
  trajectoryId: string;
  corpusSplit: CorpusSplit;
  task: string;
  system?: string;
  messages: readonly JsonValue[];
  temperature?: number;
  contextTokens: number;
  maxOutputTokens: number;
  tools?: JsonValue;
  toolChoice?: JsonValue;
  responseFormat?: JsonValue;
  headers?: Readonly<Record<string, string>>;
  referenceOutput: JsonValue;
}

export interface ReplayModeAInput {
  steps: readonly ReplayStep[];
  cases: readonly RecordedCase[];
  candidates: readonly StepShortlist[];
  provider: ProviderClient;
  judge?: {
    chat: JudgeChat;
    rankedModels: readonly {
      judgeModel: string;
      supportsStructuredOutput: boolean;
      pricing: ModelPricing;
      maxOutputTokens: number;
    }[];
    warning?: (code: string, message: string) => void;
    providerId?: string;
  };
  store: Store;
  budget: Budget;
  concurrency: number;
}

interface BlockedCellBase {
  stepId: string;
  caseId: string;
  candidateId: string;
  message: string;
}

export type BlockedCell =
  | (BlockedCellBase & { kind: "budget" })
  | (BlockedCellBase & { kind: "rate-limit"; observedCeiling: number });

export interface ReplayModeAResult {
  completed: number;
  skipped: number;
  blocked: BlockedCell[];
  substituted: SubstitutedResponse[];
}

interface ReplayCell {
  step: ReplayStep;
  recordedCase: RecordedCase;
  candidate: ModelCatalogEntry;
}

interface JudgeCell {
  readonly cell: ReplayCell;
  readonly executionId: string;
  readonly candidateOutput: string;
  readonly recordAttempt: (
    attempt: ProviderAttempt,
    logicalCallId?: ReturnType<typeof randomUUID>,
    providerId?: string,
  ) => Promise<void>;
}

export function replayCorrelationKey(
  evidenceQuestionId: string,
  caseId: string,
  candidateId: string,
): string {
  return JSON.stringify([evidenceQuestionId, caseId, candidateId]);
}

export async function writeReplayFact(
  store: Store,
  projectId: string,
  factId: string,
  value: unknown,
): Promise<Fact> {
  const fact = factSchema.parse(value);
  await store.putImmutable(
    factKey(projectId, factId),
    Buffer.from(JSON.stringify(fact), "utf8"),
  );
  return fact;
}

async function replayFactState(
  store: Store,
  projectId: string,
  runId?: string,
): Promise<{
  readonly completed: Set<string>;
  readonly unusableJudges: Set<string>;
  readonly unassessed: Map<
    string,
    { executionId: string; candidateOutput: string }
  >;
}> {
  const ledger = await readLedger(store, projectId);
  const completed = new Set<string>();
  const unusableJudges = new Set<string>();
  const executions: readonly Execution[] = ledger.executions;
  const assessed = new Set(
    ledger.assessments.map(({ executionId }) => executionId),
  );
  for (const execution of executions) {
    completed.add(
      replayCorrelationKey(
        execution.evidenceQuestionId,
        execution.caseId,
        execution.candidateId,
      ),
    );
  }
  for (const spend of ledger.spendEvents) {
    if (
      spend.actor === "judge" &&
      typeof spend.reconcilableTo === "object" &&
      spend.reconcilableTo !== null &&
      !Array.isArray(spend.reconcilableTo) &&
      spend.reconcilableTo.judgeStatus === "unusable" &&
      typeof spend.reconcilableTo.judgeModel === "string" &&
      (spend.reconcilableTo.note !== "rate_limited" ||
        spend.reconcilableTo.runId === runId)
    ) {
      unusableJudges.add(
        JSON.stringify([spend.provider, spend.reconcilableTo.judgeModel]),
      );
    }
  }
  const unassessed = new Map<
    string,
    { executionId: string; candidateOutput: string }
  >();
  for (const execution of executions) {
    if (
      execution.attribution === "ok" &&
      execution.terminalOutcome === "success" &&
      typeof execution.finalOutput === "string" &&
      !assessed.has(execution.executionId)
    ) {
      unassessed.set(
        replayCorrelationKey(
          execution.evidenceQuestionId,
          execution.caseId,
          execution.candidateId,
        ),
        {
          executionId: execution.executionId,
          candidateOutput: execution.finalOutput,
        },
      );
    }
  }
  return { completed, unusableJudges, unassessed };
}

export async function terminalReplayCells(
  store: Store,
  projectId: string,
): Promise<Set<string>> {
  return (await replayFactState(store, projectId)).completed;
}

function cellsFor(input: ReplayModeAInput): ReplayCell[] {
  const casesByStep = new Map<string, RecordedCase[]>();
  for (const recordedCase of input.cases) {
    const cases = casesByStep.get(recordedCase.stepId) ?? [];
    cases.push(recordedCase);
    casesByStep.set(recordedCase.stepId, cases);
  }
  const candidatesByStep = new Map(
    input.candidates.map((assignment) => [
      assignment.stepId,
      assignment.candidates,
    ]),
  );
  const cells: ReplayCell[] = [];
  for (const step of input.steps) {
    for (const candidate of candidatesByStep.get(step.stepId) ?? []) {
      for (const recordedCase of casesByStep.get(step.stepId) ?? []) {
        if (recordedCase.corpusSplit !== step.corpusSplit) continue;
        cells.push({ step, recordedCase, candidate });
      }
    }
  }
  return cells;
}

export function toWireMessages(
  messages: readonly JsonValue[],
  system?: string,
): ChatMessage[] {
  const wire = messages.map((message, index): ChatMessage => {
    if (
      typeof message !== "object" ||
      message === null ||
      Array.isArray(message)
    ) {
      throw new Error(`Recorded message ${index + 1} must be an object`);
    }
    const role = message.role;
    if (
      role !== "system" &&
      role !== "developer" &&
      role !== "user" &&
      role !== "assistant" &&
      role !== "tool"
    ) {
      throw new Error(`Recorded message ${index + 1}.role is unsupported`);
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      throw new Error(
        `Recorded message ${index + 1} carries tool calls, which replay does not send yet`,
      );
    }
    const content = (() => {
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.parts)) {
        throw new Error(
          `Recorded message ${index + 1} must have string content or text parts`,
        );
      }
      return message.parts
        .map((part, partIndex) => {
          if (
            typeof part !== "object" ||
            part === null ||
            Array.isArray(part) ||
            part.type !== "text" ||
            typeof part.content !== "string"
          ) {
            throw new Error(
              `Recorded message ${index + 1}.parts[${partIndex}] must be a text part`,
            );
          }
          return part.content;
        })
        .join("\n");
    })();
    if (role !== "tool") return { role, content };
    if (typeof message.tool_call_id !== "string") {
      throw new Error(
        `Recorded message ${index + 1}.tool_call_id must be a string`,
      );
    }
    return { role, content, tool_call_id: message.tool_call_id };
  });
  return system === undefined
    ? wire
    : [{ role: "system", content: system }, ...wire];
}

// The judge compares the candidate's text with the recorded answer's text. A
// recorded output that is one assistant message of text (alone, as a
// response's only choice, or as a one-item list) is shown as that text.
export function recordedAnswerText(output: JsonValue): string {
  if (typeof output === "string") return output;
  const objectOf = (value: JsonValue | undefined) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? value
      : undefined;
  const choices = objectOf(output)?.choices;
  const answer = Array.isArray(choices)
    ? choices.length === 1
      ? objectOf(choices[0])?.message
      : undefined
    : output;
  const message = objectOf(
    Array.isArray(answer) && answer.length === 1 ? answer[0] : answer,
  );
  if (
    message?.role === "assistant" &&
    !Object.entries(message).some(
      ([key, value]) =>
        (key === "function_call" && value !== null) ||
        key.startsWith("tool_calls."),
    )
  ) {
    try {
      return toWireMessages([message])[0]!.content;
    } catch {
      // Tool calls or parts other than text: the recorded JSON below.
    }
  }
  return JSON.stringify(output);
}

export async function replayModeA(
  input: ReplayModeAInput,
): Promise<ReplayModeAResult> {
  if (!Number.isSafeInteger(input.concurrency) || input.concurrency < 1) {
    throw new Error("concurrency must be a positive integer");
  }
  if (input.store !== input.budget.store) {
    throw new Error("Replay store must match the budget store");
  }
  const replayState = await replayFactState(
    input.store,
    input.budget.projectId,
    input.budget.runId,
  );
  const existing = replayState.completed;
  const cells = cellsFor(input);
  const result: ReplayModeAResult = {
    completed: 0,
    skipped: 0,
    blocked: [],
    substituted: [],
  };
  const activeRefunds = new Set<Promise<void>>();
  let nextCell = 0;
  let failure: unknown;
  const judges = input.judge?.rankedModels.slice(0, 4) ?? [];
  if (input.judge !== undefined && judges.length === 0) {
    throw new Error("At least one ranked judge model is required");
  }
  const judgeProviderId = input.judge?.providerId ?? input.provider.providerId;
  const unusableJudges = replayState.unusableJudges;
  const firstUsableJudge = judges.findIndex(
    ({ judgeModel }) =>
      !unusableJudges.has(JSON.stringify([judgeProviderId, judgeModel])),
  );
  let activeJudgeIndex =
    firstUsableJudge === -1 ? judges.length : firstUsableJudge;
  let consecutiveJudgeFailures = 0;
  let judgeStreakRateLimited = false;
  let judgeFailurePending: JudgeCell[] = [];
  const judgeQueue: JudgeCell[] = [];
  const judgeJobs = new Set<Promise<void>>();
  let judgeSwitchTrigger: {
    readonly job: JudgeCell;
    readonly substitution?: string;
    readonly rateLimited?: boolean;
  } | null = null;
  let judgeRetirement = new AbortController();

  async function completeWithAssessment(
    job: JudgeCell,
    judged: Awaited<ReturnType<typeof judgeExecution>>,
  ): Promise<void> {
    const assessmentId = mintAssessmentId();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      assessmentId,
      assessmentSchema.parse({
        assessmentId,
        executionId: job.executionId,
        evaluatorId: judged.evaluatorId,
        metricName: judged.metricName,
        score: judged.score,
        passed: judged.passed,
        rubricVersion: judged.rubricVersion,
        artifactRef: {
          evidence: judged.artifactRef,
          verdict: judged.verdict,
          justification: judged.justification,
          judgeModel: judged.judgeModel,
          judgeProvider: judgeProviderId,
          orderConsistent: judged.orderConsistent,
        },
      }),
    );
  }

  async function recordJudgeFailure(
    job: JudgeCell,
    judgeModel: string,
    judgeFailureKind: "response_malformed" | "provider_error",
    error: unknown,
  ): Promise<void> {
    const failureId = randomUUID();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      failureId,
      spendEventSchema.parse({
        actor: "judge",
        phase: job.cell.step.selectionStage ?? job.cell.step.corpusSplit,
        costUsd: 0,
        provider: judgeProviderId,
        reconcilableTo: {
          executionId: job.executionId,
          judgeModel,
          judgeFailureKind,
          errorDetail: {
            message: (error instanceof Error
              ? error.message
              : String(error)
            ).slice(0, 300),
            judgeModel,
          },
        },
      }),
    );
  }

  async function attemptJudge(
    job: JudgeCell,
    judge: (typeof judges)[number],
  ): Promise<
    | {
        readonly status: "success";
        readonly assessment: Awaited<ReturnType<typeof judgeExecution>>;
      }
    | { readonly status: "failure"; readonly rateLimited: boolean }
    | { readonly status: "blocked"; readonly message: string }
  > {
    const retirement = judgeRetirement.signal;
    let judgeInvocation = 0;
    let judgeFailureKind: "response_malformed" | "provider_error" =
      "response_malformed";
    let judgePersistenceFailure: unknown;
    try {
      const assessment = await judgeExecution({
        chat: async (request) => {
          let judgeResponse: JudgeChatResult | undefined;
          judgeInvocation += 1;
          const judgeLogicalCallId = randomUUID();
          const reservation = await reserveWhenFree(
            input.budget,
            {
              contextTokens: estimateInputTokens(request.messages),
              maxOutputTokens: judge.maxOutputTokens,
              pricing: judge.pricing,
              signal: retirement,
            },
            activeRefunds,
          );
          if (retirement.aborted) {
            await reservation.refund(0);
            throw retirement.reason;
          }
          let resolveRefund = (): void => undefined;
          const refundComplete = new Promise<void>((resolve) => {
            resolveRefund = resolve;
          });
          activeRefunds.add(refundComplete);
          try {
            judgeResponse = await input.judge!.chat(request);
            if (judgeResponse.substitution !== undefined) {
              const { kind, evidence } = judgeResponse.substitution;
              if (kind === "model") {
                judgeSwitchTrigger ??= { job, substitution: evidence };
                judgeRetirement.abort();
              }
              throw new ProviderResponseError(
                `Judge response was substituted (${kind}): ${evidence}`,
                { status: 200, bodyExcerpt: evidence },
              );
            }
            return judgeResponse;
          } catch (error) {
            if (error instanceof ProviderConfigurationError) throw error;
            judgeFailureKind = "provider_error";
            if (error instanceof ProviderResponseError) {
              try {
                await job.recordAttempt(
                  {
                    outcome: "provider_error",
                    content: "",
                    usage: { inputTokens: 0, outputTokens: 0 },
                    costUsd: 0,
                    costIsEstimate: true,
                    errorDetail: {
                      status: error.status,
                      bodyExcerpt: error.bodyExcerpt,
                    },
                  },
                  judgeLogicalCallId,
                  judgeProviderId,
                );
              } catch (persistenceError) {
                judgePersistenceFailure = persistenceError;
                throw persistenceError;
              }
            }
            throw error;
          } finally {
            const spendId = randomUUID();
            try {
              await writeReplayFact(
                input.store,
                input.budget.projectId,
                spendId,
                spendEventSchema.parse({
                  actor: "judge",
                  phase:
                    job.cell.step.selectionStage ?? job.cell.step.corpusSplit,
                  costUsd: judgeResponse?.costUsd ?? 0,
                  provider: judgeProviderId,
                  reconcilableTo: {
                    executionId: job.executionId,
                    judgeModel: judge.judgeModel,
                    invocation: judgeInvocation,
                    costUnavailable: judgeResponse === undefined,
                    costIsEstimate: judgeResponse?.costIsEstimate ?? true,
                    usage: judgeResponse?.usage ?? null,
                  },
                }),
              );
              await reservation.refund(judgeResponse?.costUsd ?? 0);
            } catch (persistenceError) {
              judgePersistenceFailure = persistenceError;
              throw persistenceError;
            } finally {
              activeRefunds.delete(refundComplete);
              resolveRefund();
            }
          }
        },
        judgeModel: judge.judgeModel,
        supportsStructuredOutput: judge.supportsStructuredOutput,
        task: job.cell.recordedCase.task,
        reference: recordedAnswerText(job.cell.recordedCase.referenceOutput),
        candidate: job.candidateOutput,
      });
      return { status: "success", assessment };
    } catch (error) {
      if (
        error instanceof ProviderConfigurationError ||
        isUsageLimit(error) ||
        judgePersistenceFailure !== undefined
      ) {
        throw error;
      }
      if (error instanceof BudgetRefusalError) {
        return { status: "blocked", message: error.message };
      }
      if (retirement.aborted && error === retirement.reason) {
        return { status: "failure", rateLimited: false };
      }
      await recordJudgeFailure(job, judge.judgeModel, judgeFailureKind, error);
      return {
        status: "failure",
        rateLimited:
          error instanceof BlockedError && error.kind === "rate-limit",
      };
    }
  }

  async function recordUnusableJudge(
    judge: (typeof judges)[number],
    nextJudge: (typeof judges)[number] | undefined,
    trigger: JudgeCell,
    consecutiveAssessments: number,
    substitution: string | undefined,
    rateLimited: boolean,
  ): Promise<void> {
    const cause =
      substitution === undefined
        ? " after three consecutive terminal failures"
        : `: it answered as another model (${substitution})`;
    input.judge!.warning?.(
      "judge_unusable",
      nextJudge === undefined
        ? `Judge ${judge.judgeModel} is unusable${cause}; no eligible fallback judge remains.`
        : `Judge ${judge.judgeModel} is unusable${cause}; switching to ${nextJudge.judgeModel}.`,
    );
    const noteId = randomUUID();
    await writeReplayFact(
      input.store,
      input.budget.projectId,
      noteId,
      spendEventSchema.parse({
        actor: "judge",
        phase:
          trigger.cell.step.selectionStage ?? trigger.cell.step.corpusSplit,
        costUsd: 0,
        provider: judgeProviderId,
        reconcilableTo: {
          judgeModel: judge.judgeModel,
          judgeStatus: "unusable",
          ...(substitution === undefined
            ? rateLimited
              ? {
                  note: "rate_limited",
                  runId: input.budget.runId,
                  consecutiveAssessments,
                }
              : {
                  note: "three_consecutive_terminal_failures",
                  consecutiveAssessments,
                }
            : { note: "model_substituted", substitution }),
        },
      }),
    );
  }

  async function processJudgeCell(job: JudgeCell): Promise<void> {
    const judge = judges[activeJudgeIndex];
    if (judge === undefined) return;
    const outcome = await attemptJudge(job, judge);
    if (outcome.status === "success") {
      if (judgeSwitchTrigger === null) {
        judgeFailurePending = [];
        consecutiveJudgeFailures = 0;
        judgeStreakRateLimited = false;
      }
      await completeWithAssessment(job, outcome.assessment);
      return;
    }
    if (outcome.status === "blocked") {
      result.blocked.push({
        stepId: job.cell.step.stepId,
        caseId: job.cell.recordedCase.caseId,
        candidateId: job.cell.candidate.id,
        kind: "budget",
        message: outcome.message,
      });
      return;
    }
    judgeFailurePending.push(job);
    if (judgeSwitchTrigger !== null) return;
    consecutiveJudgeFailures += 1;
    if (outcome.rateLimited) judgeStreakRateLimited = true;
    if (consecutiveJudgeFailures >= 3)
      judgeSwitchTrigger = { job, rateLimited: judgeStreakRateLimited };
  }

  function startJudgeJob(work: () => Promise<void>): void {
    const job: Promise<void> = work()
      .catch((error: unknown) => {
        failure ??= error;
      })
      .then(() => {
        judgeJobs.delete(job);
        pumpJudges();
      });
    judgeJobs.add(job);
  }

  function pumpJudges(): void {
    if (failure !== undefined) return;
    if (judgeSwitchTrigger !== null) {
      if (judgeJobs.size > 0) return;
      const {
        job: trigger,
        substitution,
        rateLimited = false,
      } = judgeSwitchTrigger;
      const judge = judges[activeJudgeIndex]!;
      const nextJudge = judges[activeJudgeIndex + 1];
      const consecutiveAssessments = consecutiveJudgeFailures;
      judgeSwitchTrigger = null;
      activeJudgeIndex += 1;
      judgeRetirement = new AbortController();
      judgeQueue.unshift(...judgeFailurePending);
      judgeFailurePending = [];
      consecutiveJudgeFailures = 0;
      judgeStreakRateLimited = false;
      startJudgeJob(() =>
        recordUnusableJudge(
          judge,
          nextJudge,
          trigger,
          consecutiveAssessments,
          substitution,
          rateLimited,
        ),
      );
      return;
    }
    while (judgeJobs.size < JUDGE_CONCURRENCY) {
      const job = judgeQueue.shift();
      if (job === undefined) return;
      startJudgeJob(() => processJudgeCell(job));
    }
  }

  function attemptRecorder(cell: ReplayCell, executionId: string) {
    const logicalCallId = randomUUID();
    let actualCostUsd = 0;
    async function recordAttempt(
      attempt: ProviderAttempt,
      attemptLogicalCallId = logicalCallId,
      providerId = input.provider.providerId,
    ): Promise<void> {
      actualCostUsd += attempt.costUsd;
      const attemptId = mintAttemptId();
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        attemptId,
        requestAttemptSchema.parse({
          attemptId,
          logicalCallId: attemptLogicalCallId,
          executionId,
          streamOutcome: attempt.outcome,
          usage: attempt.usage,
          costUsd: attempt.costUsd,
          costIsEstimate: attempt.costIsEstimate,
          ...(attempt.errorDetail === undefined
            ? {}
            : { errorDetail: attempt.errorDetail }),
          ...(attempt.providerResponseId === undefined
            ? {}
            : { providerResponseId: attempt.providerResponseId }),
          ...(attempt.finishReason === undefined
            ? {}
            : { finishReason: attempt.finishReason }),
          ...(attempt.latencyMs === undefined
            ? {}
            : { latencyMs: attempt.latencyMs }),
          ...(attempt.servedModel === undefined
            ? {}
            : { servedModel: attempt.servedModel }),
          ...(attempt.substitution === undefined
            ? {}
            : { substitution: attempt.substitution }),
        }),
      );
      const spendId = randomUUID();
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        spendId,
        spendEventSchema.parse({
          actor: "replay-driver",
          phase: cell.step.selectionStage ?? cell.step.corpusSplit,
          costUsd: attempt.costUsd,
          provider: providerId,
          reconcilableTo: {
            attemptId,
            logicalCallId: attemptLogicalCallId,
            executionId,
            candidateId: cell.candidate.id,
            costIsEstimate: attempt.costIsEstimate,
          },
        }),
      );
    }
    return { recordAttempt, actualCost: () => actualCostUsd };
  }

  async function runCell(cell: ReplayCell): Promise<void> {
    const key = replayCorrelationKey(
      cell.step.evidenceQuestionId,
      cell.recordedCase.caseId,
      cell.candidate.id,
    );
    if (existing.has(key)) {
      result.skipped += 1;
      const pending = replayState.unassessed.get(key);
      if (pending !== undefined && input.judge !== undefined) {
        judgeQueue.push({
          cell,
          executionId: pending.executionId,
          candidateOutput: pending.candidateOutput,
          recordAttempt: attemptRecorder(cell, pending.executionId)
            .recordAttempt,
        });
        pumpJudges();
      }
      return;
    }

    if (cell.candidate.pricing === null) {
      throw new ProviderConfigurationError(
        `Candidate has no pricing: ${cell.candidate.id}`,
      );
    }
    let reservation: BudgetReservation;
    try {
      reservation = await reserveWhenFree(
        input.budget,
        {
          contextTokens: cell.recordedCase.contextTokens,
          maxOutputTokens: cell.recordedCase.maxOutputTokens,
          pricing: cell.candidate.pricing,
        },
        activeRefunds,
      );
    } catch (error) {
      if (error instanceof BudgetRefusalError) {
        result.blocked.push({
          stepId: cell.step.stepId,
          caseId: cell.recordedCase.caseId,
          candidateId: cell.candidate.id,
          kind: "budget",
          message: error.message,
        });
        return;
      }
      throw error;
    }

    let resolveRefund = (): void => undefined;
    const refundComplete = new Promise<void>((resolve) => {
      resolveRefund = resolve;
    });
    activeRefunds.add(refundComplete);
    let heartbeatFailure: unknown;
    let heartbeatWork: Promise<void> = Promise.resolve();
    const heartbeatTimer = setInterval(() => {
      heartbeatWork = heartbeatWork
        .then(() => reservation.heartbeat())
        .catch((error: unknown) => {
          heartbeatFailure ??= error;
        });
    }, BUDGET_HEARTBEAT_INTERVAL_MS);

    const executionId = mintExecutionId();
    const recorder = attemptRecorder(cell, executionId);
    try {
      let response;
      try {
        response = await input.provider.chat({
          model: cell.candidate.id,
          messages: toWireMessages(
            cell.recordedCase.messages,
            cell.recordedCase.system,
          ),
          temperature: cell.recordedCase.temperature,
          maxOutputTokens: cell.recordedCase.maxOutputTokens,
          estimatedInputTokens: cell.recordedCase.contextTokens,
          tools: cell.recordedCase.tools,
          toolChoice: cell.recordedCase.toolChoice,
          responseFormat: cell.recordedCase.responseFormat,
          headers: cell.recordedCase.headers,
          onAttempt: recorder.recordAttempt,
        });
      } catch (error) {
        if (error instanceof ProviderConfigurationError) throw error;
        if (error instanceof BlockedError) {
          if (error.kind !== "rate-limit" || error.observedCeiling === null) {
            throw error;
          }
          result.blocked.push({
            stepId: cell.step.stepId,
            caseId: cell.recordedCase.caseId,
            candidateId: cell.candidate.id,
            kind: error.kind,
            message: error.message,
            observedCeiling: error.observedCeiling,
          });
          return;
        }
        if (error instanceof ProviderRequestError) {
          await writeReplayFact(
            input.store,
            input.budget.projectId,
            executionId,
            executionSchema.parse({
              executionId,
              evidenceQuestionId: cell.step.evidenceQuestionId,
              caseId: cell.recordedCase.caseId,
              stepId: cell.step.stepId,
              candidateId: cell.candidate.id,
              trajectoryId: cell.recordedCase.trajectoryId,
              corpusSplit: cell.recordedCase.corpusSplit,
              selectionStage: cell.step.selectionStage ?? cell.step.corpusSplit,
              terminalOutcome: "failure",
              finalOutput: null,
              attribution: "lost",
            }),
          );
          result.completed += 1;
          return;
        }
        throw error;
      }
      if (heartbeatFailure !== undefined) throw heartbeatFailure;

      const { substitution } = response;
      if (substitution !== undefined) {
        await writeReplayFact(
          input.store,
          input.budget.projectId,
          executionId,
          executionSchema.parse({
            executionId,
            evidenceQuestionId: cell.step.evidenceQuestionId,
            caseId: cell.recordedCase.caseId,
            stepId: cell.step.stepId,
            candidateId: cell.candidate.id,
            trajectoryId: cell.recordedCase.trajectoryId,
            corpusSplit: cell.recordedCase.corpusSplit,
            selectionStage: cell.step.selectionStage ?? cell.step.corpusSplit,
            terminalOutcome: "abstain",
            finalOutput: response.content,
            attribution: "substituted",
          }),
        );
        result.substituted.push({
          candidateId: cell.candidate.id,
          substitution,
        });
        result.completed += 1;
        return;
      }
      const silentFailure =
        response.content.trim().length === 0 &&
        response.usage.outputTokens === 0;
      const execution = executionSchema.parse({
        executionId,
        evidenceQuestionId: cell.step.evidenceQuestionId,
        caseId: cell.recordedCase.caseId,
        stepId: cell.step.stepId,
        candidateId: cell.candidate.id,
        trajectoryId: cell.recordedCase.trajectoryId,
        corpusSplit: cell.recordedCase.corpusSplit,
        selectionStage: cell.step.selectionStage ?? cell.step.corpusSplit,
        terminalOutcome: silentFailure ? "failure" : "success",
        finalOutput: response.content,
        attribution: silentFailure ? "silent-failure" : "ok",
      });
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        executionId,
        execution,
      );
      result.completed += 1;
      if (silentFailure || input.judge === undefined) return;
      judgeQueue.push({
        cell,
        executionId,
        candidateOutput: response.content,
        recordAttempt: recorder.recordAttempt,
      });
      pumpJudges();
    } finally {
      try {
        clearInterval(heartbeatTimer);
        await heartbeatWork;
        await reservation.refund(recorder.actualCost());
      } finally {
        activeRefunds.delete(refundComplete);
        resolveRefund();
      }
    }
  }

  async function worker(): Promise<void> {
    while (failure === undefined) {
      const index = nextCell;
      nextCell += 1;
      const cell = cells[index];
      if (cell === undefined) return;
      try {
        await runCell(cell);
      } catch (error) {
        failure ??= error;
        return;
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(input.concurrency, Math.max(1, cells.length)) },
      () => worker(),
    ),
  );
  while (judgeJobs.size > 0) await Promise.all(judgeJobs);
  if (failure !== undefined) throw failure;
  return result;
}

export interface ReplayPreferencesInput {
  steps: readonly ReplayStep[];
  cases: readonly RecordedCase[];
  // One entry per family: its call sites and the candidates whose list price
  // is above the recorded model's at any of them.
  pricier: readonly {
    readonly stepIds: readonly string[];
    readonly candidateIds: readonly string[];
  }[];
  judge: Omit<NonNullable<ReplayModeAInput["judge"]>, "warning"> & {
    providerId: string;
  };
  store: Store;
  budget: Budget;
}

export interface ReplayPreferencesResult {
  completed: number;
  failed: number;
}

// The judge's preference between a pricier candidate's answer and the
// accepted one, asked only where the gate judge did not find them equivalent.
// It writes preference facts and judge spend only: nothing here feeds a
// verdict, a gate, judge failover or the blocked cells.
export async function replayPreferences(
  input: ReplayPreferencesInput,
): Promise<ReplayPreferencesResult> {
  if (input.store !== input.budget.store) {
    throw new Error("Replay store must match the budget store");
  }
  const ledger = await readLedger(input.store, input.budget.projectId);
  const { unusableJudges } = await replayFactState(
    input.store,
    input.budget.projectId,
    input.budget.runId,
  );
  const judgeProviderId = input.judge.providerId;
  const judges = input.judge.rankedModels
    .slice(0, 4)
    .filter(
      ({ judgeModel }) =>
        !unusableJudges.has(JSON.stringify([judgeProviderId, judgeModel])),
    );
  const evidenceQuestionByStep = new Map(
    input.steps.map(({ stepId, evidenceQuestionId }) => [
      stepId,
      evidenceQuestionId,
    ]),
  );
  const pricierByStep = new Map<string, Set<string>>();
  for (const { stepIds, candidateIds } of input.pricier) {
    for (const stepId of stepIds) {
      const candidates = pricierByStep.get(stepId) ?? new Set<string>();
      for (const candidateId of candidateIds) candidates.add(candidateId);
      pricierByStep.set(stepId, candidates);
    }
  }
  const casesByKey = new Map(
    input.cases.map((recordedCase) => [
      JSON.stringify([recordedCase.stepId, recordedCase.caseId]),
      recordedCase,
    ]),
  );
  const asked = new Set(
    ledger.preferences
      .filter(
        ({ rubricVersion }) => rubricVersion === PREFERENCE_RUBRIC_VERSION,
      )
      .map(({ executionId }) => executionId),
  );
  const gateByExecution = new Map(
    ledger.assessments
      .filter(
        ({ metricName, evaluatorIdentity }) =>
          metricName === "replacement-quality" &&
          evaluatorIdentity === undefined,
      )
      .map((assessment) => [assessment.executionId, assessment]),
  );
  const targets = ledger.executions
    .flatMap((execution) => {
      const gate = gateByExecution.get(execution.executionId);
      const recordedCase = casesByKey.get(
        JSON.stringify([execution.stepId, execution.caseId]),
      );
      if (
        (execution.selectionStage !== "shortlist" &&
          execution.selectionStage !== "holdout") ||
        evidenceQuestionByStep.get(execution.stepId) !==
          execution.evidenceQuestionId ||
        pricierByStep.get(execution.stepId)?.has(execution.candidateId) !==
          true ||
        execution.terminalOutcome !== "success" ||
        execution.attribution !== "ok" ||
        typeof execution.finalOutput !== "string" ||
        gate?.passed !== false ||
        asked.has(execution.executionId) ||
        recordedCase === undefined
      ) {
        return [];
      }
      const artifact = gate.artifactRef;
      const gateJudge =
        typeof artifact === "object" &&
        artifact !== null &&
        !Array.isArray(artifact)
          ? artifact.judgeModel
          : undefined;
      // The judge that graded the gate when it is still usable, otherwise
      // the first usable judge of the same ranking.
      const judge =
        judges.find(({ judgeModel }) => judgeModel === gateJudge) ?? judges[0];
      if (judge === undefined) return [];
      return [
        {
          execution,
          candidateOutput: execution.finalOutput,
          recordedCase,
          judge,
        },
      ];
    })
    .sort((left, right) =>
      left.execution.executionId < right.execution.executionId ? -1 : 1,
    );

  const result: ReplayPreferencesResult = { completed: 0, failed: 0 };
  const activeRefunds = new Set<Promise<void>>();
  let failure: unknown;

  async function ask(target: (typeof targets)[number]): Promise<void> {
    const { execution, recordedCase, judge } = target;
    const phase = execution.selectionStage;
    const rawResponses: string[] = [];
    let invocation = 0;
    let judgeFailureKind: "response_malformed" | "provider_error" =
      "response_malformed";
    // judgePreference reports only the first rejected order, so an error
    // that must stop the run is kept here in case the other order hid it.
    let fatal: unknown;
    let preference: Awaited<ReturnType<typeof judgePreference>>;
    try {
      preference = await judgePreference({
        chat: async (request) => {
          // Counted before any await: judgePreference sends the
          // accepted-first order first, so the index names the order.
          invocation += 1;
          const callIndex = invocation;
          let judgeResponse: JudgeChatResult | undefined;
          let reservation: BudgetReservation;
          try {
            reservation = await reserveWhenFree(
              input.budget,
              {
                contextTokens: estimateInputTokens(request.messages),
                maxOutputTokens: judge.maxOutputTokens,
                pricing: judge.pricing,
              },
              activeRefunds,
            );
          } catch (error) {
            fatal ??= error;
            throw error;
          }
          let resolveRefund = (): void => undefined;
          const refundComplete = new Promise<void>((resolve) => {
            resolveRefund = resolve;
          });
          activeRefunds.add(refundComplete);
          try {
            judgeResponse = await input.judge.chat(request);
            rawResponses[callIndex - 1] = judgeResponse.content.slice(
              0,
              PREFERENCE_RAW_RESPONSE_CAP,
            );
            if (judgeResponse.substitution !== undefined) {
              const { kind, evidence } = judgeResponse.substitution;
              throw new ProviderResponseError(
                `Judge response was substituted (${kind}): ${evidence}`,
                { status: 200, bodyExcerpt: evidence },
              );
            }
            return judgeResponse;
          } catch (error) {
            if (
              error instanceof ProviderConfigurationError ||
              isUsageLimit(error)
            ) {
              fatal ??= error;
            }
            judgeFailureKind = "provider_error";
            throw error;
          } finally {
            try {
              await writeReplayFact(
                input.store,
                input.budget.projectId,
                randomUUID(),
                spendEventSchema.parse({
                  actor: "judge",
                  phase,
                  costUsd: judgeResponse?.costUsd ?? 0,
                  provider: judgeProviderId,
                  reconcilableTo: {
                    executionId: execution.executionId,
                    judgeModel: judge.judgeModel,
                    invocation: callIndex,
                    purpose: "preference",
                    costUnavailable: judgeResponse === undefined,
                    costIsEstimate: judgeResponse?.costIsEstimate ?? true,
                    usage: judgeResponse?.usage ?? null,
                  },
                }),
              );
              await reservation.refund(judgeResponse?.costUsd ?? 0);
            } catch (persistenceError) {
              fatal ??= persistenceError;
              throw persistenceError;
            } finally {
              activeRefunds.delete(refundComplete);
              resolveRefund();
            }
          }
        },
        judgeModel: judge.judgeModel,
        supportsStructuredOutput: judge.supportsStructuredOutput,
        request: toWireMessages(recordedCase.messages, recordedCase.system)
          .map(({ role, content }) => `${role}: ${content}`)
          .join("\n\n"),
        accepted: recordedAnswerText(recordedCase.referenceOutput),
        candidate: target.candidateOutput,
      });
    } catch (error) {
      if (fatal !== undefined) throw fatal;
      // A failed call writes no fact, so a rerun asks again. It never
      // retires a judge or counts toward judge failover.
      await writeReplayFact(
        input.store,
        input.budget.projectId,
        randomUUID(),
        spendEventSchema.parse({
          actor: "judge",
          phase,
          costUsd: 0,
          provider: judgeProviderId,
          reconcilableTo: {
            executionId: execution.executionId,
            judgeModel: judge.judgeModel,
            purpose: "preference",
            judgeFailureKind,
            errorDetail: {
              message: (error instanceof Error
                ? error.message
                : String(error)
              ).slice(0, 300),
              judgeModel: judge.judgeModel,
            },
          },
        }),
      );
      result.failed += 1;
      return;
    }
    const preferenceId = randomUUID();
    await writeReplayFact(input.store, input.budget.projectId, preferenceId, {
      preferenceId,
      executionId: execution.executionId,
      judgeModel: preference.judgeModel,
      judgeProvider: judgeProviderId,
      rubricVersion: preference.rubricVersion,
      outcome: preference.outcome,
      artifactRef: {
        orders: preference.orders.map((order, index) => ({
          order: order.order,
          labels:
            order.order === "accepted_first"
              ? { "1": "accepted", "2": "candidate" }
              : { "1": "candidate", "2": "accepted" },
          choice: order.choice,
          mapped: order.mapped,
          reason: order.reason,
          rawResponse: rawResponses[index] ?? "",
        })),
      },
    });
    result.completed += 1;
  }

  let nextTarget = 0;
  async function worker(): Promise<void> {
    while (failure === undefined) {
      const target = targets[nextTarget];
      nextTarget += 1;
      if (target === undefined) return;
      try {
        await ask(target);
      } catch (error) {
        failure ??= error;
        return;
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(JUDGE_CONCURRENCY, Math.max(1, targets.length)) },
      () => worker(),
    ),
  );
  // A budget refusal is thrown like any other stop, so the pipeline reports
  // the required cap and exits 3, as it does for gate judging.
  if (failure !== undefined) throw failure;
  return result;
}

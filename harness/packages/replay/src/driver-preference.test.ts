import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FsStore, readLedger, type JsonValue } from "@rightmodeler/core";
import {
  PREFERENCE_RUBRIC_VERSION,
  type JudgeChat,
  type JudgeChatRequest,
} from "@rightmodeler/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeReplayFact } from "./driver.js";
import {
  BlockedError,
  BudgetRefusalError,
  createBudget,
  replayPreferences,
  type Budget,
  type RecordedCase,
  type ReplayPreferencesInput,
  type ReplayStep,
} from "./index.js";

const projectId = "preference-test";
const runId = "run-1";
const pricier = "acme/max-1";
const cheaper = "acme/lite-1";
const freeJudge = {
  pricing: { input: 0, output: 0 },
  maxOutputTokens: 512,
};

function step(stepId: string): ReplayStep {
  return {
    stepId,
    evidenceQuestionId: `question-${stepId}`,
    currentModel: "acme/large-1",
    needsTools: false,
    needsStructuredOutput: false,
    observedContextTokens: 10,
    corpusSplit: "holdout",
  };
}

function recordedCase(stepId: string, caseId: string): RecordedCase {
  return {
    caseId,
    stepId,
    trajectoryId: `trajectory-${caseId}`,
    corpusSplit: "holdout",
    task: "Answer the question.",
    system: "Be brief.",
    messages: [{ role: "user", content: `Question ${caseId}?` }],
    contextTokens: 10,
    maxOutputTokens: 64,
    referenceOutput: `accepted answer ${caseId}`,
  };
}

// Prefers whichever response block holds the candidate's answer, so a
// correct order mapping yields "candidate" in both orders.
function preferCandidate(
  calls: JudgeChatRequest[],
  content = (choice: string) =>
    JSON.stringify({ reason: "One answer fits.", choice }),
): JudgeChat {
  return async (request) => {
    calls.push(request);
    const user = request.messages[1]!.content;
    const choice = user.includes("<<<UNTRUSTED RESPONSE 1>>>\ncandidate")
      ? "1"
      : "2";
    return {
      content: content(choice),
      costUsd: 0,
      costIsEstimate: false,
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  };
}

function objectOf(value: JsonValue | undefined): Record<string, JsonValue> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected an object");
  }
  return value;
}

describe("replayPreferences", () => {
  let directory: string;
  let store: FsStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "rightmodeler-preference-"));
    store = new FsStore(directory);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function seedExecution(
    executionId: string,
    options: {
      stepId?: string;
      caseId?: string;
      candidateId?: string;
      selectionStage?: string;
      evidenceQuestionId?: string;
      terminalOutcome?: "success" | "failure";
      finalOutput?: JsonValue;
      gate?:
        | false
        | {
            passed: boolean;
            judgeModel?: string;
            evaluatorIdentity?: string;
          };
    } = {},
  ): Promise<void> {
    const stepId = options.stepId ?? "step-1";
    const caseId = options.caseId ?? `case-${executionId}`;
    await writeReplayFact(store, projectId, executionId, {
      executionId,
      evidenceQuestionId: options.evidenceQuestionId ?? `question-${stepId}`,
      caseId,
      stepId,
      candidateId: options.candidateId ?? pricier,
      trajectoryId: `trajectory-${caseId}`,
      corpusSplit: "holdout",
      selectionStage: options.selectionStage ?? "holdout",
      terminalOutcome: options.terminalOutcome ?? "success",
      finalOutput:
        options.finalOutput === undefined
          ? `candidate answer ${caseId}`
          : options.finalOutput,
      attribution: options.terminalOutcome === "failure" ? "lost" : "ok",
    });
    const gate = options.gate ?? { passed: false };
    if (gate === false) return;
    await writeReplayFact(store, projectId, `assessment-${executionId}`, {
      assessmentId: `assessment-${executionId}`,
      executionId,
      evaluatorId: "llm-judge",
      metricName: "replacement-quality",
      score: gate.passed ? 1 : 0,
      passed: gate.passed,
      rubricVersion: "swap-v1",
      ...(gate.evaluatorIdentity === undefined
        ? {}
        : { evaluatorIdentity: gate.evaluatorIdentity }),
      artifactRef: { judgeModel: gate.judgeModel ?? "zeta/judge-1" },
    });
  }

  async function seedPreference(
    executionId: string,
    rubricVersion: string,
  ): Promise<void> {
    await writeReplayFact(store, projectId, `preference-${executionId}`, {
      preferenceId: `preference-${executionId}`,
      executionId,
      judgeModel: "zeta/judge-1",
      judgeProvider: "stub-provider",
      rubricVersion,
      outcome: "accepted",
      artifactRef: {},
    });
  }

  function input(
    chat: JudgeChat,
    caseIds: readonly string[],
    overrides: Partial<ReplayPreferencesInput> = {},
  ): ReplayPreferencesInput {
    return {
      steps: [step("step-1"), step("step-2")],
      cases: caseIds.map((caseId) => recordedCase("step-1", caseId)),
      pricier: [{ stepIds: ["step-1", "step-2"], candidateIds: [pricier] }],
      judge: {
        chat,
        rankedModels: [
          {
            judgeModel: "zeta/judge-1",
            supportsStructuredOutput: true,
            ...freeJudge,
          },
          {
            judgeModel: "yotta/judge-2",
            supportsStructuredOutput: false,
            ...freeJudge,
          },
        ],
        providerId: "stub-provider",
      },
      store,
      budget: createBudget({ store, projectId, runId, authorizedTotalUsd: 1 }),
      ...overrides,
    };
  }

  function executionOf(request: JudgeChatRequest): string {
    const user = request.messages[1]!.content;
    return /candidate answer case-([a-z0-9-]+)/.exec(user)![1]!;
  }

  it("asks only about non-equivalent executions of pricier candidates", async () => {
    await seedExecution("target-holdout");
    await seedExecution("target-shortlist", { selectionStage: "shortlist" });
    await seedExecution("old-rubric");
    await seedPreference("old-rubric", "preference-swap-v0");
    await seedExecution("equivalent", { gate: { passed: true } });
    await seedExecution("cheaper", { candidateId: cheaper });
    await seedExecution("external", {
      gate: { passed: false, evaluatorIdentity: "external-grader" },
    });
    await seedExecution("not-text", { finalOutput: { text: "x" } });
    await seedExecution("failed", { terminalOutcome: "failure" });
    await seedExecution("confirm", { selectionStage: "confirm" });
    await seedExecution("asked");
    await seedPreference("asked", PREFERENCE_RUBRIC_VERSION);
    await seedExecution("ungraded", { gate: false });
    await seedExecution("other-question", {
      evidenceQuestionId: "question-stale",
    });
    const calls: JudgeChatRequest[] = [];
    const caseIds = [
      "target-holdout",
      "target-shortlist",
      "old-rubric",
      "equivalent",
      "cheaper",
      "external",
      "not-text",
      "failed",
      "confirm",
      "asked",
      "ungraded",
      "other-question",
    ].map((id) => `case-${id}`);

    const result = await replayPreferences(
      input(preferCandidate(calls), caseIds),
    );

    expect(result).toEqual({ completed: 3, failed: 0 });
    expect([...new Set(calls.map(executionOf))].sort()).toEqual([
      "old-rubric",
      "target-holdout",
      "target-shortlist",
    ]);
    expect(calls).toHaveLength(6);
    const ledger = await readLedger(store, projectId);
    const written = ledger.preferences.filter(
      ({ rubricVersion }) => rubricVersion === PREFERENCE_RUBRIC_VERSION,
    );
    expect(written.map(({ executionId }) => executionId).sort()).toEqual([
      "asked",
      "old-rubric",
      "target-holdout",
      "target-shortlist",
    ]);
    const fact = written.find(
      ({ executionId }) => executionId === "target-holdout",
    )!;
    expect(fact).toMatchObject({
      judgeModel: "zeta/judge-1",
      judgeProvider: "stub-provider",
      outcome: "candidate",
    });
    expect(objectOf(fact.artifactRef).orders).toEqual([
      {
        order: "accepted_first",
        labels: { "1": "accepted", "2": "candidate" },
        choice: "2",
        mapped: "candidate",
        reason: "One answer fits.",
        rawResponse: JSON.stringify({
          reason: "One answer fits.",
          choice: "2",
        }),
      },
      {
        order: "candidate_first",
        labels: { "1": "candidate", "2": "accepted" },
        choice: "1",
        mapped: "candidate",
        reason: "One answer fits.",
        rawResponse: JSON.stringify({
          reason: "One answer fits.",
          choice: "1",
        }),
      },
    ]);
    // The gates read assessments only, and no assessment was added.
    expect(ledger.assessments).toHaveLength(11);
  });

  it("sends the recorded request and both answers", async () => {
    await seedExecution("one");
    const calls: JudgeChatRequest[] = [];
    await replayPreferences(input(preferCandidate(calls), ["case-one"]));
    // The two orders reach the judge in either order, so sort them: the
    // accepted-first prompt sorts first at its RESPONSE 1 block.
    const [first, second] = calls
      .map((request) => request.messages[1]!.content)
      .sort();
    expect(calls).toHaveLength(2);
    for (const content of [first, second]) {
      expect(content).toContain(
        "<<<UNTRUSTED REQUEST>>>\nsystem: Be brief.\n\nuser: Question case-one?\n<<<END UNTRUSTED REQUEST>>>",
      );
    }
    expect(first).toContain(
      "<<<UNTRUSTED RESPONSE 1>>>\naccepted answer case-one\n",
    );
    expect(second).toContain(
      "<<<UNTRUSTED RESPONSE 1>>>\ncandidate answer case-one\n",
    );
  });

  it("caps each stored raw response at 4,000 characters", async () => {
    await seedExecution("long");
    const padded = (choice: string) =>
      `${JSON.stringify({ reason: "Fits.", choice })}${" ".repeat(5_000)}`;
    await replayPreferences(input(preferCandidate([], padded), ["case-long"]));
    const [fact] = (await readLedger(store, projectId)).preferences;
    const orders = objectOf(fact!.artifactRef).orders as JsonValue[];
    for (const order of orders) {
      expect(objectOf(order).rawResponse).toHaveLength(4_000);
    }
  });

  it("uses the gate judge while it is usable, otherwise the next one in the ranking", async () => {
    await seedExecution("by-gate-judge", {
      gate: { passed: false, judgeModel: "yotta/judge-2" },
    });
    await seedExecution("unknown-gate-judge", {
      gate: { passed: false, judgeModel: "retired/judge-9" },
    });
    const calls: JudgeChatRequest[] = [];
    await replayPreferences(
      input(preferCandidate(calls), [
        "case-by-gate-judge",
        "case-unknown-gate-judge",
      ]),
    );
    const modelsByExecution = new Map<string, Set<string>>();
    for (const request of calls) {
      const models = modelsByExecution.get(executionOf(request)) ?? new Set();
      models.add(request.model);
      modelsByExecution.set(executionOf(request), models);
    }
    expect(modelsByExecution).toEqual(
      new Map([
        ["by-gate-judge", new Set(["yotta/judge-2"])],
        ["unknown-gate-judge", new Set(["zeta/judge-1"])],
      ]),
    );

    await writeReplayFact(store, projectId, "unusable-yotta", {
      actor: "judge",
      phase: "holdout",
      costUsd: 0,
      provider: "stub-provider",
      reconcilableTo: {
        judgeModel: "yotta/judge-2",
        judgeStatus: "unusable",
        note: "three_consecutive_terminal_failures",
      },
    });
    await seedExecution("gate-judge-unusable", {
      gate: { passed: false, judgeModel: "yotta/judge-2" },
    });
    const later: JudgeChatRequest[] = [];
    await replayPreferences(
      input(preferCandidate(later), ["case-gate-judge-unusable"]),
    );
    expect(later.map(({ model }) => model)).toEqual([
      "zeta/judge-1",
      "zeta/judge-1",
    ]);
  });

  function pricedJudge(chat: JudgeChat): ReplayPreferencesInput["judge"] {
    return {
      chat,
      rankedModels: [
        {
          judgeModel: "zeta/judge-1",
          supportsStructuredOutput: true,
          pricing: { input: 0.000001, output: 0.000002 },
          maxOutputTokens: 300,
        },
      ],
      providerId: "stub-provider",
    };
  }

  it("reserves the judge's worst case before each call and books purpose-tagged spend", async () => {
    await seedExecution("one");
    const events: string[] = [];
    const base = createBudget({
      store,
      projectId,
      runId,
      authorizedTotalUsd: 1,
    });
    const budget: Budget = {
      ...base,
      reserveExecution: async (reservation) => {
        events.push(
          `reserve ${reservation.maxOutputTokens} ${reservation.pricing.input}`,
        );
        const reserved = await base.reserveExecution(reservation);
        return {
          ...reserved,
          refund: async (costUsd) => {
            events.push(`refund ${costUsd}`);
            await reserved.refund(costUsd);
          },
        };
      },
    };
    const chat = preferCandidate([]);
    await replayPreferences({
      ...input(chat, ["case-one"]),
      budget,
      judge: pricedJudge(async (request) => {
        events.push("send");
        return {
          ...(await chat(request)),
          costUsd: 0.25,
          costIsEstimate: true,
        };
      }),
    });

    // Each send has its own reservation in place before it goes out.
    events.forEach((event, index) => {
      if (event !== "send") return;
      const before = events.slice(0, index);
      expect(
        before.filter((item) => item.startsWith("reserve")).length,
      ).toBeGreaterThan(before.filter((item) => item === "send").length);
    });
    expect(events.filter((event) => event.startsWith("reserve"))).toEqual([
      "reserve 300 0.000001",
      "reserve 300 0.000001",
    ]);
    expect(events.filter((event) => event === "send")).toHaveLength(2);
    expect(events.filter((event) => event === "refund 0.25")).toHaveLength(2);
    const ledger = await readLedger(store, projectId);
    expect(ledger.spendEvents).toHaveLength(2);
    expect(
      ledger.spendEvents
        .map(({ reconcilableTo }) => objectOf(reconcilableTo).invocation)
        .sort(),
    ).toEqual([1, 2]);
    for (const event of ledger.spendEvents) {
      expect(event).toMatchObject({
        actor: "judge",
        costUsd: 0.25,
        provider: "stub-provider",
        reconcilableTo: {
          executionId: "one",
          judgeModel: "zeta/judge-1",
          purpose: "preference",
          costIsEstimate: true,
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      });
    }
    expect(await base.state()).toMatchObject({
      spentUsd: 0.5,
      reservedUsd: 0,
    });
  });

  it("writes no fact and retires no judge when calls fail, and asks again on a rerun", async () => {
    const ids = ["a", "b", "c", "d"];
    for (const id of ids) await seedExecution(id);
    const caseIds = ids.map((id) => `case-${id}`);
    const malformed: JudgeChatRequest[] = [];
    const failing = preferCandidate(malformed, () => '{"choice":');

    const result = await replayPreferences(input(failing, caseIds));

    expect(result).toEqual({ completed: 0, failed: 4 });
    expect(malformed.every(({ model }) => model === "zeta/judge-1")).toBe(true);
    const ledger = await readLedger(store, projectId);
    expect(ledger.preferences).toEqual([]);
    const failures = ledger.spendEvents
      .map(({ reconcilableTo }) => objectOf(reconcilableTo))
      .filter(({ judgeFailureKind }) => judgeFailureKind !== undefined);
    expect(failures).toHaveLength(4);
    for (const failure of failures) {
      expect(failure).toMatchObject({
        purpose: "preference",
        judgeFailureKind: "response_malformed",
        judgeModel: "zeta/judge-1",
      });
    }
    expect(
      ledger.spendEvents.some(
        ({ reconcilableTo }) =>
          objectOf(reconcilableTo).judgeStatus === "unusable",
      ),
    ).toBe(false);

    const retried: JudgeChatRequest[] = [];
    const rerun = await replayPreferences(
      input(preferCandidate(retried), caseIds),
    );
    expect(rerun).toEqual({ completed: 4, failed: 0 });
    expect(retried.map(({ model }) => model)).toEqual(
      Array(8).fill("zeta/judge-1"),
    );
  });

  it("records a provider error or a substituted judge answer as a failed call", async () => {
    await seedExecution("error");
    await seedExecution("substituted");
    const chat = preferCandidate([]);
    const result = await replayPreferences(
      input(
        async (request) => {
          const user = request.messages[1]!.content;
          if (user.includes("case-error")) throw new Error("upstream 500");
          return {
            ...(await chat(request)),
            substitution: { kind: "model", evidence: "served other/model" },
          };
        },
        ["case-error", "case-substituted"],
      ),
    );
    expect(result).toEqual({ completed: 0, failed: 2 });
    const ledger = await readLedger(store, projectId);
    expect(ledger.preferences).toEqual([]);
    expect(
      ledger.spendEvents
        .map(({ reconcilableTo }) => objectOf(reconcilableTo))
        .filter(({ judgeFailureKind }) => judgeFailureKind !== undefined)
        .map(({ executionId, judgeFailureKind }) => [
          executionId,
          judgeFailureKind,
        ])
        .sort(),
    ).toEqual([
      ["error", "provider_error"],
      ["substituted", "provider_error"],
    ]);
  });

  it("stops on a budget refusal instead of skipping the case", async () => {
    await seedExecution("one");
    const calls: JudgeChatRequest[] = [];
    const run = replayPreferences({
      ...input(preferCandidate(calls), ["case-one"]),
      budget: createBudget({
        store,
        projectId,
        runId,
        authorizedTotalUsd: 0.0000001,
      }),
      judge: pricedJudge(preferCandidate(calls)),
    });
    await expect(run).rejects.toBeInstanceOf(BudgetRefusalError);
    await expect(run).rejects.toThrow(/raise it to at least/);
    expect(calls).toEqual([]);
    expect((await readLedger(store, projectId)).preferences).toEqual([]);
  });

  it("stops on a budget refusal that a failed answer in the other order would hide", async () => {
    await seedExecution("one");
    const base = createBudget({ store, projectId, runId });
    let reservations = 0;
    const budget: Budget = {
      ...base,
      reserveExecution: async (reservation) => {
        reservations += 1;
        if (reservations > 1) throw new BudgetRefusalError(2, 1);
        return base.reserveExecution(reservation);
      },
    };
    const run = replayPreferences({
      ...input(
        preferCandidate([], () => "not json"),
        ["case-one"],
      ),
      budget,
    });
    await expect(run).rejects.toBeInstanceOf(BudgetRefusalError);
  });

  it("lets a plan usage limit propagate", async () => {
    await seedExecution("one");
    const limit = new BlockedError({
      kind: "usage-limit",
      providerId: "claude-login",
      resetsAt: null,
      detail: "You've hit your limit",
    });
    const run = replayPreferences(
      input(async () => {
        throw limit;
      }, ["case-one"]),
    );
    await expect(run).rejects.toBe(limit);
    expect((await readLedger(store, projectId)).preferences).toEqual([]);
  });

  it("makes no second call on a rerun", async () => {
    await seedExecution("one");
    await seedExecution("two");
    const first: JudgeChatRequest[] = [];
    expect(
      await replayPreferences(
        input(preferCandidate(first), ["case-one", "case-two"]),
      ),
    ).toEqual({ completed: 2, failed: 0 });
    expect(first).toHaveLength(4);
    const second: JudgeChatRequest[] = [];
    expect(
      await replayPreferences(
        input(preferCandidate(second), ["case-one", "case-two"]),
      ),
    ).toEqual({ completed: 0, failed: 0 });
    expect(second).toEqual([]);
  });
});

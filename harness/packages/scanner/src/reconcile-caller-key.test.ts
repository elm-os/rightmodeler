import type { StepRecord } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import {
  AMBIGUOUS_MODEL_ID_REASON,
  AMBIGUOUS_TRACE_KEY_REASON,
  bindCallerKeys,
  reconcile,
} from "./index.js";
import type { NormalizedStepInput } from "./types.js";

interface TraceStep extends NormalizedStepInput {
  readonly model: string;
  readonly trajectoryId: string;
  readonly stepIndex: number;
  readonly family?: string;
}

function record(
  stepId: string,
  currentModel: string | null,
  options: { traceKey?: string; fromCaller?: boolean } = {},
): StepRecord {
  return {
    stepId,
    callSite: { path: `src/${stepId}.ts`, line: 1, matcherSlug: "model-call" },
    family: options.traceKey ?? "model-call",
    replayMode: "single_shot",
    prefixProvenance: "unknown",
    riskTier: "normal",
    capabilityRequirements: [],
    evaluatorLadder: [],
    currentModel,
    ...(options.traceKey === undefined ? {} : { traceKey: options.traceKey }),
    ...(options.fromCaller === true ? { traceKeyFromCaller: true } : {}),
    observedCostUsd: 0,
    downstreamStepIds: [],
    candidates: [],
    analysisHistory: [],
    status: "pending",
    contentHash: "hash",
  };
}

const caller = (stepId: string, currentModel: string | null = null) =>
  record(stepId, currentModel, { fromCaller: true });

// One single-step trajectory per call, as reference cases are read.
function steps(
  families: readonly (readonly [string | undefined, string, number])[],
): TraceStep[] {
  return families.flatMap(([family, model, count]) =>
    Array.from({ length: count }, (_, index) => ({
      model,
      trajectoryId: `${family ?? "none"}-${model}-${index}`,
      stepIndex: 0,
      ...(family === undefined ? {} : { family }),
    })),
  );
}

function boundIds(traceStep: {
  status: string;
  stepId?: string;
  candidateStepIds?: readonly string[];
}): readonly string[] {
  return traceStep.status === "matched"
    ? [traceStep.stepId!]
    : traceStep.status === "ambiguous"
      ? traceStep.candidateStepIds!
      : [];
}

function run(normalizedSteps: TraceStep[], records: StepRecord[]) {
  const base = reconcile(normalizedSteps, records);
  return { base, ...bindCallerKeys(normalizedSteps, records, base) };
}

describe("caller-key reconcile pass", () => {
  it("gives each family its own step at one caller site the traces bound by position (a1)", () => {
    const records = [caller("helper")];
    const trace = steps([
      ["router", "acme/large-1", 3],
      ["enrich-summary", "acme/large-1", 2],
      ["enrich-keywords", "acme/small-1", 2],
    ]);
    const result = run(trace, records);

    expect(
      result.base.traceSteps.every(
        ({ via, stepId }) =>
          via === "trajectory_position" && stepId === "helper",
      ),
    ).toBe(true);
    expect(
      result.records.map(({ family, traceKey, callerKeyOf, currentModel }) => ({
        family,
        traceKey,
        callerKeyOf,
        currentModel,
      })),
    ).toEqual([
      {
        family: "enrich-keywords",
        traceKey: "enrich-keywords",
        callerKeyOf: "helper",
        currentModel: "acme/small-1",
      },
      {
        family: "enrich-summary",
        traceKey: "enrich-summary",
        callerKeyOf: "helper",
        currentModel: "acme/large-1",
      },
      {
        family: "router",
        traceKey: "router",
        callerKeyOf: "helper",
        currentModel: "acme/large-1",
      },
    ]);
    expect(
      result.records.every((item) => !("traceKeyFromCaller" in item)),
    ).toBe(true);
    expect(
      result.records.map(({ prefixProvenance }) => prefixProvenance),
    ).toEqual(["external", "external", "external"]);
    const idOf = new Map(
      result.records.map(({ family, stepId }) => [family, stepId]),
    );
    expect(result.traceSteps).toHaveLength(trace.length);
    for (const traceStep of result.traceSteps) {
      expect(traceStep).toMatchObject({
        status: "matched",
        stepId: idOf.get(traceStep.normalizedStep.family!),
        via: "caller_key",
      });
    }
  });

  it("binds each family to both caller sites when the model cannot tell them apart (a4)", () => {
    const records = [
      caller("text", "acme/large-1"),
      caller("stream", "acme/large-1"),
    ];
    const trace = steps([
      ["router", "acme/large-1", 2],
      ["enrich-keywords", "acme/large-1", 2],
    ]);
    const result = run(trace, records);

    expect(result.base.traceSteps[0]).toMatchObject({
      status: "ambiguous",
      reason: AMBIGUOUS_MODEL_ID_REASON,
    });
    expect(
      result.records.map(({ family, callerKeyOf }) => [family, callerKeyOf]),
    ).toEqual([
      ["enrich-keywords", "text"],
      ["enrich-keywords", "stream"],
      ["router", "text"],
      ["router", "stream"],
    ]);
    for (const traceStep of result.traceSteps) {
      const own = result.records
        .filter(({ family }) => family === traceStep.normalizedStep.family)
        .map(({ stepId }) => stepId)
        .sort();
      expect(traceStep).toMatchObject({
        status: "ambiguous",
        candidateStepIds: own,
        reason: AMBIGUOUS_TRACE_KEY_REASON,
        via: "caller_key",
      });
    }
  });

  it("binds families that matched no record to every caller site, also steps the base did not see", () => {
    const records = [caller("helper", "acme/other"), record("plain", "acme/c")];
    const trace = steps([
      ["router", "acme/large-1", 2],
      ["enrich-summary", "acme/large-1", 1],
    ]);
    // The pipeline trims the steps it gives reconcile(); the pass reads all of them.
    const base = reconcile(trace.slice(0, 2), records);
    const result = bindCallerKeys(trace, records, base);

    expect(base.traceSteps.map(({ status }) => status)).toEqual([
      "unmatched",
      "unmatched",
    ]);
    expect(
      result.records.map(({ family, currentModel }) => [family, currentModel]),
    ).toEqual([
      ["enrich-summary", "acme/other"],
      ["router", "acme/other"],
    ]);
    expect(
      result.traceSteps.map(({ normalizedStep }) => normalizedStep),
    ).toEqual(trace);
    expect(result.traceSteps.map(({ traceIndex }) => traceIndex)).toEqual([
      0, 1, 2,
    ]);
    expect(
      result.traceSteps.every(
        ({ status, via }) => status === "matched" && via === "caller_key",
      ),
    ).toBe(true);
  });

  it("leaves a shared site that takes no functionId from the caller as it is (a3)", () => {
    const records = [record("helper", "acme/large-1")];
    const trace = steps([
      ["router", "acme/large-1", 2],
      ["enrich-summary", "acme/large-1", 2],
    ]);
    const result = run(trace, records);

    expect(result.records).toEqual([]);
    expect(result.traceSteps).toBe(result.base.traceSteps);
  });

  it("leaves a family with two call sites of its own and a literal key family alone", () => {
    const records = [
      record("first", "acme/a"),
      record("second", "acme/b"),
      record("keyed", "acme/k", { traceKey: "k" }),
      caller("helper", "acme/c"),
    ];
    const trace = steps([
      ["own", "acme/a", 1],
      ["own", "acme/b", 1],
      ["k", "acme/k", 1],
      ["helped", "acme/c", 2],
    ]);
    const result = run(trace, records);

    expect(result.records.map(({ family }) => family)).toEqual(["helped"]);
    for (const [index, traceStep] of result.traceSteps.entries()) {
      if (traceStep.normalizedStep.family === "helped") {
        expect(traceStep.via).toBe("caller_key");
      } else {
        expect(traceStep).toBe(result.base.traceSteps[index]);
      }
    }
  });

  it("rebinds a family with a single call site of its own that takes its functionId from the caller", () => {
    const result = run(steps([["router", "acme/large-1", 3]]), [
      caller("helper"),
    ]);

    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      family: "router",
      traceKey: "router",
      callerKeyOf: "helper",
      currentModel: "acme/large-1",
    });
  });

  it("counts steps without a family as one more family and never derives a step for them", () => {
    const result = run(
      steps([
        ["router", "acme/large-1", 2],
        [undefined, "acme/large-1", 2],
      ]),
      [caller("helper")],
    );

    expect(result.records.map(({ family }) => family)).toEqual(["router"]);
    for (const traceStep of result.traceSteps) {
      expect(traceStep.via).toBe(
        traceStep.normalizedStep.family === undefined
          ? "trajectory_position"
          : "caller_key",
      );
    }
  });

  it("keeps the binding of a step bound to a record that is not one of the family's caller sites", () => {
    const records = [caller("helper", "acme/a"), record("plain", "acme/b")];
    const trace = steps([
      ["router", "acme/a", 1],
      ["router", "acme/b", 1],
      ["other", "acme/b", 1],
    ]);
    const result = run(trace, records);

    expect(result.records.map(({ family }) => family)).toEqual(["router"]);
    expect(result.traceSteps.map(({ via }) => via)).toEqual([
      "caller_key",
      "model",
      "model",
    ]);
    expect(result.traceSteps.map((traceStep) => boundIds(traceStep))).toEqual([
      [result.records[0]!.stepId],
      ["plain"],
      ["plain"],
    ]);
  });
});

// The exhaustive domain: up to three records, each a literal key `k`, a caller site or a plain
// call, with model null or `m`; families from {k, f1, f2} with one or two steps each, every step
// running `m` or `n`; steps in single-step trajectories or packed into trajectories as long as
// the record list, so the position join is reached too.
type RecordKind = "literal" | "caller" | "plain";
const RECORD_OPTIONS = (["literal", "caller", "plain"] as const).flatMap(
  (kind) => [null, "m"].map((model) => ({ kind, model })),
);
const FAMILIES = ["k", "f1", "f2"] as const;

function recordsFor(
  options: readonly { kind: RecordKind; model: string | null }[],
): StepRecord[] {
  return options.map(({ kind, model }, index) =>
    record(`r${index}`, model, {
      ...(kind === "literal" ? { traceKey: "k" } : {}),
      fromCaller: kind === "caller",
    }),
  );
}

function stepConfigurations(): { family: string; model: string }[][] {
  const configurations: { family: string; model: string }[][] = [[]];
  for (const family of FAMILIES) {
    const next: { family: string; model: string }[][] = [];
    for (const configuration of configurations) {
      next.push(configuration);
      for (const models of [
        ["m"],
        ["n"],
        ["m", "m"],
        ["m", "n"],
        ["n", "m"],
        ["n", "n"],
      ]) {
        next.push([
          ...configuration,
          ...models.map((model) => ({ family, model })),
        ]);
      }
    }
    configurations.splice(0, configurations.length, ...next);
  }
  return configurations.filter((configuration) => configuration.length > 0);
}

function layouts(
  configuration: readonly { family: string; model: string }[],
  recordCount: number,
): TraceStep[][] {
  const solo = configuration.map(({ family, model }, index) => ({
    family,
    model,
    trajectoryId: `t${index}`,
    stepIndex: 0,
  }));
  const packed = configuration.map(({ family, model }, index) => ({
    family,
    model,
    trajectoryId: `t${Math.floor(index / recordCount)}`,
    stepIndex: index % recordCount,
  }));
  return recordCount === 1 ? [solo] : [solo, packed];
}

function checkArrangement(
  records: StepRecord[],
  trace: TraceStep[],
  label: string,
): string[] {
  const failures: string[] = [];
  const fail = (message: string) => failures.push(`${label}: ${message}`);
  const base = reconcile(trace, records);
  const result = bindCallerKeys(trace, records, base);
  const again = bindCallerKeys(trace, records, reconcile(trace, records));

  // The oracle: own sites as planning counts them, written apart from the pass.
  const keyed = new Set(
    records
      .filter(({ traceKey }) => traceKey !== undefined)
      .map(({ stepId }) => stepId),
  );
  const literalKeys = new Set(
    records.flatMap(({ traceKey }) => traceKey ?? []),
  );
  const ownSiteCount = new Map<string, number>();
  for (const { stepId } of records) {
    if (keyed.has(stepId)) continue;
    const reaching = new Set(
      base.traceSteps
        .filter(
          (traceStep) =>
            traceStep.status === "matched" && traceStep.stepId === stepId,
        )
        .map(({ normalizedStep }) => normalizedStep.family ?? "unclassified"),
    );
    if (reaching.size === 1) {
      const [family] = reaching;
      ownSiteCount.set(family!, (ownSiteCount.get(family!) ?? 0) + 1);
    }
  }
  const eligible = (family: string | undefined) =>
    family !== undefined &&
    !literalKeys.has(family) &&
    (ownSiteCount.get(family) ?? 0) < 2;

  const scannedIds = new Set(records.map(({ stepId }) => stepId));
  const callerIds = new Set(
    records
      .filter(({ traceKeyFromCaller }) => traceKeyFromCaller)
      .map(({ stepId }) => stepId),
  );
  const derivedFamily = new Map(
    result.records.map(({ stepId, family }) => [stepId, family]),
  );
  if (derivedFamily.size !== result.records.length) fail("derived ids repeat");
  if (JSON.stringify(again.records) !== JSON.stringify(result.records)) {
    fail("derived records differ between runs");
  }
  for (const derived of result.records) {
    if (scannedIds.has(derived.stepId))
      fail(`derived id ${derived.stepId} is a scanned id`);
    if (!callerIds.has(derived.callerKeyOf!))
      fail(`derived on ${derived.callerKeyOf}`);
    if (!eligible(derived.family)) fail(`derived for ${derived.family}`);
    if (derived.traceKey !== derived.family) fail("derived traceKey");
    if ("traceKeyFromCaller" in derived)
      fail("derived keeps traceKeyFromCaller");
  }
  if (result.traceSteps.length !== base.traceSteps.length)
    fail("trace step count");
  for (const [index, traceStep] of result.traceSteps.entries()) {
    const before = base.traceSteps[index]!;
    const family = traceStep.normalizedStep.family;
    const ids = boundIds(traceStep);
    if (traceStep.normalizedStep !== before.normalizedStep)
      fail("trace step order");
    const derivedIds = ids.filter((stepId) => derivedFamily.has(stepId));
    if (derivedIds.length > 0 && derivedIds.length !== ids.length) {
      fail(`step ${index} bound to derived and scanned records`);
    }
    if (traceStep === before) continue;
    if (!eligible(family)) fail(`step ${index} of ${family} rebound`);
    if (traceStep.via !== "caller_key")
      fail(`step ${index} via ${traceStep.via}`);
    if (
      ids.length === 0 ||
      ids.some((stepId) => derivedFamily.get(stepId) !== family)
    ) {
      fail(`step ${index} bound outside its family`);
    }
  }
  for (const family of new Set(result.records.map(({ family }) => family))) {
    for (const [index, before] of base.traceSteps.entries()) {
      if (
        before.normalizedStep.family === family &&
        before.status === "unmatched" &&
        boundIds(result.traceSteps[index]!).length === 0
      ) {
        fail(`unmatched step ${index} of ${family} not rebound`);
      }
    }
  }
  return failures;
}

function exhaust(
  arrangements: readonly (readonly {
    kind: RecordKind;
    model: string | null;
  }[])[],
): { cases: number; rebound: number; failures: string[] } {
  const configurations = stepConfigurations();
  let cases = 0;
  let rebound = 0;
  const failures: string[] = [];
  for (const arrangement of arrangements) {
    const records = recordsFor(arrangement);
    for (const configuration of configurations) {
      for (const trace of layouts(configuration, records.length)) {
        cases += 1;
        const label = `${JSON.stringify(arrangement)} ${JSON.stringify(trace)}`;
        const found = checkArrangement(records, trace, label);
        failures.push(...found.slice(0, 1));
        if (failures.length > 5) return { cases, rebound, failures };
        if (
          bindCallerKeys(trace, records, reconcile(trace, records)).records
            .length > 0
        ) {
          rebound += 1;
        }
      }
    }
  }
  return { cases, rebound, failures };
}

describe("caller-key reconcile pass, exhaustive", () => {
  it("exhaustive: one or two records", () => {
    const arrangements = [
      ...RECORD_OPTIONS.map((option) => [option]),
      ...RECORD_OPTIONS.flatMap((first) =>
        RECORD_OPTIONS.map((second) => [first, second]),
      ),
    ];
    const { cases, rebound, failures } = exhaust(arrangements);
    expect(failures).toEqual([]);
    expect(cases).toBe(6 * 342 + 36 * 342 * 2);
    expect(rebound).toBeGreaterThan(0);
  });

  for (const first of RECORD_OPTIONS) {
    it(`exhaustive: three records, the first ${first.kind} with model ${first.model}`, () => {
      const arrangements = RECORD_OPTIONS.flatMap((second) =>
        RECORD_OPTIONS.map((third) => [first, second, third]),
      );
      const { cases, failures } = exhaust(arrangements);
      expect(failures).toEqual([]);
      expect(cases).toBe(36 * 342 * 2);
    });
  }
});

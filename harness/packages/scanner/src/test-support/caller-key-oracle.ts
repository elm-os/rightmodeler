import type { StepRecord } from "@rightmodeler/core";

import { bindCallerKeys, reconcile } from "../index.js";
import type { NormalizedStepInput } from "../types.js";

// The oracle of the caller-key reconcile tests, shared by reconcile-caller-key.test.ts and the
// files that split its three-record exhaustive domain, so that no one file keeps a worker busy
// for long.

export interface TraceStep extends NormalizedStepInput {
  readonly model: string;
  readonly trajectoryId: string;
  readonly stepIndex: number;
  readonly family?: string;
}

export function record(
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

export const caller = (stepId: string, currentModel: string | null = null) =>
  record(stepId, currentModel, { fromCaller: true });

export function boundIds(traceStep: {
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

// The exhaustive domain: up to three records, each a literal key `k`, a caller site or a plain
// call, with model null or `m`; families from {k, f1, f2} with one or two steps each, plus
// possibly one step without a family, every step running `m` or `n`; steps in single-step
// trajectories or packed into trajectories as long as the record list, so the position join is
// reached too.
export type RecordKind = "literal" | "caller" | "plain";
export const RECORD_OPTIONS = (["literal", "caller", "plain"] as const).flatMap(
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

type StepConfiguration = { family: string | undefined; model: string }[];

function stepConfigurations(): StepConfiguration[] {
  const configurations: StepConfiguration[] = [[]];
  for (const family of [...FAMILIES, undefined]) {
    const next: StepConfiguration[] = [];
    for (const configuration of configurations) {
      next.push(configuration);
      for (const models of family === undefined
        ? [["m"], ["n"]]
        : [["m"], ["n"], ["m", "m"], ["m", "n"], ["n", "m"], ["n", "n"]]) {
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
  configuration: StepConfiguration,
  recordCount: number,
): TraceStep[][] {
  const solo = configuration.map(({ family, model }, index) => ({
    ...(family === undefined ? {} : { family }),
    model,
    trajectoryId: `t${index}`,
    stepIndex: 0,
  }));
  const packed = configuration.map(({ family, model }, index) => ({
    ...(family === undefined ? {} : { family }),
    model,
    trajectoryId: `t${Math.floor(index / recordCount)}`,
    stepIndex: index % recordCount,
  }));
  return recordCount === 1 ? [solo] : [solo, packed];
}

// A real macrotask, so the worker can answer the test runner between chunks of CPU-bound work.
// A resolved promise would not let the event loop turn.
export const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

export function checkArrangement(
  records: StepRecord[],
  trace: TraceStep[],
  label: () => string,
) {
  const failures: string[] = [];
  const fail = (message: string) => failures.push(`${label()}: ${message}`);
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
  // A caller site is protected when a step of a family left alone, or a step without a family,
  // is matched to it.
  const protectedIds = new Set(
    base.traceSteps.flatMap((traceStep) =>
      traceStep.status === "matched" &&
      callerIds.has(traceStep.stepId!) &&
      (traceStep.normalizedStep.family === undefined ||
        (ownSiteCount.get(traceStep.normalizedStep.family) ?? 0) >= 2)
        ? [traceStep.stepId!]
        : [],
    ),
  );
  for (const stepId of callerIds) {
    if (protectedIds.has(stepId)) continue;
    if (
      result.traceSteps.some(
        (traceStep) =>
          traceStep.status === "matched" && traceStep.stepId === stepId,
      )
    ) {
      fail(`a step stays matched to the open caller site ${stepId}`);
    }
  }
  const derivedFamily = new Map(
    result.records.map(({ stepId, family }) => [stepId, family]),
  );
  const derivedFamilies = new Set(result.records.map(({ family }) => family));
  if (derivedFamily.size !== result.records.length) fail("derived ids repeat");
  if (JSON.stringify(again.records) !== JSON.stringify(result.records)) {
    fail("derived records differ between runs");
  }
  for (const derived of result.records) {
    if (scannedIds.has(derived.stepId))
      fail(`derived id ${derived.stepId} is a scanned id`);
    if (!callerIds.has(derived.callerKeyOf!))
      fail(`derived on ${derived.callerKeyOf}`);
    if (protectedIds.has(derived.callerKeyOf!))
      fail(`derived on the protected site ${derived.callerKeyOf}`);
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
    // A family left alone, a literal key family and a step without a family keep the base.
    if (!eligible(family)) fail(`step ${index} of ${family} rebound`);
    if (boundIds(before).some((stepId) => protectedIds.has(stepId))) {
      fail(`step ${index} rebound off a protected site`);
    }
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
    if (
      !result.traceSteps.some(
        (traceStep, index) =>
          traceStep.normalizedStep.family === family &&
          traceStep !== base.traceSteps[index],
      )
    ) {
      fail(`derived records for ${family} without a rebound step`);
    }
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
  // The rule exactly, per eligible family: its sites are the open caller sites its steps reach,
  // or every open caller site when they reach no record; a step moves when every record it is
  // bound to is one of those sites; derived records exist only when some step moves.
  const openIds = records
    .map(({ stepId }) => stepId)
    .filter((stepId) => callerIds.has(stepId) && !protectedIds.has(stepId));
  for (const family of new Set(trace.flatMap(({ family }) => family ?? []))) {
    if (!eligible(family)) continue;
    const own = base.traceSteps.filter(
      ({ normalizedStep }) => normalizedStep.family === family,
    );
    const reached = new Set(own.flatMap((traceStep) => boundIds(traceStep)));
    const sites =
      reached.size === 0
        ? openIds
        : openIds.filter((stepId) => reached.has(stepId));
    const moves = (traceStep: (typeof own)[number]) =>
      sites.length > 0 &&
      boundIds(traceStep).every((stepId) => sites.includes(stepId));
    const expected = own.some(moves) ? sites : [];
    const actual = result.records
      .filter((derived) => derived.family === family)
      .map(({ callerKeyOf }) => callerKeyOf);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      fail(
        `${family} derived on ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
      );
    }
    for (const traceStep of own) {
      const index = base.traceSteps.indexOf(traceStep);
      const rebound = result.traceSteps[index] !== traceStep;
      if (rebound !== (expected.length > 0 && moves(traceStep))) {
        fail(`step ${index} of ${family} rebound: ${rebound}`);
      }
    }
  }
  // Whether a family left alone protects a caller site that an eligible family reaches.
  const leftAloneProtects = base.traceSteps.some(
    (traceStep) =>
      traceStep.status === "matched" &&
      protectedIds.has(traceStep.stepId!) &&
      traceStep.normalizedStep.family !== undefined &&
      !eligible(traceStep.normalizedStep.family) &&
      base.traceSteps.some(
        (other) =>
          eligible(other.normalizedStep.family) &&
          boundIds(other).includes(traceStep.stepId!),
      ),
  );
  return {
    failures,
    leftAloneProtects,
    reach: {
      derived: result.records.length > 0,
      leftAloneProtects,
      noFamilyProtects: base.traceSteps.some(
        (traceStep) =>
          traceStep.status === "matched" &&
          protectedIds.has(traceStep.stepId!) &&
          traceStep.normalizedStep.family === undefined &&
          base.traceSteps.some(
            (other) =>
              eligible(other.normalizedStep.family) &&
              boundIds(other).includes(traceStep.stepId!),
          ),
      ),
      oneOwnSiteRebound: result.records.some(
        ({ family }) => ownSiteCount.get(family) === 1,
      ),
      ambiguousRebind: result.traceSteps.some(
        (traceStep, index) =>
          traceStep !== base.traceSteps[index] &&
          traceStep.status === "ambiguous",
      ),
      derivedFamilyKeepsScanned: result.traceSteps.some(
        (traceStep, index) =>
          traceStep === base.traceSteps[index] &&
          derivedFamilies.has(traceStep.normalizedStep.family!) &&
          boundIds(traceStep).length > 0,
      ),
      nothingMoved: [...new Set(trace.flatMap(({ family }) => family ?? []))]
        .filter((family) => eligible(family) && !derivedFamilies.has(family))
        .some((family) =>
          base.traceSteps.some(
            (traceStep) =>
              traceStep.normalizedStep.family === family &&
              boundIds(traceStep).some(
                (stepId) => callerIds.has(stepId) && !protectedIds.has(stepId),
              ),
          ),
        ),
      unmatchedSentToOpenSites: [...derivedFamilies].some((family) =>
        base.traceSteps
          .filter(({ normalizedStep }) => normalizedStep.family === family)
          .every(({ status }) => status === "unmatched"),
      ),
      positionJoin: base.traceSteps.some(
        ({ via }) => via === "trajectory_position",
      ),
    },
  };
}

export async function exhaust(
  arrangements: readonly (readonly {
    kind: RecordKind;
    model: string | null;
  }[])[],
): Promise<{ cases: number; rebound: number; failures: string[] }> {
  const configurations = stepConfigurations();
  let cases = 0;
  let rebound = 0;
  const failures: string[] = [];
  for (const arrangement of arrangements) {
    const records = recordsFor(arrangement);
    for (const configuration of configurations) {
      for (const trace of layouts(configuration, records.length)) {
        cases += 1;
        if (cases % 2000 === 0) await yieldToEventLoop();
        const label = () =>
          `${JSON.stringify(arrangement)} ${JSON.stringify(trace)}`;
        const found = checkArrangement(records, trace, label);
        failures.push(...found.failures.slice(0, 1));
        if (failures.length > 5) return { cases, rebound, failures };
        if (found.reach.derived) rebound += 1;
      }
    }
  }
  return { cases, rebound, failures };
}

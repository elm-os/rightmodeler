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

  it("leaves a caller site that steps without a family reach as it is and never derives a step for them", () => {
    const shared = run(
      steps([
        ["router", "acme/large-1", 2],
        [undefined, "acme/large-1", 2],
      ]),
      [caller("helper")],
    );

    expect(shared.records).toEqual([]);
    expect(shared.traceSteps).toEqual(shared.base.traceSteps);

    const records = [caller("first", "acme/a"), caller("second", "acme/b")];
    const trace = steps([
      ["router", "acme/a", 1],
      ["router", "acme/b", 1],
      [undefined, "acme/a", 1],
    ]);
    const result = run(trace, records);

    expect(
      result.records.map(({ family, callerKeyOf }) => [family, callerKeyOf]),
    ).toEqual([["router", "second"]]);
    expect(result.traceSteps.map((traceStep) => boundIds(traceStep))).toEqual([
      ["first"],
      [result.records[0]!.stepId],
      ["first"],
    ]);
  });

  it("leaves a caller site that a family with two call sites of its own reaches as it is", () => {
    const records = [
      record("first", "acme/a"),
      record("second", "acme/b"),
      caller("helper", "acme/h"),
    ];
    const reaching = run(
      steps([
        ["own", "acme/a", 1],
        ["own", "acme/b", 1],
        ["own", "acme/h", 1],
        ["helped", "acme/h", 2],
      ]),
      records,
    );

    expect(reaching.records).toEqual([]);
    expect(reaching.traceSteps).toEqual(reaching.base.traceSteps);

    // A family that reaches no record is not sent to the protected site either.
    const unmatched = run(
      steps([
        ["own", "acme/a", 1],
        ["own", "acme/b", 1],
        ["own", "acme/h", 1],
        ["helped", "acme/z", 2],
      ]),
      records,
    );

    expect(unmatched.records).toEqual([]);
    expect(unmatched.traceSteps).toEqual(unmatched.base.traceSteps);
  });

  it("derives no record for a family whose every step also reaches a plain site", () => {
    const records = [caller("helper", "acme/a"), record("plain", "acme/a")];
    const result = run(steps([["router", "acme/a", 2]]), records);

    expect(result.base.traceSteps[0]).toMatchObject({
      status: "ambiguous",
      reason: AMBIGUOUS_MODEL_ID_REASON,
    });
    expect(result.records).toEqual([]);
    expect(result.traceSteps).toEqual(result.base.traceSteps);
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
// call, with model null or `m`; families from {k, f1, f2} with one or two steps each, plus
// possibly one step without a family, every step running `m` or `n`; steps in single-step
// trajectories or packed into trajectories as long as the record list, so the position join is
// reached too.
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

function checkArrangement(
  records: StepRecord[],
  trace: TraceStep[],
  label: string,
) {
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
        const found = checkArrangement(records, trace, label).failures;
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
    expect(cases).toBe(6 * 1028 + 36 * 1028 * 2);
    expect(rebound).toBeGreaterThan(0);
  });

  for (const first of RECORD_OPTIONS) {
    it(`exhaustive: three records, the first ${first.kind} with model ${first.model}`, () => {
      const arrangements = RECORD_OPTIONS.flatMap((second) =>
        RECORD_OPTIONS.map((third) => [first, second, third]),
      );
      const { cases, failures } = exhaust(arrangements);
      expect(failures).toEqual([]);
      expect(cases).toBe(36 * 1028 * 2);
    });
  }

  // The domain above cannot give a family two call sites of its own and a caller site too, so
  // this one does: plain sites with models `a` and `b`, one or two caller sites with model `c`,
  // `d` or null, and families f1 and f2 that each run any subset of {a, b, c, d, z}, one step per
  // model.
  it("exhaustive: a family with two call sites of its own on a caller site", () => {
    const callerSets: (string | null)[][] = [
      ["c"],
      [null],
      ["c", "d"],
      ["c", null],
      [null, null],
    ];
    const models = ["a", "b", "c", "d", "z"];
    const subsets = Array.from({ length: 1 << models.length }, (_, mask) =>
      models.filter((_, bit) => (mask >> bit) & 1),
    );
    let cases = 0;
    let protects = 0;
    const failures: string[] = [];
    for (const callers of callerSets) {
      const records = [
        record("plain-a", "a"),
        record("plain-b", "b"),
        ...callers.map((model, index) => caller(`caller-${index}`, model)),
      ];
      for (const first of subsets) {
        for (const second of subsets) {
          const trace = [
            ...first.map((model) => ["f1", model] as const),
            ...second.map((model) => ["f2", model] as const),
          ].map(([family, model], index) => ({
            family,
            model,
            trajectoryId: `t${index}`,
            stepIndex: 0,
          }));
          cases += 1;
          const label = `${JSON.stringify(callers)} ${JSON.stringify(trace)}`;
          const found = checkArrangement(records, trace, label);
          failures.push(...found.failures.slice(0, 1));
          if (found.leftAloneProtects) protects += 1;
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    expect(cases).toBe(5 * 32 * 32);
    expect(protects).toBeGreaterThan(0);
  });
});

// The binding swarm: larger random arrangements than the exhaustive domain, checked with the same
// oracle. Each seed picks a subset of features, then up to six records (a literal key `k` or `j`,
// a caller site or a plain call, with model null, `m` or `n`, or for some seeds `p` or `q` too)
// and up to five families from {k, j, f1, f2, f3} with up to four steps each, possibly steps
// without a family and steps on a model no record has, laid out in single-step trajectories, in
// random trajectories, or in trajectories as long as the record list so that the position join
// is reached.
// Raise the seed count for a long local run: RIGHTMODELER_SWARM_SEEDS=20000.
const SWARM_SEEDS = Number(process.env.RIGHTMODELER_SWARM_SEEDS ?? "25");
if (!Number.isInteger(SWARM_SEEDS) || SWARM_SEEDS < 1) {
  throw new Error(
    `RIGHTMODELER_SWARM_SEEDS must be a positive integer, got ${process.env.RIGHTMODELER_SWARM_SEEDS}`,
  );
}
const SWARM_BATCH = 250;
const swarmBatches = Array.from(
  { length: Math.ceil(SWARM_SEEDS / SWARM_BATCH) },
  (_, index) => {
    const first = index * SWARM_BATCH + 1;
    return { first, last: Math.min(SWARM_SEEDS, first + SWARM_BATCH - 1) };
  },
);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function swarmArrangement(seed: number): {
  records: StepRecord[];
  trace: TraceStep[];
} {
  const random = mulberry32(seed);
  const pick = <T>(values: readonly T[]): T =>
    values[Math.floor(random() * values.length)]!;
  // A swap loop, so that a seed's arrangement does not depend on how the engine sorts.
  const shuffled = <T>(values: readonly T[]): T[] => {
    const copy = [...values];
    for (let at = copy.length - 1; at > 0; at -= 1) {
      const swap = Math.floor(random() * (at + 1));
      [copy[at], copy[swap]] = [copy[swap]!, copy[at]!];
    }
    return copy;
  };
  const features = {
    secondLiteral: random() < 0.5,
    nullModels: random() < 0.5,
    unknownModel: random() < 0.5,
    moreModels: random() < 0.5,
    affinity: random() < 0.6,
    distinctModels: random() < 0.5,
    twoFamilies: random() < 0.5,
    spreadFamily: random() < 0.5,
    noFamily: random() < 0.4,
    layout: pick(["solo", "random", "positional"] as const),
  };
  // With only two models a family can have two call sites of its own and reach a caller site
  // only through the position join, so some seeds draw from four.
  const known = features.moreModels ? ["m", "n", "p", "q"] : ["m", "n"];
  // The position join needs every record without a model.
  const positional = features.layout === "positional";
  // Distinct models let the model join match a step to one record.
  const unused = shuffled(known);
  const records = Array.from({ length: 1 + Math.floor(random() * 6) }, () => {
    const roll = random();
    const kind: RecordKind =
      roll < 0.25 ? "literal" : roll < 0.65 ? "caller" : "plain";
    const model =
      positional || (features.nullModels && random() < 0.4)
        ? null
        : features.distinctModels && unused.length > 0
          ? unused.pop()!
          : pick(known);
    return {
      kind,
      model,
      key: features.secondLiteral ? pick(["k", "j"]) : "k",
    };
  }).map(({ kind, model, key }, index) =>
    record(`r${index}`, model, {
      ...(kind === "literal" ? { traceKey: key } : {}),
      fromCaller: kind === "caller",
    }),
  );
  const models = features.unknownModel ? [...known, "o"] : known;
  const entries: { family: string | undefined; model: string }[] = [];
  const active = shuffled(["k", "j", "f1", "f2", "f3"]).slice(
    0,
    features.twoFamilies ? 2 : 5,
  );
  for (const [at, family] of active.entries()) {
    // With affinity a family cycles through one to three models of its own, so it can have
    // call sites of its own. A spread family runs every model.
    const spread = features.spreadFamily && at === 0;
    const own = spread
      ? known
      : shuffled(models).slice(0, 1 + Math.floor(random() * 3));
    const count = spread ? known.length : Math.floor(random() * 5);
    for (let index = 0; index < count; index += 1) {
      entries.push({
        family,
        model:
          features.affinity || spread ? own[index % own.length]! : pick(models),
      });
    }
  }
  if (features.noFamily) {
    for (let index = 0; index <= Math.floor(random() * 2); index += 1) {
      entries.push({ family: undefined, model: pick(models) });
    }
  }
  if (entries.length === 0) {
    entries.push({ family: pick(["f1", "f2"]), model: pick(models) });
  }
  const steps = shuffled(entries);
  if (positional) {
    // Whole trajectories, one step per record, so the position join applies.
    while (steps.length % records.length !== 0) {
      steps.push({ family: pick(["f1", "f2", "f3"]), model: pick(models) });
    }
  }
  let trajectory = 0;
  let stepIndex = 0;
  const trace = steps.map(({ family, model }, index): TraceStep => {
    if (features.layout === "solo") {
      trajectory = index;
      stepIndex = 0;
    } else if (features.layout === "positional") {
      trajectory = Math.floor(index / records.length);
      stepIndex = index % records.length;
    } else if (index > 0 && random() < 0.5) {
      trajectory += 1;
      stepIndex = 0;
    } else if (index > 0) {
      stepIndex += 1;
    }
    return {
      ...(family === undefined ? {} : { family }),
      model,
      trajectoryId: `t${trajectory}`,
      stepIndex,
    };
  });
  return { records, trace };
}

function swarmCheck(seed: number) {
  const { records, trace } = swarmArrangement(seed);
  return checkArrangement(
    records,
    trace,
    `swarm seed ${seed}: ${JSON.stringify(
      records.map(({ stepId, currentModel, traceKey, traceKeyFromCaller }) => ({
        stepId,
        currentModel,
        traceKey,
        traceKeyFromCaller,
      })),
    )} ${JSON.stringify(trace)}`,
  );
}

describe("caller-key reconcile pass, swarm", () => {
  it.each(swarmBatches)(
    "swarm: random arrangements keep the exhaustive oracle (seeds $first to $last)",
    ({ first, last }) => {
      const failures: string[] = [];
      for (let seed = first; seed <= last && failures.length < 5; seed += 1) {
        failures.push(...swarmCheck(seed).failures.slice(0, 1));
      }
      expect(failures).toEqual([]);
    },
  );

  // Guards against a generator that stops producing the cases the oracle is about. A family
  // left alone that protects a caller site comes up in about one seed in two hundred, so this
  // counts over more seeds than the default run checks; each seed takes well under a millisecond.
  it("swarm: the first 1000 seeds reach every outcome", () => {
    const reached: Record<string, number> = {};
    const failures: string[] = [];
    for (let seed = 1; seed <= 1000; seed += 1) {
      const checked = swarmCheck(seed);
      failures.push(...checked.failures.slice(0, 1));
      for (const [outcome, hit] of Object.entries(checked.reach)) {
        reached[outcome] = (reached[outcome] ?? 0) + (hit ? 1 : 0);
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    for (const [outcome, count] of Object.entries(reached)) {
      expect(count, outcome).toBeGreaterThan(0);
    }
  });
});

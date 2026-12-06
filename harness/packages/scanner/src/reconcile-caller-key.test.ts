import type { StepRecord } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import {
  AMBIGUOUS_MODEL_ID_REASON,
  AMBIGUOUS_TRACE_KEY_REASON,
  bindCallerKeys,
  reconcile,
} from "./index.js";
import {
  boundIds,
  caller,
  checkArrangement,
  exhaust,
  record,
  RECORD_OPTIONS,
  yieldToEventLoop,
  type RecordKind,
  type TraceStep,
} from "./test-support/caller-key-oracle.js";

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

describe("caller-key reconcile pass, exhaustive", () => {
  it("exhaustive: one or two records", async () => {
    const arrangements = [
      ...RECORD_OPTIONS.map((option) => [option]),
      ...RECORD_OPTIONS.flatMap((first) =>
        RECORD_OPTIONS.map((second) => [first, second]),
      ),
    ];
    const { cases, rebound, failures } = await exhaust(arrangements);
    expect(failures).toEqual([]);
    expect(cases).toBe(6 * 1028 + 36 * 1028 * 2);
    expect(rebound).toBeGreaterThan(0);
  });

  // The domain above cannot give a family two call sites of its own and a caller site too, so
  // this one does: plain sites with models `a` and `b`, one or two caller sites with model `c`,
  // `d` or null, and families f1 and f2 that each run any subset of {a, b, c, d, z}, one step per
  // model.
  it("exhaustive: a family with two call sites of its own on a caller site", async () => {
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
          if (cases % 2000 === 0) await yieldToEventLoop();
          const label = () =>
            `${JSON.stringify(callers)} ${JSON.stringify(trace)}`;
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
    () =>
      `swarm seed ${seed}: ${JSON.stringify(
        records.map(
          ({ stepId, currentModel, traceKey, traceKeyFromCaller }) => ({
            stepId,
            currentModel,
            traceKey,
            traceKeyFromCaller,
          }),
        ),
      )} ${JSON.stringify(trace)}`,
  );
}

describe("caller-key reconcile pass, swarm", () => {
  it.each(swarmBatches)(
    "swarm: random arrangements keep the exhaustive oracle (seeds $first to $last)",
    async ({ first, last }) => {
      const failures: string[] = [];
      for (let seed = first; seed <= last && failures.length < 5; seed += 1) {
        if (seed % 100 === 0) await yieldToEventLoop();
        failures.push(...swarmCheck(seed).failures.slice(0, 1));
      }
      expect(failures).toEqual([]);
    },
  );

  // Guards against a generator that stops producing the cases the oracle is about. A family
  // left alone that protects a caller site comes up in about one seed in two hundred, so this
  // counts over more seeds than the default run checks; each seed takes well under a millisecond.
  it("swarm: the first 1000 seeds reach every outcome", async () => {
    const reached: Record<string, number> = {};
    const failures: string[] = [];
    for (let seed = 1; seed <= 1000; seed += 1) {
      if (seed % 100 === 0) await yieldToEventLoop();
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

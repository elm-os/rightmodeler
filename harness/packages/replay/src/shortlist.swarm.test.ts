import { blendedPrice } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "./provider.js";
import {
  shortlist,
  type ReplayStep,
  type ShortlistOptions,
  type StepShortlist,
} from "./shortlist.js";

// Swarm: each seeded run builds a random catalog and switches on a random
// subset of allow, deny, free models, a release window, includeNewer, named
// models, a top cut, -fast and batch service tiers and several vendors, then
// checks the shortlist invariants against prices and dates read from the
// catalog. RIGHTMODELER_SWARM_RUNS raises the number of seeds for a long run.
const runs = Number(process.env.RIGHTMODELER_SWARM_RUNS ?? 50);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Run {
  catalog: ModelCatalogEntry[];
  steps: ReplayStep[];
  options: ShortlistOptions;
  newer: boolean;
  named: string[] | undefined;
}

function buildRun(seed: number): Run {
  const random = mulberry32(seed);
  const chance = (p: number): boolean => random() < p;
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)]!;
  const features = {
    allow: chance(0.5),
    deny: chance(0.5),
    free: chance(0.5),
    window: chance(0.5),
    newer: chance(0.5),
    named: chance(0.5),
    top: chance(0.5),
    tiers: chance(0.5),
    vendors: chance(0.5),
  };
  const vendors = features.vendors ? ["acme", "zeta", "nova"] : ["acme"];
  const prices = [null, 0, 0.5, 1, 1.5, 2, 3, 5];
  const releases = [null, 1, 2, 3, 4, 5, 6];
  const catalog: ModelCatalogEntry[] = [];
  const size = 2 + Math.floor(random() * 10);
  for (let index = 0; index < size; index += 1) {
    const vendor = pick(vendors);
    const price = pick(prices);
    const entry: ModelCatalogEntry = {
      id: `${vendor}/model-${index}`,
      family: vendor,
      contextLength: pick([100, 1_000, 10_000]),
      pricing: price === null ? null : { input: price, output: price },
      supportsTools: chance(0.8),
      supportsStructuredOutput: chance(0.8),
      releasedAt: pick(releases),
      maxOutputTokens: pick([undefined, null, 500, 5_000]),
    };
    catalog.push(entry);
    if (features.tiers && chance(0.4)) {
      const suffix = pick(["-fast", "-batch", ":batch"]);
      const tierPrice = pick(prices);
      catalog.push({
        ...entry,
        id: `${entry.id}${suffix}`,
        pricing:
          tierPrice === null ? null : { input: tierPrice, output: tierPrice },
      });
    }
  }
  const ids = catalog.map(({ id }) => id);
  const steps = Array.from(
    { length: 1 + Math.floor(random() * 3) },
    (_, index): ReplayStep => ({
      stepId: `step-${index}`,
      evidenceQuestionId: `question-${index}`,
      currentModel: pick(ids),
      needsTools: chance(0.4),
      needsStructuredOutput: chance(0.4),
      observedContextTokens: pick([0, 64, 500, 5_000]),
      ...(chance(0.5)
        ? { recordedMaxOutputTokens: pick([100, 1_000, 4_000]) }
        : {}),
      corpusSplit: "shortlist",
    }),
  );
  const subset = (): string[] => ids.filter(() => chance(0.6));
  const chosen = features.named ? subset() : [];
  const named = chosen.length > 0 ? chosen : undefined;
  const since = pick([1, 2, 3]);
  const options: ShortlistOptions = {
    ...(features.allow ? { allow: subset() } : {}),
    ...(features.deny ? { deny: ids.filter(() => chance(0.3)) } : {}),
    ...(features.free ? { includeFreeModels: true } : {}),
    ...(features.window
      ? {
          releasedWithin: chance(0.5)
            ? { since }
            : { since, before: since + pick([1, 2, 3]) },
        }
      : {}),
    ...(features.top ? { top: pick([1, 2, 3]) } : {}),
    ...(named === undefined ? {} : { named }),
  };
  return { catalog, steps, options, newer: features.newer, named };
}

const coverage = { automatic: 0, newer: 0, named: 0, namedAtOrAbove: 0 };

function checkRun(seed: number): string[] {
  const { catalog, steps, options, newer, named } = buildRun(seed);
  const failures: string[] = [];
  const fail = (message: string): void => {
    failures.push(`seed ${seed}: ${message}`);
  };
  const byId = new Map(catalog.map((model) => [model.id, model]));
  const ids = new Set(byId.keys());
  const isServiceTier = (id: string): boolean =>
    (id.endsWith("-fast") && ids.has(id.slice(0, -"-fast".length))) ||
    (/[-:]batch$/u.test(id) && ids.has(id.slice(0, -"-batch".length)));
  const window = named === undefined ? options.releasedWithin : undefined;
  const inWindow = (model: ModelCatalogEntry): boolean =>
    window === undefined ||
    (typeof model.releasedAt === "number" &&
      model.releasedAt >= window.since &&
      (window.before === undefined || model.releasedAt < window.before));
  const top = named === undefined ? (options.top ?? 8) : named.length;

  const checkCommon = (
    step: ReplayStep,
    result: StepShortlist,
    kind: string,
  ): void => {
    for (const { id } of result.candidates) {
      const model = byId.get(id)!;
      if (id === step.currentModel) fail(`${kind} lists the current model`);
      if (isServiceTier(id)) fail(`${kind} lists service tier ${id}`);
      if (options.allow !== undefined && !options.allow.includes(id)) {
        fail(`${kind} lists ${id}, which allow leaves out`);
      }
      if (options.deny?.includes(id)) fail(`${kind} lists denied ${id}`);
      if (step.needsTools && !model.supportsTools) {
        fail(`${kind} lists ${id} without tools`);
      }
      if (step.needsStructuredOutput && !model.supportsStructuredOutput) {
        fail(`${kind} lists ${id} without structured output`);
      }
      if (model.contextLength < step.observedContextTokens) {
        fail(`${kind} lists ${id} with a short context`);
      }
      if (
        step.recordedMaxOutputTokens !== undefined &&
        typeof model.maxOutputTokens === "number" &&
        model.maxOutputTokens < step.recordedMaxOutputTokens
      ) {
        fail(`${kind} lists ${id} below the output ceiling`);
      }
      const price = blendedPrice(model);
      if (price === null) fail(`${kind} lists unpriced ${id}`);
      if (price === 0 && options.includeFreeModels !== true) {
        fail(`${kind} lists free ${id} without includeFreeModels`);
      }
    }
    if (
      new Set(result.candidates.map(({ id }) => id)).size !==
      result.candidates.length
    ) {
      fail(`${kind} lists a model twice`);
    }
  };

  // Every check a model must pass at a call site, apart from price and date.
  const fits = (step: ReplayStep, model: ModelCatalogEntry): boolean =>
    model.id !== step.currentModel &&
    !isServiceTier(model.id) &&
    (options.allow === undefined || options.allow.includes(model.id)) &&
    !(options.deny ?? []).includes(model.id) &&
    (!step.needsTools || model.supportsTools) &&
    (!step.needsStructuredOutput || model.supportsStructuredOutput) &&
    model.contextLength >= step.observedContextTokens &&
    (step.recordedMaxOutputTokens === undefined ||
      typeof model.maxOutputTokens !== "number" ||
      model.maxOutputTokens >= step.recordedMaxOutputTokens);

  const base = shortlist(steps, catalog, options);
  const withNewer = newer
    ? shortlist(steps, catalog, { ...options, includeNewer: true })
    : undefined;
  steps.forEach((step, index) => {
    const current = byId.get(step.currentModel!)!;
    const currentPrice = blendedPrice(current);
    const result = base[index]!;
    if (currentPrice === null && result.abstention === undefined) {
      fail(`${step.stepId} did not abstain on an unpriced recorded model`);
    }
    if (result.abstention !== undefined) return;
    checkCommon(step, result, "base");

    if (named === undefined) {
      // I1.
      for (const { id } of result.candidates) {
        if (blendedPrice(byId.get(id)!)! >= currentPrice!) {
          fail(`automatic list holds ${id} at or above the recorded price`);
        }
        if (!inWindow(byId.get(id)!))
          fail(`automatic list holds ${id} outside the window`);
      }
      if (result.candidates.length > top) fail("automatic list exceeds top");
      if (result.candidates.length > 0) coverage.automatic += 1;
    } else {
      for (const { id } of result.candidates) {
        if (!named.includes(id)) fail(`named list holds unnamed ${id}`);
        coverage.named += 1;
        if (blendedPrice(byId.get(id)!)! >= currentPrice!) {
          coverage.namedAtOrAbove += 1;
        }
      }
      const listed = new Set(result.candidates.map(({ id }) => id));
      const reasons = new Map(
        (result.namedCandidatesLeftOut ?? []).map(({ modelId, reason }) => [
          modelId,
          reason,
        ]),
      );
      for (const id of named) {
        const model = byId.get(id)!;
        const price = blendedPrice(model);
        const usable =
          fits(step, model) &&
          price !== null &&
          (price !== 0 || options.includeFreeModels === true);
        if (listed.has(id) !== usable) {
          fail(`named ${id} is listed ${listed.has(id)} but usable ${usable}`);
        }
        if (listed.has(id) === reasons.has(id)) {
          fail(
            `named ${id} is listed ${listed.has(id)} and has a reason ${reasons.has(id)}`,
          );
        }
        if (reasons.has(id) && reasons.get(id) === "") {
          fail(`named ${id} has an empty reason`);
        }
      }
    }

    if (withNewer === undefined) return;
    const newerResult = withNewer[index]!;
    if (named !== undefined) {
      if (JSON.stringify(newerResult) !== JSON.stringify(result)) {
        fail("includeNewer changed a named list");
      }
      return;
    }
    if (newerResult.abstention !== undefined) {
      fail("includeNewer abstained where the plain list did not");
      return;
    }
    checkCommon(step, newerResult, "includeNewer");
    const plainIds = result.candidates.map(({ id }) => id);
    const listed = newerResult.candidates.map(({ id }) => id);
    if (
      JSON.stringify(listed.slice(0, plainIds.length)) !==
      JSON.stringify(plainIds)
    ) {
      fail(
        `includeNewer list ${listed.join(",")} does not start with ${plainIds.join(",")}`,
      );
    }
    const newerPart = listed.slice(plainIds.length);
    if (newerPart.length > 0) coverage.newer += 1;
    const newerEligible = catalog.filter((model) => {
      const price = blendedPrice(model);
      return (
        fits(step, model) &&
        price !== null &&
        price > 0 &&
        price >= currentPrice! &&
        typeof model.releasedAt === "number" &&
        typeof current.releasedAt === "number" &&
        model.releasedAt > current.releasedAt &&
        inWindow(model)
      );
    });
    if (newerPart.length !== Math.min(top, newerEligible.length)) {
      fail(`newer list ${newerPart.join(",")} is incomplete`);
    }
    if (newerPart.length > top) fail("newer list exceeds top");
    for (const id of newerPart) {
      const model = byId.get(id)!;
      const price = blendedPrice(model);
      if (
        price === null ||
        price === 0 ||
        price < currentPrice! ||
        typeof model.releasedAt !== "number" ||
        typeof current.releasedAt !== "number" ||
        model.releasedAt <= current.releasedAt ||
        !inWindow(model)
      ) {
        fail(
          `newer list holds ${id}, which is not newer, priced at or above the recorded price and inside the window`,
        );
      }
    }
  });
  return failures;
}

describe("shortlist invariants (swarm)", () => {
  it(`holds the shortlist invariants over ${runs} seeded random catalogs and option sets`, () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= runs && failures.length < 20; seed += 1) {
      failures.push(...checkRun(seed));
    }
    expect(failures).toEqual([]);
    // Each kind of list was exercised, so the checks above were not vacuous.
    expect(coverage.automatic).toBeGreaterThan(0);
    expect(coverage.newer).toBeGreaterThan(0);
    expect(coverage.named).toBeGreaterThan(0);
    expect(coverage.namedAtOrAbove).toBeGreaterThan(0);
  });
});

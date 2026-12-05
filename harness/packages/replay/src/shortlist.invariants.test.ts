import { describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "./provider.js";
import { shortlist, type ReplayStep, type StepShortlist } from "./shortlist.js";

// Exhaustive over a small stated domain: two candidates, each with a price in
// {null, 0, 1, 2, 3}, a release date in {null, 1, 2, 3} and allowed or not; a
// recorded model priced {null, 0, 1, 2} and released {null, 2}; with and without
// --include-free; three release windows; top 1 or 2. Each case runs the
// automatic shortlist without and with includeNewer, and with both candidates
// named, and checks the result against prices and dates read from the catalog.

const prices = [null, 0, 1, 2, 3] as const;
const releases = [null, 1, 2, 3] as const;
const recordedPrices = [null, 0, 1, 2] as const;
const recordedReleases = [null, 2] as const;
const windows = [undefined, { since: 2 }, { since: 1, before: 3 }] as const;
const tops = [1, 2] as const;

interface CandidateCase {
  id: string;
  price: number | null;
  releasedAt: number | null;
  allowed: boolean;
}

function model(
  id: string,
  price: number | null,
  releasedAt: number | null,
): ModelCatalogEntry {
  return {
    id,
    family: "vendor",
    contextLength: 1_000,
    pricing: price === null ? null : { input: price, output: price },
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt,
  };
}

const step: ReplayStep = {
  stepId: "step-1",
  evidenceQuestionId: "question-1",
  currentModel: "vendor/current",
  needsTools: false,
  needsStructuredOutput: false,
  observedContextTokens: 64,
  corpusSplit: "shortlist",
};

function candidateCases(id: string): CandidateCase[] {
  return prices.flatMap((price) =>
    releases.flatMap((releasedAt) =>
      [true, false].map((allowed) => ({ id, price, releasedAt, allowed })),
    ),
  );
}

describe("shortlist invariants (exhaustive)", () => {
  it("never shortlists a model at or above the recorded price without includeNewer, keeps that list with it, and tries every usable named model", () => {
    const failures: string[] = [];
    let cases = 0;
    let newerListed = 0;
    let namedAtOrAbovePrice = 0;
    const fail = (label: string, message: string): void => {
      if (failures.length < 20) failures.push(`${label}: ${message}`);
    };
    const ids = (result: StepShortlist): string[] =>
      result.candidates.map(({ id }) => id);

    for (const a of candidateCases("vendor/a")) {
      for (const b of candidateCases("vendor/b")) {
        for (const recordedPrice of recordedPrices) {
          for (const recordedRelease of recordedReleases) {
            for (const includeFreeModels of [false, true]) {
              for (const window of windows) {
                for (const top of tops) {
                  cases += 1;
                  const label = JSON.stringify({
                    a,
                    b,
                    recordedPrice,
                    recordedRelease,
                    includeFreeModels,
                    window,
                    top,
                  });
                  const pair = [a, b];
                  const catalog = [
                    model("vendor/current", recordedPrice, recordedRelease),
                    ...pair.map(({ id, price, releasedAt }) =>
                      model(id, price, releasedAt),
                    ),
                  ];
                  const byId = new Map(pair.map((item) => [item.id, item]));
                  const options = {
                    allow: pair
                      .filter(({ allowed }) => allowed)
                      .map(({ id }) => id),
                    includeFreeModels,
                    top,
                    ...(window === undefined ? {} : { releasedWithin: window }),
                  };
                  const inWindow = ({ releasedAt }: CandidateCase): boolean =>
                    window === undefined ||
                    (releasedAt !== null &&
                      releasedAt >= window.since &&
                      ("before" in window ? releasedAt < window.before : true));
                  const freeOk = ({ price }: CandidateCase): boolean =>
                    includeFreeModels || price !== 0;
                  const cheaper = pair.filter(
                    (item) =>
                      item.allowed &&
                      item.price !== null &&
                      recordedPrice !== null &&
                      item.price < recordedPrice &&
                      freeOk(item),
                  );
                  const newerBeforeWindow = pair.filter(
                    (item) =>
                      item.allowed &&
                      item.price !== null &&
                      item.price > 0 &&
                      recordedPrice !== null &&
                      item.price >= recordedPrice &&
                      item.releasedAt !== null &&
                      recordedRelease !== null &&
                      item.releasedAt > recordedRelease,
                  );
                  const unpriced = pair.some(
                    (item) => item.allowed && item.price === null,
                  );
                  const plainAbstains =
                    recordedPrice === null ||
                    (cheaper.length === 0 && unpriced);

                  const plain = shortlist([step], catalog, options)[0]!;
                  // I1.
                  for (const id of ids(plain)) {
                    const item = byId.get(id)!;
                    if (
                      item.price === null ||
                      recordedPrice === null ||
                      item.price >= recordedPrice
                    ) {
                      fail(
                        label,
                        `plain list holds ${id} at or above the recorded price`,
                      );
                    }
                    if (!item.allowed)
                      fail(label, `plain list holds disallowed ${id}`);
                    if (!inWindow(item))
                      fail(label, `plain list holds ${id} outside the window`);
                    if (!freeOk(item))
                      fail(label, `plain list holds free ${id}`);
                  }
                  if ((plain.abstention !== undefined) !== plainAbstains) {
                    fail(label, `plain abstention ${plain.abstention?.kind}`);
                  }
                  if (
                    !plainAbstains &&
                    plain.candidates.length !==
                      Math.min(top, cheaper.filter(inWindow).length)
                  ) {
                    fail(
                      label,
                      `plain list ${ids(plain).join(",")} is incomplete`,
                    );
                  }

                  const withNewer = shortlist([step], catalog, {
                    ...options,
                    includeNewer: true,
                  })[0]!;
                  const listed = ids(withNewer);
                  const cheaperPart = listed.filter((id) => {
                    const price = byId.get(id)!.price;
                    return (
                      price !== null &&
                      recordedPrice !== null &&
                      price < recordedPrice
                    );
                  });
                  const newerPart = listed.slice(cheaperPart.length);
                  if (
                    JSON.stringify(listed.slice(0, cheaperPart.length)) !==
                    JSON.stringify(cheaperPart)
                  ) {
                    fail(
                      label,
                      `cheaper models do not lead ${listed.join(",")}`,
                    );
                  }
                  if (
                    JSON.stringify(cheaperPart) !== JSON.stringify(ids(plain))
                  ) {
                    fail(
                      label,
                      `cheaper list ${cheaperPart.join(",")} differs from ${ids(plain).join(",")}`,
                    );
                  }
                  for (const id of newerPart) {
                    const item = byId.get(id)!;
                    if (!newerBeforeWindow.includes(item) || !inWindow(item)) {
                      fail(
                        label,
                        `newer list holds ${id}, which is not newer, priced at or above the recorded price and inside the window`,
                      );
                    }
                  }
                  const withNewerAbstains =
                    plainAbstains && newerBeforeWindow.length === 0;
                  if (
                    (withNewer.abstention !== undefined) !==
                    withNewerAbstains
                  ) {
                    fail(
                      label,
                      `includeNewer abstention ${withNewer.abstention?.kind}`,
                    );
                  }
                  if (
                    !withNewerAbstains &&
                    newerPart.length !==
                      Math.min(top, newerBeforeWindow.filter(inWindow).length)
                  ) {
                    fail(
                      label,
                      `newer list ${newerPart.join(",")} is incomplete`,
                    );
                  }
                  if (newerPart.length > 0) newerListed += 1;

                  const named = shortlist([step], catalog, {
                    ...options,
                    named: pair.map(({ id }) => id),
                    includeNewer: true,
                  })[0]!;
                  if (recordedPrice === null) {
                    // A step whose recorded model has no price abstains, so it
                    // names no model as left out.
                    if (named.abstention?.kind !== "no-priced-candidates") {
                      fail(
                        label,
                        "named list did not abstain on an unpriced recorded model",
                      );
                    }
                  } else {
                    if (named.abstention !== undefined) {
                      fail(
                        label,
                        `named list abstained: ${named.abstention.kind}`,
                      );
                    }
                    for (const item of pair) {
                      const usable =
                        item.allowed && item.price !== null && freeOk(item);
                      const returned = ids(named).includes(item.id);
                      const reason = named.namedCandidatesLeftOut?.find(
                        ({ modelId }) => modelId === item.id,
                      )?.reason;
                      if (returned !== usable) {
                        fail(label, `named ${item.id} returned ${returned}`);
                      }
                      if (
                        !returned &&
                        (reason === undefined || reason === "")
                      ) {
                        fail(
                          label,
                          `named ${item.id} was left out with no reason`,
                        );
                      }
                      if (returned && reason !== undefined) {
                        fail(
                          label,
                          `named ${item.id} was returned and left out`,
                        );
                      }
                      if (returned && item.price! >= recordedPrice) {
                        namedAtOrAbovePrice += 1;
                      }
                    }
                  }

                  const namedA = shortlist([step], catalog, {
                    ...options,
                    named: [a.id],
                  })[0]!;
                  const expectedA =
                    recordedPrice !== null &&
                    a.allowed &&
                    a.price !== null &&
                    freeOk(a)
                      ? [a.id]
                      : [];
                  if (
                    JSON.stringify(ids(namedA)) !== JSON.stringify(expectedA)
                  ) {
                    fail(
                      label,
                      `naming ${a.id} alone returned ${ids(namedA).join(",")}`,
                    );
                  }
                }
              }
            }
          }
        }
      }
    }

    expect(failures).toEqual([]);
    expect(cases).toBe(40 * 40 * 4 * 2 * 2 * windows.length * tops.length);
    expect(newerListed).toBeGreaterThan(0);
    expect(namedAtOrAbovePrice).toBeGreaterThan(0);
  });
});

// Real price points where two models share one list price and their raw
// blends differ only by floating-point noise. A same-price model is not
// cheaper, so only --include-newer or a named candidate brings it in.
describe("shortlist at the same list price", () => {
  const pairs = [
    [
      { input: 0.000_000_14, output: 0.000_000_28 },
      { input: 0.000_000_1, output: 0.000_000_4 },
    ],
    [
      { input: 0.000_000_5, output: 0.000_002_5 },
      { input: 0.000_000_6, output: 0.000_002_2 },
    ],
    [
      { input: 0.000_001, output: 0.000_005 },
      { input: 0.000_001_5, output: 0.000_003_5 },
    ],
  ] as const;
  const entry = (
    id: string,
    pricing: { input: number; output: number },
    releasedAt: number,
  ): ModelCatalogEntry => ({
    id,
    family: "vendor",
    contextLength: 1_000,
    pricing,
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt,
  });

  it("leaves a same-price model out by default and takes it when newer or named, in both directions", () => {
    let checked = 0;
    for (const pair of pairs) {
      for (const [recorded, candidate] of [pair, [pair[1], pair[0]]]) {
        const catalog = [
          entry("vendor/current", recorded, 2),
          entry("vendor/same", candidate, 3),
        ];
        const listed = (options: Parameters<typeof shortlist>[2]) =>
          shortlist([step], catalog, {
            releasedWithin: { since: 1 },
            ...options,
          })[0]!.candidates.map(({ id }) => id);
        expect(listed({})).toEqual([]);
        expect(listed({ includeNewer: true })).toEqual(["vendor/same"]);
        expect(listed({ named: ["vendor/same"] })).toEqual(["vendor/same"]);
        checked += 1;
      }
    }
    expect(checked).toBe(6);
  });
});

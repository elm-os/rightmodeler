import { describe, expect, it } from "vitest";

import {
  blendedPrice,
  costsMoreThanRecorded,
  type ModelPricing,
} from "./catalog.js";

describe("costsMoreThanRecorded", () => {
  it("compares blended list prices, three input tokens to one output token", () => {
    expect(
      costsMoreThanRecorded({ input: 1, output: 4 }, { input: 1, output: 3 }),
    ).toBe(true);
    expect(
      costsMoreThanRecorded({ input: 1, output: 3 }, { input: 1, output: 4 }),
    ).toBe(false);
    // Same blended price (1.5) from different input and output splits.
    expect(
      costsMoreThanRecorded({ input: 1, output: 3 }, { input: 2, output: 0 }),
    ).toBe(false);
    expect(
      costsMoreThanRecorded({ input: 2, output: 0 }, { input: 1, output: 3 }),
    ).toBe(false);
    // Output price alone can make a candidate cost more.
    expect(
      costsMoreThanRecorded({ input: 1, output: 9 }, { input: 2, output: 1 }),
    ).toBe(true);
  });

  it("is unknown when either price is missing", () => {
    for (const missing of [null, undefined]) {
      expect(costsMoreThanRecorded(missing, { input: 1, output: 1 })).toBe(
        undefined,
      );
      expect(costsMoreThanRecorded({ input: 1, output: 1 }, missing)).toBe(
        undefined,
      );
      expect(costsMoreThanRecorded(missing, missing)).toBe(undefined);
    }
  });

  it("exhaustive: over every pair of prices in a small grid, it is true exactly when the candidate's blended price is higher", () => {
    const values = [0, 0.5, 1, 2, 3];
    const prices: (ModelPricing | null | undefined)[] = [null, undefined];
    for (const input of values) {
      for (const output of values) prices.push({ input, output });
    }
    let cases = 0;
    for (const candidate of prices) {
      for (const recorded of prices) {
        cases += 1;
        const result = costsMoreThanRecorded(candidate, recorded);
        if (!candidate || !recorded) {
          expect(result).toBe(undefined);
          continue;
        }
        const candidateBlend = 3 * candidate.input + candidate.output;
        const recordedBlend = 3 * recorded.input + recorded.output;
        expect(result, JSON.stringify({ candidate, recorded })).toBe(
          candidateBlend > recordedBlend,
        );
        // Never both ways, and an equal price never costs more.
        if (result) {
          expect(costsMoreThanRecorded(recorded, candidate)).toBe(false);
        }
      }
    }
    expect(cases).toBe(27 * 27);
  });
});

// Real price points from a gateway's model list where two models share one
// list price and their raw blends differ only by floating-point noise.
const samePricePairs = [
  {
    blended: 1.75e-7,
    noisy: { input: 0.000_000_14, output: 0.000_000_28 },
    exact: { input: 0.000_000_1, output: 0.000_000_4 },
  },
  {
    blended: 0.000_001,
    noisy: { input: 0.000_000_5, output: 0.000_002_5 },
    exact: { input: 0.000_000_6, output: 0.000_002_2 },
  },
  {
    blended: 0.000_002,
    noisy: { input: 0.000_001, output: 0.000_005 },
    exact: { input: 0.000_001_5, output: 0.000_003_5 },
  },
] as const;

describe("blendedPrice at twelve significant digits", () => {
  it("gives two models at the same list price one price, in both directions", () => {
    for (const { blended, noisy, exact } of samePricePairs) {
      expect(blendedPrice({ pricing: noisy })).toBe(blended);
      expect(blendedPrice({ pricing: exact })).toBe(blended);
      expect(costsMoreThanRecorded(noisy, exact)).toBe(false);
      expect(costsMoreThanRecorded(exact, noisy)).toBe(false);
    }
  });

  it("still tells a real price difference apart", () => {
    const recorded = { input: 0.000_000_1, output: 0.000_000_4 };
    const candidate = { input: 0.000_000_193_8, output: 0.000_000_193_8 };
    expect(blendedPrice({ pricing: candidate })).toBe(1.938e-7);
    expect(costsMoreThanRecorded(candidate, recorded)).toBe(true);
    expect(costsMoreThanRecorded(recorded, candidate)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";

import { costsMoreThanRecorded, type ModelPricing } from "./catalog.js";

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

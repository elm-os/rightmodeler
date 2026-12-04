import type { ModelCatalogEntry, StepShortlist } from "@rightmodeler/replay";
import { describe, expect, it } from "vitest";

import { estimateReplayCost } from "./estimate.js";

const first = model("provider/first", 0.001, 0.002);
const second = model("provider/second", 0.002, 0.003);
const judge = {
  modelId: "provider/judge",
  pricing: { input: 0.0001, output: 0.0002 },
  maxOutputTokens: 100,
};
const candidates: StepShortlist[] = [
  {
    stepId: "step-1",
    candidates: [first, second],
    droppedByTop: 0,
    droppedFreeModels: 0,
    droppedByOutputCeiling: 0,
    droppedByReleaseWindow: 0,
  },
  {
    stepId: "step-2",
    candidates: [first, second],
    droppedByTop: 0,
    droppedFreeModels: 0,
    droppedByOutputCeiling: 0,
    droppedByReleaseWindow: 0,
  },
];

describe("estimateReplayCost", () => {
  it("prices every shortlist cell and the most expensive possible holdout winner", () => {
    const estimate = estimateReplayCost({
      steps: [
        { family: "family", stepId: "step-1" },
        { family: "family", stepId: "step-2" },
      ],
      cases: [
        replayCase("shortlist", "step-1", 100, 10),
        replayCase("shortlist", "step-2", 50, 5),
        replayCase("holdout", "step-1", 200, 20),
        replayCase("holdout", "step-2", 100, 10),
      ],
      candidates,
      judge: () => judge,
      pricier: new Map(),
    });

    expect(estimate.shortlistCostUsd).toBeCloseTo(0.525);
    expect(estimate.holdoutCostUsd).toBeCloseTo(0.69);
    expect(estimate.projectedCostUsd).toBeCloseTo(
      1.215 + estimate.judgeCostUsd,
    );
    expect(estimate.candidateExecutions).toBe(6);
    expect(estimate.judgeCalls).toBe(12);
    expect(estimate).toMatchObject({
      corpusCases: 4,
      shortlistCases: 2,
      holdoutCases: 2,
      shortlist: [
        {
          stepId: "step-1",
          candidateIds: ["provider/first", "provider/second"],
        },
        {
          stepId: "step-2",
          candidateIds: ["provider/first", "provider/second"],
        },
      ],
    });
  });

  it("prices each cell's judge calls at that cell's own judge", () => {
    const otherJudge = {
      modelId: "other/judge",
      pricing: { input: 0.001, output: 0.002 },
      maxOutputTokens: 100,
    };
    const estimate = estimateReplayCost({
      steps: [
        { family: "family", stepId: "step-1" },
        { family: "family", stepId: "step-2" },
      ],
      cases: [
        replayCase("shortlist", "step-1", 100, 10),
        replayCase("shortlist", "step-2", 50, 5),
        replayCase("holdout", "step-1", 200, 20),
        replayCase("holdout", "step-2", 100, 10),
      ],
      candidates,
      judge: (stepId) => (stepId === "step-1" ? judge : otherJudge),
      pricier: new Map(),
    });

    expect(estimate.judgeCostUsd).toBeCloseTo(1.8);
    expect(estimate.judgeCalls).toBe(12);
  });

  it("fails loudly when a case references an unknown step", () => {
    expect(() =>
      estimateReplayCost({
        steps: [],
        cases: [replayCase("shortlist", "missing", 1, 1)],
        candidates: [],
        judge: undefined,
        pricier: new Map(),
      }),
    ).toThrow("unknown step: missing");
  });

  it("fails loudly when a shortlisted candidate has no price", () => {
    expect(() =>
      estimateReplayCost({
        steps: [{ family: "family", stepId: "step-1" }],
        cases: [replayCase("shortlist", "step-1", 1, 1)],
        candidates: [
          {
            stepId: "step-1",
            candidates: [{ ...first, pricing: null }],
            droppedByTop: 0,
            droppedFreeModels: 0,
            droppedByOutputCeiling: 0,
            droppedByReleaseWindow: 0,
          },
        ],
        judge: undefined,
        pricier: new Map(),
      }),
    ).toThrow("Shortlisted candidate has no pricing: provider/first");
  });

  it("omits judge cost when an external evaluator is configured", () => {
    const estimate = estimateReplayCost({
      steps: [],
      cases: [],
      candidates: [],
      judge: undefined,
      pricier: new Map(),
    });

    expect(estimate.judgeCostUsd).toBe(0);
    expect(estimate.judgeCalls).toBe(0);
    expect(
      estimate.exclusions.some((exclusion) =>
        exclusion.includes("Built-in judge"),
      ),
    ).toBe(false);
  });

  describe("judge preference calls for candidates that cost more", () => {
    const steps = [
      { family: "family", stepId: "step-1" },
      { family: "family", stepId: "step-2" },
    ];
    const cases = [
      replayCase("shortlist", "step-1", 100, 10),
      replayCase("shortlist", "step-2", 50, 5),
      replayCase("holdout", "step-1", 200, 20),
      replayCase("holdout", "step-2", 100, 10),
    ];
    const basis =
      "Worst-case candidate reservation from corpus token bounds and current provider catalog pricing; holdout uses the most expensive possible family winner. Judge calls are priced at two calls per replayed cell.";
    const without = estimateReplayCost({
      steps,
      cases,
      candidates,
      judge: () => judge,
      pricier: new Map(),
    });

    it("leaves an estimate with no such candidate unchanged", () => {
      expect(without.basis).toBe(basis);
      expect(without).not.toHaveProperty("preferenceCostUsd");
      expect(without).not.toHaveProperty("preferenceCalls");
      for (const step of without.shortlist) {
        expect(step).not.toHaveProperty("costsMoreCandidateIds");
      }
    });

    it("prices two calls per shortlist case and the costliest held-out candidate, as if every answer differed", () => {
      // Each judge call costs contextTokens * 0.0001 + 100 * 0.0002: 0.03 and
      // 0.025 on the shortlist half, 0.04 and 0.03 on the held-out half.
      const one = estimateReplayCost({
        steps,
        cases,
        candidates,
        judge: () => judge,
        pricier: new Map([["family", new Set(["provider/second"])]]),
      });
      expect(one.preferenceCalls).toBe(8);
      expect(one.preferenceCostUsd).toBeCloseTo(0.11 + 0.14);
      expect(one.projectedCostUsd).toBeCloseTo(without.projectedCostUsd + 0.25);
      expect(one.judgeCostUsd).toBe(without.judgeCostUsd);
      expect(one.judgeCalls).toBe(without.judgeCalls);
      expect(one.basis).toBe(
        `${basis} Judge preference calls for candidates that cost more than the recorded model are priced at two calls per replayed case, as if every answer differed.`,
      );
      expect(one.shortlist.map((step) => step.costsMoreCandidateIds)).toEqual([
        ["provider/second"],
        ["provider/second"],
      ]);

      // Both cost more: every shortlist cell, and one held-out winner.
      const both = estimateReplayCost({
        steps,
        cases,
        candidates,
        judge: () => judge,
        pricier: new Map([
          ["family", new Set(["provider/first", "provider/second"])],
        ]),
      });
      expect(both.preferenceCalls).toBe(12);
      expect(both.preferenceCostUsd).toBeCloseTo(0.22 + 0.14);
    });

    it("makes no preference calls under an external evaluator", () => {
      const estimate = estimateReplayCost({
        steps,
        cases,
        candidates,
        judge: undefined,
        pricier: new Map([["family", new Set(["provider/second"])]]),
      });
      expect(estimate).not.toHaveProperty("preferenceCalls");
      expect(estimate.basis).toBe(basis);
      expect(
        estimate.shortlist.map((step) => step.costsMoreCandidateIds),
      ).toEqual([["provider/second"], ["provider/second"]]);
    });
  });
});

function model(id: string, input: number, output: number): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength: 128_000,
    pricing: { input, output },
    supportsTools: true,
    supportsStructuredOutput: true,
  };
}

function replayCase(
  corpusSplit: "shortlist" | "holdout",
  stepId: string,
  contextTokens: number,
  maxOutputTokens: number,
) {
  return { corpusSplit, stepId, contextTokens, maxOutputTokens } as const;
}

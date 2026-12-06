import { describe, expect, it } from "vitest";
import type { ModelCatalogEntry } from "./provider.js";
import {
  resolveCurrentModel,
  resolveStepModel,
  shortlist,
  type ReplayStep,
} from "./shortlist.js";

// Exhaustive over a small stated domain: the model written in the code is an exact catalog
// id, an id the catalog resolves by its suffix, an id two catalog models share, a lookup key
// the catalog does not know, or unknown (null); the step's cases ran no model, one model the
// catalog lists, one it resolves, one it does not know, or two models. The plan writes a
// traced model only when every case ran one model and it differs from the written one.

function model(id: string, price: number): ModelCatalogEntry {
  return {
    id,
    family: id.split("/")[0]!,
    contextLength: 1_000,
    pricing: { input: price, output: price },
    supportsTools: true,
    supportsStructuredOutput: true,
    releasedAt: 1,
  };
}

const catalog = [
  model("acme/large-1", 3),
  model("acme/small-1", 2),
  model("acme/tiny-1", 1),
  model("beta/mid-1", 2),
  model("gamma/mid-1", 2),
];

const scannedModels = {
  exact: "acme/large-1",
  suffix: "large-1",
  ambiguous: "mid-1",
  absent: "router",
  null: null,
} as const;

const tracedRuns = {
  none: [],
  "in catalog": ["acme/small-1"],
  resolvable: ["small-1"],
  absent: ["enricher"],
  "two models": ["acme/small-1", "acme/tiny-1"],
} as const;

function tracedModel(
  currentModel: string | null,
  models: readonly string[],
): string | undefined {
  return models.length === 1 && models[0] !== currentModel
    ? models[0]
    : undefined;
}

function step(currentModel: string | null, traced?: string): ReplayStep {
  return {
    stepId: "step-1",
    evidenceQuestionId: "question-1",
    currentModel,
    ...(traced === undefined ? {} : { tracedModel: traced }),
    needsTools: false,
    needsStructuredOutput: false,
    observedContextTokens: 64,
    corpusSplit: "shortlist",
  };
}

const cells = Object.entries(scannedModels).flatMap(([scannedKind, scanned]) =>
  Object.entries(tracedRuns).map(([tracedKind, models]) => ({
    scannedKind,
    tracedKind,
    scanned,
    traced: tracedModel(scanned, models),
  })),
);

describe("resolveStepModel (exhaustive)", () => {
  it("differs from resolveCurrentModel only for a lookup key whose cases ran one model the catalog resolves", () => {
    const differing: string[] = [];
    for (const { scannedKind, tracedKind, scanned, traced } of cells) {
      const context = `${scannedKind} x ${tracedKind}`;
      const base = resolveCurrentModel(catalog, scanned);
      const resolved = resolveStepModel(catalog, {
        currentModel: scanned,
        ...(traced === undefined ? {} : { tracedModel: traced }),
      });
      const fromTraces =
        traced === undefined ? undefined : resolveCurrentModel(catalog, traced);
      if (
        scannedKind === "absent" &&
        (fromTraces?.kind === "exact" || fromTraces?.kind === "resolved")
      ) {
        differing.push(context);
        expect(resolved, context).toEqual({ ...fromTraces, source: "traces" });
      } else {
        expect(resolved, context).toEqual(base);
      }
    }
    expect(cells).toHaveLength(25);
    expect(differing).toEqual(["absent x in catalog", "absent x resolvable"]);
  });

  it("shortlists a lookup key against the traced model and leaves every other step as before", () => {
    for (const { scannedKind, tracedKind, scanned, traced } of cells) {
      const context = `${scannedKind} x ${tracedKind}`;
      const [withTraces] = shortlist([step(scanned, traced)], catalog);
      const [without] = shortlist([step(scanned)], catalog);
      const resolved = resolveStepModel(catalog, {
        currentModel: scanned,
        ...(traced === undefined ? {} : { tracedModel: traced }),
      });
      if (resolved.source !== "traces") {
        expect(withTraces, context).toEqual(without);
        continue;
      }
      // The same shortlist as a step that wrote the traced model's catalog id, marked as
      // coming from the traces.
      const [asTraced] = shortlist([step(resolved.model.id)], catalog);
      expect(without!.abstention?.kind, context).toBe("current-model-absent");
      expect(withTraces, context).toEqual({
        ...asTraced,
        resolvedCurrentModelId: "acme/small-1",
        currentModelSource: "traces",
      });
      expect(
        withTraces!.candidates.map(({ id }) => id),
        context,
      ).toEqual(["acme/tiny-1"]);
    }
  });
});

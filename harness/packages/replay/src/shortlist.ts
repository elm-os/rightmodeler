import {
  blendedPrice,
  canonicalModelName,
  catalogFamily,
  compareText,
  withoutFastTiers,
} from "@rightmodeler/core";
import type { ModelCatalogEntry } from "./provider.js";
import type { CorpusSplit } from "@rightmodeler/kernel";

export interface ReplayStep {
  stepId: string;
  evidenceQuestionId: string;
  currentModel: string | null;
  tracedModel?: string;
  needsTools: boolean;
  needsStructuredOutput: boolean;
  observedContextTokens: number;
  recordedMaxOutputTokens?: number;
  corpusSplit: CorpusSplit;
  selectionStage?: string;
}

export interface ShortlistOptions {
  allow?: readonly string[];
  deny?: readonly string[];
  top?: number;
  includeFreeModels?: boolean;
  releasedWithin?: { readonly since: number; readonly before?: number };
  named?: readonly string[];
  includeNewer?: boolean;
}

export interface ShortlistAbstention {
  kind:
    "current-model-absent" | "current-model-ambiguous" | "no-priced-candidates";
  message: string;
}

export interface StepShortlist {
  stepId: string;
  candidates: ModelCatalogEntry[];
  droppedByTop: number;
  droppedFreeModels: number;
  droppedByOutputCeiling: number;
  droppedByReleaseWindow: number;
  resolvedCurrentModelId?: string;
  currentModelSource?: "traces";
  namedCandidatesLeftOut?: readonly { modelId: string; reason: string }[];
  abstention?: ShortlistAbstention;
}

export type CurrentModelResolution =
  | { kind: "exact" | "resolved"; model: ModelCatalogEntry }
  | { kind: "ambiguous"; matches: readonly string[] }
  | { kind: "absent" };

export function resolveCurrentModel(
  catalog: readonly ModelCatalogEntry[],
  currentModel: string | null,
): CurrentModelResolution {
  const exact = catalog.find(({ id }) => id === currentModel);
  if (exact !== undefined) return { kind: "exact", model: exact };
  if (currentModel === null) return { kind: "absent" };
  const suffixMatches = catalog
    .filter(({ id }) => id.endsWith(`/${currentModel}`))
    .map(({ id }) => id);
  const key = canonicalModelName(currentModel);
  const vendor = currentModel.includes("/")
    ? catalogFamily(currentModel)
    : undefined;
  const matches =
    suffixMatches.length > 0
      ? suffixMatches
      : catalog
          .filter(
            ({ id, family }) =>
              canonicalModelName(id) === key &&
              (vendor === undefined || family === vendor),
          )
          .map(({ id }) => id);
  if (matches.length === 1) {
    return {
      kind: "resolved",
      model: catalog.find(({ id }) => id === matches[0])!,
    };
  }
  if (matches.length > 1) return { kind: "ambiguous", matches };
  return { kind: "absent" };
}

// A model written in the code can be a lookup key such as modelFor("router"). When the
// catalog does not know it and the step's cases all ran one model that it does know, that
// model is the current one.
export function resolveStepModel(
  catalog: readonly ModelCatalogEntry[],
  step: { readonly currentModel: string | null; readonly tracedModel?: string },
):
  | (CurrentModelResolution & { readonly source?: undefined })
  | {
      kind: "exact" | "resolved";
      model: ModelCatalogEntry;
      readonly source: "traces";
    } {
  const scanned = resolveCurrentModel(catalog, step.currentModel);
  if (
    scanned.kind !== "absent" ||
    step.currentModel === null ||
    step.tracedModel === undefined
  ) {
    return scanned;
  }
  const traced = resolveCurrentModel(catalog, step.tracedModel);
  return traced.kind === "exact" || traced.kind === "resolved"
    ? { ...traced, source: "traces" as const }
    : scanned;
}

export function shortlist(
  stepRecords: readonly ReplayStep[],
  catalog: readonly ModelCatalogEntry[],
  options: ShortlistOptions = {},
): StepShortlist[] {
  const named =
    options.named === undefined || options.named.length === 0
      ? undefined
      : new Set(options.named);
  const top = named?.size ?? options.top ?? 8;
  if (!Number.isSafeInteger(top) || top < 1) {
    throw new Error("top must be a positive integer");
  }
  const allow =
    options.allow === undefined ? undefined : new Set(options.allow);
  const deny = new Set(options.deny ?? []);
  const window = named === undefined ? options.releasedWithin : undefined;
  const rankable = withoutBatchTiers(withoutFastTiers(catalog));
  const rankableIds = new Set(rankable.map(({ id }) => id));

  return stepRecords.map((step) => {
    if (
      !Number.isSafeInteger(step.observedContextTokens) ||
      step.observedContextTokens < 0
    ) {
      throw new Error("observedContextTokens must be a non-negative integer");
    }
    const resolution = resolveStepModel(catalog, step);
    if (resolution.kind === "ambiguous") {
      return {
        stepId: step.stepId,
        candidates: [],
        droppedByTop: 0,
        droppedFreeModels: 0,
        droppedByOutputCeiling: 0,
        droppedByReleaseWindow: 0,
        abstention: {
          kind: "current-model-ambiguous",
          message: `Recorded model ${step.currentModel} matches more than one catalog model: ${[...resolution.matches].sort().join(", ")}`,
        },
      };
    }
    if (resolution.kind === "absent") {
      return {
        stepId: step.stepId,
        candidates: [],
        droppedByTop: 0,
        droppedFreeModels: 0,
        droppedByOutputCeiling: 0,
        droppedByReleaseWindow: 0,
        abstention: {
          kind: "current-model-absent",
          message: `Current model is absent from the provider catalog: ${step.currentModel ?? "unknown"}`,
        },
      };
    }
    const current = resolution.model;
    const fromTraces = resolution.source === "traces";
    const resolvedCurrentModelId =
      resolution.kind === "resolved" || fromTraces ? current.id : undefined;
    const currentPrice = blendedPrice(current);
    const capable = rankable.filter(
      (candidate) =>
        candidate.id !== current.id &&
        (named === undefined || named.has(candidate.id)) &&
        (allow === undefined || allow.has(candidate.id)) &&
        !deny.has(candidate.id) &&
        (!step.needsTools || candidate.supportsTools) &&
        (!step.needsStructuredOutput || candidate.supportsStructuredOutput) &&
        candidate.contextLength >= step.observedContextTokens,
    );
    const fitsCeiling = (candidate: ModelCatalogEntry): boolean =>
      step.recordedMaxOutputTokens === undefined ||
      candidate.maxOutputTokens === undefined ||
      candidate.maxOutputTokens === null ||
      candidate.maxOutputTokens >= step.recordedMaxOutputTokens;
    const withinCeiling = capable.filter(fitsCeiling);
    const droppedByOutputCeiling = capable.length - withinCeiling.length;
    const unpricedCandidates = withinCeiling.filter(
      (candidate) => blendedPrice(candidate) === null,
    ).length;
    // A named model is tried at any price; the automatic list takes cheaper ones.
    const qualifiedBeforeFreePolicy = withinCeiling.filter((candidate) => {
      const candidatePrice = blendedPrice(candidate);
      return (
        candidatePrice !== null &&
        currentPrice !== null &&
        (named !== undefined || candidatePrice < currentPrice)
      );
    });
    const currentReleasedAt = current.releasedAt;
    // The newer list never holds a zero-priced model: free ones stay behind
    // --include-free on the cheaper list.
    const newer =
      named === undefined &&
      options.includeNewer === true &&
      currentPrice !== null &&
      typeof currentReleasedAt === "number"
        ? withinCeiling.filter((candidate) => {
            const candidatePrice = blendedPrice(candidate);
            return (
              candidatePrice !== null &&
              candidatePrice > 0 &&
              candidatePrice >= currentPrice &&
              typeof candidate.releasedAt === "number" &&
              candidate.releasedAt > currentReleasedAt
            );
          })
        : [];
    const droppedFreeModels = options.includeFreeModels
      ? 0
      : qualifiedBeforeFreePolicy.filter(
          (candidate) => blendedPrice(candidate) === 0,
        ).length;
    const qualified = qualifiedBeforeFreePolicy.filter(
      (candidate) => options.includeFreeModels || blendedPrice(candidate) !== 0,
    );
    // An unpriced model might be the cheaper one, but that cannot hide a
    // newer model the step can still try.
    if (
      qualified.length === 0 &&
      newer.length === 0 &&
      (currentPrice === null || (named === undefined && unpricedCandidates > 0))
    ) {
      return {
        stepId: step.stepId,
        candidates: [],
        droppedByTop: 0,
        droppedFreeModels,
        droppedByOutputCeiling,
        droppedByReleaseWindow: 0,
        ...(resolvedCurrentModelId === undefined
          ? {}
          : { resolvedCurrentModelId }),
        ...(fromTraces ? { currentModelSource: "traces" as const } : {}),
        abstention: {
          kind: "no-priced-candidates",
          message:
            "The provider catalog publishes no per-token pricing, so no candidate can be priced against the current model.",
        },
      };
    }
    const insideWindow = (models: ModelCatalogEntry[]): ModelCatalogEntry[] =>
      window === undefined
        ? models
        : models.filter(
            ({ releasedAt }) =>
              typeof releasedAt === "number" &&
              releasedAt >= window.since &&
              (window.before === undefined || releasedAt < window.before),
          );
    const inWindow = insideWindow(qualified);
    const newerInWindow = insideWindow(newer);
    const ranked =
      window === undefined
        ? inWindow.sort(
            (left, right) =>
              blendedPrice(left)! - blendedPrice(right)! ||
              compareText(left.id, right.id),
          )
        : cheaperAndNewerFirst(inWindow);
    const candidates = [
      ...ranked.slice(0, top),
      ...cheaperAndNewerFirst(newerInWindow).slice(0, top),
    ];
    const leftOutReason = (model: ModelCatalogEntry): string => {
      const price = blendedPrice(model);
      if (model.id === current.id) return "it is the current model";
      if (!rankableIds.has(model.id)) {
        const base = model.id.replace(/(?:-fast|[-:]batch)$/u, "");
        return `it is a service tier of ${base}; name ${base} instead`;
      }
      if ((allow !== undefined && !allow.has(model.id)) || deny.has(model.id)) {
        return "the release policy or the route's model list does not allow it";
      }
      if (step.needsTools && !model.supportsTools) {
        return "it does not support tool calls, which this call site needs";
      }
      if (step.needsStructuredOutput && !model.supportsStructuredOutput) {
        return "it does not support structured output, which this call site needs";
      }
      if (model.contextLength < step.observedContextTokens) {
        return `its context window is smaller than the ${step.observedContextTokens} tokens this call site sent`;
      }
      if (!fitsCeiling(model)) {
        return `its output limit is below the ${step.recordedMaxOutputTokens} tokens this call site needs`;
      }
      if (price === null) return "the catalog gives it no per-token price";
      return "it is zero-priced; pass --include-free to try it";
    };
    const namedCandidatesLeftOut = [...(named ?? [])]
      .filter((modelId) => !candidates.some(({ id }) => id === modelId))
      .map((modelId) => ({
        modelId,
        reason: leftOutReason(catalog.find(({ id }) => id === modelId)!),
      }));
    return {
      stepId: step.stepId,
      candidates,
      droppedByTop:
        Math.max(0, inWindow.length - top) +
        Math.max(0, newerInWindow.length - top),
      droppedFreeModels,
      droppedByOutputCeiling,
      droppedByReleaseWindow:
        qualified.length -
        inWindow.length +
        (newer.length - newerInWindow.length),
      ...(resolvedCurrentModelId === undefined
        ? {}
        : { resolvedCurrentModelId }),
      ...(fromTraces ? { currentModelSource: "traces" as const } : {}),
      ...(namedCandidatesLeftOut.length === 0
        ? {}
        : { namedCandidatesLeftOut }),
    };
  });
}

export function releaseDateCount(
  catalog: readonly ModelCatalogEntry[],
): number | undefined {
  const priced = withoutBatchTiers(withoutFastTiers(catalog)).filter(
    ({ pricing }) => pricing !== null,
  );
  if (priced.length === 0) return undefined;
  return new Set(
    priced
      .map(({ releasedAt }) => releasedAt ?? 0)
      .filter((releasedAt) => releasedAt > 0),
  ).size;
}

function withoutBatchTiers(
  catalog: readonly ModelCatalogEntry[],
): ModelCatalogEntry[] {
  const ids = new Set(catalog.map(({ id }) => id));
  return catalog.filter(
    ({ id }) =>
      !/[-:]batch$/u.test(id) || !ids.has(id.slice(0, -"-batch".length)),
  );
}

// Rounds rank a model behind every model that costs no more and is no older.
function cheaperAndNewerFirst(
  candidates: readonly ModelCatalogEntry[],
): ModelCatalogEntry[] {
  let remaining = [...candidates].sort(
    (left, right) =>
      blendedPrice(left)! - blendedPrice(right)! ||
      (right.releasedAt ?? 0) - (left.releasedAt ?? 0) ||
      compareText(left.id, right.id),
  );
  const ranked: ModelCatalogEntry[] = [];
  while (remaining.length > 0) {
    const later: ModelCatalogEntry[] = [];
    let latest = -Infinity;
    for (const candidate of remaining) {
      const releasedAt = candidate.releasedAt ?? 0;
      if (releasedAt > latest) {
        ranked.push(candidate);
        latest = releasedAt;
      } else {
        later.push(candidate);
      }
    }
    remaining = later;
  }
  return ranked;
}

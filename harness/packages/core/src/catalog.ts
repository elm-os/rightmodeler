export interface ModelPricing {
  input: number;
  output: number;
}

export interface ModelCatalogEntry {
  id: string;
  family: string;
  contextLength: number;
  pricing: ModelPricing | null;
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  releasedAt?: number | null;
  maxOutputTokens?: number | null;
  outputModalities?: readonly string[];
  requiresReasoning?: boolean;
}

export function blendedPrice(
  model: Pick<ModelCatalogEntry, "pricing">,
): number | null {
  if (model.pricing === null) return null;
  // Rounded to twelve significant digits: two prices that differ only by
  // floating-point noise are the same list price, and real list prices
  // differ by far more.
  return Number(
    ((3 * model.pricing.input + model.pricing.output) / 4).toPrecision(12),
  );
}

// The one list-price comparison that decides whether a candidate is report
// only. Unknown when either price is missing, so callers must decide what an
// unknown price means instead of treating it as cheaper.
export function costsMoreThanRecorded(
  candidatePricing: ModelPricing | null | undefined,
  recordedPricing: ModelPricing | null | undefined,
): boolean | undefined {
  const candidate = blendedPrice({ pricing: candidatePricing ?? null });
  const recorded = blendedPrice({ pricing: recordedPricing ?? null });
  if (candidate === null || recorded === null) return undefined;
  return candidate > recorded;
}

export function withoutFastTiers(
  catalog: readonly ModelCatalogEntry[],
): ModelCatalogEntry[] {
  const ids = new Set(catalog.map(({ id }) => id));
  return catalog.filter(
    ({ id }) => !id.endsWith("-fast") || !ids.has(id.slice(0, -"-fast".length)),
  );
}

export function catalogFamily(modelId: string): string {
  const segments = modelId.split("/");
  return segments.length < 2 ? modelId : segments[segments.length - 2]!;
}

export function canonicalModelName(modelId: string): string {
  return modelId
    .split("/")
    .at(-1)!
    .toLowerCase()
    .replace(/-\d{8}$/u, "")
    .replaceAll(".", "-");
}

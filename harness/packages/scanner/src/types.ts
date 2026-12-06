import type { MatcherPlugin, StepIdentityInput } from "@rightmodeler/core";

export type NoiseTier = "precise" | "normal" | "noisy";

export interface CandidateMatch {
  slug: string;
  label: string;
  snippet: string;
  enclosingSymbolPath: string;
  normalizedCallShape: StepIdentityInput["normalizedCallShape"];
  needsTools: boolean;
  needsStructuredOutput: boolean;
  modelId?: string;
  traceKey?: string;
  /**
   * Display metadata only, never part of identity. Set when the call passes a functionId
   * that is not a literal, so the trace key comes from the caller.
   */
  traceKeyFromCaller?: true;
  /** Set when the call's top-level arguments include a tool choice. */
  needsToolChoice?: boolean;
  /** Display metadata only. This value must never participate in identity. */
  line: number;
  /**
   * Display metadata only, never part of identity. Marks a candidate found only by a
   * detection rule added in this release, so it orders after the calls found before.
   */
  extension?: boolean;
}

export interface Matcher extends MatcherPlugin {
  readonly slug: string;
  readonly description: string;
  readonly noiseTier: NoiseTier;
  readonly filePatterns: readonly string[];
  readonly examples: readonly string[];
  /** Set when the matcher reads a literal telemetry functionId into `traceKey`. */
  readonly readsTraceKey?: true;
  match(
    content: string,
    filePath: string,
    searchable?: string,
  ): CandidateMatch[];
}

export interface NormalizedStepInput {
  readonly model: string;
  readonly trajectoryId?: string;
  readonly stepIndex?: number;
  readonly caseId?: string;
  readonly family?: string;
}

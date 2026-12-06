import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import {
  computeStepId,
  stepRecordSchema,
  type StepRecord,
} from "@rightmodeler/core";

import { IGNORED_DIRECTORIES } from "./ignored-directories.js";
import { MatcherRegistry } from "./matcher-registry.js";
import { maskSource } from "./matchers/utils.js";
import { matchesFilePatterns } from "./path-pattern.js";
import type { CandidateMatch, Matcher } from "./types.js";

export interface ScanSkip {
  readonly path: string;
  readonly matcherSlug?: string;
  readonly reason: string;
}

export interface ScanCollapse {
  readonly path: string;
  readonly kept: CandidateMatch;
  readonly dropped: CandidateMatch[];
}

export interface ScanResult {
  readonly records: StepRecord[];
  readonly skipped: ScanSkip[];
  readonly collapsed: ScanCollapse[];
}

function sourceFiles(rootDir: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name))
          visit(join(directory, entry.name));
      } else if (entry.isFile()) {
        files.push(join(directory, entry.name));
      }
    }
  };
  visit(rootDir);
  return files.sort();
}

function candidateKey(candidate: CandidateMatch): string {
  return JSON.stringify([
    candidate.slug,
    candidate.normalizedCallShape,
    candidate.enclosingSymbolPath,
  ]);
}

function capabilityRequirements(candidate: CandidateMatch): string[] {
  const requirements: string[] = [];
  if (candidate.needsStructuredOutput) requirements.push("structured_output");
  if (candidate.needsTools) requirements.push("tools");
  if (candidate.needsToolChoice === true) requirements.push("tool_choice");
  return requirements;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Same-shape calls in one enclosing symbol share one identity key. The first keeps the
// historical stepId; a later one stays a separate call site only when its literal
// functionId tells it apart, and otherwise collapses into the call it matches.
export function identifyCandidates(
  candidates: readonly CandidateMatch[],
  {
    projectId,
    normalizedPath,
  }: { readonly projectId: string; readonly normalizedPath: string },
): {
  identified: { candidate: CandidateMatch; stepId: string }[];
  collapsed: { kept: CandidateMatch; dropped: CandidateMatch[] }[];
} {
  const stepId = (candidate: CandidateMatch, traceKey?: string): string =>
    computeStepId({
      projectId,
      normalizedPath,
      enclosingSymbolPath: candidate.enclosingSymbolPath,
      normalizedCallShape: candidate.normalizedCallShape,
      traceKey,
    });
  const groups = new Map<string, CandidateMatch[]>();
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    groups.set(key, [...(groups.get(key) ?? []), candidate]);
  }
  const stepIds = new Map<CandidateMatch, string>();
  const collapsed: { kept: CandidateMatch; dropped: CandidateMatch[] }[] = [];
  for (const group of groups.values()) {
    // Calls found by a rule added in this release order last, so they never take the
    // historical stepId from a call that earlier releases found.
    const ordered = [
      ...group.filter((candidate) => candidate.extension !== true),
      ...group.filter((candidate) => candidate.extension === true),
    ];
    const first = ordered[0]!;
    stepIds.set(first, stepId(first));
    const kept = [first];
    const dropped = new Map<CandidateMatch, CandidateMatch[]>();
    for (const candidate of ordered.slice(1)) {
      const owner =
        candidate.traceKey === undefined
          ? first
          : kept.find(({ traceKey }) => traceKey === candidate.traceKey);
      if (owner === undefined) {
        kept.push(candidate);
        stepIds.set(candidate, stepId(candidate, candidate.traceKey));
      } else {
        dropped.set(owner, [...(dropped.get(owner) ?? []), candidate]);
      }
    }
    for (const [owner, members] of dropped) {
      collapsed.push({ kept: owner, dropped: members });
    }
  }
  return {
    identified: candidates.flatMap((candidate) => {
      const id = stepIds.get(candidate);
      return id === undefined ? [] : [{ candidate, stepId: id }];
    }),
    collapsed,
  };
}

export function scanContent(
  normalizedPath: string,
  content: string,
  matchers: readonly Matcher[],
  projectId: string,
): Pick<ScanResult, "records" | "skipped" | "collapsed"> {
  const normalizedContent = content.replaceAll("\r\n", "\n");
  const searchable = maskSource(normalizedContent, normalizedPath);
  const contentHash = createHash("sha256")
    .update(normalizedContent)
    .digest("hex");
  const skipped: ScanSkip[] = [];
  const candidates: CandidateMatch[] = [];

  for (const matcher of matchers) {
    if (!matchesFilePatterns(normalizedPath, matcher.filePatterns)) continue;
    try {
      candidates.push(
        ...matcher.match(normalizedContent, normalizedPath, searchable),
      );
    } catch (error) {
      skipped.push({
        path: normalizedPath,
        matcherSlug: matcher.slug,
        reason: message(error),
      });
    }
  }

  const { identified, collapsed } = identifyCandidates(candidates, {
    projectId,
    normalizedPath,
  });
  const records = identified.map(({ candidate, stepId }) =>
    stepRecordSchema.parse({
      stepId,
      callSite: {
        path: normalizedPath,
        line: candidate.line,
        matcherSlug: candidate.slug,
      },
      family: candidate.traceKey ?? candidate.slug,
      replayMode: "single_shot",
      prefixProvenance: "unknown",
      riskTier: "normal",
      capabilityRequirements: capabilityRequirements(candidate),
      evaluatorLadder: [],
      currentModel: candidate.modelId ?? null,
      ...(candidate.traceKey === undefined
        ? {}
        : { traceKey: candidate.traceKey }),
      ...(candidate.traceKeyFromCaller === true
        ? { traceKeyFromCaller: true }
        : {}),
      observedCostUsd: 0,
      downstreamStepIds: [],
      candidates: [],
      analysisHistory: [],
      status: "pending",
      contentHash,
    }),
  );
  // Only a matcher that reads a functionId can act on the advice to add one; the
  // duplicates of every other matcher collapse silently, as before.
  const advisable = new Set(
    matchers
      .filter((matcher) => matcher.readsTraceKey === true)
      .map((matcher) => matcher.slug),
  );
  return {
    records,
    skipped,
    collapsed: collapsed
      .filter(({ kept }) => advisable.has(kept.slug))
      .map((group) => ({ path: normalizedPath, ...group })),
  };
}

export function scanRepository(
  rootDir: string,
  registry: MatcherRegistry,
  projectId: string,
): ScanResult {
  const absoluteRoot = resolve(rootDir);
  const records: StepRecord[] = [];
  const skipped: ScanSkip[] = [];
  const collapsed: ScanCollapse[] = [];
  const matchers = registry.getAll();

  for (const absolutePath of sourceFiles(absoluteRoot)) {
    const normalizedPath = relative(absoluteRoot, absolutePath)
      .split(sep)
      .join("/");
    if (
      !matchers.some((matcher) =>
        matchesFilePatterns(normalizedPath, matcher.filePatterns),
      )
    ) {
      continue;
    }
    let content: string;
    try {
      content = readFileSync(absolutePath, "utf8");
    } catch (error) {
      skipped.push({ path: normalizedPath, reason: message(error) });
      continue;
    }
    const result = scanContent(normalizedPath, content, matchers, projectId);
    records.push(...result.records);
    skipped.push(...result.skipped);
    collapsed.push(...result.collapsed);
  }

  return {
    records: records.sort(
      (left, right) =>
        left.callSite.path.localeCompare(right.callSite.path) ||
        left.callSite.line - right.callSite.line ||
        left.callSite.matcherSlug.localeCompare(right.callSite.matcherSlug),
    ),
    skipped,
    collapsed,
  };
}

export function scan(
  rootDir: string,
  registry: MatcherRegistry,
  projectId: string,
): StepRecord[] {
  return scanRepository(rootDir, registry, projectId).records;
}

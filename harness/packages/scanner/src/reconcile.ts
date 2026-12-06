import { computeCallerKeyStepId, type StepRecord } from "@rightmodeler/core";

import type { NormalizedStepInput } from "./types.js";

export const AMBIGUOUS_MODEL_ID_REASON =
  "multiple_call_sites_share_model_id" as const;
export const AMBIGUOUS_TRACE_KEY_REASON =
  "multiple_call_sites_share_trace_key" as const;

export type ReconciliationStatus = "matched" | "ambiguous" | "unmatched";
export type TraceBindingVia =
  "trajectory_position" | "trace_key" | "model" | "caller_key";

export interface ReconciledTraceStep<T extends NormalizedStepInput> {
  readonly normalizedStep: T;
  readonly traceIndex: number;
  readonly status: ReconciliationStatus;
  readonly stepId?: string;
  readonly candidateStepIds?: readonly string[];
  readonly reason?:
    typeof AMBIGUOUS_MODEL_ID_REASON | typeof AMBIGUOUS_TRACE_KEY_REASON;
  readonly via?: TraceBindingVia;
}

export interface ReconciledCallSite {
  readonly stepRecord: StepRecord;
  readonly status: ReconciliationStatus;
  readonly traceIndexes: readonly number[];
  readonly reason?:
    typeof AMBIGUOUS_MODEL_ID_REASON | typeof AMBIGUOUS_TRACE_KEY_REASON;
}

export interface CaseStepLink {
  readonly caseId: string;
  readonly stepId: string;
}

export interface ReconciliationResult<T extends NormalizedStepInput> {
  readonly traceSteps: readonly ReconciledTraceStep<T>[];
  readonly callSites: readonly ReconciledCallSite[];
  readonly caseStepLinks: readonly CaseStepLink[];
  readonly unmatchedTraceSteps: readonly ReconciledTraceStep<T>[];
  readonly unmatchedCallSites: readonly ReconciledCallSite[];
  readonly ambiguousTraceSteps: readonly ReconciledTraceStep<T>[];
  readonly ambiguousCallSites: readonly ReconciledCallSite[];
}

/** True when some trace step names a call site by its literal telemetry functionId. */
export function traceKeyJoin(
  normalizedSteps: readonly NormalizedStepInput[],
  stepRecords: readonly StepRecord[],
): boolean {
  return stepRecords.some(
    (record) =>
      record.traceKey !== undefined &&
      normalizedSteps.some((step) => step.family === record.traceKey),
  );
}

function canJoinByTrajectoryPosition<T extends NormalizedStepInput>(
  normalizedSteps: readonly T[],
  stepRecords: readonly StepRecord[],
): boolean {
  // A functionId names the call site; position is only a guess when nothing names it.
  if (
    stepRecords.length === 0 ||
    traceKeyJoin(normalizedSteps, stepRecords) ||
    !stepRecords.every(({ currentModel }) => currentModel === null)
  ) {
    return false;
  }

  const indexesByTrajectory = new Map<string, number[]>();
  for (const step of normalizedSteps) {
    if (
      step.trajectoryId === undefined ||
      step.stepIndex === undefined ||
      !Number.isInteger(step.stepIndex) ||
      step.stepIndex < 0
    ) {
      return false;
    }
    const indexes = indexesByTrajectory.get(step.trajectoryId) ?? [];
    indexes.push(step.stepIndex);
    indexesByTrajectory.set(step.trajectoryId, indexes);
  }

  return (
    indexesByTrajectory.size > 0 &&
    [...indexesByTrajectory.values()].every(
      (indexes) =>
        indexes.length === stepRecords.length &&
        [...indexes]
          .sort((left, right) => left - right)
          .every((stepIndex, expectedIndex) => stepIndex === expectedIndex),
    )
  );
}

function enrichCallSites<T extends NormalizedStepInput>(
  traceSteps: readonly ReconciledTraceStep<T>[],
  stepRecords: readonly StepRecord[],
): Map<string, StepRecord> {
  const modelsByStep = new Map<string, Set<string>>();
  const downstreamByStep = new Map<string, Set<string>>();
  const firstInEveryTrajectory = new Map<string, boolean>();
  const stepsByTrajectory = new Map<string, ReconciledTraceStep<T>[]>();

  for (const traceStep of traceSteps) {
    // Sites that share a functionId run the same model as far as the traces can tell.
    if (
      traceStep.status === "ambiguous" &&
      traceStep.reason === AMBIGUOUS_TRACE_KEY_REASON
    ) {
      for (const stepId of traceStep.candidateStepIds!) {
        const models = modelsByStep.get(stepId) ?? new Set<string>();
        models.add(traceStep.normalizedStep.model);
        modelsByStep.set(stepId, models);
      }
    }
    if (traceStep.status !== "matched" || traceStep.stepId === undefined) {
      continue;
    }
    const models = modelsByStep.get(traceStep.stepId) ?? new Set<string>();
    models.add(traceStep.normalizedStep.model);
    modelsByStep.set(traceStep.stepId, models);

    if (
      traceStep.normalizedStep.trajectoryId !== undefined &&
      traceStep.normalizedStep.stepIndex !== undefined
    ) {
      const trajectory =
        stepsByTrajectory.get(traceStep.normalizedStep.trajectoryId) ?? [];
      trajectory.push(traceStep);
      stepsByTrajectory.set(traceStep.normalizedStep.trajectoryId, trajectory);
    }
  }

  for (const trajectory of stepsByTrajectory.values()) {
    trajectory.sort(
      (left, right) =>
        left.normalizedStep.stepIndex! - right.normalizedStep.stepIndex! ||
        left.traceIndex - right.traceIndex,
    );
    for (const [index, traceStep] of trajectory.entries()) {
      const stepId = traceStep.stepId!;
      firstInEveryTrajectory.set(
        stepId,
        (firstInEveryTrajectory.get(stepId) ?? true) &&
          traceStep.normalizedStep.stepIndex === 0,
      );
      const downstream = downstreamByStep.get(stepId) ?? new Set<string>();
      for (const later of trajectory.slice(index + 1)) {
        if (
          later.stepId !== undefined &&
          later.stepId !== stepId &&
          later.normalizedStep.stepIndex! > traceStep.normalizedStep.stepIndex!
        ) {
          downstream.add(later.stepId);
        }
      }
      downstreamByStep.set(stepId, downstream);
    }
  }

  return new Map(
    stepRecords.map((record) => {
      const models = modelsByStep.get(record.stepId);
      const downstream = downstreamByStep.get(record.stepId);
      const alwaysFirst = firstInEveryTrajectory.get(record.stepId);
      return [
        record.stepId,
        {
          ...record,
          currentModel:
            record.currentModel === null && models?.size === 1
              ? [...models][0]!
              : record.currentModel,
          downstreamStepIds:
            downstream === undefined
              ? record.downstreamStepIds
              : [...downstream],
          prefixProvenance:
            alwaysFirst === undefined
              ? record.prefixProvenance
              : alwaysFirst
                ? "external"
                : "model_authored",
        },
      ];
    }),
  );
}

function append<V>(groups: Map<string, V[]>, key: string, value: V): void {
  const group = groups.get(key);
  if (group === undefined) groups.set(key, [value]);
  else group.push(value);
}

function groupBy(
  records: readonly StepRecord[],
  key: (record: StepRecord) => string | null | undefined,
): Map<string, StepRecord[]> {
  const groups = new Map<string, StepRecord[]>();
  for (const record of records) {
    const value = key(record);
    if (value !== null && value !== undefined) append(groups, value, record);
  }
  return groups;
}

function joinCandidates<T extends NormalizedStepInput>(
  normalizedStep: T,
  traceIndex: number,
  candidates: readonly StepRecord[],
  reason: typeof AMBIGUOUS_MODEL_ID_REASON | typeof AMBIGUOUS_TRACE_KEY_REASON,
  via: TraceBindingVia,
): ReconciledTraceStep<T> {
  if (candidates.length === 1) {
    return {
      normalizedStep,
      traceIndex,
      status: "matched",
      stepId: candidates[0]!.stepId,
      via,
    };
  }
  return {
    normalizedStep,
    traceIndex,
    status: "ambiguous",
    candidateStepIds: candidates.map(({ stepId }) => stepId).sort(),
    reason,
    via,
  };
}

export function reconcile<T extends NormalizedStepInput>(
  normalizedSteps: readonly T[],
  stepRecords: readonly StepRecord[],
): ReconciliationResult<T> {
  const sitesByModel = groupBy(stepRecords, (record) => record.currentModel);
  const sitesByTraceKey = groupBy(stepRecords, (record) => record.traceKey);

  const joinByTrajectoryPosition = canJoinByTrajectoryPosition(
    normalizedSteps,
    stepRecords,
  );

  const traceSteps = normalizedSteps.map(
    (normalizedStep, traceIndex): ReconciledTraceStep<T> => {
      if (joinByTrajectoryPosition) {
        return {
          normalizedStep,
          traceIndex,
          status: "matched",
          stepId: stepRecords[normalizedStep.stepIndex!]!.stepId,
          via: "trajectory_position",
        };
      }
      const keyed =
        normalizedStep.family === undefined
          ? []
          : (sitesByTraceKey.get(normalizedStep.family) ?? []);
      if (keyed.length > 0) {
        const sameModel = keyed.filter(
          ({ currentModel }) => currentModel === normalizedStep.model,
        );
        return joinCandidates(
          normalizedStep,
          traceIndex,
          sameModel.length > 0 ? sameModel : keyed,
          AMBIGUOUS_TRACE_KEY_REASON,
          "trace_key",
        );
      }
      const candidates = sitesByModel.get(normalizedStep.model) ?? [];
      if (candidates.length === 0) {
        return { normalizedStep, traceIndex, status: "unmatched" };
      }
      return joinCandidates(
        normalizedStep,
        traceIndex,
        candidates,
        AMBIGUOUS_MODEL_ID_REASON,
        "model",
      );
    },
  );

  const matchedIndexes = new Map<string, number[]>();
  const ambiguousSteps = new Map<string, ReconciledTraceStep<T>[]>();
  for (const traceStep of traceSteps) {
    if (traceStep.status === "matched") {
      append(matchedIndexes, traceStep.stepId!, traceStep.traceIndex);
    } else if (traceStep.status === "ambiguous") {
      for (const stepId of traceStep.candidateStepIds!) {
        append(ambiguousSteps, stepId, traceStep);
      }
    }
  }

  const enrichedByStepId = enrichCallSites(traceSteps, stepRecords);
  const callSites = stepRecords.map((original): ReconciledCallSite => {
    const stepRecord = enrichedByStepId.get(original.stepId)!;
    const matched = matchedIndexes.get(original.stepId);
    if (matched !== undefined) {
      return { stepRecord, status: "matched", traceIndexes: matched };
    }
    const ambiguous = ambiguousSteps.get(original.stepId);
    if (ambiguous !== undefined) {
      return {
        stepRecord,
        status: "ambiguous",
        traceIndexes: ambiguous.map(({ traceIndex }) => traceIndex),
        reason: ambiguous[0]!.reason!,
      };
    }
    return { stepRecord, status: "unmatched", traceIndexes: [] };
  });

  const caseStepLinks = traceSteps.flatMap((step) =>
    step.status === "matched" &&
    step.stepId !== undefined &&
    step.normalizedStep.caseId !== undefined
      ? [{ caseId: step.normalizedStep.caseId, stepId: step.stepId }]
      : [],
  );

  return {
    traceSteps,
    callSites,
    caseStepLinks,
    unmatchedTraceSteps: traceSteps.filter(
      ({ status }) => status === "unmatched",
    ),
    unmatchedCallSites: callSites.filter(
      ({ status }) => status === "unmatched",
    ),
    ambiguousTraceSteps: traceSteps.filter(
      ({ status }) => status === "ambiguous",
    ),
    ambiguousCallSites: callSites.filter(
      ({ status }) => status === "ambiguous",
    ),
  };
}

export interface CallerKeyResult<T extends NormalizedStepInput> {
  /** One record per traced family and caller site, after the scanned ones. */
  readonly records: readonly StepRecord[];
  /** The base trace steps with the rebound ones replaced, then rebound steps the base did not see. */
  readonly traceSteps: readonly ReconciledTraceStep<T>[];
}

// The corpus files a step without a family under this name.
const UNCLASSIFIED_FAMILY = "unclassified";

/**
 * Gives a traced family a step of its own at each call site that takes its functionId from the
 * caller, when no literal functionId names the family and it has fewer than two call sites of its
 * own. Only caller sites that no family left alone and no step without a family is matched to
 * count, and a family gets derived records only when at least one of its steps is rebound onto
 * them. `normalizedSteps` holds every trace step; `base` is `reconcile()` over some of the same
 * step objects and is never changed for a family this pass leaves alone.
 */
export function bindCallerKeys<T extends NormalizedStepInput>(
  normalizedSteps: readonly T[],
  stepRecords: readonly StepRecord[],
  base: ReconciliationResult<T>,
): CallerKeyResult<T> {
  const callerSites = stepRecords.filter(
    ({ traceKeyFromCaller }) => traceKeyFromCaller === true,
  );
  if (callerSites.length === 0) {
    return { records: [], traceSteps: base.traceSteps };
  }
  const literalKeys = new Set(
    stepRecords.flatMap(({ traceKey }) =>
      traceKey === undefined ? [] : [traceKey],
    ),
  );
  const keyedStepIds = new Set(
    stepRecords.flatMap(({ stepId, traceKey }) =>
      traceKey === undefined ? [] : [stepId],
    ),
  );
  const baseByStep = new Map(
    base.traceSteps.map((traceStep) => [traceStep.normalizedStep, traceStep]),
  );
  const reachedStepIds = (step: T): readonly string[] => {
    const traceStep = baseByStep.get(step);
    return traceStep?.status === "matched"
      ? [traceStep.stepId!]
      : traceStep?.status === "ambiguous"
        ? traceStep.candidateStepIds!
        : [];
  };

  // As in planning, a case is placed on an unkeyed site only when no other family reaches it.
  const familiesBySite = new Map<string, Set<string>>();
  for (const traceStep of base.traceSteps) {
    if (traceStep.status !== "matched" || keyedStepIds.has(traceStep.stepId!)) {
      continue;
    }
    const families = familiesBySite.get(traceStep.stepId!) ?? new Set();
    families.add(traceStep.normalizedStep.family ?? UNCLASSIFIED_FAMILY);
    familiesBySite.set(traceStep.stepId!, families);
  }
  const ownSites = new Map<string, number>();
  for (const families of familiesBySite.values()) {
    if (families.size === 1) {
      const [family] = families;
      ownSites.set(family!, (ownSites.get(family!) ?? 0) + 1);
    }
  }

  // A caller site that a family left alone or a step without a family is matched to is
  // protected: it gets no derived record and keeps every binding, or planning would stop
  // seeing it shared and that family would gain it.
  const leftAlone = (family: string | undefined) =>
    family === undefined ||
    family === UNCLASSIFIED_FAMILY ||
    (ownSites.get(family) ?? 0) >= 2;
  const protectedSites = new Set(
    base.traceSteps.flatMap((traceStep) =>
      traceStep.status === "matched" &&
      leftAlone(traceStep.normalizedStep.family)
        ? [traceStep.stepId!]
        : [],
    ),
  );
  const openSites = callerSites.filter(
    ({ stepId }) => !protectedSites.has(stepId),
  );

  const stepsByFamily = new Map<string, { step: T; traceIndex: number }[]>();
  for (const [index, step] of normalizedSteps.entries()) {
    if (
      step.family !== undefined &&
      step.family !== UNCLASSIFIED_FAMILY &&
      !literalKeys.has(step.family)
    ) {
      append(stepsByFamily, step.family, {
        step,
        traceIndex: baseByStep.get(step)?.traceIndex ?? index,
      });
    }
  }

  const records: StepRecord[] = [];
  const rebound = new Map<T, ReconciledTraceStep<T>>();
  for (const family of [...stepsByFamily.keys()].sort()) {
    // Two call sites of its own already give the family a verdict there, so it stays put.
    if ((ownSites.get(family) ?? 0) >= 2) continue;
    const steps = stepsByFamily.get(family)!;
    const reached = new Set(steps.flatMap(({ step }) => reachedStepIds(step)));
    const sites =
      reached.size === 0
        ? openSites
        : openSites.filter(({ stepId }) => reached.has(stepId));
    if (sites.length === 0) continue;
    const siteIds = new Set(sites.map(({ stepId }) => stepId));
    const moved = steps.filter(({ step }) =>
      reachedStepIds(step).every((stepId) => siteIds.has(stepId)),
    );
    // Without a rebound step the family stays exactly as reconcile() left it.
    if (moved.length === 0) continue;
    const derived = sites.map((site): StepRecord => {
      const { traceKeyFromCaller: _fromCaller, ...scanned } = site;
      return {
        ...scanned,
        stepId: computeCallerKeyStepId(site.stepId, family),
        family,
        traceKey: family,
        callerKeyOf: site.stepId,
      };
    });
    records.push(...derived);
    for (const { step, traceIndex } of moved) {
      rebound.set(
        step,
        joinCandidates(
          step,
          traceIndex,
          derived,
          AMBIGUOUS_TRACE_KEY_REASON,
          "caller_key",
        ),
      );
    }
  }

  const traceSteps = [
    ...base.traceSteps.map(
      (traceStep) => rebound.get(traceStep.normalizedStep) ?? traceStep,
    ),
    ...normalizedSteps.flatMap((step) => {
      const traceStep = rebound.get(step);
      return traceStep === undefined || baseByStep.has(step) ? [] : [traceStep];
    }),
  ];
  const enriched = enrichCallSites(traceSteps, records);
  return {
    records: records.map(({ stepId }) => enriched.get(stepId)!),
    traceSteps,
  };
}

import { describe, expect, it } from "vitest";

import { createMatcherRegistry } from "./index.js";
import { maskSource } from "./matchers/utils.js";
import { identifyCandidates, scanContent } from "./scan.js";
import {
  expectedScan,
  generateSwarmFile,
  renderSwarmFile,
  shapeGroupKey,
  type RenderEdits,
  type RenderedFile,
  type SwarmFile,
} from "./test-support/swarm-generator.js";

// Raise the seed count for a long local run: RIGHTMODELER_SWARM_SEEDS=20000.
const SEEDS = Number(process.env.RIGHTMODELER_SWARM_SEEDS ?? "25");
if (!Number.isInteger(SEEDS) || SEEDS < 1) {
  throw new Error(
    `RIGHTMODELER_SWARM_SEEDS must be a positive integer, got ${process.env.RIGHTMODELER_SWARM_SEEDS}`,
  );
}
const BATCH = 250;
const batches = Array.from({ length: Math.ceil(SEEDS / BATCH) }, (_, index) => {
  const first = index * BATCH + 1;
  return { first, last: Math.min(SEEDS, first + BATCH - 1) };
});

const PROJECT = "swarm";
const PATH = "src/lib/swarm.ts";
const matchers = createMatcherRegistry().getAll();

function scanRendered(rendered: RenderedFile) {
  return scanContent(PATH, rendered.source, matchers, PROJECT);
}

function actualRecords(rendered: RenderedFile) {
  const result = scanRendered(rendered);
  expect(result.skipped).toEqual([]);
  return {
    records: result.records
      .map((record) => ({
        line: record.callSite.line,
        slug: record.callSite.matcherSlug,
        stepId: record.stepId,
        currentModel: record.currentModel,
        traceKey: record.traceKey ?? null,
        family: record.family,
        capabilityRequirements: record.capabilityRequirements,
        traceKeyFromCaller: record.traceKeyFromCaller === true,
      }))
      .sort((a, b) => a.line - b.line),
    collapsed: result.collapsed
      .map((group) => ({
        kept: group.kept.line,
        dropped: group.dropped.map(({ line }) => line).sort((a, b) => a - b),
      }))
      .sort((a, b) => a.kept - b.kept),
  };
}

// Checks one render against the oracle and returns the stepId of every found call by id.
function checkRender(
  file: SwarmFile,
  edits: RenderEdits,
): { rendered: RenderedFile; stepIds: Map<number, string> } {
  const rendered = renderSwarmFile(file, edits);
  try {
    const expected = expectedScan(
      rendered,
      { projectId: PROJECT, path: PATH },
      edits,
    );
    const actual = actualRecords(rendered);
    expect(actual.records).toEqual(
      expected.records.map(({ callId: _, ...record }) => record),
    );
    const notCalls = new Set([
      ...rendered.toolLines,
      ...rendered.lookalikeLines,
    ]);
    expect(actual.records.filter(({ line }) => notCalls.has(line))).toEqual([]);
    const stepIds = actual.records.map(({ stepId }) => stepId);
    expect(new Set(stepIds).size).toBe(stepIds.length);
    expect(actual.collapsed).toEqual(expected.collapsed);
    const callAt = new Map(
      rendered.calls.map(({ line, call }) => [line, call.id]),
    );
    return {
      rendered,
      stepIds: new Map(
        actual.records.map(({ line, stepId }) => [callAt.get(line)!, stepId]),
      ),
    };
  } catch (error) {
    throw new Error(
      `swarm seed ${file.seed} failed with edits ${JSON.stringify(edits)}: ${
        error instanceof Error ? error.message : String(error)
      }\n--- generated source ---\n${rendered.source}`,
    );
  }
}

// Yields a real macrotask every few seeds, so the worker can answer the test runner during a
// long run. A resolved promise would not let the event loop turn.
async function forEachSeed(
  { first, last }: { first: number; last: number },
  check: (file: SwarmFile) => void,
): Promise<void> {
  for (let seed = first; seed <= last; seed += 1) {
    if (seed % 50 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const file = generateSwarmFile(seed);
    try {
      check(file);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (text.startsWith("swarm seed ")) throw error;
      throw new Error(
        `swarm seed ${seed} failed: ${text}\n--- generated source ---\n${renderSwarmFile(file).source}`,
      );
    }
  }
}

describe("scanner swarm", () => {
  it.each(batches)(
    "swarm: found call sites, stepIds and collapsed groups equal the oracle (seeds $first to $last)",
    async (batch) => {
      await forEachSeed(batch, (file) => {
        checkRender(file, {});
      });
    },
  );

  it.each(batches)(
    "swarm: blank lines and comments between statements keep every stepId (seeds $first to $last)",
    async (batch) => {
      await forEachSeed(batch, (file) => {
        const base = checkRender(file, {});
        const edited = checkRender(file, { noise: file.seed * 7 + 1 });
        expect(edited.stepIds).toEqual(base.stepIds);
      });
    },
  );

  it.each(batches)(
    "swarm: renaming lookup keys keeps every stepId and moves the literal key read as the model (seeds $first to $last)",
    async (batch) => {
      await forEachSeed(batch, (file) => {
        const base = checkRender(file, {});
        const edited = checkRender(file, { renameKeys: true });
        expect(edited.stepIds).toEqual(base.stepIds);
      });
    },
  );

  // Stripping type arguments re-orders a group only when a generic call comes before a
  // plain one in it; every other group, including a generic call alone in its group,
  // keeps its stepIds.
  it.each(batches)(
    "swarm: stripping type arguments keeps the stepIds of every group it does not re-order (seeds $first to $last)",
    async (batch) => {
      await forEachSeed(batch, (file) => {
        const base = checkRender(file, {});
        const edited = checkRender(file, { stripGenerics: true });
        const groups = new Map<string, RenderedFile["calls"]>();
        for (const site of base.rendered.calls) {
          if (!site.found) continue;
          const key = shapeGroupKey(site);
          groups.set(key, [...(groups.get(key) ?? []), site]);
        }
        for (const group of groups.values()) {
          const reordered = group.some(
            (site, index) =>
              site.call.generic !== undefined &&
              group
                .slice(index + 1)
                .some((later) => later.call.generic === undefined),
          );
          if (reordered) continue;
          for (const site of group) {
            expect(edited.stepIds.get(site.call.id)).toBe(
              base.stepIds.get(site.call.id),
            );
          }
        }
      });
    },
  );

  it.each(batches)(
    "swarm: identifyCandidates on one matcher's output agrees with the scan (seeds $first to $last)",
    async (batch) => {
      await forEachSeed(batch, (file) => {
        const rendered = renderSwarmFile(file);
        const scanned = scanRendered(rendered);
        const masked = maskSource(rendered.source, PATH);
        for (const matcher of matchers) {
          const { identified, collapsed } = identifyCandidates(
            matcher.match(rendered.source, PATH, masked),
            { projectId: PROJECT, normalizedPath: PATH },
          );
          expect(
            identified
              .map(({ candidate, stepId }) => [candidate.line, stepId])
              .sort(),
            `seed ${file.seed}, matcher ${matcher.slug}`,
          ).toEqual(
            scanned.records
              .filter(({ callSite }) => callSite.matcherSlug === matcher.slug)
              .map(({ callSite, stepId }) => [callSite.line, stepId])
              .sort(),
          );
          if (matcher.readsTraceKey === true) {
            expect(collapsed.map(({ kept }) => kept.line).sort()).toEqual(
              scanned.collapsed
                .filter(({ kept }) => kept.slug === matcher.slug)
                .map(({ kept }) => kept.line)
                .sort(),
            );
          }
        }
      });
    },
  );

  // Guards against a generator that stops producing the cases the properties are about.
  it.runIf(SEEDS >= 25)(
    "swarm: the default seeds reach every feature and outcome",
    () => {
      const tally = {
        keptByFunctionId: 0,
        collapsedGroups: 0,
        repeatedFunctionIdCollapses: 0,
        mixedGenericGroups: 0,
        interpolationMisses: 0,
        aliasedMisses: 0,
        lookupKeyRead: 0,
        toolDefinitions: 0,
        lookalikes: 0,
        nestedCallbacks: 0,
        callerKeyRead: 0,
        callerKeyShorthand: 0,
        callerKeyTemplate: 0,
        callerKeyExperimental: 0,
        callerKeyLostInCollapse: 0,
        telemetryObjectUnflagged: 0,
        toolChoiceWithTools: 0,
        toolChoiceWithoutTools: 0,
      };
      for (let seed = 1; seed <= 25; seed += 1) {
        const file = generateSwarmFile(seed);
        const rendered = renderSwarmFile(file);
        const expected = expectedScan(rendered, {
          projectId: PROJECT,
          path: PATH,
        });
        tally.collapsedGroups += expected.collapsed.length;
        const literalAt = new Set(
          rendered.calls
            .filter(({ call }) => call.telemetry.kind === "literal")
            .map(({ line }) => line),
        );
        tally.repeatedFunctionIdCollapses += expected.collapsed.filter(
          ({ dropped }) => dropped.some((line) => literalAt.has(line)),
        ).length;
        tally.toolDefinitions += rendered.toolLines.length;
        tally.lookalikes += rendered.lookalikeLines.length;
        const keptIds = new Set(expected.records.map(({ callId }) => callId));
        for (const record of expected.records) {
          const requirements = record.capabilityRequirements;
          if (record.traceKeyFromCaller) tally.callerKeyRead += 1;
          if (requirements.includes("tool_choice")) {
            if (requirements.includes("tools")) tally.toolChoiceWithTools += 1;
            else tally.toolChoiceWithoutTools += 1;
          }
        }
        const byGroup = new Map<string, RenderedFile["calls"]>();
        for (const site of rendered.calls) {
          const { placement, model, telemetry } = site.call;
          if (placement === "interpolation") tally.interpolationMisses += 1;
          if (placement === "aliased") tally.aliasedMisses += 1;
          if (!site.found) continue;
          if (placement === "nested") tally.nestedCallbacks += 1;
          if (model.kind === "lookup") tally.lookupKeyRead += 1;
          const kept = keptIds.has(site.call.id);
          if (telemetry.kind === "caller" && kept) {
            if (telemetry.form === "shorthand") tally.callerKeyShorthand += 1;
            if (telemetry.form === "template") tally.callerKeyTemplate += 1;
            if (telemetry.experimental) tally.callerKeyExperimental += 1;
          }
          if (
            (telemetry.kind === "caller" || telemetry.kind === "variable") &&
            !kept
          ) {
            tally.callerKeyLostInCollapse += 1;
          }
          if (telemetry.kind === "object" && kept) {
            tally.telemetryObjectUnflagged += 1;
          }
          const key = shapeGroupKey(site);
          byGroup.set(key, [...(byGroup.get(key) ?? []), site]);
        }
        for (const group of byGroup.values()) {
          if (
            group.some(({ call }) => call.generic !== undefined) &&
            group.some(({ call }) => call.generic === undefined)
          ) {
            tally.mixedGenericGroups += 1;
          }
        }
        // A call kept beside an earlier same-shape call because its functionId differs.
        const groups = new Map<string, number>();
        for (const site of rendered.calls) {
          if (!site.found || !keptIds.has(site.call.id)) continue;
          const key = shapeGroupKey(site);
          const count = (groups.get(key) ?? 0) + 1;
          groups.set(key, count);
          if (count > 1) tally.keptByFunctionId += 1;
        }
      }
      for (const [outcome, count] of Object.entries(tally)) {
        expect(count, outcome).toBeGreaterThan(0);
      }
    },
  );
});

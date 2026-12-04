import { computeStepId } from "@rightmodeler/core";
import { describe, expect, it } from "vitest";

import { identifyCandidates } from "./scan.js";
import type { CandidateMatch } from "./types.js";

const scope = { projectId: "p", normalizedPath: "src/app.ts" };
const shape = {
  callee: "generateText",
  argumentKeys: ["model", "prompt"],
  enclosing: "run",
};
const legacyId = computeStepId({
  ...scope,
  enclosingSymbolPath: "run",
  normalizedCallShape: shape,
});

type Member = { traceKey?: string; extension?: true };

const OPTIONS: Member[] = [
  {},
  { extension: true },
  { traceKey: "a" },
  { traceKey: "a", extension: true },
  { traceKey: "b" },
  { traceKey: "b", extension: true },
];

function sequences(maxLength: number): Member[][] {
  const result: Member[][] = [];
  let frontier: Member[][] = [[]];
  for (let length = 1; length <= maxLength; length += 1) {
    frontier = frontier.flatMap((prefix) =>
      OPTIONS.map((option) => [...prefix, option]),
    );
    result.push(...frontier);
  }
  return result;
}

function candidate(member: Member, line: number): CandidateMatch {
  return {
    slug: "js-ai-sdk-generate-text",
    label: "AI SDK generateText",
    snippet: "generateText({ model, prompt })",
    enclosingSymbolPath: "run",
    normalizedCallShape: shape,
    needsTools: false,
    needsStructuredOutput: false,
    line,
    ...member,
  };
}

function idsOf(candidates: CandidateMatch[]): Map<CandidateMatch, string> {
  return new Map(
    identifyCandidates(candidates, scope).identified.map(
      ({ candidate, stepId }) => [candidate, stepId],
    ),
  );
}

// Every order of the input that keeps the non-extension members in their order.
function extensionPermutations(
  candidates: CandidateMatch[],
): CandidateMatch[][] {
  if (candidates.length === 0) return [[]];
  return candidates.flatMap((head, index) => {
    const rest = candidates.filter((_, other) => other !== index);
    const isFirstBase = candidates.find((c) => c.extension !== true) === head;
    if (head.extension !== true && !isFirstBase) return [];
    return extensionPermutations(rest).map((tail) => [head, ...tail]);
  });
}

describe("identifyCandidates, exhaustive over one same-shape group", () => {
  const all = sequences(4);

  it("enumerates 1,554 sequences", () => {
    expect(all).toHaveLength(1554);
  });

  it("keeps legacy ids, distinct kept ids, and drops exactly the undistinguished calls", () => {
    for (const members of all) {
      const candidates = members.map((member, index) =>
        candidate(member, index + 1),
      );
      const ids = idsOf(candidates);
      const base = candidates.filter((c) => c.extension !== true);
      const extensions = candidates.filter((c) => c.extension === true);
      const label = JSON.stringify(members);

      // (i) the first call found before this release keeps today's id.
      if (base.length > 0) expect(ids.get(base[0]!), label).toBe(legacyId);

      // (ii) kept ids are pairwise distinct.
      expect(new Set(ids.values()).size, label).toBe(ids.size);

      // (iii) after the first, a call is dropped exactly when it has no trace key or
      // its trace key is already kept.
      const ordered = [...base, ...extensions];
      const keptKeys = new Set<string | undefined>([ordered[0]!.traceKey]);
      expect(ids.has(ordered[0]!), label).toBe(true);
      for (const member of ordered.slice(1)) {
        const dropped =
          member.traceKey === undefined || keptKeys.has(member.traceKey);
        expect(ids.has(member), label).toBe(!dropped);
        if (!dropped) keptKeys.add(member.traceKey);
      }

      // (iv) extension calls never change what the other calls get, and with no trace
      // key in play the result is today's dedup: one call kept with the legacy id.
      const withoutExtensions = idsOf(base);
      for (const member of base) {
        expect(ids.get(member), label).toBe(withoutExtensions.get(member));
      }
      if (base.every((member) => member.traceKey === undefined)) {
        expect([...withoutExtensions.entries()], label).toEqual(
          base.length === 0 ? [] : [[base[0], legacyId]],
        );
      }

      // (v) moving extension calls anywhere never changes a base call's id.
      for (const permutation of extensionPermutations(candidates)) {
        const permuted = idsOf(permutation);
        for (const member of base) {
          expect(permuted.get(member), label).toBe(ids.get(member));
        }
      }
    }
  });

  it("reports each dropped call under the call it collapses into", () => {
    const first = candidate({}, 1);
    const keyed = candidate({ traceKey: "a" }, 2);
    const plain = candidate({}, 3);
    const sameKey = candidate({ traceKey: "a" }, 4);
    expect(
      identifyCandidates([first, keyed, plain, sameKey], scope).collapsed,
    ).toEqual([
      { kept: first, dropped: [plain] },
      { kept: keyed, dropped: [sameKey] },
    ]);
  });
});

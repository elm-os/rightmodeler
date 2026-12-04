import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createMatcherRegistry, scanRepository } from "./index.js";

type GoldenEntry = [
  fixtureRoot: string,
  path: string,
  matcherSlug: string,
  stepId: string,
  currentModel: string | null,
  traceKey: string | null,
];

const fixturesDir = fileURLToPath(
  new URL("../../../fixtures", import.meta.url),
);
const goldenPath = fileURLToPath(
  new URL("./step-identity.golden.json", import.meta.url),
);
// Tool definitions stop being call sites in this release, so their ids may go away.
const EXEMPT_SLUGS = new Set(["js-vercel-ai-tool-call"]);

function directories(parent: string): string[] {
  return readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function fixtureRoots(): string[] {
  return [
    ...directories(fixturesDir),
    ...directories(join(fixturesDir, "real-repos")).map(
      (name) => `real-repos/${name}`,
    ),
  ].sort();
}

function compareEntries(left: GoldenEntry, right: GoldenEntry): number {
  const a = JSON.stringify(left);
  const b = JSON.stringify(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function scanFixtures(): GoldenEntry[] {
  const registry = createMatcherRegistry();
  const entries: GoldenEntry[] = [];
  for (const root of fixtureRoots()) {
    for (const record of scanRepository(
      join(fixturesDir, root),
      registry,
      "golden",
    ).records) {
      entries.push([
        root,
        record.callSite.path,
        record.callSite.matcherSlug,
        record.stepId,
        record.currentModel ?? null,
        record.traceKey ?? null,
      ]);
    }
  }
  return entries.sort(compareEntries);
}

describe("step identity golden list", () => {
  it("keeps the stepId, slug, model and trace key of every model call site", () => {
    const fresh = scanFixtures();
    if (process.env.RIGHTMODELER_WRITE_GOLDEN === "1") {
      writeFileSync(goldenPath, `${JSON.stringify(fresh, null, 2)}\n`);
    }
    const golden = JSON.parse(
      readFileSync(goldenPath, "utf8"),
    ) as GoldenEntry[];
    expect(golden.length).toBeGreaterThan(0);
    const freshKeys = new Set(fresh.map((entry) => JSON.stringify(entry)));
    const missing = golden.filter(
      (entry) =>
        !EXEMPT_SLUGS.has(entry[2]) && !freshKeys.has(JSON.stringify(entry)),
    );
    expect(missing).toEqual([]);
  });
});

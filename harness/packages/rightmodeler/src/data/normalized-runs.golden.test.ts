import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson, type JsonValue } from "@rightmodeler/core";
import { toWireMessages } from "@rightmodeler/replay";
import { describe, expect, it } from "vitest";

import {
  decodeText,
  detectFormat,
  parseTraceRecords,
  readTraceFile,
  traceAdapters,
  type NormalizedRun,
} from "./index.js";

// Pins what the trace readers make of every fixture trace file and reference case file, read the
// way executeIngest reads them, and what the replay's text message conversion does with every
// step. The keys tools, toolChoice and responseFormat are left out of each step's digest, so a
// reader that starts to keep them does not move it. RIGHTMODELER_WRITE_GOLDEN=1 rewrites the
// entry of each file that runs; without it a missing or changed entry fails.

const fixturesDir = fileURLToPath(
  new URL("../../../../fixtures", import.meta.url),
);
const goldenPath = fileURLToPath(
  new URL("./normalized-runs.golden.json", import.meta.url),
);
const writeGolden = process.env.RIGHTMODELER_WRITE_GOLDEN === "1";
const untrackedStepKeys = new Set(["tools", "toolChoice", "responseFormat"]);
const files = ["traces", "reference-cases"].flatMap((folder) =>
  readdirSync(join(fixturesDir, folder))
    .filter((name) => /\.(json|jsonl)$/u.test(name))
    .sort()
    .map((name) => `${folder}/${name}`),
);

type Section = "reader" | "wire";
type Golden = Record<Section, Record<string, JsonValue>>;

function digest(value: JsonValue): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function count(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of [...values].sort()) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

async function readRuns(file: string) {
  const text = decodeText(await readTraceFile(join(fixturesDir, file)));
  const adapter = detectFormat(text, traceAdapters);
  const records = parseTraceRecords(text);
  const result =
    adapter.adaptFiles?.([records]) ?? adapter.adaptWithReport(records);
  // The store holds the runs as JSON, so digest them as JSON.
  const runs = JSON.parse(JSON.stringify(result.runs)) as NormalizedRun[];
  return { format: adapter.name, result, runs };
}

function readGolden(): Golden {
  return JSON.parse(readFileSync(goldenPath, "utf8")) as Golden;
}

function expectEntry(section: Section, file: string, fresh: JsonValue) {
  if (writeGolden) {
    const golden = readGolden();
    golden[section][file] = fresh;
    writeFileSync(goldenPath, `${JSON.stringify(golden, null, 2)}\n`);
  }
  const recorded = readGolden()[section][file];
  expect(
    recorded,
    `normalized-runs.golden.json has no ${section} entry "${file}"`,
  ).toBeDefined();
  const freshObject = fresh as Record<string, JsonValue>;
  const recordedObject = recorded as Record<string, JsonValue>;
  for (const key of Object.keys({ ...recordedObject, ...freshObject })) {
    expect(freshObject[key], `${section} "${file}" changed ${key}`).toEqual(
      recordedObject[key],
    );
  }
}

describe("normalized runs golden", () => {
  it("has a reader and a wire entry for every fixture trace and case file and no other", () => {
    const golden = readGolden();
    for (const section of ["reader", "wire"] as const) {
      expect(Object.keys(golden[section]).sort(), section).toEqual(
        [...files].sort(),
      );
    }
  });

  it.each(files)("reads %s as recorded", async (file) => {
    const { format, result, runs } = await readRuns(file);
    expectEntry("reader", file, {
      format,
      runs: runs.length,
      steps: runs.reduce((total, { steps }) => total + steps.length, 0),
      droppedRecords: result.droppedRecords.length,
      excludedSteps: count(
        (result.excludedSteps ?? []).map(({ reason }) => reason),
      ),
      runDigests: runs.map((run) =>
        digest({
          ...run,
          steps: run.steps.map((step) =>
            Object.fromEntries(
              Object.entries(step).filter(
                ([key]) => !untrackedStepKeys.has(key),
              ),
            ),
          ),
        } as unknown as JsonValue),
      ),
    });
  });

  it.each(files)(
    "converts every step of %s to text wire messages as recorded",
    async (file) => {
      const { runs } = await readRuns(file);
      const converted: JsonValue[] = [];
      const errors: string[] = [];
      for (const step of runs.flatMap(({ steps }) => steps)) {
        try {
          converted.push(
            toWireMessages(
              step.messages as JsonValue[],
              step.systemPrompt,
            ) as unknown as JsonValue,
          );
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      expectEntry("wire", file, {
        converted: converted.length,
        digest: digest(converted),
        errors: count(errors),
      });
    },
  );
});

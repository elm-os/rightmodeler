import "./test-utils/hermetic-home.js";

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  allFileText,
  lookupTableFixtureCopy,
  readStageArtifact,
  removeTemporaryDirectories,
  runCli,
  secret,
  startStub,
} from "./test-utils/e2e.js";

const casesPath = fileURLToPath(
  new URL(
    "../../../fixtures/reference-cases/lookup-table-app.jsonl",
    import.meta.url,
  ),
);
const textFamilies = ["enrich-keywords", "enrich-summary", "router"];
const toolFamilies = ["chat-agent", "extract-invoice"];

interface ScannedRecord {
  stepId: string;
  callSite: { path: string; line: number; matcherSlug: string };
  family: string;
  capabilityRequirements: string[];
  currentModel: string | null;
  traceKey?: string;
}

afterAll(removeTemporaryDirectories);

describe("lookup-table app on reference cases", () => {
  it("recommends the text families and names the abstention for tools and structured output", async () => {
    const { repo } = await lookupTableFixtureCopy("lookup-table");
    const stub = await startStub();
    const apiKeyEnv = "RIGHTMODELER_LOOKUP_TABLE_API_KEY";
    let result;
    try {
      result = await runCli(
        [
          "init",
          "--through",
          "report",
          "--traces",
          casesPath,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: { [apiKeyEnv]: secret } },
      );
    } finally {
      await stub.close();
    }

    // A complete init that finds a recommendation exits 1.
    expect(result.code, result.stderr).toBe(1);
    const output = JSON.parse(result.stdout) as {
      recommendationExists: boolean;
      reportPath: string;
      verdicts: Array<{
        familyId: string;
        decision: string;
        abstainReason?: { reason: string };
      }>;
    };
    expect(output.recommendationExists).toBe(true);

    const warnings = result.stderr
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as { event?: string; code: string; message: string },
      )
      .filter(({ event }) => event === "warning");
    expect(warnings.map(({ code }) => code)).toEqual(["call_sites_collapsed"]);
    expect(warnings[0]!.message).toContain("src/lib/enrich.ts lines 26 and 30");
    expect(warnings[0]!.message).toContain("functionId");

    const storeRoot = join(repo, ".rightmodeler");
    const scan = (await readStageArtifact(storeRoot, "scan")) as {
      records: ScannedRecord[];
    };
    const summary = (record: ScannedRecord) => ({
      path: record.callSite.path,
      slug: record.callSite.matcherSlug,
      traceKey: record.traceKey ?? null,
      requirements: record.capabilityRequirements,
    });
    expect(scan.records.map(summary)).toEqual(
      expect.arrayContaining([
        {
          path: "src/lib/router.ts",
          slug: "js-ai-sdk-generate-text",
          traceKey: "router",
          requirements: [],
        },
        {
          path: "src/lib/enrich.ts",
          slug: "js-ai-sdk-generate-text",
          traceKey: "enrich-summary",
          requirements: [],
        },
        {
          path: "src/lib/enrich.ts",
          slug: "js-ai-sdk-generate-text",
          traceKey: "enrich-keywords",
          requirements: [],
        },
        {
          path: "src/lib/enrich.ts",
          slug: "js-ai-sdk-generate-text",
          traceKey: null,
          requirements: [],
        },
        {
          path: "src/app/api/chat/route.ts",
          slug: "js-ai-sdk-stream-text",
          traceKey: "chat-agent",
          requirements: ["tools"],
        },
        {
          path: "src/lib/extract.ts",
          slug: "js-ai-sdk-generate-text",
          traceKey: "extract-invoice",
          requirements: ["structured_output"],
        },
      ]),
    );
    expect(scan.records).toHaveLength(6);
    const enrich = scan.records.filter(
      ({ traceKey }) =>
        traceKey === "enrich-summary" || traceKey === "enrich-keywords",
    );
    expect(new Set(enrich.map(({ stepId }) => stepId)).size).toBe(2);
    expect(
      scan.records.find(
        ({ callSite, traceKey }) =>
          callSite.path === "src/lib/enrich.ts" && traceKey === undefined,
      )!.callSite.line,
    ).toBe(26);
    expect(
      scan.records.every(({ currentModel }) => currentModel === null),
    ).toBe(true);
    for (const record of scan.records.filter(
      ({ traceKey }) => traceKey !== undefined,
    )) {
      expect(record.family).toBe(record.traceKey);
    }

    const reconcile = (await readStageArtifact(storeRoot, "reconcile")) as {
      records: ScannedRecord[];
      traceStepBindings: Array<{ via: string }>;
    };
    expect(reconcile.traceStepBindings.length).toBeGreaterThan(0);
    expect(
      reconcile.traceStepBindings.every(({ via }) => via === "trace_key"),
    ).toBe(true);
    for (const record of reconcile.records) {
      expect(record.currentModel).toBe(
        record.traceKey === undefined ? null : "acme/large-1",
      );
    }

    const shortlist = (await readStageArtifact(storeRoot, "shortlist")) as {
      familyPlans: Array<{
        familyId: string;
        binding?: string;
        abstainReason?: { reason: string };
      }>;
    };
    const plan = (familyId: string) =>
      shortlist.familyPlans.find((entry) => entry.familyId === familyId);
    for (const familyId of textFamilies) {
      expect(plan(familyId)).toMatchObject({ binding: "trace_key" });
      expect(plan(familyId)!.abstainReason).toBeUndefined();
    }
    for (const familyId of toolFamilies) {
      expect(plan(familyId)!.abstainReason?.reason).toBe(
        "bound_call_sites_not_replayable",
      );
    }

    const verdict = (familyId: string) =>
      output.verdicts.find((entry) => entry.familyId === familyId);
    for (const familyId of textFamilies) {
      expect(verdict(familyId)?.decision).toBe("recommend");
    }
    for (const familyId of toolFamilies) {
      expect(verdict(familyId)).toMatchObject({
        decision: "abstain",
        abstainReason: { reason: "bound_call_sites_not_replayable" },
      });
    }
    const report = await readFile(output.reportPath, "utf8");
    expect(report).toContain("bound_call_sites_not_replayable");
    // Every call here writes its functionId as a literal.
    expect(report).not.toContain("take their functionId from the caller");
    expect(await allFileText(storeRoot)).not.toContain(secret);
  });

  it("estimate names no family or binding on a step a literal functionId binds", async () => {
    const { repo } = await lookupTableFixtureCopy("lookup-table-estimate");
    const stub = await startStub();
    const apiKeyEnv = "RIGHTMODELER_LOOKUP_TABLE_API_KEY";
    let result;
    try {
      result = await runCli(
        [
          "estimate",
          "--traces",
          casesPath,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--candidate",
          "acme/small-1",
          "--output",
          "json",
          "--repo",
          repo,
        ],
        { env: { [apiKeyEnv]: secret } },
      );
    } finally {
      await stub.close();
    }

    expect(result.code, result.stderr).toBe(0);
    const shortlist = (
      JSON.parse(result.stdout) as { shortlist: Record<string, unknown>[] }
    ).shortlist;
    expect(shortlist).toHaveLength(textFamilies.length);
    for (const entry of shortlist) {
      expect(Object.keys(entry)).toEqual([
        "stepId",
        "candidateIds",
        "droppedByReleaseWindow",
      ]);
    }
  });
});

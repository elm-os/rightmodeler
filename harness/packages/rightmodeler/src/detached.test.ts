import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  canonicalJson,
  factKey,
  FsStore,
  lifecycleEventSchema,
  spendEventSchema,
} from "@rightmodeler/core";

import {
  beginDetachedReplayWorker,
  claimDetachedReplay,
  listApprovedSwapSets,
  listWatchablePullRequests,
  readActiveDetachedReplay,
  readRunStatus,
  readStatus,
  releasePolicy,
  requestHeaderIdentity,
  runPipeline,
  type PipelineOptions,
} from "./pipeline.js";
import { Reporter } from "./protocol.js";
import { readJson, readSetupState } from "./state.js";
import { makeGitFixture } from "./test-utils/git-fixture.js";

const temporaryDirectories: string[] = [];
const demoAppPath = fileURLToPath(
  new URL("../../../fixtures/demo-app", import.meta.url),
);
const tracesPath = fileURLToPath(
  new URL("../../../fixtures/traces/otel-genai.json", import.meta.url),
);
const promptfooAssertionsPath = fileURLToPath(
  new URL("../../../fixtures/promptfoo-stub/assertions.yaml", import.meta.url),
);
const aiGatewayCatalogPath = fileURLToPath(
  new URL("../../../fixtures/catalogs/ai-gateway-models.json", import.meta.url),
);
const stubModuleUrl = new URL(
  "../../../fixtures/stub-provider/server.mjs",
  import.meta.url,
).href;

interface StubProvider {
  readonly port: number;
  close(): Promise<void>;
}

interface StubProviderModule {
  startStubProvider(input: { port: number }): Promise<StubProvider>;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("pull request watches", () => {
  it("derives active and terminal-unended watches from lifecycle records", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-watches-"));
    temporaryDirectories.push(root);
    const store = new FsStore(join(root, "store"));
    const event = (
      eventId: string,
      prNumber: number,
      kind: "pr_opened" | "pr_merged" | "watch_ended",
    ) =>
      lifecycleEventSchema.parse({
        eventId,
        prNumber,
        repo: "owner/repo",
        familyIds: ["summarize"],
        kind,
        evidence: {
          revision: "abc123",
          corpusVersionId: "corpus-1",
          gatePolicyVersion: releasePolicy(undefined).gate.gatePolicyVersion,
        },
        runSpecDigest: `run-${prNumber}`,
        createdAt: new Date(prNumber * 1_000).toISOString(),
        detail: {},
      });
    for (const record of [
      event("open-1", 1, "pr_opened"),
      event("open-2", 2, "pr_opened"),
      event("merged-2", 2, "pr_merged"),
      event("open-3", 3, "pr_opened"),
      event("merged-3", 3, "pr_merged"),
      event("ended-3", 3, "watch_ended"),
    ]) {
      await store.putImmutable(
        factKey("project", record.eventId),
        Buffer.from(canonicalJson(record), "utf8"),
      );
    }

    await expect(
      listWatchablePullRequests({ repo: demoAppPath, store: store.root }),
    ).resolves.toEqual([
      { prNumber: 1, phase: "open" },
      { prNumber: 2, phase: "terminal" },
    ]);
    await expect(
      listApprovedSwapSets({ repo: demoAppPath, store: store.root }),
    ).rejects.toThrow("Approved swap run-2 resolved to 0 immutable mappings");
    await expect(
      readStatus({ repo: demoAppPath, store: store.root }),
    ).resolves.toMatchObject({
      pullRequests: [
        { prNumber: 1, phase: "open" },
        { prNumber: 2, phase: "terminal" },
      ],
    });
  });
});

describe("detached replay progress", () => {
  it(
    "reports only stages observed by the requested run",
    { timeout: 120_000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), "rightmodeler-detached-"));
      temporaryDirectories.push(root);
      const repo = await makeGitFixture(root, demoAppPath, "demo-app");
      const store = join(root, "store");
      const traces = join(root, "traces.jsonl");
      await writeFile(
        traces,
        (await readFile(tracesPath, "utf8")).replace(
          /"gen_ai\.usage\.output_tokens": \d+/gu,
          '"gen_ai.usage.output_tokens": 512',
        ),
      );
      const reporter = new Reporter("json", {
        stdout: () => undefined,
        stderr: () => undefined,
      });

      const stubModule = (await import(stubModuleUrl)) as StubProviderModule;
      const stub = await stubModule.startStubProvider({ port: 0 });
      const apiKeyEnv = "RIGHTMODELER_DETACHED_TEST_API_KEY";
      process.env[apiKeyEnv] = "fixture-key";
      let claim: Awaited<ReturnType<typeof claimDetachedReplay>>;
      try {
        claim = await claimDetachedReplay({
          repo,
          store,
          traces,
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          apiKeyEnv,
          reporter,
        });
        await expect(
          claimDetachedReplay({
            repo,
            store,
            traces,
            baseUrl: `http://127.0.0.1:${stub.port}/v1`,
            apiKeyEnv,
            reporter,
          }),
        ).resolves.toMatchObject({ runId: claim.runId, deduplicated: true });
        expect(reporter.events).toEqual([]);

        expect(
          (await readRunStatus({ repo, store, runId: claim.runId })).progress,
        ).toEqual({
          completedStages: [],
          targetStage: "replay",
          completed: 0,
          total: 8,
        });

        await expect(
          beginDetachedReplayWorker({ repo, store, reporter }, claim.runId),
        ).resolves.toBe(true);
        await expect(
          readActiveDetachedReplay({ repo, store }),
        ).resolves.toMatchObject({
          runId: claim.runId,
          status: "running",
        });
        await expect(
          beginDetachedReplayWorker({ repo, store, reporter }, claim.runId),
        ).resolves.toBe(false);
        const nextClaim = await claimDetachedReplay({
          repo,
          store,
          traces,
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          apiKeyEnv,
          maxCostUsd: 1,
          reporter,
        });
        expect(nextClaim.runId).not.toBe(claim.runId);
        await expect(
          beginDetachedReplayWorker({ repo, store, reporter }, nextClaim.runId),
        ).resolves.toBe(false);
        await runPipeline({
          repo,
          store,
          traces,
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          apiKeyEnv,
          through: "replay",
          existingRunId: claim.runId,
          reporter,
        });
        await expect(
          claimDetachedReplay({
            repo,
            store,
            baseUrl: `http://127.0.0.1:${stub.port}/v1`,
            apiKeyEnv,
            reporter,
          }),
        ).resolves.toMatchObject({ runId: claim.runId, deduplicated: true });
        expect(
          (await readRunStatus({ repo, store, runId: claim.runId })).progress,
        ).toEqual({
          completedStages: [
            "scan",
            "ingest",
            "reconcile",
            "scrub",
            "corpus",
            "audit-sample",
            "shortlist",
            "replay",
          ],
          targetStage: "replay",
          completed: 8,
          total: 8,
        });
        const stored = new FsStore(store);
        const shortlistKeys = await stored.list("project/setup/shortlist-");
        const shortlistEntry = await stored.get(shortlistKeys.at(-1)!);
        const shortlist = JSON.parse(
          Buffer.from(shortlistEntry!.body).toString("utf8"),
        ) as {
          steps: Array<{
            observedContextTokens: number;
            recordedMaxOutputTokens?: number;
          }>;
        };
        expect(
          shortlist.steps.every(({ observedContextTokens }) =>
            Number.isSafeInteger(observedContextTokens),
          ),
        ).toBe(true);
        expect(
          shortlist.steps.every(
            ({ observedContextTokens }) => observedContextTokens > 0,
          ),
        ).toBe(true);
        expect(
          shortlist.steps.every(
            ({ recordedMaxOutputTokens }) => recordedMaxOutputTokens === 512,
          ),
        ).toBe(true);
        await expect(
          readActiveDetachedReplay({ repo, store }),
        ).resolves.toBeNull();
        await expect(
          beginDetachedReplayWorker({ repo, store, reporter }, nextClaim.runId),
        ).resolves.toBe(true);
        await expect(
          readActiveDetachedReplay({ repo, store }),
        ).resolves.toMatchObject({
          runId: nextClaim.runId,
          status: "running",
        });
      } finally {
        delete process.env[apiKeyEnv];
        await stub.close();
      }
    },
  );
});

describe("detached replay identity", () => {
  it(
    "keys a detached promptfoo replay to every promptfooconfig beside the assertions file",
    { timeout: 30_000 },
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "rightmodeler-detached-identity-"),
      );
      temporaryDirectories.push(root);
      const repo = await makeGitFixture(root, demoAppPath, "demo-app");
      const store = join(root, "store");
      const traces = join(root, "traces.json");
      await copyFile(tracesPath, traces);
      const assertionsPath = join(root, "assertions", "assertions.yaml");
      await mkdir(join(root, "assertions"));
      await copyFile(promptfooAssertionsPath, assertionsPath);
      const configPath = join(root, "assertions", "promptfooconfig.yaml");
      const reporter = new Reporter("json", {
        stdout: () => undefined,
        stderr: () => undefined,
      });

      const stubModule = (await import(stubModuleUrl)) as StubProviderModule;
      const stub = await stubModule.startStubProvider({ port: 0 });
      const apiKeyEnv = "RIGHTMODELER_DETACHED_IDENTITY_TEST_API_KEY";
      process.env[apiKeyEnv] = "fixture-key";
      const claim = () =>
        claimDetachedReplay({
          repo,
          store,
          traces,
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          apiKeyEnv,
          evaluator: {
            provider: "promptfoo",
            command: "promptfoo",
            assertionsPath,
            scorers: ["output_similarity"],
          },
          reporter,
        });
      try {
        const first = await claim();

        await writeFile(configPath, "description: first\n");
        const second = await claim();
        expect(second.runId).not.toBe(first.runId);
        expect(second.deduplicated).toBe(false);

        await writeFile(configPath, "description: second\n");
        const third = await claim();
        expect(third.runId).not.toBe(first.runId);
        expect(third.runId).not.toBe(second.runId);

        await rm(configPath);
        await expect(claim()).resolves.toMatchObject({
          runId: first.runId,
          deduplicated: true,
        });
      } finally {
        delete process.env[apiKeyEnv];
        await stub.close();
      }
    },
  );
});

describe("detached replay provider identity", () => {
  it(
    "keys a detached replay to its header values without storing them",
    { timeout: 30_000 },
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "rightmodeler-detached-headers-"),
      );
      temporaryDirectories.push(root);
      const repo = await makeGitFixture(root, demoAppPath, "demo-app");
      const store = join(root, "store");
      const traces = join(root, "traces.json");
      await copyFile(tracesPath, traces);
      const reporter = new Reporter("json", {
        stdout: () => undefined,
        stderr: () => undefined,
      });

      const stubModule = (await import(stubModuleUrl)) as StubProviderModule;
      const stub = await stubModule.startStubProvider({ port: 0 });
      const apiKeyEnv = "RIGHTMODELER_DETACHED_HEADERS_TEST_API_KEY";
      process.env[apiKeyEnv] = "fixture-key";
      const claim = (requestHeaders?: Record<string, string>) =>
        claimDetachedReplay({
          repo,
          store,
          traces,
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          apiKeyEnv,
          ...(requestHeaders === undefined ? {} : { requestHeaders }),
          reporter,
        });
      try {
        const bare = await claim();
        const routeA = await claim({ "x-route": "route-value-a" });
        const routeB = await claim({ "x-route": "route-value-b" });
        expect(new Set([bare.runId, routeA.runId, routeB.runId]).size).toBe(3);
        await expect(
          claim({ "x-route": "route-value-a" }),
        ).resolves.toMatchObject({ runId: routeA.runId, deduplicated: true });

        const files = (
          await readdir(store, { recursive: true, withFileTypes: true })
        )
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name));
        expect(files.length).toBeGreaterThan(0);
        for (const file of files) {
          const text = await readFile(file, "utf8");
          expect(text).not.toContain("route-value-a");
          expect(text).not.toContain("route-value-b");
        }
      } finally {
        delete process.env[apiKeyEnv];
        await stub.close();
      }
    },
  );

  it(
    "keys a detached replay to its catalog reference",
    { timeout: 30_000 },
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "rightmodeler-detached-reference-"),
      );
      temporaryDirectories.push(root);
      const repo = await makeGitFixture(root, demoAppPath, "demo-app");
      const store = join(root, "store");
      const traces = join(root, "traces.json");
      await copyFile(tracesPath, traces);
      const reference = await readFile(aiGatewayCatalogPath, "utf8");
      const referenceA = join(root, "reference-a.json");
      const referenceB = join(root, "reference-b.json");
      await writeFile(referenceA, reference);
      await writeFile(
        referenceB,
        reference.replace('"input": "0.00000015"', '"input": "0.00000016"'),
      );
      const reporter = new Reporter("json", {
        stdout: () => undefined,
        stderr: () => undefined,
      });

      const stubModule = (await import(stubModuleUrl)) as StubProviderModule;
      const stub = await stubModule.startStubProvider({ port: 0 });
      const apiKeyEnv = "RIGHTMODELER_DETACHED_REFERENCE_TEST_API_KEY";
      process.env[apiKeyEnv] = "fixture-key";
      const claim = (catalogReference?: string) =>
        claimDetachedReplay({
          repo,
          store,
          traces,
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          apiKeyEnv,
          ...(catalogReference === undefined ? {} : { catalogReference }),
          reporter,
        });
      try {
        const bare = await claim();
        const withA = await claim(referenceA);
        const withB = await claim(referenceB);
        expect(new Set([bare.runId, withA.runId, withB.runId]).size).toBe(3);
        await expect(claim(referenceA)).resolves.toMatchObject({
          runId: withA.runId,
          deduplicated: true,
        });
      } finally {
        delete process.env[apiKeyEnv];
        await stub.close();
      }
    },
  );

  it(
    "keys a detached replay to its release window, named candidates and newer models, not to the day it is claimed",
    { timeout: 30_000 },
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "rightmodeler-detached-window-"),
      );
      temporaryDirectories.push(root);
      const repo = await makeGitFixture(root, demoAppPath, "demo-app");
      const store = join(root, "store");
      const traces = join(root, "traces.json");
      await copyFile(tracesPath, traces);
      const reporter = new Reporter("json", {
        stdout: () => undefined,
        stderr: () => undefined,
      });

      const stubModule = (await import(stubModuleUrl)) as StubProviderModule;
      const stub = await stubModule.startStubProvider({ port: 0 });
      const apiKeyEnv = "RIGHTMODELER_DETACHED_WINDOW_TEST_API_KEY";
      process.env[apiKeyEnv] = "fixture-key";
      const claim = (overrides: Partial<PipelineOptions>) =>
        claimDetachedReplay({
          repo,
          store,
          traces,
          baseUrl: `http://127.0.0.1:${stub.port}/v1`,
          apiKeyEnv,
          reporter,
          ...overrides,
        });
      try {
        const bare = await claim({ now: new Date("2026-10-15T00:30:00.000Z") });
        const since = await claim({ releasedSince: "2026-01-01" });
        const until = await claim({ releasedUntil: "2026-09-30" });
        const named = await claim({ namedCandidates: ["acme/small-1"] });
        const newer = await claim({ includeNewer: true });
        expect(
          new Set([
            bare.runId,
            since.runId,
            until.runId,
            named.runId,
            newer.runId,
          ]).size,
        ).toBe(5);
        await expect(
          claim({
            includeNewer: false,
            now: new Date("2026-10-15T00:30:00.000Z"),
          }),
        ).resolves.toMatchObject({ runId: bare.runId, deduplicated: true });
        await expect(
          claim({ now: new Date("2026-11-14T00:30:00.000Z") }),
        ).resolves.toMatchObject({ runId: bare.runId, deduplicated: true });
      } finally {
        delete process.env[apiKeyEnv];
        await stub.close();
      }
    },
  );

  it("hashes header values in the provider identity", () => {
    const digest = (value: string) =>
      createHash("sha256").update(value).digest("hex");

    expect(requestHeaderIdentity({ "x-b": "two", "x-a": "one" })).toEqual([
      ["x-a", digest("one")],
      ["x-b", digest("two")],
    ]);
  });
});

describe("detached replay release window", () => {
  it(
    "resolves a rebuilt shortlist's window from the day the replay was claimed",
    { timeout: 30_000 },
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "rightmodeler-detached-anchor-"),
      );
      temporaryDirectories.push(root);
      const repo = await makeGitFixture(root, demoAppPath, "demo-app");
      const store = join(root, "store");
      const traces = join(root, "traces.json");
      await copyFile(tracesPath, traces);
      const reporter = new Reporter("json", {
        stdout: () => undefined,
        stderr: () => undefined,
      });

      const stubModule = (await import(stubModuleUrl)) as StubProviderModule;
      const stub = await stubModule.startStubProvider({ port: 0 });
      const apiKeyEnv = "RIGHTMODELER_DETACHED_ANCHOR_TEST_API_KEY";
      process.env[apiKeyEnv] = "fixture-key";
      const options = {
        repo,
        store,
        traces,
        baseUrl: `http://127.0.0.1:${stub.port}/v1`,
        apiKeyEnv,
        through: "shortlist" as const,
        reporter,
      };
      try {
        const claim = await claimDetachedReplay({
          ...options,
          now: new Date("2026-01-10T00:30:00.000Z"),
        });
        await expect(
          readRunStatus({ repo, store, runId: claim.runId }),
        ).resolves.toMatchObject({ startedAt: "2026-01-10T00:30:00.000Z" });

        await runPipeline({ ...options, existingRunId: claim.runId });

        const stored = new FsStore(store);
        const checkpoint = (await readSetupState(stored, "project")).stages
          .shortlist!;
        expect(await readJson(stored, checkpoint.outputKey)).toMatchObject({
          releasedSince: "2025-10-12",
          releasedUntil: null,
        });
      } finally {
        delete process.env[apiKeyEnv];
        await stub.close();
      }
    },
  );
});

describe("status spend", () => {
  it("reports authoritative harness spend totals by actor", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-status-spend-"));
    temporaryDirectories.push(root);
    const store = new FsStore(join(root, "store"));
    for (const [eventId, actor, costUsd] of [
      ["spend-1", "candidate", 1.25],
      ["spend-2", "candidate", 0.75],
      ["spend-3", "judge", 0.5],
    ] as const) {
      const record = spendEventSchema.parse({
        actor,
        phase: "replay",
        costUsd,
        provider: "fixture",
        reconcilableTo: { eventId },
      });
      await store.putImmutable(
        factKey("project", eventId),
        Buffer.from(canonicalJson(record), "utf8"),
      );
    }

    await expect(
      readStatus({ repo: demoAppPath, store: store.root }),
    ).resolves.toMatchObject({
      spend: {
        events: 3,
        totalCostUsd: 2.5,
        byActor: {
          candidate: { events: 2, costUsd: 2 },
          judge: { events: 1, costUsd: 0.5 },
        },
      },
    });
  });

  it("totals the same spend whichever order the fact keys list in", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-status-order-"));
    temporaryDirectories.push(root);
    const spends = [];
    for (const costs of [
      [0.1, 0.2, 0.3],
      [0.3, 0.2, 0.1],
    ]) {
      const store = new FsStore(join(root, `store-${costs.join("-")}`));
      for (const [index, costUsd] of costs.entries()) {
        const record = spendEventSchema.parse({
          actor: "candidate",
          phase: "replay",
          costUsd,
          provider: "fixture",
          reconcilableTo: { costUsd },
        });
        await store.putImmutable(
          factKey("project", `spend-${index}`),
          Buffer.from(canonicalJson(record), "utf8"),
        );
      }
      spends.push(
        (
          (await readStatus({ repo: demoAppPath, store: store.root })) as {
            spend: unknown;
          }
        ).spend,
      );
    }

    expect(spends[0]).toEqual({
      events: 3,
      totalCostUsd: 0.6,
      byActor: { candidate: { events: 3, costUsd: 0.6 } },
    });
    expect(spends[1]).toEqual(spends[0]);
  });

  it("totals plan-route spend the same whichever order the fact keys list in", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-status-routes-"));
    temporaryDirectories.push(root);
    const spends = [];
    for (const costs of [
      [0.1, 0.2, 0.3],
      [0.3, 0.2, 0.1],
    ]) {
      const store = new FsStore(join(root, `store-${costs.join("-")}`));
      for (const [index, costUsd] of costs.entries()) {
        const record = spendEventSchema.parse({
          actor: "replay-driver",
          phase: "replay",
          costUsd,
          provider: "claude-login",
          reconcilableTo: { costUsd },
        });
        await store.putImmutable(
          factKey("project", `spend-${index}`),
          Buffer.from(canonicalJson(record), "utf8"),
        );
      }
      spends.push(
        (
          (await readStatus({ repo: demoAppPath, store: store.root })) as {
            spend: unknown;
          }
        ).spend,
      );
    }

    expect(spends[0]).toMatchObject({
      routes: [
        {
          actor: "replay-driver",
          provider: "claude-login",
          events: 3,
          costUsd: 0.6,
        },
      ],
    });
    expect(spends[1]).toEqual(spends[0]);
  });
});

import "./test-utils/hermetic-home.js";

import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";

import { FsStore, setupStateKey } from "@rightmodeler/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createProgram,
  disableCurrentFolderLookup,
  executeCli,
  pipelineArgv,
  type PipelineCommandOptions,
} from "./cli.js";
import { codexAdapter, parseTraceRecords } from "./data/adapters.js";
import type { NormalizedRun } from "./data/normalized-run.js";
import { saveModelRoute, type ModelRoute } from "./pipeline.js";
import type { CliIo } from "./protocol.js";
import { codexRollout } from "./test-utils/codex-rollout.js";
import { hermeticPath, linkFakeCli } from "./test-utils/fake-cli.js";
import { makeGitFixture } from "./test-utils/git-fixture.js";
import { promptAnswers } from "./test-utils/prompt-answers.js";

const temporaryDirectories: string[] = [];
const validTracePath = fileURLToPath(
  new URL("../../../fixtures/traces/otel-genai.json", import.meta.url),
);
// One turn whose running token total stays below the totals in codex.jsonl, so a turn that took
// codex.jsonl's last total as its baseline would read as zero usage.
const secondCodexSession = [
  {
    type: "session_meta",
    payload: {
      id: "cx-session-2",
      cwd: "/unused",
      cli_version: "0.50.0",
      model_provider: "openai",
    },
  },
  {
    type: "turn_context",
    payload: { turn_id: "cx-turn-3", model: "gpt-5.1-codex" },
  },
  {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Is order ORD-909 ready?" }],
    },
  },
  {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Order ORD-909 is ready." }],
    },
  },
  {
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: 1200, output_tokens: 80 } },
    },
  },
]
  .map((record) => JSON.stringify(record))
  .join("\n");
const emptyCodexSession = [
  JSON.stringify({
    type: "session_meta",
    payload: {
      id: "session-1",
      cwd: "/unused",
      cli_version: "0.1.0",
      model_provider: "openai",
    },
  }),
  JSON.stringify({
    type: "turn_context",
    payload: { turn_id: "turn-1", model: "acme/large-1" },
  }),
].join("\n");

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture(): Promise<{
  root: string;
  repo: string;
  homeDir: string;
  newest: string;
  older: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-cli-guidance-"));
  temporaryDirectories.push(root);
  const repo = await makeGitFixture(root);
  const homeDir = join(root, "home");
  const newest = join(repo, "newest.jsonl");
  const older = join(repo, "older.json");
  await Promise.all([
    writeFile(newest, `${emptyCodexSession}\n`),
    copyFile(validTracePath, older),
  ]);
  await Promise.all([
    utimes(newest, new Date(2_000), new Date(2_000)),
    utimes(older, new Date(1_000), new Date(1_000)),
  ]);
  return { root, repo, homeDir, newest, older };
}

function captureIo(): { io: CliIo; stdout(): string; stderr(): string } {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (value) => {
        stdout += value;
      },
      stderr: (value) => {
        stderr += value;
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function runtime(
  homeDir: string,
  answer: string,
  isTTY: true | undefined,
): {
  runtime: Parameters<typeof executeCli>[2];
  runtimeOutput(): string;
} {
  let runtimeOutput = "";
  const stdin = Object.assign(Readable.from([answer]), { isTTY });
  const stdout = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        runtimeOutput += String(chunk);
        callback();
      },
    }),
    { isTTY },
  );
  return {
    runtime: {
      stdin,
      stdout,
      env: {},
      homeDir,
      now: () => new Date("2026-08-15T00:00:00.000Z"),
    },
    runtimeOutput: () => runtimeOutput,
  };
}

describe("current folder program lookup", () => {
  it("is turned off on Windows only", () => {
    const windows: NodeJS.ProcessEnv = {};
    disableCurrentFolderLookup(windows, "win32");
    expect(windows).toEqual({ NoDefaultCurrentDirectoryInExePath: "1" });

    const linux: NodeJS.ProcessEnv = {};
    disableCurrentFolderLookup(linux, "linux");
    expect(linux).toEqual({});
  });

  it("keeps a value the user already set", () => {
    const env: NodeJS.ProcessEnv = { NoDefaultCurrentDirectoryInExePath: "0" };
    disableCurrentFolderLookup(env, "win32");
    expect(env).toEqual({ NoDefaultCurrentDirectoryInExePath: "0" });
  });
});

describe("path arguments on Windows", () => {
  function windowsRuntime(
    homeDir: string,
  ): NonNullable<Parameters<typeof executeCli>[2]> {
    return { ...terminal(homeDir, [], {}, false).runtime!, platform: "win32" };
  }

  it("refuses a quoted path that took in the arguments after it, naming only their flags", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-quoted-path-"));
    temporaryDirectories.push(root);
    const output = captureIo();

    expect(
      await executeCli(
        [
          "init",
          "--plan",
          "--repo",
          `${root}\\my app" --output json --header x-api-key:secret-value`,
        ],
        output.io,
        windowsRuntime(root),
      ),
    ).toBe(10);
    expect(output.stderr()).toContain("(--output --header)");
    expect(output.stderr()).not.toContain("secret-value");
    expect(await readdir(root)).toEqual([]);
  });

  it("expands a leading ~ to the home folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-home-path-"));
    temporaryDirectories.push(root);
    await makeGitFixture(root);
    const output = captureIo();

    expect(
      await executeCli(
        ["init", "--plan", "--output", "json", "--repo", "~/repo"],
        output.io,
        windowsRuntime(root),
      ),
    ).toBe(0);
    expect(output.stderr()).toBe("");
  });
});

describe("pipelineArgv", () => {
  it("serializes every pipeline option in command order", () => {
    const approvedRun = "a".repeat(64);
    const options: PipelineCommandOptions = {
      traces: "./traces.json",
      matchers: "./matchers.json",
      modebConfig: "./modeb.json",
      baseUrl: "https://provider.example/v1",
      apiKeyEnv: "PROVIDER_API_KEY",
      maxCostUsd: "1.25",
      maxConcurrency: "3",
      pricingFile: "./pricing.json",
      header: ["x-portkey-provider: openai", "x-bf-cache-no-store: true"],
      catalogReference: "https://ai-gateway.vercel.sh/v1/models",
      policy: "./policy.json",
      includeFree: true,
      includeNewer: true,
      releasedSince: "180d",
      releasedUntil: "2026-09-30",
      candidate: ["acme/small-1", "acme/lite-1"],
      approvedRun,
      evaluator: "promptfoo",
      evaluatorBaseUrl: "https://evaluator.example",
      evaluatorApiKeyEnv: "EVALUATOR_API_KEY",
      evaluatorPublicKeyEnv: "EVALUATOR_PUBLIC_KEY",
      evaluatorProjectId: "project-1",
      evaluatorCommand: "./bin/promptfoo",
      evaluatorConfig: "./promptfoo.yaml",
      evaluatorScorer: ["quality", "safety"],
      evaluatorGateMetric: "quality",
      evaluatorGateThreshold: "0.8",
    };

    expect(pipelineArgv(options)).toEqual([
      "--traces",
      resolve("./traces.json"),
      "--matchers",
      resolve("./matchers.json"),
      "--modeb-config",
      resolve("./modeb.json"),
      "--base-url",
      "https://provider.example/v1",
      "--api-key-env",
      "PROVIDER_API_KEY",
      "--max-cost-usd",
      "1.25",
      "--max-concurrency",
      "3",
      "--pricing-file",
      resolve("./pricing.json"),
      "--header",
      "x-portkey-provider: openai",
      "--header",
      "x-bf-cache-no-store: true",
      "--catalog-reference",
      "https://ai-gateway.vercel.sh/v1/models",
      "--policy",
      resolve("./policy.json"),
      "--include-free",
      "--include-newer",
      "--released-since",
      "180d",
      "--released-until",
      "2026-09-30",
      "--candidate",
      "acme/small-1",
      "--candidate",
      "acme/lite-1",
      "--approved-run",
      approvedRun,
      "--evaluator",
      "promptfoo",
      "--evaluator-base-url",
      "https://evaluator.example",
      "--evaluator-api-key-env",
      "EVALUATOR_API_KEY",
      "--evaluator-public-key-env",
      "EVALUATOR_PUBLIC_KEY",
      "--evaluator-project-id",
      "project-1",
      "--evaluator-command",
      resolve("./bin/promptfoo"),
      "--evaluator-config",
      resolve("./promptfoo.yaml"),
      "--evaluator-scorer",
      "quality",
      "--evaluator-scorer",
      "safety",
      "--evaluator-gate-metric",
      "quality",
      "--evaluator-gate-threshold",
      "0.8",
    ]);
  });

  it("serializes empty options to an empty array", () => {
    expect(pipelineArgv({})).toEqual([]);
  });

  it("resolves a catalog reference path for the detached worker", () => {
    expect(pipelineArgv({ catalogReference: "./catalog.json" })).toEqual([
      "--catalog-reference",
      resolve("./catalog.json"),
    ]);
  });
});

describe("CLI trace guidance wiring", () => {
  it("reports an invalid release policy before trace guidance", async () => {
    const { repo, homeDir } = await fixture();
    const policyRoot = await mkdtemp(join(tmpdir(), "rightmodeler-policy-"));
    temporaryDirectories.push(policyRoot);
    const policyPath = join(policyRoot, "policy.json");
    await writeFile(policyPath, JSON.stringify({ qualityFloor: 0.5 }));
    const captured = captureIo();

    expect(
      await executeCli(
        ["estimate", "--policy", policyPath, "--repo", repo],
        captured.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(2);
    expect(captured.stderr()).toContain("Invalid --policy field qualityFloor");
  });

  it("prompts through injected IO in a TTY and uses the selected candidate", async () => {
    const { repo, homeDir } = await fixture();
    const captured = captureIo();
    const terminal = runtime(homeDir, "2\n", true);

    const code = await executeCli(
      ["init", "--through", "ingest", "--repo", repo],
      captured.io,
      terminal.runtime,
    );

    expect(captured.stderr()).toBe("");
    expect(code).toBe(0);
    expect(captured.stdout()).toContain("Choose a trace file");
    expect(captured.stdout()).toContain("./older.json");
    expect(terminal.runtimeOutput()).toBe("");
  });

  it("does not prompt when isTTY is undefined", async () => {
    const { repo, homeDir } = await fixture();
    const captured = captureIo();
    const nonTerminal = runtime(homeDir, "2\n", undefined);

    const code = await executeCli(
      ["init", "--through", "ingest", "--repo", repo],
      captured.io,
      nonTerminal.runtime,
    );

    expect(code).toBe(2);
    expect(captured.stdout()).not.toContain("Choose a trace file");
    expect(captured.stderr()).toContain("A trace input path is required");
  });

  it("names the trace adopted by --yes in human output", async () => {
    const { repo, homeDir, newest } = await fixture();
    const captured = captureIo();
    const nonTerminal = runtime(homeDir, "", undefined);

    const code = await executeCli(
      ["init", "--yes", "--through", "ingest", "--repo", repo],
      captured.io,
      nonTerminal.runtime,
    );

    expect(code).toBe(2);
    expect(captured.stdout()).toContain(`Using trace file: ${newest}`);
    expect(captured.stderr()).toContain(
      "Rerun the command and choose a different trace file.",
    );
  });

  it("caps the non-interactive candidate remedy at the newest three paths", async () => {
    const { repo, homeDir, newest, older } = await fixture();
    const extras = await Promise.all(
      ["third.json", "fourth.json", "fifth.json"].map(async (name, index) => {
        const path = join(repo, name);
        await copyFile(validTracePath, path);
        await utimes(
          path,
          new Date(5_000 - index * 1_000),
          new Date(5_000 - index * 1_000),
        );
        return path;
      }),
    );
    const captured = captureIo();
    const nonTerminal = runtime(homeDir, "", undefined);

    expect(
      await executeCli(
        ["init", "--through", "ingest", "--repo", repo],
        captured.io,
        nonTerminal.runtime,
      ),
    ).toBe(2);
    expect(captured.stderr()).toContain(
      `Found 5 candidate trace files: ${extras.join(", ")}, and 2 more.`,
    );
    expect(captured.stderr()).not.toContain(newest);
    expect(captured.stderr()).not.toContain(older);
  });

  it("registers --yes on estimate", async () => {
    const captured = captureIo();

    expect(await executeCli(["estimate", "--help"], captured.io)).toBe(0);
    expect(captured.stdout()).toContain("--yes");
  });

  it("registers --policy on init", async () => {
    const captured = captureIo();

    expect(await executeCli(["init", "--help"], captured.io)).toBe(0);
    expect(captured.stdout()).toContain("--policy <path>");
  });

  it("registers the candidate selection options on shortlist, estimate and aggregate", async () => {
    for (const command of ["shortlist", "estimate", "aggregate"]) {
      const captured = captureIo();

      expect(await executeCli([command, "--help"], captured.io)).toBe(0);
      for (const option of [
        "--released-since <date-or-days>",
        "--released-until <date>",
        "--candidate <id>",
      ]) {
        expect(captured.stdout(), `${command} ${option}`).toContain(option);
      }
    }
  });

  it("registers --code-graph on init and report", async () => {
    for (const command of ["init", "report"]) {
      const captured = captureIo();

      expect(await executeCli([command, "--help"], captured.io)).toBe(0);
      expect(captured.stdout()).toContain("--code-graph <path>");
    }
  });

  it("registers --code-graph on apply", async () => {
    const captured = captureIo();

    expect(await executeCli(["apply", "--help"], captured.io)).toBe(0);
    expect(captured.stdout()).toContain("--code-graph <path>");
  });

  it("rejects --code-graph without a path as a usage error", async () => {
    const captured = captureIo();

    expect(
      await executeCli(
        ["--output", "json", "report", "--code-graph"],
        captured.io,
      ),
    ).toBe(10);
    expect(captured.stdout()).toBe("");
    const lines = captured.stderr().trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      code: "usage_error",
      message: expect.stringContaining("--code-graph"),
    });
  });

  it("resumes the ingested trace before discovery", async () => {
    const { repo, homeDir, older } = await fixture();
    const first = captureIo();

    expect(
      await executeCli(
        ["init", "--through", "ingest", "--traces", older, "--repo", repo],
        first.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(0);

    const resumed = captureIo();
    expect(
      await executeCli(
        ["init", "--yes", "--through", "ingest", "--repo", repo],
        resumed.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(0);
    expect(resumed.stdout()).toContain(`Resuming the ingested trace: ${older}`);
    expect(resumed.stdout()).not.toContain("Using trace file:");
  });

  it("ingests a compressed Codex rollout that discovery found", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-cli-codex-zst-"));
    temporaryDirectories.push(root);
    const repo = await makeGitFixture(root);
    const homeDir = join(root, "home");
    const sessions = join(homeDir, ".codex", "sessions", "2026", "08", "14");
    await mkdir(sessions, { recursive: true });
    const rollout = join(sessions, "rollout-2026-08-14T12-00-00.jsonl.zst");
    await writeFile(
      rollout,
      zstdCompressSync(await codexRollout(resolve(repo))),
    );
    const captured = captureIo();

    expect(
      await executeCli(
        ["init", "--yes", "--through", "ingest", "--repo", repo],
        captured.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(0);
    expect(captured.stdout()).toContain(`Using trace file: ${rollout}`);
  });
});

describe("CLI stale skill check", () => {
  async function staleSkillRepo(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-stale-skill-"));
    temporaryDirectories.push(root);
    const repo = await makeGitFixture(root);
    const skill = join(repo, ".agents", "skills", "rightmodeler");
    await mkdir(skill, { recursive: true });
    await writeFile(
      join(skill, "SKILL.md"),
      "---\nname: rightmodeler\nlicense: MIT\n---\n\n# Runbook\n",
    );
    return repo;
  }

  it("reads the temporary home the tests point it at, not the developer's", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-test-home-"));
    temporaryDirectories.push(root);
    const repo = await makeGitFixture(root);
    expect(homedir().startsWith(join(tmpdir(), "rightmodeler-home-"))).toBe(
      true,
    );
    const skill = join(homedir(), ".agents", "skills", "rightmodeler");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: rightmodeler\n---\n");
    const output = captureIo();
    try {
      expect(
        await executeCli(
          ["init", "--plan", "--output", "json", "--repo", repo],
          output.io,
        ),
      ).toBe(0);
    } finally {
      await rm(join(homedir(), ".agents"), { recursive: true, force: true });
    }
    expect(JSON.parse(output.stderr())).toMatchObject({
      code: "skill_outdated",
      message: expect.stringMatching(/ --global$/u),
    });
  });

  it("reports a stale project copy once, before any stage event, without changing the exit code", async () => {
    const repo = await staleSkillRepo();
    const jsonl = captureIo();

    expect(
      await executeCli(
        ["init", "--plan", "--output", "jsonl", "--repo", repo],
        jsonl.io,
      ),
    ).toBe(0);
    const events = jsonl
      .stdout()
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; code?: string });
    expect(events[0]).toMatchObject({
      event: "warning",
      code: "skill_outdated",
      message: expect.stringContaining(
        join(repo, ".agents", "skills", "rightmodeler"),
      ),
    });
    expect(events.filter(({ code }) => code === "skill_outdated")).toHaveLength(
      1,
    );
    expect(events.at(-1)).toMatchObject({ event: "result" });
    expect(jsonl.stderr()).toBe("");

    const human = captureIo();
    expect(await executeCli(["init", "--plan", "--repo", repo], human.io)).toBe(
      0,
    );
    expect(human.stderr()).toMatch(
      /^WARNING: The rightmodeler skill at .+ has no version marker/u,
    );
    expect(human.stderr().split("WARNING:")).toHaveLength(2);
  });
});

describe("CLI exit codes", () => {
  it("exits 0 for --version and help <command>", async () => {
    const versionOutput = captureIo();

    expect(await executeCli(["--version"], versionOutput.io)).toBe(0);
    expect(versionOutput.stdout()).toMatch(/^\d+\.\d+\.\d+/u);
    expect(versionOutput.stderr()).toBe("");

    const helpOutput = captureIo();

    expect(await executeCli(["help", "init"], helpOutput.io)).toBe(0);
    expect(helpOutput.stdout()).toContain("Usage: rightmodeler init");
    expect(helpOutput.stderr()).toBe("");
  });

  it("reports usage errors in the selected output mode", async () => {
    const humanOutput = captureIo();

    expect(await executeCli(["init", "--bogus"], humanOutput.io)).toBe(10);
    expect(humanOutput.stdout()).toBe("");
    expect(humanOutput.stderr()).toContain("unknown option '--bogus'");

    for (const mode of ["json", "jsonl"] as const) {
      const machineOutput = captureIo();

      expect(
        await executeCli(
          ["--output", mode, "init", "--through", "nope"],
          machineOutput.io,
        ),
      ).toBe(10);
      expect(machineOutput.stdout()).toBe("");
      const lines = machineOutput.stderr().trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toEqual({
        code: "usage_error",
        message: expect.stringContaining("'nope' is invalid"),
        remedy: expect.stringContaining("--help"),
      });
    }
  });

  it("prints packaged documentation and rejects unknown names", async () => {
    const list = captureIo();
    expect(await executeCli(["docs"], list.io)).toBe(0);
    expect(list.stdout()).toContain("getting-started");

    const document = captureIo();
    expect(await executeCli(["docs", "exit-codes"], document.io)).toBe(0);
    expect(document.stdout()).toContain("# Exit codes");

    const unknown = captureIo();
    expect(await executeCli(["docs", "nope"], unknown.io)).toBe(10);
    expect(unknown.stderr()).toContain("Allowed choices are");
  });
});

describe("CLI GitHub options", () => {
  it("defaults the GitHub API base URL and the watched repository", () => {
    const { program } = createProgram();
    const option = (command: string, flag: string) => {
      const found = program.commands
        .find((candidate) => candidate.name() === command)
        ?.options.find(({ long }) => long === flag);
      if (found === undefined) throw new Error(`${command} has no ${flag}`);
      return found;
    };

    for (const command of ["apply", "rollback", "watch"]) {
      expect(option(command, "--github-base-url")).toMatchObject({
        mandatory: false,
        defaultValue: "https://api.github.com",
      });
    }
    expect(option("watch", "--github-repo").mandatory).toBe(false);
  });
});

describe("CLI needs-input errors", () => {
  it("rejects a non-positive provider concurrency", async () => {
    const captured = captureIo();

    expect(
      await executeCli(
        ["--output", "json", "init", "--max-concurrency", "0"],
        captured.io,
      ),
    ).toBe(2);
    expect(JSON.parse(captured.stderr())).toMatchObject({
      code: "invalid_option",
      message: "--max-concurrency must be a positive integer",
    });
  });

  it("rejects malformed, reserved and repeated --header values", async () => {
    const cases: Array<[string[], string]> = [
      [["no-colon"], "--header must be 'name: value'; got no-colon"],
      [[": empty"], "--header must be 'name: value'; got : empty"],
      [
        ["bad name: x"],
        "--header name bad name is not a valid HTTP header name",
      ],
      [
        ["Authorization: Bearer x"],
        "--header cannot set authorization; pass the key's environment variable with --api-key-env",
      ],
      [
        ["content-type: text/plain"],
        "--header cannot set content-type; rightmodeler sets it on every request",
      ],
      [
        ["keep-alive: timeout=5"],
        "--header cannot set keep-alive; hop-by-hop headers do not reach the provider",
      ],
      [["x-a: 1", "X-A: 2"], "--header x-a is given more than once"],
      [
        ["x-note: €uro"],
        "--header x-note has a value HTTP cannot carry; remove line breaks, control characters and characters outside Latin-1",
      ],
    ];
    for (const [values, message] of cases) {
      const captured = captureIo();

      expect(
        await executeCli(
          [
            "--output",
            "json",
            "estimate",
            ...values.flatMap((value) => ["--header", value]),
          ],
          captured.io,
        ),
      ).toBe(2);
      expect(JSON.parse(captured.stderr())).toMatchObject({
        code: "invalid_option",
        message,
      });
    }
  });

  it("rejects malformed and conflicting candidate selection options", async () => {
    const { repo, homeDir } = await fixture();
    const approvedRun = "a".repeat(64);
    const sinceForm =
      "--released-since must be a date as YYYY-MM-DD or a number of days such as 90d";
    const untilForm = "--released-until must be a date as YYYY-MM-DD";
    const namedWithWindow =
      "--candidate tries the models it names whatever their release date; remove --released-since and --released-until, or remove --candidate";
    const approvedOnly =
      "--approved-run replays the approved model only; remove --candidate, --include-newer, --released-since and --released-until";
    const namedWithNewer =
      "--candidate tries the models it names at any price and release date; remove --include-newer, or remove --candidate";
    const cases: Array<[string[], string]> = [
      [["--released-since", "2026-02-30"], sinceForm],
      [["--released-since", "2026-7-1"], sinceForm],
      [["--released-since", "90"], sinceForm],
      [["--released-since", "0d"], sinceForm],
      [["--released-since", "100000d"], sinceForm],
      [["--released-until", "2026-02-30"], untilForm],
      [["--released-until", "90d"], untilForm],
      [
        ["--released-since", "2026-09-01", "--released-until", "2026-08-31"],
        "--released-since 2026-09-01 is later than --released-until 2026-08-31",
      ],
      [["--candidate", ""], "--candidate needs a model id"],
      [
        ["--candidate", "acme/small-1", "--candidate", " "],
        "--candidate needs a model id",
      ],
      [
        ["--candidate", "acme/small-1", "--released-since", "2026-01-01"],
        namedWithWindow,
      ],
      [
        ["--candidate", "acme/small-1", "--released-until", "2026-09-30"],
        namedWithWindow,
      ],
      [
        ["--approved-run", approvedRun, "--candidate", "acme/small-1"],
        approvedOnly,
      ],
      [
        ["--approved-run", approvedRun, "--released-since", "90d"],
        approvedOnly,
      ],
      [
        ["--approved-run", approvedRun, "--released-until", "2026-09-30"],
        approvedOnly,
      ],
      [["--approved-run", approvedRun, "--include-newer"], approvedOnly],
      [["--candidate", "acme/small-1", "--include-newer"], namedWithNewer],
      [["--include-newer", "--candidate", "acme/small-1"], namedWithNewer],
    ];
    for (const [args, message] of cases) {
      const captured = captureIo();

      expect(
        await executeCli(
          ["--output", "json", "estimate", ...args, "--repo", repo],
          captured.io,
          runtime(homeDir, "", undefined).runtime,
        ),
        args.join(" "),
      ).toBe(2);
      expect(JSON.parse(captured.stderr()), args.join(" ")).toMatchObject({
        code: "invalid_option",
        message,
      });
    }
  });

  it("accepts candidate selection options in their documented forms", async () => {
    const { repo, homeDir, root } = await fixture();
    for (const args of [
      ["--released-since", "90d"],
      ["--released-since", "99999d"],
      ["--released-since", "2026-01-01", "--released-until", "2026-01-01"],
      ["--released-since", "400d", "--released-until", "2026-01-01"],
      ["--candidate", "acme/small-1", "--candidate", "lite-1"],
      ["--include-newer"],
      ["--include-newer", "--released-since", "180d", "--include-free"],
    ]) {
      const captured = captureIo();

      expect(
        await executeCli(
          [
            "--output",
            "json",
            "init",
            ...args,
            "--through",
            "ingest",
            "--traces",
            join(root, "no-such-traces.json"),
            "--repo",
            repo,
          ],
          captured.io,
          runtime(homeDir, "", undefined).runtime,
        ),
        args.join(" "),
      ).toBe(2);
      expect(JSON.parse(captured.stderr()), args.join(" ")).toMatchObject({
        code: "missing_traces_path",
      });
    }
  });

  it("accepts valid declarative matchers", async () => {
    const { repo, homeDir, root } = await fixture();
    const matchers = join(root, "matchers.json");
    await writeFile(
      matchers,
      JSON.stringify([
        {
          slug: "custom-model-call",
          description: "Custom model call",
          noiseTier: "normal",
          filePatterns: ["**/*.ts"],
          patterns: [
            {
              regex: { source: "customCall\\s*\\(", flags: "i" },
              label: "custom call",
            },
          ],
          examples: ["customCall(input)"],
          closesSurfaceIds: ["custom-framework"],
        },
      ]),
    );
    const captured = captureIo();

    expect(
      await executeCli(
        [
          "--output",
          "json",
          "init",
          "--through",
          "scan",
          "--matchers",
          matchers,
          "--repo",
          repo,
        ],
        captured.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(0);
    expect(JSON.parse(captured.stdout()).executedStages).toContain("scan");
  });

  it("rejects invalid declarative matcher flags", async () => {
    const { repo, homeDir, root } = await fixture();
    const matchers = join(root, "matchers.json");
    await writeFile(
      matchers,
      JSON.stringify([
        {
          slug: "custom-model-call",
          description: "Custom model call",
          noiseTier: "normal",
          filePatterns: ["**/*.ts"],
          patterns: [
            {
              regex: { source: "customCall\\s*\\(", flags: "g" },
              label: "custom call",
            },
          ],
          examples: ["customCall(input)"],
          closesSurfaceIds: ["custom-framework"],
        },
      ]),
    );
    const captured = captureIo();

    expect(
      await executeCli(
        [
          "--output",
          "json",
          "init",
          "--through",
          "scan",
          "--matchers",
          matchers,
          "--repo",
          repo,
        ],
        captured.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(2);
    expect(JSON.parse(captured.stderr())).toMatchObject({
      code: "invalid_matchers_file",
      message: expect.stringContaining("INVALID_FLAGS"),
    });
  });

  it("rejects a directory containing mixed trace formats", async () => {
    const { repo, homeDir, root } = await fixture();
    const traces = join(root, "mixed-traces");
    await mkdir(traces);
    await Promise.all([
      copyFile(validTracePath, join(traces, "a.json")),
      writeFile(join(traces, "b.jsonl"), `${emptyCodexSession}\n`),
    ]);
    const captured = captureIo();

    expect(
      await executeCli(
        [
          "--output",
          "json",
          "init",
          "--through",
          "ingest",
          "--traces",
          traces,
          "--repo",
          repo,
        ],
        captured.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(2);
    expect(JSON.parse(captured.stderr())).toMatchObject({
      code: "mixed_trace_formats",
    });
  });

  it("rejects an empty trace directory", async () => {
    const { repo, homeDir, root } = await fixture();
    const traces = join(root, "empty-traces");
    await mkdir(traces);
    const captured = captureIo();

    expect(
      await executeCli(
        [
          "--output",
          "json",
          "init",
          "--through",
          "ingest",
          "--traces",
          traces,
          "--repo",
          repo,
        ],
        captured.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(2);
    expect(JSON.parse(captured.stderr())).toMatchObject({
      code: "empty_traces_directory",
    });
  });

  it("ingests a compressed rollout from a trace directory", async () => {
    const { repo, homeDir, root } = await fixture();
    const traces = join(root, "codex-traces");
    await mkdir(traces);
    await writeFile(
      join(traces, "rollout.jsonl.zst"),
      zstdCompressSync(await codexRollout(resolve(repo))),
    );
    const captured = captureIo();

    expect(
      await executeCli(
        [
          "--output",
          "json",
          "init",
          "--through",
          "ingest",
          "--traces",
          traces,
          "--repo",
          repo,
        ],
        captured.io,
        runtime(homeDir, "", undefined).runtime,
      ),
    ).toBe(0);
    expect(captured.stderr()).toBe("");
  });

  it("reports missing drift traces as a needs-input error", async () => {
    const { repo, homeDir } = await fixture();
    const captured = captureIo();
    const nonTerminal = runtime(homeDir, "", undefined).runtime;

    expect(
      await executeCli(
        ["--output", "json", "drift", "--repo", repo],
        captured.io,
        nonTerminal,
      ),
    ).toBe(2);
    expect(captured.stdout()).toBe("");
    expect(JSON.parse(captured.stderr())).toMatchObject({
      code: "missing_traces_path",
      message: "--traces is required",
    });
  });

  it("reports invalid evaluator options as a needs-input error", async () => {
    const { repo, homeDir } = await fixture();
    const captured = captureIo();
    const nonTerminal = runtime(homeDir, "", undefined).runtime;

    expect(
      await executeCli(
        ["--output", "json", "init", "--evaluator-scorer", "x", "--repo", repo],
        captured.io,
        nonTerminal,
      ),
    ).toBe(2);
    expect(captured.stdout()).toBe("");
    expect(JSON.parse(captured.stderr())).toMatchObject({
      code: "invalid_option",
      message: "Evaluator options require --evaluator <provider>",
    });
  });
});

describe("CLI Codex trace directories", () => {
  async function ingestDirectory(
    { repo, homeDir, root }: { repo: string; homeDir: string; root: string },
    files: Record<string, string | Buffer>,
  ) {
    const traces = join(root, "codex-traces");
    await mkdir(traces);
    await Promise.all(
      Object.entries(files).map(([name, content]) =>
        writeFile(join(traces, name), content),
      ),
    );
    const captured = captureIo();
    const code = await executeCli(
      [
        "--output",
        "json",
        "init",
        "--yes",
        "--through",
        "ingest",
        "--traces",
        traces,
        "--repo",
        repo,
      ],
      captured.io,
      runtime(homeDir, "", undefined).runtime,
    );
    return {
      code,
      stderr: captured.stderr(),
      runs: code === 0 ? await ingestedRuns(repo) : [],
    };
  }

  it("reads each Codex rollout in a trace directory as its own run", async () => {
    const project = await fixture();
    const result = await ingestDirectory(project, {
      "a.jsonl": await codexRollout(resolve(project.repo)),
      "b.jsonl": secondCodexSession,
    });

    expect(result.code, result.stderr).toBe(0);
    expect(
      result.runs.map(({ traceId, steps }) => ({
        traceId,
        usage: steps.map(({ usage }) => usage),
      })),
    ).toEqual([
      {
        traceId: "cx-session-1",
        usage: [
          { inputTokens: 19256, outputTokens: 527 },
          { inputTokens: 21954, outputTokens: 563 },
        ],
      },
      {
        traceId: "cx-session-2",
        usage: [{ inputTokens: 1200, outputTokens: 80 }],
      },
    ]);
  });

  it("reads a plain and a compressed Codex rollout in one directory as two runs", async () => {
    const project = await fixture();
    const result = await ingestDirectory(project, {
      "a.jsonl": await codexRollout(resolve(project.repo)),
      "b.jsonl.zst": zstdCompressSync(secondCodexSession),
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.runs.map(({ traceId }) => traceId)).toEqual([
      "cx-session-1",
      "cx-session-2",
    ]);
  });

  it("skips a Codex rollout with no model calls in a trace directory", async () => {
    const project = await fixture();
    const result = await ingestDirectory(project, {
      "a.jsonl": emptyCodexSession,
      "b.jsonl": await codexRollout(resolve(project.repo)),
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.runs.map(({ traceId }) => traceId)).toEqual(["cx-session-1"]);
  });

  it("reads a rollout saved as both .jsonl and .jsonl.zst like the single file", async () => {
    const project = await fixture();
    const rollout = await codexRollout(resolve(project.repo));
    const result = await ingestDirectory(project, {
      "rollout.jsonl": rollout,
      "rollout.jsonl.zst": zstdCompressSync(rollout),
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.runs).toEqual(
      codexAdapter.adaptWithReport(parseTraceRecords(rollout)).runs,
    );
  });

  it("numbers a dropped record by its place across the directory's files", async () => {
    const project = await fixture();
    const result = await ingestDirectory(project, {
      "a.jsonl": await codexRollout(resolve(project.repo)),
      "b.jsonl": [
        secondCodexSession,
        JSON.stringify({
          type: "turn_context",
          payload: { turn_id: "cx-turn-4" },
        }),
      ].join("\n"),
    });

    expect(result.code).toBe(10);
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: "runtime_error",
      message:
        "codex dropped 1 unmappable record(s): record 25: Codex record 25 model must be a non-empty string",
    });
  });
});

describe("CLI model routes", () => {
  it("refuses route combinations that cannot run, and accepts --evaluator with --judge-route", async () => {
    const { repo, homeDir, root } = await fixture();
    const missingTraces = join(root, "no-such-traces.json");
    const api = ["--base-url", "http://127.0.0.1:9/v1"];
    const bothPlan = [
      "--route",
      "claude-login",
      "--judge-route",
      "claude-login",
    ];
    const planCandidates = ["--route", "claude-login", "--judge-route", "api"];
    const apiOnlyMessage =
      "--base-url, --api-key-env and --header configure the api route, which neither --route nor --judge-route uses";
    const modeBMessage =
      "--modeb-config runs Mode B confirmation, which calls models only through the api route; remove it, or use --base-url without a plan route";
    const detachMessage =
      "--detach runs only on the api route; plan routes run in the foreground";
    const refused: Array<[string[], string]> = [
      [
        ["init", "--route", "claude-login"],
        "--route claude-login needs --judge-route: a plan route serves one vendor's models, and the judge must come from another vendor",
      ],
      [
        ["init", "--judge-route", "api"],
        "--judge-route needs --route or --base-url to say where candidates replay",
      ],
      [
        ["init", "--judge-route", "claude-login"],
        "--judge-route needs --route or --base-url to say where candidates replay",
      ],
      [["init", ...bothPlan, ...api], apiOnlyMessage],
      [["init", ...bothPlan, "--api-key-env", "PROVIDER_KEY"], apiOnlyMessage],
      [["estimate", ...bothPlan, "--header", "x-a: 1"], apiOnlyMessage],
      [["replay", "--detach", ...planCandidates, ...api], detachMessage],
      [
        ["replay", "--detach", ...api, "--judge-route", "claude-login"],
        detachMessage,
      ],
      [
        ["init", "--modeb-config", "modeb.json", ...planCandidates, ...api],
        modeBMessage,
      ],
      [
        [
          "confirm",
          "--modeb-config",
          "modeb.json",
          ...api,
          "--judge-route",
          "claude-login",
        ],
        modeBMessage,
      ],
    ];
    for (const [args, message] of refused) {
      const captured = captureIo();

      expect(
        await executeCli(
          ["--output", "json", ...args, "--repo", repo],
          captured.io,
          runtime(homeDir, "", undefined).runtime,
        ),
        args.join(" "),
      ).toBe(2);
      expect(JSON.parse(captured.stderr())).toMatchObject({
        code: "invalid_option",
        message,
      });
    }

    const accepted = [
      [
        ...planCandidates,
        ...api,
        "--evaluator",
        "braintrust",
        "--evaluator-project-id",
        "project-1",
        "--evaluator-scorer",
        "quality",
      ],
      bothPlan,
      ["--route", "api"],
      ["--route", "claude-login", "--judge-route", "api"],
      ["--api-key-env", "PROVIDER_KEY"],
      ["--header", "x-a: 1"],
    ];
    for (const args of accepted) {
      const captured = captureIo();

      expect(
        await executeCli(
          [
            "--output",
            "json",
            "init",
            ...args,
            "--through",
            "ingest",
            "--traces",
            missingTraces,
            "--repo",
            repo,
          ],
          captured.io,
          runtime(homeDir, "", undefined).runtime,
        ),
        args.join(" "),
      ).toBe(2);
      expect(JSON.parse(captured.stderr()), args.join(" ")).toMatchObject({
        code: "missing_traces_path",
      });
    }
  });

  it("refuses --route codex-login without --judge-route, and with --detach or --modeb-config", async () => {
    const { repo, homeDir, root } = await fixture();
    const api = ["--base-url", "http://127.0.0.1:9/v1"];
    const codexCandidates = [
      "--route",
      "codex-login",
      "--judge-route",
      "claude-login",
    ];
    const refused: Array<[string[], string]> = [
      [
        ["init", "--route", "codex-login"],
        "--route codex-login needs --judge-route: a plan route serves one vendor's models, and the judge must come from another vendor",
      ],
      [
        ["replay", "--detach", ...codexCandidates],
        "--detach runs only on the api route; plan routes run in the foreground",
      ],
      [
        ["replay", "--detach", ...api, "--judge-route", "codex-login"],
        "--detach runs only on the api route; plan routes run in the foreground",
      ],
      [
        ["init", "--modeb-config", "modeb.json", ...codexCandidates],
        "--modeb-config runs Mode B confirmation, which calls models only through the api route; remove it, or use --base-url without a plan route",
      ],
      [
        [
          "confirm",
          "--modeb-config",
          "modeb.json",
          ...api,
          "--judge-route",
          "codex-login",
        ],
        "--modeb-config runs Mode B confirmation, which calls models only through the api route; remove it, or use --base-url without a plan route",
      ],
      [
        ["init", ...codexCandidates, ...api],
        "--base-url, --api-key-env and --header configure the api route, which neither --route nor --judge-route uses",
      ],
    ];
    for (const [args, message] of refused) {
      const captured = captureIo();

      expect(
        await executeCli(
          ["--output", "json", ...args, "--repo", repo],
          captured.io,
          runtime(homeDir, "", undefined).runtime,
        ),
        args.join(" "),
      ).toBe(2);
      expect(JSON.parse(captured.stderr()), args.join(" ")).toMatchObject({
        code: "invalid_option",
        message,
      });
    }

    for (const args of [
      codexCandidates,
      ["--route", "claude-login", "--judge-route", "codex-login"],
      ["--route", "codex-login", "--judge-route", "api", ...api],
    ]) {
      const captured = captureIo();

      expect(
        await executeCli(
          [
            "--output",
            "json",
            "init",
            ...args,
            "--through",
            "ingest",
            "--traces",
            join(root, "no-such-traces.json"),
            "--repo",
            repo,
          ],
          captured.io,
          runtime(homeDir, "", undefined).runtime,
        ),
        args.join(" "),
      ).toBe(2);
      expect(JSON.parse(captured.stderr()), args.join(" ")).toMatchObject({
        code: "missing_traces_path",
      });
    }
  });
});

const fakeBin = fileURLToPath(
  new URL("../../../fixtures/plan-cli-stub/bin", import.meta.url),
);
const demoAppPath = fileURLToPath(
  new URL("../../../fixtures/demo-app", import.meta.url),
);
const modelRouteKey = "project/setup/model-route.json";
const otherUnset: ModelRoute = {
  route: "api",
  judgeRoute: "api",
  api: {
    preset: "other",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKeyEnv: "RM_056_UNSET_KEY",
  },
};
const otherUnsetFlags =
  "--base-url http://127.0.0.1:9/v1 --api-key-env RM_056_UNSET_KEY";
const question = "How should rightmodeler call models?";
const unsetKey =
  "Provider API key environment variable is not set: RM_056_UNSET_KEY";
const noProvider = "Provider configuration is required when replay is reached.";
const noTraces = "A trace input path is required when ingest is reached.";

async function routeRepo(
  source?: string,
): Promise<{ root: string; repo: string; homeDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-cli-route-"));
  temporaryDirectories.push(root);
  const repo = await makeGitFixture(root, source);
  return { root, repo, homeDir: join(root, "home") };
}

async function planClis(
  root: string,
  clis: ReadonlyArray<"claude" | "codex">,
): Promise<{ env: NodeJS.ProcessEnv; records(): Promise<string[]> }> {
  const bin = join(root, "bin");
  await mkdir(bin);
  if (process.platform !== "win32") {
    await symlink(process.execPath, join(bin, "node"));
  }
  for (const cli of clis) await linkFakeCli(bin, cli, join(fakeBin, cli));
  const record = join(root, "plan-stub-record.jsonl");
  const path = hermeticPath(bin);
  vi.stubEnv("PATH", path);
  return {
    env: {
      PATH: path,
      CODEX_HOME: join(root, "codex-home"),
      PLAN_STUB_RECORD: record,
    },
    async records() {
      const text = await readFile(record, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter((line) => line.length > 0)
        .flatMap((line) => {
          const { argv } = JSON.parse(line) as { argv?: string[] };
          return argv === undefined ? [] : [argv.join(" ")];
        })
        .sort();
    },
  };
}

function terminal(
  homeDir: string,
  answers: readonly string[],
  env: NodeJS.ProcessEnv,
  tty = true,
): {
  io: CliIo;
  runtime: Parameters<typeof executeCli>[2];
  stdout(): string;
  stderr(): string;
} {
  const answering = promptAnswers(answers);
  const captured = captureIo();
  const isTTY = tty ? true : undefined;
  return {
    io: {
      stdout: (value) => {
        captured.io.stdout(value);
        answering.observe(value);
      },
      stderr: captured.io.stderr,
    },
    runtime: {
      stdin: Object.assign(answering.input, { isTTY }),
      stdout: Object.assign(
        new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
        { isTTY },
      ),
      env,
      homeDir,
      now: () => new Date("2026-08-15T00:00:00.000Z"),
    },
    stdout: captured.stdout,
    stderr: captured.stderr,
  };
}

async function savedRoute(repo: string): Promise<string | null> {
  const entry = await new FsStore(join(repo, ".rightmodeler")).get(
    modelRouteKey,
  );
  return entry === null ? null : Buffer.from(entry.body).toString("utf8");
}

async function ingestedRuns(repo: string): Promise<NormalizedRun[]> {
  const store = new FsStore(join(repo, ".rightmodeler"));
  const text = async (key: string) =>
    Buffer.from((await store.get(key))!.body).toString("utf8");
  const state = JSON.parse(await text(setupStateKey("project"))) as {
    stages: { ingest: { outputKey: string } };
  };
  return (
    JSON.parse(await text(state.stages.ingest.outputKey)) as {
      runs: NormalizedRun[];
    }
  ).runs;
}

async function storeText(repo: string): Promise<string> {
  const root = join(repo, ".rightmodeler");
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  const texts = await Promise.all(
    files
      .filter((file) => file.isFile())
      .map((file) => readFile(join(file.parentPath, file.name), "utf8")),
  );
  return texts.join("\n");
}

describe("CLI model route question", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("asks how to call models before any stage when an interactive init reaches replay, even with --traces", async () => {
    const { root, repo, homeDir } = await routeRepo(demoAppPath);
    const { env } = await planClis(root, []);
    const run = terminal(
      homeDir,
      ["2", "5", "http://127.0.0.1:9/v1", "RM_056_UNSET_KEY"],
      env,
    );

    const code = await executeCli(
      ["init", "--traces", validTracePath, "--repo", repo],
      run.io,
      run.runtime,
    );

    expect(run.stderr()).toContain(unsetKey);
    expect(code).toBe(2);
    expect(await savedRoute(repo)).toBe(
      '{"version":1,"route":"api","judgeRoute":"api","api":{"preset":"other","baseUrl":"http://127.0.0.1:9/v1","apiKeyEnv":"RM_056_UNSET_KEY"}}',
    );
    const stdout = run.stdout();
    expect(stdout).toContain("RM_056_UNSET_KEY is not set in this shell.");
    expect(stdout).toContain(
      `Saved for this repository. Next time, skip these questions with:\n  ${otherUnsetFlags}\n`,
    );
    expect(stdout.indexOf(question)).toBeGreaterThanOrEqual(0);
    expect(
      stdout.indexOf("Next time, skip these questions with:"),
    ).toBeLessThan(stdout.indexOf("scan: started"));
  }, 120_000);

  it.each([
    { name: "init --through replay", args: ["init", "--through", "replay"] },
    { name: "estimate", args: ["estimate"] },
  ])(
    "asks with --through replay and for estimate ($name)",
    async ({ args }) => {
      const { root, repo, homeDir } = await routeRepo();
      const { env } = await planClis(root, []);
      const run = terminal(homeDir, ["2", "1", "", ""], env);

      expect(
        await executeCli([...args, "--repo", repo], run.io, run.runtime),
      ).toBe(2);
      expect(run.stderr()).toContain(noTraces);
      expect(run.stdout()).toContain(question);
      expect(run.stdout()).toContain(
        "Next time, skip these questions with:\n  --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY\n",
      );
      expect(await savedRoute(repo)).toBe(
        '{"version":1,"route":"api","judgeRoute":"api","api":{"preset":"openrouter","baseUrl":"https://openrouter.ai/api/v1","apiKeyEnv":"OPENROUTER_API_KEY"}}',
      );
    },
  );

  it("saves a plan route with names only and prints its flags", async () => {
    const { root, repo, homeDir } = await routeRepo();
    const clis = await planClis(root, ["claude", "codex"]);
    const run = terminal(homeDir, ["", "", "", "y", ""], {
      ...clis.env,
      RM_056_SENTINEL: "rm-056-sentinel-value",
      OPENROUTER_API_KEY: "rm-056-sentinel-key",
    });

    const code = await executeCli(
      ["init", "--repo", repo],
      run.io,
      run.runtime,
    );

    expect(run.stderr()).toContain(noTraces);
    expect(code).toBe(2);
    expect(await savedRoute(repo)).toBe(
      '{"version":1,"route":"codex-login","judgeRoute":"claude-login"}',
    );
    expect(await storeText(repo)).not.toContain("rm-056-sentinel");
    expect(run.stdout()).toContain(
      "Saved for this repository. Next time, skip these questions with:\n  --route codex-login --judge-route claude-login\n",
    );
    expect(await clis.records()).toEqual([
      "--version",
      "--version",
      '-c cli_auth_credentials_store="file" login status',
      "auth status --json",
    ]);
  });

  it("an OpenAI key judged through claude prints the route, judge route and price list", async () => {
    const { root, repo, homeDir } = await routeRepo();
    const clis = await planClis(root, ["claude"]);
    const run = terminal(homeDir, ["2", "3", "", "y", ""], {
      ...clis.env,
      OPENAI_API_KEY: "rm-056-sentinel-key",
    });

    const code = await executeCli(
      ["init", "--repo", repo],
      run.io,
      run.runtime,
    );

    expect(run.stderr()).toContain(noTraces);
    expect(code).toBe(2);
    expect(run.stdout()).toContain("OPENAI_API_KEY is set.\n");
    expect(run.stdout()).toContain(
      "Next time, skip these questions with:\n  --base-url https://api.openai.com/v1 --api-key-env OPENAI_API_KEY --route api --judge-route claude-login --catalog-reference https://ai-gateway.vercel.sh/v1/models\n",
    );
    expect(await savedRoute(repo)).toBe(
      '{"version":1,"route":"api","judgeRoute":"claude-login","api":{"preset":"openai","baseUrl":"https://api.openai.com/v1","apiKeyEnv":"OPENAI_API_KEY","catalogReference":"https://ai-gateway.vercel.sh/v1/models"}}',
    );
    expect(await storeText(repo)).not.toContain("rm-056-sentinel");
  });

  it("a claude plan judged through an API key prints the route, judge route and endpoint", async () => {
    const { root, repo, homeDir } = await routeRepo();
    const clis = await planClis(root, ["claude"]);
    const run = terminal(homeDir, ["", "", "", "", "", "y", ""], clis.env);

    const code = await executeCli(
      ["init", "--repo", repo],
      run.io,
      run.runtime,
    );

    expect(run.stderr()).toContain(noTraces);
    expect(code).toBe(2);
    expect(run.stdout()).toContain(
      "Next time, skip these questions with:\n  --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY --route claude-login --judge-route api\n",
    );
    expect(await savedRoute(repo)).toBe(
      '{"version":1,"route":"claude-login","judgeRoute":"api","api":{"preset":"openrouter","baseUrl":"https://openrouter.ai/api/v1","apiKeyEnv":"OPENROUTER_API_KEY"}}',
    );
    expect(await clis.records()).toEqual(["--version", "auth status --json"]);
  });

  it("a flag passed with the question wins over the preset's value", async () => {
    const { root, repo, homeDir } = await routeRepo();
    const clis = await planClis(root, ["claude"]);
    const run = terminal(homeDir, ["2", "3", "", "y", ""], clis.env);

    const code = await executeCli(
      ["init", "--catalog-reference", "./local.json", "--repo", repo],
      run.io,
      run.runtime,
    );

    expect(run.stderr()).toContain(noTraces);
    expect(code).toBe(2);
    expect(run.stdout()).toContain(
      `Next time, skip these questions with:\n  --base-url https://api.openai.com/v1 --api-key-env OPENAI_API_KEY --route api --judge-route claude-login --catalog-reference ${resolve("./local.json")}\n`,
    );
    expect(JSON.parse((await savedRoute(repo))!)).toMatchObject({
      api: { catalogReference: "https://ai-gateway.vercel.sh/v1/models" },
    });
  });

  it("Enter keeps the saved route and --yes applies it without asking", async () => {
    const { root, repo, homeDir } = await routeRepo(demoAppPath);
    const clis = await planClis(root, ["claude", "codex"]);
    await saveModelRoute({ repo }, otherUnset);
    const kept = terminal(homeDir, [""], clis.env);

    expect(
      await executeCli(
        ["init", "--traces", validTracePath, "--repo", repo],
        kept.io,
        kept.runtime,
      ),
    ).toBe(2);
    expect(kept.stderr()).toContain(unsetKey);
    expect(kept.stdout()).toContain(
      `Models: ${otherUnsetFlags} (saved for this repository)\n`,
    );
    expect(kept.stdout()).not.toContain(question);
    expect(kept.stdout()).not.toContain("Next time, skip these questions");

    const yes = terminal(homeDir, [], clis.env);

    expect(
      await executeCli(
        ["init", "--yes", "--traces", validTracePath, "--repo", repo],
        yes.io,
        yes.runtime,
      ),
    ).toBe(2);
    expect(yes.stderr()).toContain(unsetKey);
    expect(yes.stdout()).toContain(
      `Using the saved model route: ${otherUnsetFlags}\n`,
    );
    expect(yes.stdout()).not.toContain("saved for this repository");
    expect(yes.stdout()).not.toContain(question);
    expect(await clis.records()).toEqual([]);
  }, 120_000);

  it("declining consent or cancelling continues with no route, saves nothing and no longer asks for a base URL", async () => {
    const { root, repo, homeDir } = await routeRepo(demoAppPath);
    const clis = await planClis(root, ["claude", "codex"]);
    const declined = terminal(homeDir, ["", "", "", "n"], clis.env);

    expect(
      await executeCli(
        ["init", "--traces", validTracePath, "--repo", repo],
        declined.io,
        declined.runtime,
      ),
    ).toBe(2);
    expect(declined.stdout()).toContain("[y/N]: ");
    expect(declined.stderr()).toContain(noProvider);
    expect(declined.stdout()).not.toContain("Provider base URL");
    expect(await savedRoute(repo)).toBeNull();

    const cancelled = terminal(homeDir, [], clis.env);

    expect(
      await executeCli(
        ["init", "--traces", validTracePath, "--repo", repo],
        cancelled.io,
        cancelled.runtime,
      ),
    ).toBe(2);
    expect(cancelled.stdout()).toContain(question);
    expect(cancelled.stderr()).toContain(noProvider);
    expect(cancelled.stdout()).not.toContain("Provider base URL");
    expect(await savedRoute(repo)).toBeNull();
  }, 120_000);

  it.each([
    { name: "machine output", args: ["--output", "json", "init"], tty: true },
    { name: "no terminal", args: ["init"], tty: false },
    {
      name: "route flags",
      args: ["init", "--route", "codex-login", "--judge-route", "claude-login"],
      tty: true,
    },
    { name: "api route flag", args: ["init", "--route", "api"], tty: true },
    {
      name: "base URL",
      args: ["init", "--base-url", "http://127.0.0.1:9/v1"],
      tty: true,
    },
    {
      name: "key variable",
      args: ["init", "--api-key-env", "RM_056_UNSET_KEY"],
      tty: true,
    },
    { name: "header", args: ["init", "--header", "x-a: b"], tty: true },
    { name: "plan", args: ["init", "--plan"], tty: true },
    {
      name: "through shortlist",
      args: ["init", "--through", "shortlist"],
      tty: true,
    },
  ])(
    "never asks or reads a saved route with machine output, without a terminal, with a route or API flag, with --plan, or with --through shortlist ($name)",
    async ({ args, tty }) => {
      const { root, repo, homeDir } = await routeRepo();
      const clis = await planClis(root, ["claude", "codex"]);
      await saveModelRoute({ repo }, otherUnset);
      const run = terminal(homeDir, [""], clis.env, tty);
      const code = args.includes("--plan") ? 0 : 2;

      expect(
        await executeCli([...args, "--repo", repo], run.io, run.runtime),
      ).toBe(code);
      if (code === 2) expect(run.stderr()).toContain(noTraces);
      expect(run.stdout()).not.toContain(question);
      expect(run.stdout()).not.toContain("saved for this repository");
      expect(run.stdout()).not.toContain("Using the saved model route");
      expect(await clis.records()).toEqual([]);
    },
  );

  it("never reads the saved route in a non-interactive run", async () => {
    const { root, repo, homeDir } = await routeRepo(demoAppPath);
    const clis = await planClis(root, ["claude", "codex"]);
    await saveModelRoute({ repo }, otherUnset);
    for (const args of [
      ["--output", "json", "init"],
      ["init", "--yes"],
    ]) {
      const run = terminal(homeDir, [], clis.env, false);

      expect(
        await executeCli(
          [...args, "--traces", validTracePath, "--repo", repo],
          run.io,
          run.runtime,
        ),
        args.join(" "),
      ).toBe(2);
      expect(run.stderr(), args.join(" ")).toContain(noProvider);
      expect(run.stdout(), args.join(" ")).not.toContain(
        "Using the saved model route",
      );
    }
  }, 120_000);

  it("ignores an unreadable saved route and asks again", async () => {
    for (const body of [
      Buffer.from(JSON.stringify({ version: 2 })),
      Buffer.from("{not json"),
      Buffer.from(
        JSON.stringify({ version: 2, route: "api", judgeRoute: "api" }),
      ),
      Buffer.from(
        JSON.stringify({
          version: 1,
          route: "api",
          judgeRoute: "api",
          api: {
            preset: "other",
            baseUrl: "https://u:rm056pw@x.example/v1",
            apiKeyEnv: "RM_KEY",
          },
        }),
      ),
      Buffer.from(
        JSON.stringify({
          version: 1,
          route: "api",
          judgeRoute: "api",
          api: {
            preset: "other",
            baseUrl: "https://x.example/v1",
            apiKeyEnv: "sk-live-rm056secret",
          },
        }),
      ),
    ]) {
      const { root, repo, homeDir } = await routeRepo();
      await new FsStore(join(repo, ".rightmodeler")).compareAndSwap(
        modelRouteKey,
        0,
        body,
        0,
      );
      const { env } = await planClis(root, []);
      const run = terminal(homeDir, ["2", "", "", ""], env);

      expect(
        await executeCli(["init", "--repo", repo], run.io, run.runtime),
      ).toBe(2);
      expect(run.stderr()).toContain(noTraces);
      expect(run.stdout()).toContain(question);
      expect(run.stdout()).not.toContain("saved for this repository");
      expect(run.stdout()).not.toContain("rm056");
      expect(JSON.parse((await savedRoute(repo))!)).toEqual({
        version: 1,
        route: "api",
        judgeRoute: "api",
        api: {
          preset: "openrouter",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKeyEnv: "OPENROUTER_API_KEY",
        },
      });
    }
  });

  it("with --modeb-config ignores a saved plan route and offers only API routes", async () => {
    for (const stored of [
      { route: "codex-login", judgeRoute: "claude-login" },
      {
        route: "api",
        judgeRoute: "claude-login",
        api: {
          preset: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKeyEnv: "OPENAI_API_KEY",
          catalogReference: "https://ai-gateway.vercel.sh/v1/models",
        },
      },
    ] satisfies ModelRoute[]) {
      const { root, repo, homeDir } = await routeRepo();
      const clis = await planClis(root, ["claude", "codex"]);
      const modeB = join(root, "modeb.json");
      await writeFile(
        modeB,
        JSON.stringify({
          version: "1",
          image: "node:24",
          appSpec: { mountPath: "/app", command: ["node", "{caseFile}"] },
          stepMap: { answer: "x-step" },
        }),
      );
      await saveModelRoute({ repo }, stored);
      const run = terminal(homeDir, ["1", "", ""], clis.env);

      expect(
        await executeCli(
          ["init", "--modeb-config", modeB, "--repo", repo],
          run.io,
          run.runtime,
        ),
        stored.route,
      ).toBe(2);
      expect(run.stderr(), stored.route).toContain(noTraces);
      const stdout = run.stdout();
      expect(stdout, stored.route).toContain(
        "Mode B confirmation (--modeb-config) needs an API key for candidates and the judge, so only OpenRouter, Vercel AI Gateway and other endpoints are offered.\nWhich provider or gateway?\n1. OpenRouter\n2. Vercel AI Gateway\n3. Another OpenAI-compatible endpoint\n",
      );
      for (const hidden of [
        "saved for this repository",
        question,
        "OpenAI (",
        "Anthropic (",
        "claude (",
        "codex (",
      ]) {
        expect(stdout, stored.route).not.toContain(hidden);
      }
      expect(stdout, stored.route).toContain(
        "Next time, skip these questions with:\n  --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY\n",
      );
      expect(await clis.records(), stored.route).toEqual([]);
    }
  });

  it("keeps the API key variables it names away from the claude and codex status checks", async () => {
    const { root, repo, homeDir } = await routeRepo(demoAppPath);
    const clis = await planClis(root, ["claude", "codex"]);
    await saveModelRoute(
      { repo },
      { ...otherUnset, api: { ...otherUnset.api!, apiKeyEnv: "RM_SAVED_KEY" } },
    );
    const keyNames = [
      "AI_GATEWAY_API_KEY",
      "OPENROUTER_API_KEY",
      "RIGHTMODELER_API_KEY",
      "RM_SAVED_KEY",
    ];
    const run = terminal(
      homeDir,
      ["c", "2", "5", "http://127.0.0.1:9/v1", "RM_056_UNSET_KEY"],
      {
        ...clis.env,
        ...Object.fromEntries(
          keyNames.map((name) => [name, "rm-key-sentinel"]),
        ),
      },
    );

    expect(
      await executeCli(
        ["init", "--traces", validTracePath, "--repo", repo],
        run.io,
        run.runtime,
      ),
    ).toBe(2);
    expect(run.stderr()).toContain(unsetKey);
    expect(await clis.records()).toEqual([
      "--version",
      "--version",
      '-c cli_auth_credentials_store="file" login status',
      "auth status --json",
    ]);
    const envNames = (
      await readFile(join(root, "plan-stub-record.jsonl"), "utf8")
    )
      .split("\n")
      .filter((line) => line.length > 0)
      .flatMap((line) => {
        const { event, envNames } = JSON.parse(line) as {
          event: string;
          envNames?: string[];
        };
        return event === "start" ? envNames! : [];
      });
    expect(envNames.filter((name) => keyNames.includes(name))).toEqual([]);
  }, 120_000);
});

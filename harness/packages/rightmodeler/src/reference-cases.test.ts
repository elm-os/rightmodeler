import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { traceAdapters } from "./data/adapters.js";
import { runPipeline } from "./pipeline.js";
import { ProtocolError, Reporter } from "./protocol.js";
import { makeGitFixture } from "./test-utils/git-fixture.js";

const demoAppPath = fileURLToPath(
  new URL("../../../fixtures/demo-app", import.meta.url),
);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function demoRepo(): Promise<{ root: string; repo: string }> {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-reference-cases-"));
  temporaryDirectories.push(root);
  return { root, repo: await makeGitFixture(root, demoAppPath, "demo-app") };
}

function quietReporter(): Reporter {
  return new Reporter("json", {
    stdout: () => undefined,
    stderr: () => undefined,
  });
}

// Reference cases for the demo app's summarize call site, written without token usage.
function casesWithoutUsage(count: number): string {
  return Array.from({ length: count }, (_, index) =>
    JSON.stringify({
      name: "summarize",
      case_id: `summarize-${index + 1}`,
      model: "acme/large-1",
      messages: [
        {
          role: "system",
          content: "Summarize the article faithfully in two concise sentences.",
        },
        {
          role: "user",
          content: `Article ${index + 1}: the library extended its weekend hours after visits rose ${index + 1} percent.`,
        },
      ],
      response: {
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: `The library extended its weekend hours. Visits rose ${index + 1} percent.`,
            },
            finish_reason: "stop",
          },
        ],
      },
    }),
  ).join("\n");
}

async function protocolError(run: Promise<unknown>): Promise<ProtocolError> {
  const error = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ProtocolError);
  return error as ProtocolError;
}

describe("reference cases", () => {
  it("names reference cases in the missing traces remedy", async () => {
    const { root, repo } = await demoRepo();

    const error = await protocolError(
      runPipeline({
        repo,
        store: join(root, "store"),
        through: "ingest",
        reporter: quietReporter(),
      }),
    );

    expect(error).toMatchObject({ exitCode: 2, code: "missing_traces_path" });
    expect(error.remedy).toBe(
      `Pass --traces <path> with a trace file in one of the supported formats: ${traceAdapters.map(({ name }) => name).join(", ")}. If your app does not record prompts and outputs, write reference cases instead: run rightmodeler docs reference-cases.`,
    );
  });

  it("reads a case file without usage through corpus and stops at shortlist", async () => {
    const { root, repo } = await demoRepo();
    const traces = join(root, "cases.jsonl");
    await writeFile(traces, `${casesWithoutUsage(80)}\n`);
    const store = join(root, "store");

    await runPipeline({
      repo,
      store,
      traces,
      through: "corpus",
      reporter: quietReporter(),
    });
    const error = await protocolError(
      runPipeline({
        repo,
        store,
        traces,
        through: "shortlist",
        reporter: quietReporter(),
      }),
    );

    expect(error).toMatchObject({
      exitCode: 2,
      code: "active_corpus_usage_unavailable",
      remedy:
        "Publish a corpus version built from traces that include token usage. In reference cases, set usage.prompt_tokens and usage.completion_tokens on every line.",
    });
  }, 120_000);
});

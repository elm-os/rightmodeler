import "./test-utils/hermetic-home.js";

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  initializeFixtureRepository,
  readStageArtifact,
  removeTemporaryDirectories,
  runCli,
  temporaryDirectories,
} from "./test-utils/e2e.js";

// Family `own` has two call sites of its own (a.ts, b.ts) and shares r.ts with family `helped`.
// `helped` also reaches the helper. Whether or not the helper takes its functionId from the
// caller, `own` must keep the placement 0.7.0 gives it: r.ts stays shared.
const call = (
  name: string,
  model: string,
  telemetry: string,
) => `import { generateText } from "ai";

export async function ${name}(prompt: string) {
  const { text } = await generateText({
    model: "${model}",
    prompt,${telemetry}
  });
  return text;
}
`;

function referenceCases(): string {
  const lines: string[] = [];
  const add = (family: string, model: string, count: number) => {
    for (let index = 0; index < count; index += 1) {
      lines.push(
        JSON.stringify({
          name: family,
          case_id: `${family}-${model}-${index}`,
          model,
          messages: [
            { role: "system", content: `Answer for ${family}.` },
            { role: "user", content: `Question ${index} for ${model}.` },
          ],
          response: {
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: `answer ${index}` },
                finish_reason: "stop",
              },
            ],
          },
          usage: { prompt_tokens: 20, completion_tokens: 2 },
        }),
      );
    }
  };
  add("own", "acme/a-1", 30);
  add("own", "acme/b-1", 30);
  add("own", "acme/r-1", 30);
  add("helped", "acme/r-1", 30);
  add("helped", "acme/h-1", 30);
  return `${lines.join("\n")}\n`;
}

async function plan(helperTelemetry: string) {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-caller-key-"));
  temporaryDirectories.push(root);
  const repo = join(root, "app");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({
      name: "app",
      private: true,
      dependencies: { ai: "7.0.110" },
    }),
  );
  await writeFile(join(repo, "src", "a.ts"), call("first", "acme/a-1", ""));
  await writeFile(join(repo, "src", "b.ts"), call("second", "acme/b-1", ""));
  await writeFile(join(repo, "src", "r.ts"), call("shared", "acme/r-1", ""));
  await writeFile(
    join(repo, "src", "helper.ts"),
    call("callModel", "acme/h-1", helperTelemetry),
  );
  await initializeFixtureRepository(repo);
  const traces = join(root, "cases.jsonl");
  await writeFile(traces, referenceCases());
  const result = await runCli([
    "init",
    "--through",
    "shortlist",
    "--traces",
    traces,
    "--output",
    "json",
    "--repo",
    repo,
  ]);
  expect(result.code, result.stderr).toBe(0);
  const storeRoot = join(repo, ".rightmodeler");
  const reconcile = (await readStageArtifact(storeRoot, "reconcile")) as {
    records: Array<{
      stepId: string;
      callSite: { path: string };
      callerKeyOf?: string;
    }>;
  };
  const shortlist = (await readStageArtifact(storeRoot, "shortlist")) as {
    familyPlans: Array<{
      familyId: string;
      stepIds: string[];
      binding?: string;
    }>;
    cases: Array<{ family: string; caseId: string; stepId: string }>;
  };
  return { reconcile, shortlist };
}

afterAll(removeTemporaryDirectories);

describe("caller-key placement", () => {
  it("keeps the placement of a family with two call sites of its own when another family is rebound", async () => {
    const plain = await plan("");
    const fromCaller = await plan("\n    telemetry: { functionId: name },");
    const ownOf = ({ shortlist }: typeof plain) => ({
      plan: shortlist.familyPlans.find(({ familyId }) => familyId === "own"),
      cases: shortlist.cases.filter(({ family }) => family === "own"),
    });

    expect(ownOf(plain).plan!.stepIds).toHaveLength(2);
    expect(ownOf(fromCaller)).toEqual(ownOf(plain));

    const derived = fromCaller.reconcile.records.filter(
      ({ callerKeyOf }) => callerKeyOf !== undefined,
    );
    expect(derived.map(({ callSite }) => callSite.path)).toEqual([
      "src/helper.ts",
    ]);
    expect(
      fromCaller.shortlist.familyPlans.find(
        ({ familyId }) => familyId === "helped",
      ),
    ).toMatchObject({ binding: "caller_key", stepIds: [derived[0]!.stepId] });
  });
});

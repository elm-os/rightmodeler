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

type Mix = readonly (readonly [family: string, model: string])[];

const sharesPlainSite: Mix = [
  ["own", "acme/a-1"],
  ["own", "acme/b-1"],
  ["own", "acme/r-1"],
  ["helped", "acme/r-1"],
  ["helped", "acme/h-1"],
];

function referenceCases(mix: Mix): string {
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
  for (const [family, model] of mix) add(family, model, 30);
  return `${lines.join("\n")}\n`;
}

// More call sites: file, model, and whether it takes the helper's telemetry.
type Extra = readonly (readonly [
  file: string,
  model: string,
  helper: boolean,
])[];

async function plan(
  helperTelemetry: string,
  mix: Mix = sharesPlainSite,
  extra: Extra = [],
) {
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
  for (const [file, model, helper] of extra) {
    await writeFile(
      join(repo, "src", file),
      call("extra", model, helper ? helperTelemetry : ""),
    );
  }
  await initializeFixtureRepository(repo);
  const traces = join(root, "cases.jsonl");
  await writeFile(traces, referenceCases(mix));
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

const FROM_CALLER = "\n    telemetry: { functionId: name },";

function ownOf({ shortlist }: Awaited<ReturnType<typeof plan>>) {
  return {
    plan: shortlist.familyPlans.find(({ familyId }) => familyId === "own"),
    cases: shortlist.cases.filter(({ family }) => family === "own"),
  };
}

afterAll(removeTemporaryDirectories);

describe("caller-key placement", () => {
  it("keeps the placement of a family with two call sites of its own when another family is rebound", async () => {
    const plain = await plan("");
    const fromCaller = await plan(FROM_CALLER);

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

  it("keeps the placement of a family with two call sites of its own that shares the helper itself", async () => {
    const mix: Mix = [
      ["own", "acme/a-1"],
      ["own", "acme/b-1"],
      ["own", "acme/h-1"],
      ["helped", "acme/h-1"],
    ];
    const plain = await plan("", mix);
    const fromCaller = await plan(FROM_CALLER, mix);

    expect(ownOf(plain).plan!.stepIds).toHaveLength(2);
    expect(ownOf(fromCaller)).toEqual(ownOf(plain));
  });

  it("plans all cases of a family on the helper that is not protected and keeps the protecting family's placement", async () => {
    // `spread` reaches the helper that `own` protects and a second helper, g.ts.
    const mix: Mix = [
      ["own", "acme/a-1"],
      ["own", "acme/b-1"],
      ["own", "acme/h-1"],
      ["spread", "acme/h-1"],
      ["spread", "acme/g-1"],
    ];
    const extra: Extra = [["g.ts", "acme/g-1", true]];
    const plain = await plan("", mix, extra);
    const fromCaller = await plan(FROM_CALLER, mix, extra);

    expect(ownOf(plain).plan!.stepIds).toHaveLength(2);
    expect(ownOf(fromCaller)).toEqual(ownOf(plain));

    const derived = fromCaller.reconcile.records.filter(
      ({ callerKeyOf }) => callerKeyOf !== undefined,
    );
    expect(derived.map(({ callSite }) => callSite.path)).toEqual(["src/g.ts"]);
    expect(
      fromCaller.shortlist.familyPlans.find(
        ({ familyId }) => familyId === "spread",
      ),
    ).toMatchObject({ binding: "caller_key", stepIds: [derived[0]!.stepId] });
    const spreadCases = fromCaller.shortlist.cases.filter(
      ({ family }) => family === "spread",
    );
    expect(spreadCases.length).toBeGreaterThan(30);
    expect(
      spreadCases.every(({ stepId }) => stepId === derived[0]!.stepId),
    ).toBe(true);
  });

  it("derives nothing for a family whose every step is ambiguous between the helper and a plain site", async () => {
    const mix: Mix = [["tied", "acme/h-1"]];
    const extra: Extra = [["p.ts", "acme/h-1", false]];
    const plain = await plan("", mix, extra);
    const fromCaller = await plan(FROM_CALLER, mix, extra);

    expect(
      fromCaller.reconcile.records.filter(
        ({ callerKeyOf }) => callerKeyOf !== undefined,
      ),
    ).toEqual([]);
    expect(fromCaller.shortlist.familyPlans).toEqual(
      plain.shortlist.familyPlans,
    );
    expect(fromCaller.shortlist.cases).toEqual(plain.shortlist.cases);
  });
});

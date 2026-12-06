import "./test-utils/hermetic-home.js";

import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FsStore, readLedger } from "@rightmodeler/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listApprovedSwapSets } from "./pipeline.js";
import {
  execFileAsync,
  initializeFixtureRepository,
  readStageArtifact,
  removeTemporaryDirectories,
  runCli,
  secret,
  startGithubStub,
  startStub,
  temporaryDirectories,
} from "./test-utils/e2e.js";

afterAll(removeTemporaryDirectories);

const helperAppsPath = fileURLToPath(
  new URL("../../../fixtures/helper-apps/", import.meta.url),
);
const casesPath = fileURLToPath(
  new URL(
    "../../../fixtures/reference-cases/lookup-table-app.jsonl",
    import.meta.url,
  ),
);
const textFamilies = ["enrich-keywords", "enrich-summary", "router"];
const apiKeyEnv = "RIGHTMODELER_HELPER_APPS_API_KEY";
const tokenEnv = "RIGHTMODELER_HELPER_APPS_GITHUB_TOKEN";
const githubToken = "github-helper-apps-token";
const env = { env: { [apiKeyEnv]: secret, [tokenEnv]: githubToken } };

interface StoredRecord {
  stepId: string;
  callSite: { path: string; line: number };
  family: string;
  traceKey?: string;
  callerKeyOf?: string;
  traceKeyFromCaller?: true;
  currentModel: string | null;
}

interface FamilyPlan {
  familyId: string;
  binding?: string;
  stepIds: string[];
  abstainReason?: { reason: string };
}

interface Refusal {
  code: string;
  message: string;
  detail: unknown;
}

interface CaseLine {
  name: string;
  case_id: string;
}

async function caseLines(): Promise<CaseLine[]> {
  return (await readFile(casesPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CaseLine);
}

async function writeSource(repo: string, path: string, text: string) {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), text);
}

async function sourceTree(dir: string): Promise<Record<string, unknown>> {
  const tree: Record<string, unknown> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === ".rightmodeler") continue;
    const path = join(dir, entry.name);
    tree[entry.name] = entry.isDirectory()
      ? await sourceTree(path)
      : await readFile(path, "utf8");
  }
  return tree;
}

// A copy of one helper app, changed by `edit` before its first commit, with the given
// reference case lines as its traces.
async function helperApp(
  app: string,
  cases: readonly CaseLine[],
  edit?: (repo: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), `rightmodeler-helper-${app}-`));
  temporaryDirectories.push(root);
  const repo = join(root, app);
  await cp(join(helperAppsPath, app), repo, { recursive: true });
  await edit?.(repo);
  await initializeFixtureRepository(repo);
  const traces = join(root, "cases.jsonl");
  await writeFile(
    traces,
    `${cases.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  return { repo, traces, storeRoot: join(repo, ".rightmodeler") };
}

async function textCases(families = textFamilies): Promise<CaseLine[]> {
  return (await caseLines()).filter(({ name }) => families.includes(name));
}

// init through report against the stub provider. One named candidate keeps each run
// short; binding does not depend on it.
async function initThroughReport(repo: string, traces: string) {
  const stub = await startStub();
  let result;
  try {
    result = await runCli(
      [
        "init",
        "--through",
        "report",
        "--traces",
        traces,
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
      env,
    );
  } finally {
    await stub.close();
  }
  const output = JSON.parse(result.stdout) as {
    familyOutcomes: Array<{
      familyId: string;
      decisionDisplay: string;
      confirmation?: { blocker?: string };
    }>;
    verdicts: Array<{
      familyId: string;
      decision: string;
      abstainReason?: { reason: string };
    }>;
  };
  const storeRoot = join(repo, ".rightmodeler");
  const warnings = result.stderr
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as { event?: string; code: string; message: string },
    )
    .filter(({ event }) => event === "warning");
  const shortlist = (await readStageArtifact(storeRoot, "shortlist")) as {
    familyPlans: FamilyPlan[];
    steps: Array<{
      stepId: string;
      family: string;
      currentModel: string | null;
      tracedModel?: string;
    }>;
  };
  return {
    code: result.code,
    stderr: result.stderr,
    outcomes: Object.fromEntries(
      output.familyOutcomes.map(({ familyId, decisionDisplay }) => [
        familyId,
        decisionDisplay,
      ]),
    ),
    blockers: Object.fromEntries(
      output.familyOutcomes.map(({ familyId, confirmation }) => [
        familyId,
        confirmation?.blocker,
      ]),
    ),
    verdicts: output.verdicts,
    warnings: warnings.map(({ code }) => code),
    callerKeyWarnings: warnings
      .filter(({ code }) => code === "caller_key_binding")
      .map(({ message }) => message),
    messages: (code: string) =>
      warnings
        .filter((warning) => warning.code === code)
        .map(({ message }) => message),
    report: await readFile(
      join(storeRoot, "project", "reports", "report.md"),
      "utf8",
    ),
    scan: (
      (await readStageArtifact(storeRoot, "scan")) as {
        records: StoredRecord[];
      }
    ).records,
    reconcile: (
      (await readStageArtifact(storeRoot, "reconcile")) as {
        records: StoredRecord[];
      }
    ).records,
    plans: shortlist.familyPlans,
    steps: shortlist.steps,
  };
}

async function lifecycleEventCount(storeRoot: string): Promise<number> {
  return (await readLedger(new FsStore(storeRoot), "project")).lifecycleEvents
    .length;
}

// apply against a GitHub stub seeded with the repository at HEAD, and with `merge`, merge
// the pull request and let watch record it. Returns the result and every write the stub
// saw from apply.
async function applyTo(
  repo: string,
  app: string,
  { dryRun, merge = false }: { dryRun: boolean; merge?: boolean },
) {
  const github = await startGithubStub(githubToken);
  const githubBaseUrl = `http://127.0.0.1:${github.port}`;
  const control = (path: string, body: unknown) =>
    fetch(`${githubBaseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${githubToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const githubArgs = [
    "--owner",
    "acme",
    "--github-repo",
    app,
    "--github-base-url",
    githubBaseUrl,
    "--github-token-env",
    tokenEnv,
    "--output",
    "json",
    "--repo",
    repo,
  ];
  try {
    const head = (
      await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], {
        encoding: "utf8",
      })
    ).stdout.trim();
    const seeded = await control("/__test/seed", {
      owner: "acme",
      repo: app,
      defaultBranch: "main",
      sha: head,
      tree: await sourceTree(repo),
    });
    expect(seeded.status).toBe(201);
    const applied = await runCli(
      ["apply", ...(dryRun ? ["--dry-run"] : []), ...githubArgs],
      env,
    );
    const writes = github
      .getHits()
      .filter(
        ({ method, path }) =>
          !path.startsWith("/__test/") &&
          ["POST", "PUT", "PATCH", "DELETE"].includes(method),
      );
    if (merge) {
      expect(applied.code, applied.stderr).toBe(0);
      expect(
        (
          await control("/__test/merge", {
            owner: "acme",
            repo: app,
            pullNumber: 1,
          })
        ).status,
      ).toBe(200);
      const watched = await runCli(["watch", ...githubArgs, "--pr", "1"], env);
      expect(watched.code, watched.stderr).toBe(1);
    }
    return {
      code: applied.code,
      stderr: applied.stderr,
      result: JSON.parse(applied.stdout) as {
        status: string;
        reasons?: Refusal[];
      },
      writes,
    };
  } finally {
    await github.close();
  }
}

// apply --dry-run writes nothing: no GitHub write, no change in the repository, no
// lifecycle event.
async function refusedDryRun(repo: string, app: string, storeRoot: string) {
  const before = await lifecycleEventCount(storeRoot);
  const applied = await applyTo(repo, app, { dryRun: true });
  expect(applied.code, applied.stderr).toBe(1);
  expect(applied.result.status).toBe("refused");
  expect(applied.writes).toEqual([]);
  expect(
    (
      await execFileAsync("git", ["-C", repo, "status", "--porcelain"], {
        encoding: "utf8",
      })
    ).stdout,
  ).toBe("?? .rightmodeler/\n");
  expect(await lifecycleEventCount(storeRoot)).toBe(before);
  return applied.result.reasons!;
}

function outsideCall(path: string, line: number): Refusal {
  return {
    code: "model_outside_call",
    message: `The model for ${path}:${line} is set outside the call (a lookup table, a helper or a variable), so rightmodeler cannot edit it. Change the model identifier where it is defined.`,
    detail: { path, line },
  };
}

const allFamiliesOn = (site: string) =>
  `${site} takes its functionId from the caller. Families enrich-keywords, enrich-summary, router are replayed on it by the functionId in their traces, not by a literal in the code. apply will not edit this call.`;

// The report section that lists each helper with the families planned on it.
function callerKeySection(rows: readonly string[]): string {
  return [
    "## Call sites that take their functionId from the caller",
    "",
    "These families are tied to the call site by the functionId in their traces, not by a literal in the code. apply does not edit such a call site.",
    "",
    "| Call site | Families |",
    "| --- | --- |",
    ...rows,
    "",
    "## Blocked families",
  ].join("\n");
}

const sectionTitle = "## Call sites that take their functionId from the caller";

// One scanned helper and one derived record per family on it, each planned on its own
// derived step.
function expectDerivedPerFamily(
  run: Awaited<ReturnType<typeof initThroughReport>>,
  families: readonly string[],
  line: number,
) {
  expect(run.scan).toHaveLength(1);
  const helper = run.scan[0]!;
  expect(helper).toMatchObject({
    callSite: { path: "src/lib/llm.ts", line },
    traceKeyFromCaller: true,
  });
  expect(helper.traceKey).toBeUndefined();
  const derived = run.reconcile.filter(
    ({ callerKeyOf }) => callerKeyOf !== undefined,
  );
  expect(derived.map(({ traceKey }) => traceKey)).toEqual(families);
  for (const record of derived) {
    expect(record).toMatchObject({
      callerKeyOf: helper.stepId,
      family: record.traceKey,
      callSite: { path: "src/lib/llm.ts", line },
      currentModel: "acme/large-1",
    });
    expect(record.traceKeyFromCaller).toBeUndefined();
  }
  expect(run.reconcile).toHaveLength(families.length + 1);
  for (const family of families) {
    const plan = run.plans.find(({ familyId }) => familyId === family)!;
    expect(plan.binding).toBe("caller_key");
    expect(plan.abstainReason).toBeUndefined();
    expect(plan.stepIds).toEqual([
      derived.find(({ traceKey }) => traceKey === family)!.stepId,
    ]);
  }
}

describe("helper apps on reference cases", () => {
  for (const app of ["object-args", "positional-table"]) {
    it(`${app}: recommends each family on its own step at the helper, and apply refuses to edit the helper`, async () => {
      const { repo, traces, storeRoot } = await helperApp(
        app,
        await textCases(),
      );
      const run = await initThroughReport(repo, traces);

      expect(run.code, run.stderr).toBe(1);
      expect(run.warnings).toEqual(["caller_key_binding"]);
      expect(run.callerKeyWarnings).toEqual([
        allFamiliesOn("src/lib/llm.ts:12"),
      ]);
      expect(run.report).toContain(
        callerKeySection([
          "| src/lib/llm.ts:12 | enrich-keywords, enrich-summary, router |",
        ]),
      );
      expect(run.outcomes).toEqual({
        "enrich-keywords": "recommend",
        "enrich-summary": "recommend",
        router: "recommend",
      });
      expect(run.scan[0]!.currentModel).toBeNull();
      expectDerivedPerFamily(run, textFamilies, 12);
      // The scanned helper keeps its place, ahead of the derived records.
      expect(run.reconcile[0]!.stepId).toBe(run.scan[0]!.stepId);

      // One refusal for the helper's file, which all three families share.
      expect(await refusedDryRun(repo, app, storeRoot)).toEqual([
        outsideCall("src/lib/llm.ts", 12),
      ]);
    });
  }

  it("one-family: recommends the one family on its step at the helper", async () => {
    const { repo, traces, storeRoot } = await helperApp(
      "one-family",
      await textCases(["router"]),
    );
    const run = await initThroughReport(repo, traces);

    expect(run.code, run.stderr).toBe(1);
    expect(run.warnings).toEqual(["caller_key_binding"]);
    expect(run.callerKeyWarnings).toEqual([
      "src/lib/llm.ts:12 takes its functionId from the caller. Family router is replayed on it by the functionId in their traces, not by a literal in the code. apply will not edit this call.",
    ]);
    expect(run.report).toContain(
      callerKeySection(["| src/lib/llm.ts:12 | router |"]),
    );
    expect(run.outcomes).toEqual({ router: "recommend" });
    expectDerivedPerFamily(run, ["router"], 12);
    expect(await refusedDryRun(repo, "one-family", storeRoot)).toEqual([
      outsideCall("src/lib/llm.ts", 12),
    ]);
  });

  it("object-args: estimate names the family and the caller_key binding on each derived step", async () => {
    const { repo, traces, storeRoot } = await helperApp(
      "object-args",
      await textCases(),
    );
    const stub = await startStub();
    const estimate = (output: string) =>
      runCli(
        [
          "estimate",
          "--traces",
          traces,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          apiKeyEnv,
          "--candidate",
          "acme/small-1",
          "--output",
          output,
          "--repo",
          repo,
        ],
        env,
      );
    let json;
    let human;
    try {
      json = await estimate("json");
      human = await estimate("human");
    } finally {
      await stub.close();
    }

    expect(json.code, json.stderr).toBe(0);
    const derived = (
      (await readStageArtifact(storeRoot, "reconcile")) as {
        records: StoredRecord[];
      }
    ).records.filter(({ callerKeyOf }) => callerKeyOf !== undefined);
    const shortlist = (
      JSON.parse(json.stdout) as {
        shortlist: Array<{ stepId: string; family?: string; binding?: string }>;
      }
    ).shortlist;
    expect(shortlist).toHaveLength(3);
    expect(
      shortlist.map(({ stepId, family, binding }) => ({
        stepId,
        family,
        binding,
      })),
    ).toEqual(
      expect.arrayContaining(
        derived.map(({ stepId, traceKey }) => ({
          stepId,
          family: traceKey,
          binding: "caller_key",
        })),
      ),
    );
    expect(new Set(shortlist.map(({ family }) => family))).toEqual(
      new Set(textFamilies),
    );

    expect(human.code, human.stderr).toBe(0);
    for (const { stepId, traceKey } of derived) {
      expect(human.stdout).toContain(
        `stepId=${stepId}, family=${traceKey}, binding=caller_key, candidateIds=acme/small-1`,
      );
    }
  });

  it("shared-literal: apply refuses the helper that writes one model for every family", async () => {
    const { repo, traces, storeRoot } = await helperApp(
      "shared-literal",
      await textCases(),
    );
    const run = await initThroughReport(repo, traces);

    expect(run.code, run.stderr).toBe(1);
    expect(run.warnings).toEqual(["caller_key_binding"]);
    expect(run.callerKeyWarnings).toEqual([allFamiliesOn("src/lib/llm.ts:11")]);
    expect(run.outcomes).toEqual({
      "enrich-keywords": "recommend",
      "enrich-summary": "recommend",
      router: "recommend",
    });
    expect(run.scan[0]!.currentModel).toBe("acme/large-1");
    expectDerivedPerFamily(run, textFamilies, 11);

    expect(await refusedDryRun(repo, "shared-literal", storeRoot)).toEqual([
      {
        code: "shared_call_site",
        message:
          "The call site src/lib/llm.ts:11 takes its functionId from the caller and serves 3 traced families (enrich-keywords, enrich-summary, router), so a model change there applies to all of them. rightmodeler does not edit it. Change the model there yourself when every family's verdict supports it, or give each family its own call.",
        detail: {
          path: "src/lib/llm.ts",
          line: 11,
          families: textFamilies,
        },
      },
    ]);
  });

  it("two-helpers: plans each family on both helpers and leaves it unconfirmed", async () => {
    const { repo, traces, storeRoot } = await helperApp(
      "two-helpers",
      await textCases(),
    );
    const run = await initThroughReport(repo, traces);

    // A family on two call sites needs cascade confirmation, and a step map cannot name a
    // derived step, so the blocker points at a literal functionId, not --modeb-config.
    expect(run.code, run.stderr).toBe(0);
    expect(run.warnings).toEqual(["caller_key_binding", "caller_key_binding"]);
    expect(run.callerKeyWarnings).toEqual([
      allFamiliesOn("src/lib/llm.ts:4"),
      allFamiliesOn("src/lib/llm.ts:14"),
    ]);
    expect(run.report).toContain(
      callerKeySection([
        "| src/lib/llm.ts:4 | enrich-keywords, enrich-summary, router |",
        "| src/lib/llm.ts:14 | enrich-keywords, enrich-summary, router |",
      ]),
    );
    expect(run.outcomes).toEqual({
      "enrich-keywords": "recommend (unconfirmed)",
      "enrich-summary": "recommend (unconfirmed)",
      router: "recommend (unconfirmed)",
    });
    const blocker =
      "Sandbox confirmation cannot target a call site that takes its functionId from the caller. Give each call its own literal functionId to confirm this family.";
    expect(run.blockers).toEqual({
      "enrich-keywords": blocker,
      "enrich-summary": blocker,
      router: blocker,
    });
    for (const family of textFamilies) {
      expect(run.report).toContain(
        `| ${family} | blocked | 0 |  |  |  |  | ${blocker} |`,
      );
    }
    expect(run.report).not.toContain("--modeb-config");
    expect(
      run.scan.map(({ callSite, traceKeyFromCaller }) => [
        callSite.line,
        traceKeyFromCaller,
      ]),
    ).toEqual([
      [4, true],
      [14, true],
    ]);
    const derived = run.reconcile.filter(
      ({ callerKeyOf }) => callerKeyOf !== undefined,
    );
    expect(derived).toHaveLength(6);
    for (const family of textFamilies) {
      const steps = derived.filter(({ traceKey }) => traceKey === family);
      expect(steps.map(({ callerKeyOf }) => callerKeyOf)).toEqual(
        run.scan.map(({ stepId }) => stepId),
      );
      expect(
        run.plans.find(({ familyId }) => familyId === family),
      ).toMatchObject({
        binding: "caller_key",
        stepIds: steps.map(({ stepId }) => stepId),
      });
    }

    // apply has no confirmed recommendation to act on, so it never reaches the helper.
    expect(await refusedDryRun(repo, "two-helpers", storeRoot)).toEqual([
      {
        code: "no_confirmed_recommendation",
        message:
          "No recommended family has confirmed or not-required cascade evidence.",
        detail: null,
      },
    ]);
  });

  it("openai-sdk: a helper around another SDK stays ambiguous for every family", async () => {
    const { repo, traces, storeRoot } = await helperApp(
      "openai-sdk",
      await textCases(),
    );
    const run = await initThroughReport(repo, traces);

    expect(run.code, run.stderr).toBe(0);
    expect(run.warnings).toEqual([]);
    expect(run.report).not.toContain(sectionTitle);
    expect(run.scan).toHaveLength(1);
    expect(run.scan[0]!.traceKeyFromCaller).toBeUndefined();
    expect(run.reconcile).toHaveLength(1);
    for (const family of textFamilies) {
      expect(
        run.verdicts.find(({ familyId }) => familyId === family),
      ).toMatchObject({
        decision: "abstain",
        abstainReason: { reason: "ambiguous_call_site_binding" },
      });
      expect(
        run.plans.find(({ familyId }) => familyId === family),
      ).toMatchObject({ binding: "trace_match", stepIds: [] });
    }
    expect(
      (await refusedDryRun(repo, "openai-sdk", storeRoot)).map(
        ({ code }) => code,
      ),
    ).toEqual(["no_confirmed_recommendation"]);
  });

  it("finds the helper in the scan when reconcile trims it out of its records", async () => {
    // Two plain calls without a model sort ahead of the helper, and two-step runs make the
    // longest trajectory two steps, so reconcile keeps only the first two scanned records.
    // The text families' one-step runs reach no record and are rebound onto the helper.
    const cases = await textCases();
    const twoStep = cases
      .filter(({ name }) => name === "router")
      .slice(0, 6)
      .map((line, index) => ({
        ...line,
        name: "pipeline",
        case_id: `pipeline-${Math.floor(index / 2)}`,
      }));
    const { repo, traces, storeRoot } = await helperApp(
      "object-args",
      [...cases, ...twoStep],
      async (dir) => {
        for (const name of ["a", "b"]) {
          await writeSource(
            dir,
            `src/${name}.ts`,
            `import { generateText } from "ai";\n\nexport function ${name}Step(model: string, prompt: string) {\n  return generateText({ model, prompt });\n}\n`,
          );
        }
      },
    );
    const run = await initThroughReport(repo, traces);

    expect(run.code, run.stderr).toBe(1);
    expect(run.outcomes).toMatchObject({
      "enrich-keywords": "recommend",
      "enrich-summary": "recommend",
      router: "recommend",
    });
    const helper = run.scan.find(
      ({ callSite }) => callSite.path === "src/lib/llm.ts",
    )!;
    expect(run.scan.map(({ callSite }) => callSite.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/lib/llm.ts",
    ]);
    expect(run.reconcile.map(({ stepId }) => stepId)).not.toContain(
      helper.stepId,
    );
    expect(
      run.reconcile
        .filter(({ callerKeyOf }) => callerKeyOf === helper.stepId)
        .map(({ traceKey }) => traceKey),
    ).toEqual(textFamilies);
    // The derived records carry the helper's call site, so the warning still names it.
    expect(run.callerKeyWarnings).toEqual([allFamiliesOn("src/lib/llm.ts:12")]);

    expect(await refusedDryRun(repo, "object-args", storeRoot)).toEqual([
      outsideCall("src/lib/llm.ts", 12),
    ]);
  });

  describe("literal-key", () => {
    // One run through report, read by both tests below.
    let app: Awaited<ReturnType<typeof helperApp>>;
    let run: Awaited<ReturnType<typeof initThroughReport>>;
    beforeAll(async () => {
      app = await helperApp("literal-key", await caseLines());
      run = await initThroughReport(app.repo, app.traces);
    });

    it("replays each lookup key against the model its cases ran", () => {
      expect(run.code, run.stderr).toBe(1);
      expect(run.outcomes).toMatchObject({
        "enrich-keywords": "recommend",
        "enrich-summary": "recommend",
        router: "recommend",
      });
      for (const family of ["chat-agent", "extract-invoice"]) {
        expect(
          run.verdicts.find(({ familyId }) => familyId === family),
        ).toMatchObject({
          decision: "abstain",
          abstainReason: { reason: "bound_call_sites_not_replayable" },
        });
      }
      expect(run.warnings).not.toContain("shortlist_current_model_absent");
      expect(run.warnings).not.toContain("shortlist_current_model_resolved");
      const notInCatalog = (family: string, site: string, key: string) =>
        `Family ${family}: the model written at ${site} (${key}) is not in the provider catalog. The recorded cases ran acme/large-1, which is used as the current model. apply will not edit this call.`;
      expect(run.messages("scanned_model_not_in_catalog").sort()).toEqual([
        notInCatalog("enrich-keywords", "src/lib/enrich.ts:13", "enricher"),
        notInCatalog("enrich-summary", "src/lib/enrich.ts:7", "enricher"),
        notInCatalog("router", "src/lib/router.ts:15", "router"),
      ]);
      // The plan keeps the written key and adds the model the cases ran.
      for (const family of textFamilies) {
        const plan = run.plans.find(({ familyId }) => familyId === family)!;
        const [step] = run.steps.filter((entry) => entry.family === family);
        expect(step).toMatchObject({
          stepId: plan.stepIds[0],
          currentModel: family === "router" ? "router" : "enricher",
          tracedModel: "acme/large-1",
        });
      }
    });

    it("apply refuses to edit a lookup key and writes nothing", async () => {
      const { repo, storeRoot } = app;
      // One refusal per file, before any diff: the key is never rewritten.
      expect(await refusedDryRun(repo, "literal-key", storeRoot)).toEqual([
        outsideCall("src/lib/enrich.ts", 13),
        outsideCall("src/lib/router.ts", 15),
      ]);
    });
  });

  it("literal-key: keeps a lookup key absent when its cases ran two models", async () => {
    // Half of router's cases ran another model, so its step has no one traced model.
    const cases = (await caseLines()).map((line, index) =>
      line.name === "router" && index % 2 === 0
        ? { ...line, model: "acme/small-1" }
        : line,
    );
    const { repo, traces, storeRoot } = await helperApp("literal-key", cases);
    const stub = await startStub();
    let result;
    try {
      result = await runCli(
        [
          "estimate",
          "--traces",
          traces,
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
        env,
      );
    } finally {
      await stub.close();
    }

    expect(result.code, result.stderr).toBe(0);
    const warnings = result.stderr
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { code: string; message: string });
    expect(
      warnings
        .filter(({ code }) => code === "shortlist_current_model_absent")
        .map(({ message }) => message),
    ).toEqual([
      "Family router: Current model is absent from the provider catalog: router",
    ]);
    expect(
      warnings
        .filter(({ code }) => code === "scanned_model_not_in_catalog")
        .map(({ message }) => message.split(":")[0])
        .sort(),
    ).toEqual(["Family enrich-keywords", "Family enrich-summary"]);
    const steps = (
      (await readStageArtifact(storeRoot, "shortlist")) as {
        steps: Array<{ family: string; tracedModel?: string }>;
      }
    ).steps;
    expect(
      Object.fromEntries(
        steps.map(({ family, tracedModel }) => [family, tracedModel]),
      ),
    ).toEqual({
      "enrich-keywords": "acme/large-1",
      "enrich-summary": "acme/large-1",
      router: undefined,
    });
  });

  it("recovers an approved swap set from a store that holds derived records", async () => {
    // router gets a call of its own with a literal functionId and model. The enrich
    // families stay on the helper with too few cases for a verdict, so the pull request
    // carries router alone while the reconcile records hold the enrich derived steps.
    const cases = await textCases();
    const { repo, traces } = await helperApp(
      "object-args",
      [
        ...cases.filter(({ name }) => name === "router"),
        ...cases.filter(({ name }) => name === "enrich-summary").slice(0, 10),
        ...cases.filter(({ name }) => name === "enrich-keywords").slice(0, 10),
      ],
      async (dir) => {
        await writeSource(
          dir,
          "src/lib/router.ts",
          `import { generateText } from "ai";\n\nexport async function routeMessage(prompt: string): Promise<string> {\n  const { text } = await generateText({\n    model: "acme/max-1",\n    system:\n      "Route the message to billing, shipping, account or other. Answer with the route only.",\n    prompt,\n    telemetry: { functionId: "router" },\n  });\n  return text.trim();\n}\n`,
        );
      },
    );
    const run = await initThroughReport(repo, traces);

    expect(run.code, run.stderr).toBe(1);
    expect(run.outcomes).toEqual({
      "enrich-keywords": "abstain",
      "enrich-summary": "abstain",
      router: "recommend",
    });
    expect(
      run.reconcile.flatMap(({ callerKeyOf, traceKey }) =>
        callerKeyOf === undefined ? [] : [traceKey],
      ),
    ).toEqual(["enrich-keywords", "enrich-summary"]);
    // The enrich families abstain at planning, so nothing is replayed on the helper.
    expect(run.callerKeyWarnings).toEqual([]);
    expect(run.report).not.toContain(sectionTitle);

    const applied = await applyTo(repo, "object-args", {
      dryRun: false,
      merge: true,
    });
    expect(applied.result).toMatchObject({ status: "applied", prNumber: 1 });
    const [approved, ...others] = await listApprovedSwapSets({ repo });
    expect(others).toEqual([]);
    expect(approved).toMatchObject({
      prNumber: 1,
      familyIds: ["router"],
      swaps: [
        {
          familyId: "router",
          path: "src/lib/router.ts",
          fromModel: "acme/max-1",
          toModel: "acme/small-1",
        },
      ],
    });
  });
});

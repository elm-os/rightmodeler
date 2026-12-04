import { execFile, spawn } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { resolveCommand } from "@rightmodeler/core";
import { afterAll, describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const demoAppPath = fileURLToPath(
  new URL("../../../fixtures/demo-app", import.meta.url),
);
const tracesPath = fileURLToPath(
  new URL("../../../fixtures/traces/otel-genai.json", import.meta.url),
);
const stubModuleUrl = new URL(
  "../../../fixtures/stub-provider/server.mjs",
  import.meta.url,
).href;
const executorManifestPath = fileURLToPath(
  new URL("../../executor/package.json", import.meta.url),
);
const temporaryDirectories: string[] = [];
const execFileAsync = promisify(execFile);

// npm and pnpm are .cmd shims on Windows, which execFile cannot start without a shell.
function runTool(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
    timeout?: number;
  },
) {
  const launch = resolveCommand(command);
  return execFileAsync(launch.file, [...launch.args, ...args], options);
}

interface StubProvider {
  port: number;
  close(): Promise<void>;
}

interface StubProviderModule {
  startStubProvider(options: { port: number }): Promise<StubProvider>;
}

interface ChildResult {
  code: number;
  stdout: string;
  stderr: string;
}

// The registry test needs the network; locally it skips when the registry is unreachable, in CI
// it always runs so an outage fails loudly instead of passing silently.
const registryReachable = await runTool(
  "npm",
  ["view", "--prefer-online", "@vercel/sandbox@^3.3.0", "version"],
  { env: withoutColor(process.env), timeout: 20_000 },
).then(
  () => true,
  () => false,
);
const skipRegistryTest = !registryReachable && process.env.CI !== "true";
if (skipRegistryTest) {
  console.warn(
    "[bundle registry] SKIPPED: the npm registry is unreachable (CI=true requires it)",
  );
}

afterAll(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

// `pnpm pack` runs the prepack bundle, which rewrites dist-bundle/ and dist/publish/ in place, so
// the file packs once and every test reads the same tarball.
let packed: Promise<string> | undefined;
function packOnce(): Promise<string> {
  packed ??= (async () => {
    const packDirectory = await mkdtemp(join(tmpdir(), "rightmodeler-pack-"));
    temporaryDirectories.push(packDirectory);
    await runTool("pnpm", ["pack", "--pack-destination", packDirectory], {
      cwd: packageRoot,
      env: withoutColor(process.env),
      maxBuffer: 20 * 1024 * 1024,
    });
    const tarballs = (await readdir(packDirectory)).filter((name) =>
      name.endsWith(".tgz"),
    );
    expect(tarballs).toHaveLength(1);
    return join(packDirectory, tarballs[0]!);
  })();
  return packed;
}

describe("packed CLI bundle", () => {
  it("installs the tarball and drives the complete pipeline from the installed binary", async () => {
    const root = await mkdtemp(join(tmpdir(), "rightmodeler-bundle-"));
    temporaryDirectories.push(root);
    const project = join(root, "project");
    const repo = join(root, "demo-app");
    await Promise.all([
      mkdir(project, { recursive: true }),
      cp(demoAppPath, repo, { recursive: true }),
    ]);
    await execFileAsync("git", [
      "-C",
      repo,
      "init",
      "--quiet",
      "--initial-branch",
      "main",
    ]);
    await execFileAsync("git", [
      "-C",
      repo,
      "config",
      "user.email",
      "fixture@example.com",
    ]);
    await execFileAsync("git", ["-C", repo, "config", "user.name", "Fixture"]);
    await execFileAsync("git", ["-C", repo, "add", "."]);
    await execFileAsync("git", [
      "-C",
      repo,
      "commit",
      "--quiet",
      "--message",
      "Seed fixture",
    ]);

    const tarball = await packOnce();

    await writeFile(
      join(project, "package.json"),
      `${JSON.stringify({ name: "installed-cli-test", private: true })}\n`,
    );
    // `--omit=optional` alone still fetches the optional SDK's registry metadata, which retries
    // for minutes without a network; `--offline` keeps this install hermetic.
    await runTool(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--package-lock=false",
        "--offline",
        "--omit=optional",
        tarball,
      ],
      {
        cwd: project,
        env: withoutColor(process.env),
        maxBuffer: 20 * 1024 * 1024,
      },
    );

    // The published name is the bare, npx-friendly `rightmodeler`; only the workspace keeps
    // the scoped name to avoid colliding with the repo root package.
    const installedRoot = join(project, "node_modules/rightmodeler");
    const installedBinary = join(project, "node_modules/.bin/rightmodeler");
    // A symlink to the bundle elsewhere; on Windows, npm's .cmd shim, which names it.
    const launch = resolveCommand(installedBinary);
    expect(await realpath(launch.args.at(-1) ?? launch.file)).toBe(
      await realpath(join(installedRoot, "dist-bundle/cli.js")),
    );
    await assertPackedDocumentation(installedRoot, installedBinary, project);
    await Promise.all(
      [
        "dist-bundle/provenance.js",
        "dist-bundle/proxy/container-supervisor.mjs",
        "dist-bundle/proxy/headers.js",
        "dist-bundle/proxy/proxy-runtime.mjs",
        "dist-bundle/transport/stream.js",
      ].map((path) => access(join(installedRoot, path))),
    );

    const installedPackage = JSON.parse(
      await readFile(join(installedRoot, "package.json"), "utf8"),
    ) as {
      dependencies?: unknown;
      optionalDependencies?: unknown;
      engines?: { node?: string };
    };
    expect(installedPackage.dependencies).toBeUndefined();
    const executorManifest = JSON.parse(
      await readFile(executorManifestPath, "utf8"),
    ) as { optionalDependencies: { "@vercel/sandbox": string } };
    expect(installedPackage.optionalDependencies).toEqual({
      "@vercel/sandbox":
        executorManifest.optionalDependencies["@vercel/sandbox"],
    });
    const installedCli = await readFile(
      join(installedRoot, "dist-bundle/cli.js"),
      "utf8",
    );
    expect(
      installedCli.match(/import\("@vercel\/sandbox"\)/g) ?? [],
    ).toHaveLength(1);
    await expect(
      access(join(project, "node_modules/@vercel/sandbox")),
    ).rejects.toThrow();
    expect(installedPackage.engines?.node).toBe(">=24");

    const help = await runInstalled(installedBinary, ["--help"], project);
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toContain("rightmodeler");

    const plan = await runInstalled(
      installedBinary,
      ["init", "--plan", "--output", "json", "--repo", repo],
      project,
    );
    expect(plan).toMatchObject({ code: 0, stderr: "" });
    const planOutput = JSON.parse(plan.stdout) as {
      executedStages: string[];
      recommendationExists: boolean;
    };
    expect(planOutput).toMatchObject({
      executedStages: [],
      recommendationExists: false,
    });

    const corpus = await runInstalled(
      installedBinary,
      [
        "init",
        "--through",
        "corpus",
        "--traces",
        tracesPath,
        "--output",
        "json",
        "--repo",
        repo,
      ],
      project,
    );
    expect(corpus).toMatchObject({ code: 0, stderr: "" });
    const corpusOutput = JSON.parse(corpus.stdout) as {
      executedStages: string[];
    };
    expect(corpusOutput.executedStages).toEqual([
      "scan",
      "ingest",
      "reconcile",
      "scrub",
      "corpus",
    ]);

    const stub = await startStub();
    try {
      const full = await runInstalled(
        installedBinary,
        [
          "init",
          "--traces",
          tracesPath,
          "--base-url",
          `http://127.0.0.1:${stub.port}/v1`,
          "--api-key-env",
          "RIGHTMODELER_STUB_API_KEY",
          "--output",
          "json",
          "--repo",
          repo,
        ],
        project,
        { RIGHTMODELER_STUB_API_KEY: "local-stub-placeholder" },
      );
      expect(full).toMatchObject({ code: 0, stderr: "" });
      const fullOutput = JSON.parse(full.stdout) as {
        executedStages: string[];
      };
      expect(fullOutput).toMatchObject({
        executedStages: expect.arrayContaining([
          "shortlist",
          "replay",
          "aggregate",
          "confirm",
          "report",
        ]),
      });
    } finally {
      await stub.close();
    }

    await access(join(repo, ".rightmodeler/project/reports/report.md"));
  }, 180_000);

  it("packs only what the CLI runs: no type declarations, and exports that point at the bundle", async () => {
    const tarball = await packOnce();
    // A bare file name: GNU tar, which Git for Windows ships, reads C: as a remote host.
    const { stdout: listing } = await execFileAsync(
      "tar",
      ["-tzf", basename(tarball)],
      { cwd: dirname(tarball), maxBuffer: 20 * 1024 * 1024 },
    );
    const packed = listing
      .split(/\r?\n/)
      .filter((entry) => entry.length > 0)
      .map((entry) => entry.replace(/^package\//, ""))
      .sort();
    const docs = (await readdir(join(packageRoot, "docs"))).map(
      (name) => `docs/${name}`,
    );
    expect(packed).toEqual(
      [
        "LICENSE",
        "README.md",
        "dist-bundle/cli.js",
        "dist-bundle/provenance.js",
        "dist-bundle/proxy/container-supervisor.mjs",
        "dist-bundle/proxy/headers.js",
        "dist-bundle/proxy/proxy-runtime.mjs",
        "dist-bundle/transport/stream.js",
        ...docs,
        "package.json",
      ].sort(),
    );
    const { stdout: manifest } = await execFileAsync(
      "tar",
      ["-xzOf", basename(tarball), "package/package.json"],
      { cwd: dirname(tarball) },
    );
    const packedManifest = JSON.parse(manifest) as {
      exports?: unknown;
      types?: unknown;
    };
    expect(packedManifest.exports).toBe("./dist-bundle/cli.js");
    expect(packedManifest.types).toBeUndefined();
  }, 180_000);

  it.skipIf(skipRegistryTest)(
    "installs the SDK with the published package and loads it beside the bundled CLI",
    async () => {
      const tarball = await packOnce();
      const project = await mkdtemp(join(tmpdir(), "rightmodeler-registry-"));
      temporaryDirectories.push(project);
      await writeFile(
        join(project, "package.json"),
        `${JSON.stringify({ name: "registry-cli-test", private: true })}\n`,
      );
      await runTool(
        "npm",
        [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--package-lock=false",
          "--prefer-online",
          tarball,
        ],
        {
          cwd: project,
          env: withoutColor(process.env),
          maxBuffer: 20 * 1024 * 1024,
        },
      );

      // A probe beside cli.js resolves @vercel/sandbox exactly as the CLI's dynamic import does.
      const probe = join(
        project,
        "node_modules/rightmodeler/dist-bundle/probe.mjs",
      );
      await writeFile(
        probe,
        'const sdk = await import("@vercel/sandbox"); process.stdout.write(typeof sdk.Sandbox.create);\n',
      );
      const { stdout } = await execFileAsync(process.execPath, [probe], {
        cwd: project,
        env: withoutColor(process.env),
      });
      expect(stdout).toBe("function");

      const { version } = JSON.parse(
        await readFile(
          join(project, "node_modules/@vercel/sandbox/package.json"),
          "utf8",
        ),
      ) as { version: string };
      const minor = /^3\.(\d+)\./.exec(version)?.[1];
      expect(minor, version).toBeDefined();
      expect(Number(minor)).toBeGreaterThanOrEqual(3);
    },
    180_000,
  );
});

async function startStub(): Promise<StubProvider> {
  const module = (await import(stubModuleUrl)) as StubProviderModule;
  return module.startStubProvider({ port: 0 });
}

function runInstalled(
  binary: string,
  args: readonly string[],
  cwd: string,
  addedEnv: NodeJS.ProcessEnv = {},
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const launch = resolveCommand(binary);
    const child = spawn(launch.file, [...launch.args, ...args], {
      cwd,
      env: { ...withoutColor(process.env), ...addedEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code: code ?? 10, stdout, stderr });
    });
  });
}

async function assertPackedDocumentation(
  installedRoot: string,
  binary: string,
  cwd: string,
): Promise<void> {
  // Packed docs must read offline, so every link is relative and resolves to a file in
  // the tarball. The one absolute link allowed is the manifest's own homepage: a single
  // canonical pointer back to the site, not a doc cross-reference. Taking it from the
  // manifest rather than a literal keeps the exception from drifting from what ships.
  const { homepage } = JSON.parse(
    await readFile(join(installedRoot, "package.json"), "utf8"),
  ) as { homepage?: string };
  const markdownFiles = await collectMarkdown(installedRoot);
  expect(
    markdownFiles
      .map((path) => relative(installedRoot, path).split(sep).join("/"))
      .sort(),
  ).toEqual([
    "README.md",
    "docs/commands.md",
    "docs/evaluators.md",
    "docs/exit-codes.md",
    "docs/gateways.md",
    "docs/getting-started.md",
    "docs/github-actions.md",
    "docs/github.md",
    "docs/modeb.md",
    "docs/model-routes.md",
    "docs/reference-cases.md",
  ]);

  for (const markdownPath of markdownFiles) {
    const markdown = await readFile(markdownPath, "utf8");
    for (const match of markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const link = match[1]!;
      if (homepage !== undefined && link === homepage) continue;
      expect(link, relative(installedRoot, markdownPath)).not.toMatch(
        /^(?:[a-z]+:|\/\/)/i,
      );
      expect(isAbsolute(link), link).toBe(false);
      const target = link.split("#", 1)[0]!;
      if (target.length === 0) continue;
      const resolved = resolve(dirname(markdownPath), target);
      const packageRelative = relative(installedRoot, resolved);
      expect(
        packageRelative === ".." ||
          packageRelative.startsWith(`..${sep}`) ||
          isAbsolute(packageRelative),
        `${relative(installedRoot, markdownPath)}: ${link}`,
      ).toBe(false);
      expect(
        (await stat(resolved)).isFile(),
        `${relative(installedRoot, markdownPath)}: ${link}`,
      ).toBe(true);
    }
  }

  for (const name of [
    "commands",
    "evaluators",
    "exit-codes",
    "gateways",
    "getting-started",
    "github",
    "github-actions",
    "modeb",
  ]) {
    expect(await runInstalled(binary, ["docs", name], cwd)).toEqual({
      code: 0,
      stderr: "",
      stdout: `${await readFile(join(installedRoot, "docs", `${name}.md`), "utf8")}\n`,
    });
  }
}

async function collectMarkdown(root: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith(".md")) result.push(path);
    }
  }
  await visit(root);
  return result;
}

function withoutColor(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...environment };
  delete result.FORCE_COLOR;
  delete result.NO_COLOR;
  return result;
}

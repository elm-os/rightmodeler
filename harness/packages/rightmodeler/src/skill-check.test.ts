import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readSkillFrontmatter, warnStaleSkills } from "./skill-check.js";
import { version } from "./version.js";

const temporaryDirectories: string[] = [];
const reinstall = "npx skills add elm-os/rightmodeler --skill rightmodeler";
const cliVersion = "0.6.5";

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function folders(): Promise<{ repo: string; home: string }> {
  const root = await mkdtemp(join(tmpdir(), "rightmodeler-skill-check-"));
  temporaryDirectories.push(root);
  const repo = join(root, "repo");
  const home = join(root, "home");
  await Promise.all([mkdir(repo), mkdir(home)]);
  return { repo, home };
}

function skillText(marker: string | undefined, name = "rightmodeler"): string {
  const metadata =
    marker === undefined ? "" : `metadata:\n  version: ${marker}\n`;
  return `---\nname: ${name}\nlicense: MIT\n${metadata}description: >-\n  A runbook.\n---\n\n# Runbook\n`;
}

async function writeSkill(folder: string, text: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), text);
  return folder;
}

async function check(
  options: { repo: string; home: string; env?: NodeJS.ProcessEnv },
  version = cliVersion,
): Promise<{ code: string; message: string }[]> {
  const warnings: { code: string; message: string }[] = [];
  await warnStaleSkills(
    { warning: (code, message) => warnings.push({ code, message }) },
    {
      repo: options.repo,
      homeDir: options.home,
      env: options.env ?? {},
      cliVersion: version,
    },
  );
  return warnings;
}

const projectSkill = (repo: string, agent = ".agents") =>
  join(repo, agent, "skills", "rightmodeler");

describe("skill version pin", () => {
  it("marks the skill with the version this package publishes", async () => {
    const text = await readFile(
      new URL("../../../../skills/rightmodeler/SKILL.md", import.meta.url),
      "utf8",
    );
    expect(readSkillFrontmatter(text)).toEqual({
      name: "rightmodeler",
      version,
    });
    expect(text).toContain(`This runbook is for rightmodeler ${version}.`);
    expect(text).toContain(`npx --yes rightmodeler@${version}`);
  });
});

describe("readSkillFrontmatter", () => {
  it("reads quoted and bare values through a BOM and CRLF line ends", () => {
    for (const marker of ['"0.6.5"', "'0.6.5'", "0.6.5"]) {
      const text = `﻿${skillText(marker)}`.replaceAll("\n", "\r\n");
      expect(readSkillFrontmatter(text)).toEqual({
        name: "rightmodeler",
        version: "0.6.5",
      });
    }
  });

  it("reads version only under metadata and only inside the frontmatter", () => {
    expect(
      readSkillFrontmatter(
        "---\nname: rightmodeler\nversion: 0.6.5\nother:\n  version: 0.6.5\n---\nmetadata:\n  version: 0.6.5\n",
      ),
    ).toEqual({ name: "rightmodeler" });
    expect(readSkillFrontmatter("name: rightmodeler\n")).toEqual({});
  });
});

describe("warnStaleSkills", () => {
  it("names each retired Python engine file", async () => {
    for (const file of [
      "pyproject.toml",
      "requirements.txt",
      "uv.lock",
      "scripts/orchestrate.py",
      "scripts/run_pipeline.py",
    ]) {
      const { repo, home } = await folders();
      const folder = await writeSkill(projectSkill(repo), skillText('"0.6.5"'));
      await mkdir(join(folder, "scripts"), { recursive: true });
      await writeFile(join(folder, file), "");

      expect(await check({ repo, home })).toEqual([
        {
          code: "skill_outdated",
          message: `The rightmodeler skill at ${folder} is the retired Python engine (it has ${file}), which this CLI replaced. Reinstall it from ${resolve(repo)}: ${reinstall}`,
        },
      ]);
    }
  });

  it.each([
    ["a lower minor", '"0.5.9"', true],
    ["a lower patch only", '"0.6.1"', false],
    ["no marker", undefined, true],
    ["an equal marker", '"0.6.5"', false],
    ["a higher marker", '"0.7.0"', false],
    ["an unreadable marker", '"next"', false],
  ])("checks a copy with %s", async (_label, marker, warns) => {
    const { repo, home } = await folders();
    await writeSkill(projectSkill(repo), skillText(marker));

    expect(await check({ repo, home }, "0.6.5")).toHaveLength(warns ? 1 : 0);
  });

  it("compares major and minor as numbers and warns for an older major", async () => {
    const { repo, home } = await folders();
    await writeSkill(projectSkill(repo), skillText('"0.9.3"'));

    expect(await check({ repo, home }, "0.10.0")).toHaveLength(1);
    expect(await check({ repo, home }, "1.0.0-rc.1")).toHaveLength(1);
    expect(await check({ repo, home }, "0.9.9")).toEqual([]);
  });

  it("ignores a folder whose skill is not rightmodeler", async () => {
    const { repo, home } = await folders();
    await writeSkill(projectSkill(repo), skillText(undefined, "other"));

    expect(await check({ repo, home })).toEqual([]);
  });

  it("gives the exact project and home commands", async () => {
    const { repo, home } = await folders();
    const project = await writeSkill(
      projectSkill(repo, ".claude"),
      skillText(undefined),
    );
    const global = await writeSkill(
      join(home, ".agents", "skills", "rightmodeler"),
      skillText('"0.5.0"'),
    );

    expect(await check({ repo, home })).toEqual([
      {
        code: "skill_outdated",
        message: `The rightmodeler skill at ${project} has no version marker, so it predates this CLI (0.6.5). Reinstall it from ${resolve(repo)}: ${reinstall}`,
      },
      {
        code: "skill_outdated",
        message: `The rightmodeler skill at ${global} is for rightmodeler 0.5.0, older than this CLI (0.6.5). Reinstall it: ${reinstall} --global`,
      },
    ]);
  });

  it("warns once for a link between the .claude and .agents folders", async () => {
    const { repo, home } = await folders();
    const target = await writeSkill(projectSkill(repo), skillText(undefined));
    await mkdir(join(repo, ".claude", "skills"), { recursive: true });
    await symlink(
      target,
      projectSkill(repo, ".claude"),
      process.platform === "win32" ? "junction" : "dir",
    );

    expect(await check({ repo, home })).toHaveLength(1);
  });

  it("warns once, with the home command, when --repo is the home folder", async () => {
    const { home } = await folders();
    const folder = await writeSkill(
      join(home, ".agents", "skills", "rightmodeler"),
      skillText(undefined),
    );

    expect(await check({ repo: home, home })).toEqual([
      {
        code: "skill_outdated",
        message: `The rightmodeler skill at ${folder} has no version marker, so it predates this CLI (0.6.5). Reinstall it: ${reinstall} --global`,
      },
    ]);
  });

  it.skipIf(process.platform !== "win32")(
    "warns once on Windows when --repo is the home folder in another letter case",
    async () => {
      const { home } = await folders();
      await writeSkill(
        join(home, ".agents", "skills", "rightmodeler"),
        skillText(undefined),
      );
      const other =
        home.toUpperCase() === home ? home.toLowerCase() : home.toUpperCase();

      expect(await check({ repo: other, home })).toHaveLength(1);
    },
  );

  it("honours CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME", async () => {
    const { repo, home } = await folders();
    const claude = join(home, "custom-claude");
    const config = join(home, "custom-config");
    await writeSkill(
      join(home, ".claude", "skills", "rightmodeler"),
      skillText(undefined),
    );
    await writeSkill(
      join(home, ".config", "agents", "skills", "rightmodeler"),
      skillText(undefined),
    );
    const fromClaude = await writeSkill(
      join(claude, "skills", "rightmodeler"),
      skillText(undefined),
    );
    const fromConfig = await writeSkill(
      join(config, "agents", "skills", "rightmodeler"),
      skillText(undefined),
    );

    const warnings = await check({
      repo,
      home,
      env: { CLAUDE_CONFIG_DIR: claude, XDG_CONFIG_HOME: config },
    });
    expect(warnings.map(({ message }) => message.split(" has ")[0])).toEqual([
      `The rightmodeler skill at ${fromClaude}`,
      `The rightmodeler skill at ${fromConfig}`,
    ]);

    const defaults = await check({ repo, home });
    expect(defaults).toHaveLength(2);
    expect(defaults.every(({ message }) => message.endsWith("--global"))).toBe(
      true,
    );
  });

  it("skips a skill folder that is a file or a dangling link without throwing", async () => {
    const { repo, home } = await folders();
    await mkdir(join(repo, ".agents", "skills"), { recursive: true });
    await writeFile(projectSkill(repo), "not a folder");
    await mkdir(join(repo, ".claude", "skills"), { recursive: true });
    await symlink(
      join(repo, "missing"),
      projectSkill(repo, ".claude"),
      process.platform === "win32" ? "junction" : "dir",
    );

    expect(await check({ repo, home })).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "skips an unreadable SKILL.md without throwing",
    async () => {
      const { repo, home } = await folders();
      const folder = await writeSkill(projectSkill(repo), skillText(undefined));
      await chmod(join(folder, "SKILL.md"), 0o000);

      expect(await check({ repo, home })).toEqual([]);
    },
  );

  it("touches only paths inside the five skill folders", async () => {
    const { repo, home } = await folders();
    const claude = join(home, "claude-config");
    const config = join(home, "xdg");
    const env = { CLAUDE_CONFIG_DIR: claude, XDG_CONFIG_HOME: config };
    const skillFolders = [
      projectSkill(repo),
      projectSkill(repo, ".claude"),
      join(home, ".agents", "skills", "rightmodeler"),
      join(claude, "skills", "rightmodeler"),
      join(config, "agents", "skills", "rightmodeler"),
    ];
    for (const folder of skillFolders) {
      await writeSkill(folder, skillText(undefined));
    }
    const touched: string[] = [];
    const record = <T>(path: string, value: Promise<T>): Promise<T> => {
      touched.push(path);
      return value;
    };
    const warnings: string[] = [];
    await warnStaleSkills(
      { warning: (_code, message) => warnings.push(message) },
      { repo, homeDir: home, env, cliVersion },
      {
        readFile: (path, encoding) => record(path, readFile(path, encoding)),
        stat: (path) => record(path, stat(path)),
        realpath: (path) => record(path, realpath(path)),
      },
    );

    expect(warnings).toHaveLength(5);
    expect(touched.length).toBeGreaterThan(0);
    for (const path of touched) {
      expect(
        skillFolders.some((folder) => {
          const inside = relative(folder, path);
          return !inside.startsWith("..") && !isAbsolute(inside);
        }),
        path,
      ).toBe(true);
    }
  });

  it("imports only node:fs/promises and node:path", async () => {
    const source = await readFile(
      new URL("./skill-check.ts", import.meta.url),
      "utf8",
    );
    const specifiers = [
      ...source.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gmu),
    ].map(([, specifier]) => specifier);
    expect(specifiers.sort()).toEqual(["node:fs/promises", "node:path"]);
    expect(source).not.toMatch(/\bimport\(|\brequire\(/u);
  });
});

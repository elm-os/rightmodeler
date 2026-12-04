import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

interface SkillCheckFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  stat(path: string): Promise<unknown>;
  realpath(path: string): Promise<string>;
}

interface WarningSink {
  warning(code: string, message: string): void;
}

interface SkillCheckOptions {
  readonly repo: string;
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cliVersion: string;
}

// Files only the retired Python engine shipped. Checked by fixed name: the folder is never listed.
const pythonEngineFiles = [
  "pyproject.toml",
  "requirements.txt",
  "uv.lock",
  "scripts/orchestrate.py",
  "scripts/run_pipeline.py",
];
const reinstall = "npx skills add elm-os/rightmodeler --skill rightmodeler";

const unquote = (value: string): string =>
  /^(["']).*\1$/u.test(value) ? value.slice(1, -1) : value;

// A line match instead of a YAML parser: only `name` and `metadata.version` matter here.
export function readSkillFrontmatter(text: string): {
  name?: string;
  version?: string;
} {
  const lines = text.replace(/^﻿/u, "").split(/\r?\n/u);
  if (lines[0]?.trim() !== "---") return {};
  const result: { name?: string; version?: string } = {};
  let inMetadata = false;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    const indented = /^\s/u.test(line);
    if (!indented) inMetadata = /^metadata:\s*$/u.test(line);
    const name = /^name:\s*(.*?)\s*$/u.exec(line);
    if (name) result.name = unquote(name[1]!);
    const version = inMetadata && /^\s+version:\s*(.*?)\s*$/u.exec(line);
    if (version) result.version = unquote(version[1]!);
  }
  return result;
}

const majorMinor = (value: string): [number, number] | undefined => {
  const match = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/u.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2])] : undefined;
};

async function exists(fs: SkillCheckFs, path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function staleReason(
  fs: SkillCheckFs,
  folder: string,
  cliVersion: string,
): Promise<string | undefined> {
  let frontmatter: { name?: string; version?: string };
  try {
    frontmatter = readSkillFrontmatter(
      await fs.readFile(join(folder, "SKILL.md"), "utf8"),
    );
  } catch {
    return undefined;
  }
  if (frontmatter.name !== "rightmodeler") return undefined;
  for (const file of pythonEngineFiles) {
    if (await exists(fs, join(folder, file))) {
      return `is the retired Python engine (it has ${file}), which this CLI replaced`;
    }
  }
  if (frontmatter.version === undefined) {
    return `has no version marker, so it predates this CLI (${cliVersion})`;
  }
  const marker = majorMinor(frontmatter.version);
  const cli = majorMinor(cliVersion);
  // An unreadable marker, or one newer than the CLI (copies track main), is not reported.
  if (!marker || !cli) return undefined;
  const older =
    marker[0] < cli[0] || (marker[0] === cli[0] && marker[1] < cli[1]);
  return older
    ? `is for rightmodeler ${frontmatter.version}, older than this CLI (${cliVersion})`
    : undefined;
}

export async function warnStaleSkills(
  reporter: WarningSink,
  options: SkillCheckOptions,
  fs: SkillCheckFs = { readFile, stat, realpath },
): Promise<void> {
  try {
    const repo = resolve(options.repo);
    const home = resolve(options.homeDir);
    const claude = options.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    const config = options.env.XDG_CONFIG_HOME || join(home, ".config");
    const slots = [
      { path: join(repo, ".agents", "skills"), global: false },
      { path: join(repo, ".claude", "skills"), global: false },
      { path: join(home, ".agents", "skills"), global: true },
      { path: join(resolve(claude), "skills"), global: true },
      { path: join(resolve(config), "agents", "skills"), global: true },
    ];
    // One folder reached through two slots (a junction, or --repo equal to home) warns once,
    // with the global command when any of those slots is a home folder.
    const folders = new Map<string, { path: string; global: boolean }>();
    for (const slot of slots) {
      const path = join(slot.path, "rightmodeler");
      let key: string;
      try {
        key = await fs.realpath(path);
      } catch {
        continue;
      }
      const seen = folders.get(key);
      if (seen) seen.global ||= slot.global;
      else folders.set(key, { path, global: slot.global });
    }
    for (const { path, global } of folders.values()) {
      const reason = await staleReason(fs, path, options.cliVersion);
      if (reason === undefined) continue;
      const command = global
        ? `Reinstall it: ${reinstall} --global`
        : `Reinstall it from ${repo}: ${reinstall}`;
      reporter.warning(
        "skill_outdated",
        `The rightmodeler skill at ${path} ${reason}. ${command}`,
      );
    }
  } catch {
    // A skill check must never stop a command.
  }
}

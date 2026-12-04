import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Imported for its side effect, before the CLI module, so that the CLI under test (in process,
// and every child it or a test spawns) never reads the developer's real home: a stale skill copy
// there would add a skill_outdated warning to output the tests compare exactly. Git reads its
// global config from here too; the git fixtures set their identity in the repository.
const home = mkdtempSync(join(tmpdir(), "rightmodeler-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
process.env.XDG_CONFIG_HOME = join(home, ".config");
process.once("exit", () => {
  rmSync(home, { recursive: true, force: true });
});

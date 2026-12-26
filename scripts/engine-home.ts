import { symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Codex lists the user's own skills, with their folder paths, in every request. The folder below doesn't stop
 * that, because Codex also reads `~/.agents/skills`, and neither did `features.skip_host_skill_discovery` in 0.180.0.
 */
export const codexWithoutSkills = ["-c", "features.skip_host_skill_discovery=true", "-c", "skills.include_instructions=false"];

/**
 * Points one run of a model program at `dir`, an empty settings folder, because the programs add text from the
 * user's own one to every request: Codex its global AGENTS.md, Claude Code the account's email address.
 */
export function useEmptySettings(engine: string, dir: string, env: Record<string, string | undefined>) {
  if (engine === "codex") {
    // A link, not a copy: Codex saves a renewed login through it, and a copy would leave the real one expired.
    symlinkSync(join(env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"), join(dir, "auth.json"));
    env.CODEX_HOME = dir;
  } else if (engine === "claude") {
    delete env.CLAUDE_CODE_USER_EMAIL; // Claude Code takes the address from here too.
    // Only with this token: after an ordinary login Claude Code asks the account for the address again,
    // so an empty folder would hide nothing.
    if (env.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CONFIG_DIR = dir;
  }
}

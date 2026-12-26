import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/config";

// Typecheck covers src and test only, so a script that does not even parse reaches a release unseen.
describe("scripts load", () => {
  test("every script parses", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" }), dir = join(ROOT, "scripts");
    const broken = readdirSync(dir).filter(file => file.endsWith(".ts")).flatMap(file => {
      try { transpiler.transformSync(readFileSync(join(dir, file), "utf8")); return []; }
      catch (error) { return [`${file}: ${String((error as Error)?.message ?? error).split("\n")[0]}`]; }
    });
    expect(broken).toEqual([]);
  });

  test("the Angles launcher starts and refuses a bad resume id before reading any data", () => {
    const run = Bun.spawnSync([process.execPath, "run", join(ROOT, "scripts/angles.ts"), "--resume", "not-a-run"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    expect(run.stderr.toString()).toContain("Usage: scripts/run-angles.sh");
    expect(run.exitCode).toBe(2);
  });
});

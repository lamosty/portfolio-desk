import { expect, test } from "bun:test";
import { existsSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeRoot } from "../src/idea-journal";

const checkout = join(import.meta.dir, "..");
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "public-first-run-")));
  const data = join(root, "data"); mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(data, "desk.config.json"), "{}");
  return { root, data, env: { PATH: process.env.PATH!, HOME: root, TMPDIR: process.env.TMPDIR!, DESK_DATA_DIR: data, OML_DIR: join(root, "sources"), DESK_ENV_FILE: join(root, "absent.env"), DESK_HTTP_STATE_DIR: root, DESK_HTTP_PACE_MS: "0" } };
}
test("unconfigured Stop hook ignores even unreadable input without creating gate state", () => {
  const f = fixture();
  const child = Bun.spawnSync([process.execPath, "scripts/desk-gates.ts"], { cwd: checkout, env: f.env, stdin: Buffer.from("not JSON"), stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString()).toBe(""); expect(child.stderr.toString()).toBe("");
  expect(existsSync(join(f.data, "gates"))).toBe(false);
});

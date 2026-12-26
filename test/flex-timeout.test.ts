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
test("Flex refresh resolves gtimeout when the plain command is absent", async () => {
  const f = fixture(), bin = join(f.root, "bin"), log = join(f.root, "timeout.json"); mkdirSync(bin);
  for (const command of ["bash", "flock", "uname"]) symlinkSync(Bun.which(command)!, join(bin, command));
  writeFileSync(join(bin, "gtimeout"), `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o700 });
  writeFileSync(join(f.data, "desk.config.json"), JSON.stringify({ ibkr: { enabled: false } }));
  const script = `const { startFlexRefresh } = await import('./src/data/flex-refresh'); startFlexRefresh(true); await Bun.sleep(200);`;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: checkout, env: { ...f.env, PATH: bin, FLEX_TOKEN: "synthetic", FLEX_QUERY_ID: "111", FLEX_TRADES_QUERY_ID: "222" }, stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(0);
  const args = JSON.parse(readFileSync(log, "utf8"));
  expect(args.slice(0, 3)).toEqual(["1320", process.execPath, join(checkout, "scripts/refresh-flex.ts")]);
});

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
test("paste images use the configured upload folder", () => {
  const f = fixture(), uploads = join(f.data, "uploads"); mkdirSync(uploads);
  writeFileSync(join(uploads, "sample.png"), "synthetic invalid image");
  writeFileSync(join(f.data, "desk.config.json"), JSON.stringify({ coplora: { host: "fictional" }, pasteSweep: { uploadsDir: "uploads" } }));
  const script = `const { extractPastes } = await import('./src/paste-sweep-source');
    try { await extractPastes({ id:'synthetic', at:0, text:'', images:['/uploads/sample.png'] }, [], new AbortController().signal); }
    catch(e) { console.log(e.message); }`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: checkout, env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim()).toBe("Image has an unsupported format or exceeds the size limit.");
});

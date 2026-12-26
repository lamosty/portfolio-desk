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
test("journal rejection identifies the linked component and Mac remedy", () => {
  const f = fixture(), link = join(f.root, "linked"); symlinkSync(f.data, link);
  expect(() => safeRoot(link)).toThrow(`${link} (requested root: ${link})`);
  expect(() => safeRoot(link)).toThrow("On macOS /tmp and /var are links; use a real folder such as ~/.oml-desk.");
});

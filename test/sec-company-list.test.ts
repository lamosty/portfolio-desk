import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cwd = join(import.meta.dir, "..");

function lookup(saved: { at: number } | null) {
  const dir = mkdtempSync(join(tmpdir(), "desk-sec-company-list-"));
  try {
    mkdirSync(join(dir, "data", "cache", "sec"), { recursive: true });
    if (saved) writeFileSync(join(dir, "data", "cache", "sec", "company_tickers.json"),
      JSON.stringify({ at: saved.at, text: JSON.stringify({ 0: { cik_str: 900000001, ticker: "SYNTA", title: "Synthetic Company" } }) }));
    const script = `import {companyFor} from './src/data/sec';globalThis.fetch=async()=>{throw new Error('synthetic network failure')};try{console.log(JSON.stringify(await companyFor('SYNTA')))}catch(e){console.log(JSON.stringify({error:String(e)}))}`;
    const p = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd, env: { ...process.env, DESK_DATA_DIR: join(dir, "data"), OML_DIR: join(dir, "absent"), TMPDIR: dir, DESK_HTTP_STATE_DIR: join(dir, "http"), SEC_USER_AGENT: "synthetic-test contact@example.test" } });
    expect(p.exitCode).toBe(0);
    return JSON.parse(p.stdout.toString().trim().split("\n").at(-1)!);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a company list past its day still names companies when the refresh fails", () => {
  expect(lookup({ at: Date.now() - 3 * 864e5 })).toEqual({ cik: "0900000001", name: "Synthetic Company" });
});

test("with no saved list a failed refresh still fails", () => {
  expect(lookup(null).error).toContain("synthetic network failure");
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const cwd = join(import.meta.dir, "..");
const known = "Daily bars updated 3 symbols through 2026-10-02; 2 symbols have known gaps and 0 symbols have new gaps.";
const fresh = "Daily bars updated 3 symbols through 2026-10-02; 2 symbols have known gaps and 1 symbol has new gaps (AAA).";
async function cli(mode: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/collect-bars-cli-probe.ts", mode], { cwd, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}
test("the collector CLI succeeds with coverage findings and fails only when the sweep could not run", async () => {
  const old = await cli("known"); expect(old.code).toBe(0); expect(old.err).toBe(""); expect(old.out.trim().split("\n").at(-1)).toBe(known);
  const added = await cli("new"); expect(added.code).toBe(0); expect(added.out.trim().split("\n").at(-1)).toBe(fresh);
  for (const mode of ["failed", "invalid"]) {
    const failed = await cli(mode); expect(failed.code).toBe(1);
    expect(failed.err).toBe("Bar collection failed; check arguments, source setup and copied-data permissions. Credentials withheld.\n");
  }
});
test("CLI help selects all pending symbols and a dry run ends with a readable preview", async () => {
  const help = await cli("help"); expect(help.code).toBe(0); expect(help.out).toContain("All pending symbols are selected by default"); expect(help.out).not.toContain("50 symbols");
  expect(help.out).toContain("weekdays 23:52 Europe/Berlin");
  expect(help.out).toContain("holdings and open ideas (pending or live, including option underlyings)");
  const dry = await cli("dry"); expect(dry.code).toBe(0); expect(dry.out.trim().split("\n").at(-1)).toBe("Daily bar collection preview includes 4 symbols through 2026-10-02; no data was collected.");
  expect(dry.out).toMatch(/do not check credentials.*IBKR.*MarketData key/);
});
test("intentional paid-cap deferrals do not fail the CLI even when sessions are newly missing", async () => {
  const capped = await cli("cap"); expect(capped.code).toBe(0); expect(capped.err).toBe("");
  expect(capped.out.trim().split("\n").at(-1)).toBe("Daily bars updated 150 symbols through 2026-10-02; 0 symbols have known gaps and 0 symbols have new gaps; the 150-credit paid fallback cap was reached and 2 symbols were deferred for refill.");
});
async function wrapper(mode: "known" | "new" | "timeout" | "crashed") {
  const dir = mkdtempSync(join(tmpdir(), "desk-bar-job-")), data = join(dir, "data"), bin = join(dir, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "bun"), `#!/bin/sh\nprintf '%s\\n' '{"detailed":"retained"}'\nprintf '%s\\n' '${mode === "new" ? fresh : mode === "crashed" ? "Synthetic crash stack" : known}'\nexit ${mode === "new" ? 1 : mode === "crashed" ? 7 : 0}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "timeout"), mode === "timeout" ? "#!/bin/sh\nprintf '%s\\n' 'Synthetic partial progress'\nexit 124\n" : '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
  try {
    const child = Bun.spawn(["bash", "scripts/collect-bars.sh"], { cwd, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "42" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code, log: readFileSync(join(data, "logs/collect-bars.log"), "utf8") };
  } finally { rmSync(dir, { recursive: true }); }
}
test("the shell job exposes one result sentence while retaining its complete private log", async () => {
  for (const mode of ["known", "new"] as const) {
    const r = await wrapper(mode); expect(r.code).toBe(0); expect(r.err).toBe("");
    expect(r.out).toBe(`${mode === "new" ? fresh : known}\n`);
    expect(r.log).toBe(`{"detailed":"retained"}\n${mode === "new" ? fresh : known}\n`);
  }
});
test("timeouts and process crashes leave a plain failed tile and preserve their log evidence", async () => {
  const timed = await wrapper("timeout"); expect(timed.code).toBe(124); expect(timed.err).toBe("");
  expect(timed.out).toBe("Daily bar collection timed out after 6 hours; see the private collection log.\n");
  expect(timed.log).toBe(`Synthetic partial progress\n${timed.out}`);
  const crashed = await wrapper("crashed"); expect(crashed.code).toBe(7); expect(crashed.err).toBe("");
  expect(crashed.out).toBe("Daily bar collection failed with exit 7; see the private collection log.\n");
  expect(crashed.log).toBe(`{"detailed":"retained"}\nSynthetic crash stack\n${crashed.out}`);
});

test("an overlapping sweep skips successfully without touching the active collector's log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-bar-overlap-")), logs = join(dir, "logs");
  mkdirSync(logs); writeFileSync(join(logs, "collect-bars.log"), "Active sweep evidence\n");
  // Hold the real advisory lock in the parent shell while invoking the scheduled wrapper.
  const child = Bun.spawn(["bash", "-c", 'exec 9>"$DESK_DATA_DIR/logs/job-collect-bars.lock"; flock 9; bash scripts/collect-bars.sh --dry-run; code=$?; exit "$code"'], {
    cwd, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir }, stdout: "pipe", stderr: "pipe",
  });
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(0); expect(err).toBe("");
    expect(out).toBe("Daily bar collection skipped because another sweep is already running.\n");
    expect(readFileSync(join(logs, "collect-bars.log"), "utf8")).toBe("Active sweep evidence\n");
  } finally { rmSync(dir, { recursive: true }); }
});

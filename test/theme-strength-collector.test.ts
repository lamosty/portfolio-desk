import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const summary = "Daily bars updated 3 symbols through 2026-12-02; 0 symbols have known gaps and 0 symbols have new gaps.";
async function wrapper(sweep: string, capture = "saved", args: string[] = [], prior = false, dist = "0") {
  const dir = mkdtempSync(join(tmpdir(), "theme-unit2-shell-")), data = join(dir, "data"), logs = join(data, "logs"), fake = join(dir, "synthetic-bun"), calls = join(dir, "calls");
  mkdirSync(logs, { recursive: true });
  if (prior) for (const suffix of ["log", "result"]) writeFileSync(join(logs, `collect-bars-theme-strength.${suffix}`), "Previous capture evidence\n", { mode: 0o600 });
  writeFileSync(fake, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$THEME_UNIT2_CALLS"
if [[ " $* " == *" scripts/capture-theme-strength.ts "* ]]; then
  if [[ "$THEME_UNIT2_CAPTURE" == failed ]]; then echo 'Synthetic capture failure'; exit 9; fi
  printf '{"status":"%s","asOfDate":"2026-12-02"}\\n' "$THEME_UNIT2_CAPTURE"
  exit 0
fi
if [[ " $* " == *" scripts/fund-distributions.ts "* ]]; then
  echo '{"symbol":"FICX","distributions":2}'
  exit "\${THEME_UNIT2_DIST:-0}"
fi
case "$THEME_UNIT2_SWEEP" in
  help) echo 'Synthetic collector help'; exit 0;;
  dry) echo 'Daily bar collection preview includes 4 symbols through 2026-12-02; no data was collected.'; exit 0;;
  crashed) echo 'Synthetic collector crash'; exit 7;;
  failed) echo 'Bar collection failed; synthetic sweep failure.'; exit 1;;
  invalid) echo 'No valid final summary'; exit 0;;
esac
printf '%s\\n' '${summary}'
if [[ "$THEME_UNIT2_SWEEP" == gaps ]]; then exit 1; fi
`, { mode: 0o700 });
  // Exported Bash functions outrank PATH entries in the unmodified wrapper.
  // HOME is inherited unchanged; every command and output belongs to this fixture.
  const harness = `bun() { "$THEME_UNIT2_FAKE_BUN" "$@"; }
timeout() {
  if [[ "$1" == 6h && "$THEME_UNIT2_SWEEP" == timeout ]]; then echo 'Synthetic partial sweep'; return 124; fi
  if [[ "$1" == 5m && "$THEME_UNIT2_CAPTURE" == timeout ]]; then echo 'Synthetic capture timeout'; return 124; fi
  shift
  "$@"
}
export -f bun timeout
exec bash scripts/collect-bars.sh "$@"`;
  try {
    const child = Bun.spawn(["bash", "-c", harness, "theme-unit2-wrapper", ...args], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: data, THEME_UNIT2_FAKE_BUN: fake, THEME_UNIT2_CALLS: calls, THEME_UNIT2_SWEEP: sweep, THEME_UNIT2_CAPTURE: capture, THEME_UNIT2_DIST: dist }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const read = (name: string) => existsSync(join(logs, name)) ? readFileSync(join(logs, name), "utf8") : null;
    // The wrapper's one-line price-source check (`bun -e`) runs before every real sweep; these tests count the sweep and capture calls.
    return { out, err, code, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(c => !c.startsWith("-e ")) : [],
      captureLog: read("collect-bars-theme-strength.log"), captureResult: read("collect-bars-theme-strength.result"), distResult: read("collect-bars-fund-distributions.result"),
      mode: existsSync(join(logs, "collect-bars-theme-strength.log")) ? statSync(join(logs, "collect-bars-theme-strength.log")).mode & 0o777 : null };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("only a completed full sweep runs the existing capture command after collection, retaining its final summary and exit", async () => {
  for (const sweep of ["completed", "gaps"]) {
    const r = await wrapper(sweep);
    expect(r.calls).toEqual(["run --silent scripts/collect-bars.ts", "scripts/capture-theme-strength.ts", "scripts/fund-distributions.ts"]);
    expect(r.distResult).toContain(`Collection exit ${r.code} is unchanged`);
    expect(r.out).toBe(summary + "\n"); expect(r.err).toBe(""); expect(r.code).toBe(0);
    expect(r.captureLog).toContain('"asOfDate":"2026-12-02"'); expect(r.captureResult).toContain(`Collection exit ${r.code} is unchanged`); expect(r.mode).toBe(0o600);
  }
  const retry = await wrapper("completed", "already_observed");
  expect(retry.captureLog).toContain('"status":"already_observed"'); expect(retry.out).toBe(summary + "\n");
});

test("capture failure and timeout remain visible separately without masking either collector result", async () => {
  for (const sweep of ["completed", "gaps"]) for (const capture of ["failed", "timeout"]) {
    const r = await wrapper(sweep, capture);
    expect(r.code).toBe(0); expect(r.out).toBe(summary + "\n"); expect(r.err).toBe("");
    expect(r.captureResult).toContain(`capture failed with exit ${capture === "failed" ? 9 : 124}`);
    expect(r.captureLog).toContain(capture === "failed" ? "Synthetic capture failure" : "Synthetic capture timeout");
  }
  const dist = await wrapper("completed", "saved", [], false, "1");
  expect(dist.code).toBe(0); expect(dist.out).toBe(summary + "\n"); expect(dist.err).toBe("");
  expect(dist.distResult).toContain("Fund distributions fetch failed with exit 1; the saved record is kept.");
});

test("help, dry run, watchlist, bounded and backfill invocations never capture or overwrite earlier capture evidence", async () => {
  for (const [sweep, args] of [["help", ["--help"]], ["dry", ["--dry-run"]], ["completed", ["--watchlist"]],
    ["completed", ["--limit", "1"]], ["completed", ["--symbols", "AAA"]], ["completed", ["--through", "2026-12-01"]], ["completed", ["--from", "2026-01-01"]]] as const) {
    const r = await wrapper(sweep, "saved", [...args], true);
    expect(r.code).toBe(0); expect(r.calls).toHaveLength(1); expect(r.calls[0]).toContain("scripts/collect-bars.ts");
    expect(r.captureLog).toBe("Previous capture evidence\n"); expect(r.captureResult).toBe("Previous capture evidence\n");
  }
});

test("collector crash, timeout, failed sweep or missing result never captures stale data", async () => {
  for (const [sweep, expected] of [["crashed", 7], ["timeout", 124], ["failed", 1], ["invalid", 1]] as const) {
    const r = await wrapper(sweep, "saved", [], true);
    expect(r.code).toBe(expected); expect(r.calls.every(c => !c.includes("capture-theme-strength"))).toBe(true);
    expect(r.captureLog).toBe("Previous capture evidence\n"); expect(r.captureResult).toBe("Previous capture evidence\n");
    expect(r.out).toMatch(/Daily bar collection|Bar collection failed/);
  }
});

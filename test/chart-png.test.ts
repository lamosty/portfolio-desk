import { expect, test } from "bun:test";

async function probe(mode: string) {
  const p = Bun.spawn([process.execPath, "test/fixtures/chart-png-probe.ts", mode], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(stderr).toBe(""); expect(code).toBe(0);
  return JSON.parse(stdout);
}

test("PNG writer renders saved weekly data, sets private permissions and removes browser scratch", async () => {
  const r = await probe("weekly");
  expect(r.result.path).toEndWith("/charts/AAA-weekly-2025-01-03.png");
  expect(r.result).toMatchObject({ timeframe: "weekly", from: "2025-01-03", asOf: "2025-01-03", range: null });
  expect(r.mode).toBe(0o600); expect(r.dirMode).toBe(0o700); expect(r.png).toBe("89504e470d0a1a0a"); expect(r.cleaned).toBe(true);
  expect(r.captured.html).toContain("Fictional &amp; Company");
  expect(r.captured.html).toContain("Saved history 2025-01-03 to 2025-01-03");
  for (const flag of ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--window-size=1200,675"]) expect(r.captured.args).toContain(flag);
  expect(r.captured.args.some((a: string) => a.startsWith("--user-data-dir="))).toBe(true);
});

test("monthly and explicit output paths use the same writer", async () => {
  const monthly = await probe("monthly"), out = await probe("out");
  expect(monthly.result.path).toEndWith("/charts/AAA-monthly-2025-01-03.png"); expect(monthly.result.timeframe).toBe("monthly");
  expect(out.result.path).toEndWith("/export/custom.png"); expect(out.mode).toBe(0o600); expect(out.cleaned).toBe(true);
});

test("browser failure, missing executable, invalid PNG and absent data are explicit", async () => {
  for (const [mode, error] of [["fail", "failed to render"], ["missing-browser", "could not start"], ["invalid", "did not produce a PNG"], ["missing-bars", "No complete saved"]]) {
    const r = await probe(mode!); expect(r.error).toContain(error!); expect(r.cleaned).toBe(true); expect(r.result).toBeUndefined();
  }
});

test("chart answer retains its data when image rendering fails and includes a successful path", async () => {
  const failed = await probe("chart-fail"), success = await probe("chart");
  expect(failed.result).toMatchObject({ symbol: "AAA", close: 12, sessions: 2, creditsUsed: 0, image: { unavailable: "Chart browser failed to render the PNG." } });
  expect(success.result.image.path).toEndWith("/charts/AAA-weekly-2025-01-03.png"); expect(success.result.close).toBe(12);
  expect(failed.cleaned).toBe(true); expect(success.cleaned).toBe(true);
});

test("browser timeout kills its own process and cleans its temporary folder", async () => {
  const r = await probe("timeout"); expect(r.error).toContain("timed out after 60 seconds"); expect(r.cleaned).toBe(true);
}, 75_000);

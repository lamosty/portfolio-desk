import { expect, test } from "bun:test";

test("a standing plan's sold fund keeps its saved broker contract, so its score history continues without a paid request", async () => {
  const p = Bun.spawn([process.execPath, "test/fixtures/plan-contract-probe.ts"], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text(), err = await new Response(p.stderr).text();
  expect(await p.exited).toBe(0); if (err) throw new Error(err);
  const r = JSON.parse(out);
  expect(r.asked.find((a: { symbol: string }) => a.symbol === "DEMOFUND").contract).toEqual({ symbol: "DEMOFUND", secType: "STK", exchange: "SMART", currency: "USD", conId: 4242 });
  // Only the instrument without a saved identity falls back to the paid provider.
  expect(r.asked.find((a: { symbol: string }) => a.symbol === "DEMOEUR").contract).toBeUndefined();
  expect(r.requests).toBe(1);
});

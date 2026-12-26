import { expect, test } from "bun:test";

type Probe = { asked: { symbol: string; contract?: Record<string, unknown> }[]; stalledHistories?: { symbol: string; lastBar: string | null }[]; summary: string; lastBar: string | null;
  health: { id: string; lastDate: string | null; expected: string; state: string; reason?: string }[] };
async function probe(mode: string): Promise<Probe> {
  const p = Bun.spawn([process.execPath, "test/fixtures/saved-contract-probe.ts", mode], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text(), err = await new Response(p.stderr).text();
  expect(await p.exited).toBe(0); if (err) throw new Error(err);
  return JSON.parse(out);
}
const contractOf = (r: Probe, symbol: string) => r.asked.find(a => a.symbol === symbol)?.contract;

test("a sold euro comparison fund is asked for with the identity of the newest saved reading that held it, and its history continues", async () => {
  const r = await probe("reading");
  expect(contractOf(r, "DEMOIDX")).toEqual({ symbol: "DEMOIDX", secType: "STK", exchange: "SMART", currency: "EUR", primaryExch: "DEMOX", conId: 5151 });
  expect(r.lastBar).toBe("2026-10-22");
  // A fresh history adds nothing: the summary keeps today's sentence and the health sweep no row.
  expect(r.stalledHistories).toEqual([]);
  expect(r.summary).not.toContain("price histor");
  expect(r.health).toEqual([]);
});

test("with no saved reading, one statement conId for the fund's trades in its currency gives the identity", async () => {
  const r = await probe("trades");
  expect(contractOf(r, "DEMOIDX")).toEqual({ symbol: "DEMOIDX", secType: "STK", exchange: "SMART", currency: "EUR", conId: 5252 });
  expect(r.lastBar).toBe("2026-10-22");
});

test("two distinct statement conIds give no identity, and the stopped comparison history is listed", async () => {
  const r = await probe("ambiguous");
  expect(contractOf(r, "DEMOIDX")?.conId).toBeUndefined();
  expect(r.stalledHistories).toEqual([{ symbol: "DEMOIDX", lastBar: "2026-09-30" }]);
});

test("with no identity anywhere the stopped history is listed, named in the summary and a stopped health row; a stale holding outside the batch is not claimed", async () => {
  const r = await probe("none");
  expect(r.stalledHistories).toEqual([{ symbol: "DEMOIDX", lastBar: "2026-09-30" }]);
  expect(r.summary).toEndWith(". 1 price history of holdings or comparison funds has had no new bar for more than 7 days: DEMOIDX.");
  expect(r.health).toEqual([{ id: "stalled-history:DEMOIDX", lastDate: "2026-09-30", expected: "2026-10-22", state: "stopped", reason: "price history has had no new bar for more than 7 days" }]);
});

test("a held fund whose known contract brings no new bars for weeks is listed as stalled", async () => {
  const r = await probe("held-stale");
  expect(contractOf(r, "DEMOHELD")?.conId).toBe(6161);
  expect(r.stalledHistories).toEqual([{ symbol: "DEMOHELD", lastBar: "2026-09-30" }]);
});

test("a watchlist batch never takes a saved identity, even for a comparison fund's spelling", async () => {
  const r = await probe("watchlist");
  expect(r.asked.some(a => a.symbol === "DEMOIDX")).toBe(true);
  expect(contractOf(r, "DEMOIDX")).toBeUndefined();
});

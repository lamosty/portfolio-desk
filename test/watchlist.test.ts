import { expect, test } from "bun:test";
import { join } from "node:path";
let result: Promise<any> | undefined;
function probe() {
  return result ??= (async () => {
    const child = Bun.spawn([process.execPath, "test/fixtures/watchlist-probe.ts"], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, HOME: process.env.HOME!, PATH: process.env.PATH! }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(0); expect(err).toBe(""); return JSON.parse(out);
  })();
}
test("Favorites reaches the collector and requested scan, deduplicating existing coverage", async () => {
  const r = await probe();
  expect(r.members).toEqual(["FICT01", "FICT02", "FICT03", "FICT04"]);
  expect(r.dry.estimate.watchlistSymbols).toBe(4);
  expect(r.defaultDry.estimate.additionalWatchlistSymbols).toBe(1);
  expect(r.before.rows.map((x: any) => x.symbol)).toEqual(["FICT02"]);
  expect(r.requests).toEqual(["FICT01"]);
  expect(r.collected.estimate.symbols).toBe(2);
  expect(r.collected.results).toHaveLength(1);
  expect(r.collected.results[0]).toMatchObject({ symbol: "FICT01", status: "updated", asOf: "2026-10-15" });
  expect(r.after.matches).toBe(2);
  expect(r.after.watchlist.entries.find((x: any) => x.symbol === "FICT01")).toMatchObject({ status: "ready", scanned: true, asOf: "2026-10-15" });
  expect(r.accountRequests).toBe(0);
});
test("every saved member remains visible beyond hit pagination and the 61-close filter", async () => {
  const r = await probe(), entries = r.before.watchlist.entries;
  expect(entries).toHaveLength(9); expect(r.after.rows).toHaveLength(1); expect(r.after.watchlist.entries).toHaveLength(9);
  expect(entries.find((x: any) => x.symbol === "FICT01").status).toBe("missing_history");
  expect(entries.find((x: any) => x.symbol === "FICT03")).toMatchObject({ status: "insufficient_history", completeBars: 10 });
  expect(entries.find((x: any) => x.symbol === "FICT04")).toMatchObject({ status: "stale_history", asOf: "2026-10-14" });
  expect(r.before.watchlist.source.omissions).toHaveLength(1);
});
test("foreign venue collisions, unresolved identities and conflicting history never enter the US watchlist route", async () => {
  const r = await probe();
  for (const name of ["FICT06", "FICT07", "FICT08"]) expect(r.before.watchlist.entries.find((x: any) => x.sourceSymbol === name)).toMatchObject({ status: "unsupported_route", scanned: false, asOf: null });
  expect(r.before.watchlist.entries.find((x: any) => x.sourceSymbol === "FICXUSD").status).toBe("identity_unresolved");
  expect(r.before.watchlist.entries.find((x: any) => x.symbol === "FICT05").status).toBe("identity_conflict");
  expect(r.rejected).toBe(true); expect(r.invalid).toBe(false);
});
test("themes, default scan and whole-universe status/log survive the bounded backfill", async () => {
  const r = await probe();
  expect(r.defaultUnchanged).toBe(true); expect(r.themesUnchanged).toBe(true);
  expect(r.canonicalStatusUnchanged).toBe(true); expect(r.canonicalLogUnchanged).toBe(true);
  expect(r.absent.watchlist.status).toBe("source_missing"); expect(r.absent.watchlist.entries).toEqual([]);
  expect(r.invalidError).toBe("Private owner watchlist is invalid; repair membership before collection or scan.");
});

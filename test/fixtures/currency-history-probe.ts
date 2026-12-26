// A currency file saved without the closes mark is ignored; the site's own history request replaces it
// with closes dated the right way. Every figure is invented and no request leaves the process.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "desk-currency-history-"));
process.env.DESK_DATA_DIR = dir; process.env.DESK_ENV_FILE = "/dev/null";
try {
  const folder = join(dir, "cache", "market-real"), path = (symbol: string) => join(folder, `${encodeURIComponent(symbol)}.json`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", ownTermsSources: ["yahoo"] }));
  const day = (back: number) => new Date(Date.now() - back * 86_400_000);
  // The newest three weekdays before today, oldest first, then today when it is a weekday.
  const dates = Array.from({ length: 8 }, (_, i) => day(7 - i)).filter(d => ![0, 6].includes(d.getUTCDay())).map(d => d.toISOString().slice(0, 10)).slice(-4);
  const old = (symbol: string) => JSON.stringify({ symbol, currency: "USD", fetchedDay: "2026-01-02", bars: [{ date: "2026-01-02", close: 9 }] });
  writeFileSync(path("EURUSD=X"), old("EURUSD=X")); writeFileSync(path("CL=F"), old("CL=F"));
  const { realHistory } = await import("../../src/web/market-history");
  const before = { euro: realHistory("EURUSD=X") ?? null, oil: realHistory("CL=F")?.bars.at(-1)?.close };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const symbol = decodeURIComponent(String(input instanceof Request ? input.url : input).split("/chart/")[1]!.split("?")[0]!);
    return Response.json({ chart: { result: [{
      meta: { symbol, currency: "USD", exchangeTimezoneName: "Europe/London", regularMarketPrice: 1.9, regularMarketTime: Math.floor(Date.now() / 1000) },
      timestamp: dates.map(date => Date.parse(`${date}T00:00:00Z`) / 1000),
      indicators: { quote: [{ open: dates.map((_, i) => 1 + i / 10), close: dates.map((_, i) => 1 + i / 10) }] },
    }] } });
  }) as unknown as typeof fetch;
  const { publicHistory } = await import("../../src/web/prices");
  for (const symbol of ["EURUSD=X", "CL=F"]) await publicHistory({ symbol, currency: "USD" }, new AbortController().signal);
  const rows = (symbol: string) => realHistory(symbol)?.bars.slice(0, 2).map(b => [b.date, b.close, b.complete ?? null]);
  console.log(JSON.stringify({ before, dates, euro: rows("EURUSD=X"), oil: rows("CL=F"),
    marks: ["EURUSD=X", "CL=F"].map(symbol => JSON.parse(readFileSync(path(symbol), "utf8")).closes ?? null) }));
} finally { rmSync(dir, { recursive: true, force: true }); }

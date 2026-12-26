import { rmSync } from "node:fs";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";
import { withPoliteHttp } from "../../src/data/polite-http";
// Wednesday 11:00 in New York: regular hours.
const NativeDate = Date, now = Date.parse("2026-10-21T15:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const dir = generateDemoData();
process.env.DESK_DATA_DIR = dir; process.env.DESK_DEMO = "0"; process.env.DESK_ENV_FILE = "/dev/null";
const { config } = await import("../../src/config");
config().ownTermsSources = ["yahoo"];
const yahoo: string[] = [];
globalThis.fetch = (async input => {
  const url = new URL(String(input));
  if (url.hostname === "api.exchange.coinbase.com") return Response.json({ price: "60000", time: new Date(now).toISOString() });
  yahoo.push(url.toString());
  if (url.pathname === "/v7/finance/spark") return Response.json({ spark: { result: url.searchParams.get("symbols")!.split(",").map(symbol => ({ symbol,
    response: [{ meta: { symbol, currency: "USD", regularMarketPrice: 100, regularMarketTime: now / 1000, chartPreviousClose: 99 }, timestamp: [now / 1000], indicators: { quote: [{ close: [100] }] } }] })), error: null } });
  return Response.json({ chart: { result: [] } });
}) as typeof fetch;
try {
  const { createSitePrices } = await import("../../src/web/prices");
  // One fund's quote carries the close one session behind the newest saved one.
  // The demo closes are smooth, so take a fund whose last two closes differ.
  const { bars } = await import("../../src/data/bars");
  const behind = ["IWM", "DIA", "SMH", "XLK", "XLF", "XLE", "XLY", "XLP"].map(symbol => {
    const saved = bars(symbol).filter(b => b.date < "2026-10-21");
    return { symbol, last: saved.at(-1)!, before: saved.at(-2)! };
  }).find(f => f.last && f.before && Math.abs(f.before.close / f.last.close - 1) > .001)!;
  const watcher = () => ({ QQQ: { price: 510, at: now - 60_000, source: "marketdata" as const, previousClose: 500, previousCloseDate: "2026-10-20" },
    [behind.symbol]: { price: behind.last.close * 1.01, at: now - 60_000, source: "marketdata" as const, previousClose: behind.before.close, previousCloseDate: behind.last.date } });
  const prices = createSitePrices(async () => ({ holdings: [] }), watcher);
  let clock = now;
  const read = () => withPoliteHttp({ stateDir: join(dir, "http"), now: () => clock, sleep: async (ms: number) => { clock += ms; } },
    () => new Promise<import('../../src/web/prices').SitePrice[]>(resolve => { const off = prices.subscribe(rows => { off(); resolve(rows); }); }));
  const first = await read();
  // The round runs beside the loop; let it finish, then read once more inside the same minute.
  for (let n = 0; n < 100 && yahoo.length < 2; n++) await Bun.sleep(10);
  await Bun.sleep(50);
  const afterRound = yahoo.length, second = await read();
  await Bun.sleep(50); prices.close();
  const spark = yahoo.filter(u => u.includes("/v7/finance/spark")).map(u => new URL(u).searchParams.get("symbols")!.split(","));
  const qqq = first.find(r => r.symbol === "QQQ"), spy = second.find(r => r.symbol === "SPY"), behindRow = first.find(r => r.symbol === behind.symbol);
  console.log(JSON.stringify({ yahooRequests: afterRound, sparkSizes: spark.map(s => s.length), qqqAsked: spark.some(s => s.includes("QQQ")), secondRoundWithinMinute: yahoo.length - afterRound,
    qqq: qqq && { source: qqq.source, at: qqq.at, label: qqq.label, previousCloseDate: qqq.previousCloseDate, changePct: qqq.changePct },
    spyAfterRound: spy && { source: spy.source, label: spy.label, at: spy.at },
    behind: behindRow && { previousClose: behindRow.previousClose, previousCloseDate: behindRow.previousCloseDate, changePct: behindRow.changePct, savedClose: behind.last.close, savedDate: behind.last.date } }));
} finally { rmSync(dir, { recursive: true, force: true }); }

import { expect, test, setSystemTime } from "bun:test";
import { SharedPrices, equityHours, priceLabel, publicPrice, watcherRows, type SitePrice } from "../src/web/prices";
import { sessionBehind } from "../src/data/bars";
import { withPoliteHttp } from "../src/data/polite-http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCachedData, withLivePrices, requireProviderAccess } from "../src/data/access";
// @ts-expect-error Browser-only formatter with no build step.
import { pricePill, applyPrices } from "../web/js/site-prices.js";

const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const row: SitePrice = { symbol: "TEST", currency: "USD", price: 100, at: "2026-10-22T14:00:00Z", source: "IBKR", label: "Live" };

test("shared poller starts with its first client, shares work, and aborts after its last client", async () => {
  let polls = 0, signal: AbortSignal | undefined, release: ((rows: SitePrice[]) => void) | undefined;
  const delivered: SitePrice[][] = [];
  const prices = new SharedPrices(s => { polls++; signal = s; return new Promise(r => { release = r; }); }, 20);
  expect(polls).toBe(0);
  const a = prices.subscribe(rows => delivered.push(rows)), b = prices.subscribe(rows => delivered.push(rows));
  expect(polls).toBe(1);
  a(); expect(signal?.aborted).toBe(false);
  release!([row]); await pause(5);
  expect(delivered).toEqual([[row]]);
  b(); expect(signal?.aborted).toBe(false); // Completed work has no active socket.
  await pause(35); expect(polls).toBe(1);
  const c = prices.subscribe(() => {}); expect(polls).toBe(2);
  const pendingSignal = signal;
  c(); expect(pendingSignal?.aborted).toBe(true);
  release!([row]); await pause(30); expect(polls).toBe(2);
  prices.close();
});

test("late completion from a disconnected tab never reaches a new subscriber", async () => {
  const resolve: ((rows: SitePrice[]) => void)[] = [];
  const prices = new SharedPrices(() => new Promise(r => resolve.push(r)), 1000);
  const a = prices.subscribe(() => { throw Error("Disconnected client was called"); }); a();
  const rows: SitePrice[][] = [], b = prices.subscribe(r => rows.push(r));
  resolve[0]!([row]); await pause(1); expect(rows).toHaveLength(0);
  resolve[1]!([row]); await pause(1); expect(rows).toEqual([[row]]);
  b(); prices.close();
});

test("labels retain source time and distinguish delayed, live and saved observations", () => {
  const at = row.at;
  expect(priceLabel("IBKR", at, at, true)).toBe("Live");
  expect(priceLabel("IBKR", at, at, false)).toBe("Snapshot");
  expect(priceLabel("Yahoo", "2026-10-22T13:45:00Z", at)).toBe("Delayed");
  expect(priceLabel("IBKR", "2026-10-21T14:00:00Z", at, true)).toBe("Snapshot");
  expect(priceLabel("Coinbase", at, at)).toBe("Live");
  expect(priceLabel("Yahoo", "invalid", at)).toBe("Snapshot");
  expect(pricePill([row], true, Date.parse(at))).toBe("Prices up to date");
  expect(pricePill([row], false, Date.parse(at))).toBe("Saved prices");
  expect(pricePill([row], true, Date.parse(at) + 90_000)).toBe("Prices up to 2 min old");
  expect(pricePill([row, { ...row, symbol: "OLD", at: "2026-10-21T14:00:00Z" }], true, Date.parse(at))).toBe("1 of 2 prices up to date");
  expect(pricePill([row], true, Date.parse(at) + 90_001)).toBe("Saved prices");
});

test("crypto remains available at a weekend while equities are outside the live window", async () => {
  expect(equityHours("2026-10-24T16:00:00Z")).toBe(false);
  expect(equityHours("2026-10-25T16:00:00Z")).toBe(false);
  expect(equityHours("2026-10-23T11:00:00Z")).toBe(true);
  expect(equityHours("2026-11-27T23:00:00Z")).toBe(false); // Early-close day.
  const original = globalThis.fetch, seen: string[] = [], stateDir = mkdtempSync(join(tmpdir(), "site-prices-"));
  globalThis.fetch = (async input => { seen.push(String(input)); return Response.json({ price: "60000", time: new Date().toISOString() }); }) as typeof fetch;
  try {
    // A private pacing folder: the installed user's host gates are never read or written here.
    const result = await withPoliteHttp({ stateDir, sleep: async () => {} },
      () => withLivePrices(() => publicPrice({ symbol: "BTC", currency: "USD", crypto: true }, new AbortController().signal)));
    expect(result).toMatchObject({ source: "Coinbase", label: "Live", price: 60000 });
    expect(seen).toEqual(["https://api.exchange.coinbase.com/products/BTC-USD/ticker"]);
  } finally { globalThis.fetch = original; rmSync(stateDir, { recursive: true, force: true }); }
});

test("live-price access never permits MarketData and does not relax ordinary cached reads", () => {
  expect(() => withLivePrices(() => requireProviderAccess("MarketData", "QQQ"))).toThrow();
  expect(() => withLivePrices(() => requireProviderAccess("IBKR"))).not.toThrow();
  expect(() => withCachedData(() => requireProviderAccess("IBKR"))).toThrow();
  expect(() => withCachedData(() => requireProviderAccess("Yahoo"))).toThrow();
});

test("the production poller on Sunday calls Coinbase only, one product per loop, and sends equity snapshots", async () => {
  const child = Bun.spawn([process.execPath, "run", "test/fixtures/site-price-weekend-probe.ts"], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe(""); expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual({ crypto: [{ symbol: "BTC-USD", source: "Coinbase", label: "Live" }], freeRequests: 1, onlyCoinbase: true, equitySnapshot: true });
});

test("a Yahoo round asks at most twice with 20 symbols each, skips what the watcher covers and keeps the watcher's quote time", async () => {
  const child = Bun.spawn([process.execPath, "run", "test/fixtures/site-price-round-probe.ts"], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe(""); expect(code).toBe(0);
  const out = JSON.parse(stdout);
  expect(out.yahooRequests).toBe(2); expect(out.sparkSizes.every((n: number) => n > 0 && n <= 20)).toBe(true);
  expect(out.qqqAsked).toBe(false); expect(out.secondRoundWithinMinute).toBe(0);
  expect(out.qqq).toMatchObject({ source: "MarketData", at: "2026-10-21T14:59:00.000Z", label: "Delayed", previousCloseDate: "2026-10-20" }); expect(out.qqq.changePct).toBeCloseTo(2, 10);
  expect(out.spyAfterRound).toMatchObject({ source: "Yahoo", label: "Delayed", at: "2026-10-21T15:00:00.000Z" });
  // A previous close one session behind the saved closes is replaced by the newest saved close.
  expect(out.behind).toMatchObject({ previousClose: out.behind.savedClose, previousCloseDate: out.behind.savedDate }); expect(out.behind.changePct).toBeCloseTo(1, 10);
});

test("a previous close is one session behind only when it equals the close before the newest saved one", () => {
  const newest = { close: 638.1 }, before = { close: 651.03 };
  expect(sessionBehind(651.03, newest, before)).toBe(true);
  // A correct quote, a saved history missing the last session, or no history at all stays as quoted.
  expect(sessionBehind(638.1, newest, before)).toBe(false);
  expect(sessionBehind(625.4, newest, before)).toBe(false);
  expect(sessionBehind(651.03, newest, undefined)).toBe(false);
  expect(sessionBehind(undefined, newest, before)).toBe(false);
});

// @ts-expect-error Shared no-build renderer.
import { watchesView } from "../web/js/site-view.js";
test("percentage watches never acquire an absolute-price live distance", () => {
  const markup=String(watchesView([{symbol:'TEST',op:'dropPct',level:5,note:'A five percent drop',distancePct:null}]));
  expect(markup).not.toContain('data-price-distance=');
  const distance={dataset:{priceDistance:''},textContent:'—'};
  const root={querySelectorAll:()=>[{dataset:{priceSymbol:'TEST',priceCurrency:'USD'},querySelectorAll:(selector:string)=>selector==='[data-price-distance]'?[distance]:[]}]};
  applyPrices([{...row,price:200}],root);expect(distance.textContent).toBe('—');
  expect(String(watchesView([{symbol:'TEST',op:'below',level:100,note:'A price watch'}]))).toContain('data-price-distance="100"');
});

test("a holding keeps the server's move today unless a current quote from today arrives", () => {
  const change={textContent:'-1.32%',title:'',classList:{toggle(){}}};
  const root={querySelectorAll:(s:string)=>s==='[data-price-symbol]'?[{dataset:{priceSymbol:'FUND',priceCurrency:'EUR'},querySelectorAll:(selector:string)=>selector==='[data-price-change]'?[change]:[]}]:[]};
  const now=Date.now(),yesterday=new Date(now-86_400_000).toISOString();
  applyPrices([{symbol:'FUND',currency:'EUR',price:746,changePct:0.69,at:yesterday,label:'Snapshot',source:'ibkr-tws-historical-bars'}],root);
  expect(change.textContent).toBe('-1.32%');
  applyPrices([{symbol:'FUND',currency:'EUR',price:736,changePct:-1.4,at:new Date(now).toISOString(),label:'Delayed',source:'Yahoo'}],root);
  expect(change.textContent).toBe('−1.4%');
});

test("a live move under 1% keeps the decimals its narrow column asks for", () => {
  const cell=(dataset?:Record<string,string>)=>({dataset,textContent:'−0.3%',title:'',classList:{toggle(){}}}),narrow=cell({priceDigits:'1'}),wide=cell({});
  const root={querySelectorAll:(s:string)=>s==='[data-price-symbol]'?[{dataset:{priceSymbol:'FUND',priceCurrency:'EUR'},querySelectorAll:(selector:string)=>selector==='[data-price-change]'?[narrow,wide]:[]}]:[]};
  applyPrices([{symbol:'FUND',currency:'EUR',price:736,changePct:-0.26,at:new Date().toISOString(),label:'Delayed',source:'Yahoo'}],root);
  expect([narrow.textContent,wide.textContent]).toEqual(['−0.3%','−0.26%']);
});

test("the watcher's quotes become site prices only in their own hours, with the day's move from the dated close", () => {
  const at = (iso: string) => Date.parse(iso), obs = {
    QQQ: { price: 700, at: at("2026-10-22T19:55:00Z"), source: "marketdata" as const, previousClose: 725.2, previousCloseDate: "2026-10-21" },
    FICX: { price: 180, at: at("2026-10-24T15:00:00Z"), source: "yahoo" as const },
    "NQ=F": { price: 29100, at: at("2026-10-22T23:00:00Z"), source: "yahoo" as const },
    EURX: { price: 1, at: at("2026-10-22T19:55:00Z") },
  };
  const rows = watcherRows(obs, s => s === "EURX" ? { symbol: s, currency: "EUR" } : { symbol: s, currency: "USD", ...(s.endsWith("=F") ? { continuous: true } : {}) }, "2026-10-22T19:58:00Z");
  // A Saturday equity quote is not a trade, and a non-dollar line is never priced by a dollar quote.
  expect(rows.map(r => r.symbol)).toEqual(["QQQ", "NQ=F"]);
  expect(rows[0]).toMatchObject({ source: "MarketData", label: "Delayed", quoteDay: "2026-10-22", previousCloseDate: "2026-10-21" });
  expect(rows[0]!.changePct).toBeCloseTo((700 / 725.2 - 1) * 100, 8);
});

test("a tape row's close day or fund move stands through repaints until a quote from today", () => {
  // The tape treats Friday 17:00 to Sunday 18:00 New York as closed, so pin a Wednesday session.
  // The saved close is the day before, so the three-day-old quote stays older than it.
  setSystemTime(new Date("2026-10-28T15:00:00Z"));
  try {
    const now = Date.now(), saved = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(new Date(now - 86_400_000));
    const change = { textContent: "Saved close", title: "", classList: { toggle() {} } };
    const el = { dataset: { priceSymbol: "^NDX", priceCloseDate: saved, priceKeepMove: "" }, querySelectorAll: (s: string) => s === "[data-price-change]" ? [change] : [], closest: () => null };
    const root = { querySelectorAll: (s: string) => s === "[data-price-symbol]" ? [el] : [] };
    applyPrices([{ symbol: "^NDX", currency: "USD", price: 29822, changePct: 1.1, at: new Date(now - 3 * 86_400_000).toISOString(), label: "Snapshot", source: "Yahoo" }], root, { session: "regular" });
    expect(change.textContent).toBe("Saved close");
    applyPrices([{ symbol: "^NDX", currency: "USD", price: 28900, changePct: -3.1, previousCloseDate: saved, at: new Date(now).toISOString(), label: "Delayed", source: "Yahoo" }], root, { session: "regular" });
    expect(change.textContent).not.toBe("Saved close");
  } finally { setSystemTime(); }
});

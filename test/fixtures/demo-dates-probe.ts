// Starts the demo's site as if it were another day (DEMO_START) and prints what its pages say.
// demo-dates.test.ts runs one process per start date, because the demo stops its process's clock.
import { rmSync } from "node:fs";

const Real = Date, offset = Real.parse(process.env.DEMO_START!) - Real.now();
globalThis.Date = class extends Real {
  constructor(...args: unknown[]) { if (args.length) super(...(args as [number])); else super(Real.now() + offset); }
  static override now() { return Real.now() + offset; }
} as DateConstructor;
process.env.DESK_DEMO = "1";
let outside = 0;
const original = fetch;
globalThis.fetch = (async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return original(input, init);
  outside++; throw Error("External access forbidden");
}) as typeof fetch;

const { startWebServer } = await import("../../src/web/server");
// @ts-expect-error plain browser module
const { renderFirstPage } = await import("../../web/js/first.js");
// @ts-expect-error plain browser module
const { applyPrices } = await import("../../web/js/site-prices.js");

/** The market table's moves as the page is served, and after the browser's price stream repaints them. */
async function tapeMoves(first: any, prices: any[]) {
  const rows: { dataset: Record<string, string>; name: string; cell: any }[] = [];
  const name = (key: string) => key.slice(5).replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
  await new HTMLRewriter()
    .on(".first-tape-row", { element(el) { rows.push({ dataset: Object.fromEntries([...el.attributes].filter(([key]) => key!.startsWith("data-")).map(([key, value]) => [name(key!), value!])), name: "", cell: { textContent: "", title: "", classList: { toggle() {} } } }); } })
    .on(".first-tape-row [data-price-change]", { text(part) { rows.at(-1)!.cell.textContent += part.text; } })
    .transform(new Response(String(renderFirstPage(first, { now: Date.parse(first.clock.at) })))).text();
  const served = rows.map(row => row.cell.textContent.trim());
  const root = { querySelectorAll: (s: string) => s === "[data-price-symbol]" ? rows.map(row => ({ dataset: row.dataset, closest: () => null, querySelectorAll: (part: string) => part === "[data-price-change]" ? [row.cell] : [] })) : [] };
  applyPrices(prices, root as unknown as Document, first.clock);
  return { served, repainted: rows.map(row => row.cell.textContent.trim()) };
}
const server = await startWebServer({ port: 0 });
try {
  const data = async (path: string) => ((await (await fetch(server.url.origin + path)).json()) as any).data;
  const page = await (await fetch(server.url.origin + "/")).text();
  const [first, now, returns, plan, desk, market] = await Promise.all(["/api/first", "/api/now", "/api/returns", "/api/plan", "/api/desk", "/api/market"].map(data));
  // The first message of the price stream, as the browser's EventSource gets it.
  const reader = (await fetch(server.url.origin + "/api/prices")).body!.getReader(), decoder = new TextDecoder();
  let stream = "";
  while (!/^data: .*\n\n/m.test(stream)) { const { value, done } = await reader.read(); if (done) throw Error("The price stream ended early"); stream += decoder.decode(value, { stream: true }); }
  await reader.cancel();
  const prices = JSON.parse(stream.match(/^data: (.*)$/m)![1]!);
  const history = returns.history as { date: string; portfolioPct: number; benchmarkPct: number }[];
  const step = (key: "portfolioPct" | "benchmarkPct", i: number) => ((1 + history[i]![key] / 100) / (1 + history[i - 1]![key] / 100) - 1) * 100;
  const last = history.length - 1, window = (key: string) => first.returns.windows.find((w: any) => w.key === key);
  console.log(JSON.stringify({
    outside,
    // The browser's clock stands at the same moment as the server's.
    pageClock: page.match(/\)\((\d{12,14})\)<\/script>/)?.[1] ?? null, serverClock: Date.parse(first.clock.at),
    banner: page.match(/Demo: every number here is made up[^<]*/)?.[0] ?? null,
    days: { first: first.date, account: now.account.asOf?.slice(0, 10) ?? null, returns: returns.through, returnsLast: history[last]!.date, tape: first.tape.closedDate },
    today: window("today"), latest: window("sinceStart") ?? first.returns.windows.at(-1),
    returnsPage: { today: returns.todayPct, you: returns.portfolioPct, index: returns.benchmarkPct, indexToday: step("benchmarkPct", last), youToday: step("portfolioPct", last) },
    nowPage: { today: now.performance?.todayPct, you: now.performance?.portfolioPct },
    biggestDay: Math.max(...history.slice(1).flatMap((_, i) => [Math.abs(step("portfolioPct", i + 1)), Math.abs(step("benchmarkPct", i + 1))])),
    holdings: first.holdings.filter((h: any) => !h.option).map((h: any) => h.todayPct),
    tape: first.tape.rows.map((r: any) => r.chg1d).filter((n: unknown) => typeof n === "number"),
    moves: await tapeMoves(first, prices),
    calendar: { ...first.calendar, rows: first.calendar.rows.map((r: any) => r.date) }, planCalendar: plan.calendarEvidence, deskCalendar: desk.calendarEvidence,
    old: Object.entries(first.ages).filter(([, age]: [string, any]) => age?.state === "old").map(([name]) => name),
    errors: first.errors, watching: first.watching, market: Object.keys(market),
  }));
} finally {
  await server.stop(true);
  if (process.env.DESK_DATA_DIR) rmSync(process.env.DESK_DATA_DIR, { recursive: true, force: true });
}
process.exit(0);

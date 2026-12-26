import { expect } from "bun:test";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";
process.env.DESK_DATA_DIR = generateDemoData();
process.env.OML_DIR = join(process.env.DESK_DATA_DIR, "sources");
process.env.DESK_DEMO = "1";
let external = 0;
globalThis.fetch = (async () => { external++; throw Error("No network in cached reads"); }) as unknown as typeof fetch;
const tools = await import("../../src/tools");
const { bars } = await import("../../src/data/bars");
const { withCachedData } = await import("../../src/data/access");
const { marketPanelData, marketStrengthData } = await import("../../src/web/market-data");
const wire = (value: unknown) => JSON.parse(JSON.stringify(value));
async function compare() {
  const expected = await withCachedData(async () => {
    const [market, sectors, macro] = await Promise.all([tools.market({ breadthSessions: 20, detail: true }), tools.sectors({ offset: 0, limit: Number.MAX_SAFE_INTEGER }), tools.macro({})]);
    return { market: { ...market, rows: market.rows.map(r => ({ ...r, closes30: bars(r.symbol).slice(-30).map(({ date, close }) => ({ date, close })) })) }, sectors, macro };
  });
  const actual = wire(await marketPanelData(tools));
  const old = wire(expected);
  // This is the time of reading the calendar, not a financial value or data date.
  actual.macro.releaseCalendar.observedAt = old.macro.releaseCalendar.observedAt;
  expect(actual).toEqual(old);
  expect(wire(await marketStrengthData(tools, { view: "current", limit: 100 }))).toEqual(wire(await withCachedData(() => tools.themeStrengthTool({ view: "current", limit: 100 }))));
}
async function renderCheck() {
  (globalThis as any).window = { addEventListener() {} };
  // @ts-expect-error Browser module has no build step.
  const { renderPage } = await import("../../web/js/site-pages.js");
  const requests = new Map<string, (value: unknown) => void>();
  const api = (path: string) => new Promise(resolve => requests.set(path, resolve));
  const el = { innerHTML: "", querySelector: () => null };
  const paint = renderPage("market", el, {}, api);
  expect(requests.size).toBe(3);
  requests.get("/api/market")!({ data: { market: { lastSession: "2026-10-21", rows: [] } } });
  await Bun.sleep(0);
  expect(el.innerHTML).toContain("21 Oct");
  expect(el.innerHTML).not.toContain("Reading saved evidence");
  requests.get("/api/market-book")!({ data: {} });
  requests.get("/api/theme-strength?view=current&limit=100")!({ data: {} });
  await paint;
  const again = renderPage("market", el, {}, api);
  expect(el.innerHTML).toContain("21 Oct");
  expect(el.innerHTML).not.toContain("Reading saved evidence");
  for (const resolve of requests.values()) resolve({ data: {} });
  await again;
}
try {
  await renderCheck();
  await compare();
  const file = join(process.env.DESK_DATA_DIR, "sources", "data", "market-history", "aaa.json"), raw = JSON.parse(readFileSync(file, "utf8"));
  raw.series.TRADES.at(-1).close += 20;
  writeFileSync(file, JSON.stringify(raw));
  const cryptoFile = join(process.env.DESK_DATA_DIR, "cache", "crypto", "market.json");
  const crypto = JSON.parse(readFileSync(cryptoFile, "utf8"));
  crypto.data.assets[0].spot.priceUsd.value += 100;
  writeFileSync(cryptoFile, JSON.stringify(crypto));
  await compare();
  // A cached account view can change held weights without changing any bar file.
  const before = await marketPanelData(tools);
  const fake = { ...tools, sectorHoldings: () => ({ weights: new Map([["AAA", 25]]), heldWeightsAsOf: "2026-10-22", heldWeightsSource: "test" }), sectors: async () => ({ marker: "changed holdings" }) } as unknown as typeof tools;
  expect(wire((await marketPanelData(fake)).sectors)).toEqual({ marker: "changed holdings" });
  expect((await marketPanelData(tools)).sectors).toEqual(before.sectors);
  const broken = { ...tools, sectorHoldings: () => { throw Error("bad saved account"); } } as typeof tools;
  const partial = await marketPanelData(broken);
  expect(partial.market).toEqual(before.market);
  expect(partial.sectors).toHaveProperty("unavailable", true);
  const favorites = join(process.env.DESK_DATA_DIR, "owner-watchlist.json");
  writeFileSync(favorites, JSON.stringify({ version: 1, name: "Synthetic favorites", source: { note: "demo.md", asOf: "2026-10-21", sha256: "0".repeat(64), method: "saved_screenshot_transcription", omissions: ["Synthetic test only"] }, entries: [{ id: "AAA", label: "Synthetic AAA", sourceSymbol: "AAA", kind: "stock", venue: "US", currency: "USD", status: "supported", reason: "Synthetic", symbol: "AAA" }] }));
  await compare();
  console.log(JSON.stringify({ identical: true, repaired: true, holdings: true, strengthMembership: true, progressive: true, external }));
} finally { rmSync(process.env.DESK_DATA_DIR, { recursive: true, force: true }); }

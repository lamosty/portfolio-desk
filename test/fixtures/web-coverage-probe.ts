import { mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { startWebServer } from "../../src/web/server";

// A fresh process and the existing demo generator isolate all HTTP tests from
// owner membership, account files and credentials. No provider fallback is allowed.
process.env.DESK_DEMO = "1";
process.env.DESK_ENV_FILE = "/dev/null";
const NativeDate = Date, now = Date.parse("2026-10-16T12:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const nativeFetch = fetch;
let externalRequests = 0;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), root);
  if (url.hostname === "127.0.0.1") return nativeFetch(url, init);
  externalRequests++;
  throw new Error("Coverage fixture forbids external requests");
}) as typeof fetch;
let root = "http://127.0.0.1";
const server = await startWebServer({ port: 0 });
root = server.url.origin;
const dir = process.env.DESK_DATA_DIR!;
const put = (name: string, value: unknown) => {
  const file = join(dir, name); mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};
const get = async (path: string, init?: RequestInit) => {
  const response = await fetch(`${root}${path}`, init);
  return { status: response.status, body: await response.json() as any };
};
const snapshot = () => readdirSync(dir, { recursive: true }).sort().flatMap(name => {
  const file = join(dir, String(name)), stat = statSync(file);
  return stat.isFile() ? [[String(name), readFileSync(file, "utf8"), stat.mtimeMs]] : [];
});
const render = async () => {
  const apiPath = `${import.meta.dir}/../../web/js/api.js`;
  const { forget } = await import(apiPath);
  for (const path of ["favorites", "market"]) forget(`/api/${path}`);
  const nodes = new Map<string, any>();
  const node = () => ({ innerHTML: "", outerHTML: "", clientWidth: 0, querySelectorAll: () => [] });
  const rootNode = { ...node(), querySelector: (id: string) => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  } };
  Object.assign(globalThis, { window: { addEventListener() {} } });
  const uiPath = `${import.meta.dir}/../../web/js/today.js`;
  await (await import(uiPath)).renderToday(rootNode);
  const favorites = nodes.get("#favorites").outerHTML;
  const rows: { cells: string[]; links: string[] }[] = [];
  let cell = "";
  await new HTMLRewriter()
    .on("tbody tr", { element() { rows.push({ cells: [], links: [] }); } })
    .on("tbody td", { element(e) { cell = ""; e.onEndTag(() => { rows.at(-1)!.cells.push(cell.trim()); }); }, text(t) { cell += t.text; } })
    .on("tbody a", { element(e) { rows.at(-1)!.links.push(e.getAttribute("href")!); } })
    .transform(new Response(favorites)).text();
  return { favorites, rows, market: nodes.get("#market").outerHTML, report: nodes.get("#report").outerHTML };
};
try {
  const { usRegularCloseMinute } = await import("../../src/data/volume");
  const dates: string[] = [];
  for (let t = Date.parse("2026-04-01T12:00:00Z"); t <= now - 864e5; t += 864e5) {
    const date = new Date(t).toISOString().slice(0, 10);
    if (usRegularCloseMinute(date) !== undefined) dates.push(date);
  }
  const bars = dates.map((date, i) => ({ date, open: 99 + i, high: 102 + i, low: 98 + i, close: 100 + i, volume: 10000,
    provenance: { source: "synthetic", fetchedAt: "2026-10-15T22:00:00Z", currency: "USD", session: "regular" } }));
  const us = (n: number) => ({ id: `synthetic-${n}`, label: `Synthetic company ${n + 1}`, sourceSymbol: `TEST${n}`, symbol: `TEST${n}`,
    kind: "stock", venue: "US", currency: "USD", status: "supported", reason: "Explicit synthetic US identity." });
  const foreign = ["FICT06", "FICT07", "FICT08", "FICC-EUR", "FUTURE", "FX", "CRYPTO", "FOREIGN"];
  const list = { version: 1, name: "Synthetic Favorites", source: { note: "synthetic-source.md", asOf: "2026-10-15", sha256: "a".repeat(64),
    method: "saved_screenshot_transcription", omissions: ["Some rows were not captured.", "Other lists are not included."] },
    entries: [...Array.from({ length: 88 }, (_, n) => us(n)), ...foreign.map((symbol, n) => ({ id: `foreign-${n}`, label: `${symbol} original foreign listing`, sourceSymbol: symbol,
      kind: "stock", venue: ["Amsterdam", "Xetra", "Paris"][n] ?? "Foreign", currency: "EUR", status: "unsupported_route", reason: "Specified foreign venue is unsupported by this US route." })),
      ...Array.from({ length: 16 }, (_, n) => ({ id: `unresolved-${n}`, label: `Unresolved product ${n + 1}`, sourceSymbol: n === 0 ? "FICXUSD" : `UNKNOWN${n}`,
        kind: "unknown", venue: null, currency: null, status: "identity_unresolved", reason: "The listing identity has not been established." }))] };
  list.entries[86]!.label += " U987654321 /home/example/private-file";
  list.entries[87]!.label += ' <img src=x onerror="alert(1)">';
  put("owner-watchlist.json", list);
  for (const symbol of ["SPY", ...list.entries.flatMap(row => "symbol" in row && typeof row.symbol === "string" ? [row.symbol] : []), "FICT06", "FICT07", "FICT08", "FICXUSD"])
    put(`market-history/${symbol.toLowerCase()}.json`, { series: { TRADES: bars } });
  const themes = Object.fromEntries(Array.from({ length: 47 }, (_, n) => [`Synthetic theme ${n + 1}`, [`TEST${n}`]]));
  put("sources/universes.json", { universes: { ...themes, _theme_etfs: ["SPY"], inverse: ["SPY"] } });
  const { budgetStatus } = await import("../../src/data/marketdata");
  const before = JSON.stringify(snapshot()), budgetBefore = budgetStatus();
  const complete = await get("/api/favorites?limit=1&offset=100"), market = await get("/api/market");
  const tools = await import("../../src/tools"), { withCachedData } = await import("../../src/data/access");
  const direct = await withCachedData(() => tools.sectors({ limit: 7, offset: 40 }));
  const rendered = await render();
  const unchanged = before === JSON.stringify(snapshot());
  // History gaps do not change membership, and US lookalikes do not resolve a foreign listing.
  unlinkSync(join(dir, "market-history/test0.json"));
  put("market-history/test1.json", { series: { TRADES: bars.slice(-10) } });
  put("market-history/test2.json", { series: { TRADES: bars.slice(0, -1) } });
  put("market-history/test3.json", { series: { TRADES: bars.map(bar => ({ ...bar, provenance: { ...bar.provenance, currency: "EUR" } })) } });
  put("market-history/test4.json", { series: { TRADES: bars.filter((_, i) => i !== bars.length - 3).map((bar, i) => i === 0 ? { ...bar, complete: false } : bar) } });
  const edges = await get("/api/favorites"), edgeRendered = await render();
  const post = await get("/api/favorites", { method: "POST" });
  const foreignHost = await get("/api/favorites", { headers: { host: "foreign.example" } });
  if (process.argv.includes("--visual")) {
    console.log(JSON.stringify({ fixtureUrl: `${root}/#favorites`, pid: process.pid, synthetic: true }));
    // Bounded test lifecycle only. Never a persistent demo/application server.
    const reader = Bun.stdin.stream().getReader();
    let timer: ReturnType<typeof setTimeout>;
    try { await Promise.race([reader.read(), new Promise(resolve => { timer = setTimeout(resolve, 90000); })]); }
    finally { clearTimeout(timer!); await reader.cancel(); }
  }
  unlinkSync(join(dir, "owner-watchlist.json"));
  const missing = await get("/api/favorites"), missingUI = await render();
  writeFileSync(join(dir, "owner-watchlist.json"), '{"private-invalid-marker":');
  const malformed = await get("/api/favorites"), malformedUI = await render();
  put("owner-watchlist.json", { ...list, entries: list.entries.slice(0, 1) });
  put("sources/universes.json", { universes: {} });
  const shrunk = await get("/api/favorites"), emptyThemes = await get("/api/market");
  console.log(JSON.stringify({ complete, market: { status: market.status, sectors: market.body.data.sectors },
    sameThemeMath: JSON.stringify(market.body.data.sectors.themes.slice(40)) === JSON.stringify(direct.themes), unchanged, rendered,
    edges: edges.body.data, edgeRendered, post: post.status, foreignHost: foreignHost.status,
    missing: missing.body.data, malformed: malformed.body.data,
    missingRetainsToday: missingUI.report.includes("Morning report") && missingUI.report.includes("<article>") && missingUI.favorites.includes("No saved Favorites"),
    malformedRetainsToday: malformedUI.report.includes("Morning report") && malformedUI.report.includes("<article>") && malformedUI.favorites.includes("membership is invalid"),
    shrunk: shrunk.body.data, emptyThemes: emptyThemes.body.data.sectors,
    creditsUnchanged: budgetBefore.usedLast24h === budgetStatus().usedLast24h, externalRequests }));
} finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }

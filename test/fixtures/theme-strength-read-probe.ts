import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { strengthBasket, strengthObservation } from "./theme-strength-data";

const dir = mkdtempSync(join(tmpdir(), "theme-unit2-transport-"));
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "synthetic-legacy");
process.env.DESK_ENV_FILE = "/dev/null";
process.env.DESK_DEMO = "0";
const NativeDate = Date, now = Date.parse("2026-12-03T12:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
let fetches = 0, accountCalls = 0, brokerCalls = 0;
globalThis.fetch = (async () => { fetches++; throw new Error("No network in theme unit 2 fixture"); }) as unknown as typeof fetch;
const tree = () => readdirSync(dir, { recursive: true }).sort().flatMap(name => {
  const file = join(dir, String(name)), s = statSync(file);
  return s.isFile() ? [[String(name), readFileSync(file, "utf8"), s.mtimeMs, s.mode]] : [[String(name), s.mode]];
});
const put = (name: string, data: unknown) => { const file = join(dir, name); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(data)); };
let client: Client | undefined;
try {
  const { config } = await import("../../src/config"); config();
  const { saveThemeStrengthObservation } = await import("../../src/data/theme-strength-observations");
  const symbols = Array.from({ length: 113 }, (_, i) => `T${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + i % 26)}`);
  const basket = strengthBasket("alpha", symbols);
  basket.members.push({ id: "unsupported", label: "Synthetic unresolved member", symbol: null, reason: "No routed identity." });
  basket.sources.push({ etf: "SYNTH", issuer: "synthetic", asOf: "2026-11-30", rawAsOf: "2026-12-01", sourceUrl: "https://issuer.example/holdings.csv", excluded: { cash: 2 }, retrievedAt: "2026-12-01T10:00:00Z", sha256: "synthetic" });
  const first = strengthObservation("2026-12-01", { baskets: [basket, strengthBasket("beta", [symbols[0]!])] });
  const second = strengthObservation("2026-12-02", { baskets: [basket, strengthBasket("beta", [symbols[0]!])], jolt: { [symbols[0]!]: 30 } });
  const firstFile = saveThemeStrengthObservation(first.snapshot, { dataDir: dir, observedAt: first.observedAt }).file;
  const secondFile = saveThemeStrengthObservation(second.snapshot, { dataDir: dir, observedAt: second.observedAt }).file;
  const originalFirst = readFileSync(firstFile, "utf8");
  const retry = saveThemeStrengthObservation(second.snapshot, { dataDir: dir, observedAt: second.observedAt });
  const retryUnchanged = retry.status === "already_observed" && originalFirst === readFileSync(firstFile, "utf8");

  // An unrelated current cache, with no private configuration, exercises the real
  // membership/bar seam. It cannot replace either saved synthetic observation.
  const { themeETFConfig } = await import("../../src/data/theme-strength-membership");
  const mapping = themeETFConfig();
  put("sources/issuer-universes.json", { builtAt: "2026-12-02T23:00:00Z", universes: Object.fromEntries(Object.entries(mapping.themes).map(([key]) => [key, ["AAA", "BBB", "CCC", "DDD"]])),
    universeMeta: Object.fromEntries(Object.entries(mapping.themes).map(([key, b]) => [key, { sources: b.funds.map(etf => ({ etf, issuer: "synthetic", asOf: "2026-12-02", sourceUrl: "https://issuer.example/holdings", excluded: {}, retrievedAt: "2026-12-02T23:00:00Z", sha256: "synthetic" })) }])) });
  const { expectedHistorySessions } = await import("../../src/data/volume");
  const dates = expectedHistorySessions([], "2026-12-02", "2026-01-01");
  for (const symbol of ["AAA", "BBB", "CCC", "DDD", "SPY"]) put(`market-history/${symbol.toLowerCase()}.json`, { series: { TRADES: dates.map((date, i) => ({ date, close: 100 + i,
    complete: true, provenance: { source: "synthetic", currency: "USD", session: "regular", adjustment: "split-adjusted" } })) } });
  const ibkr = await import("../../src/data/ibkr");
  mock.module("../../src/data/ibkr", () => ({ ...ibkr, liveSnapshot: () => { brokerCalls++; throw new Error("No broker"); }, withIBKRClient: () => { brokerCalls++; throw new Error("No broker"); } }));
  const tools = await import("../../src/tools");
  mock.module("../../src/tools", () => ({ ...tools, account: () => { accountCalls++; throw new Error("No account read"); }, whatsNew: () => { accountCalls++; throw new Error("No account read"); } }));

  // Capture the actual HTTP request handler without opening a listening socket.
  let handler: (request: Request) => Promise<Response>;
  const serve = Bun.serve;
  Bun.serve = ((options: any) => { handler = options.fetch; return { url: new URL("http://127.0.0.1:1"), stop() {} }; }) as typeof Bun.serve;
  try { await (await import("../../src/web/server")).startWebServer(); } finally { Bun.serve = serve; }
  const get = async (query: string, method = "GET", host = "127.0.0.1") => {
    const response = await handler!(new Request(`http://${host}/api/theme-strength${query}`, { method }));
    return { status: response.status, payload: await response.json() as any };
  };
  const before = JSON.stringify(tree());
  const summary = await get("?view=observed&limit=1"), current = await get("?limit=100");
  const alphaPage = await get("?view=observed&basket=alpha&limit=1");
  const rows: any[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const result = await get(`?view=observed&date=2026-12-02&basket=alpha&limit=30&offset=${offset}`);
    rows.push(...result.payload.data.rows); offset = result.payload.data.nextOffset;
  }
  const bad = await Promise.all(["?limit=101", "?refresh=true", "?limit=1&limit=2", "?date=2026-12-01", "?view=observed&date=2026-02-30"].map(q => get(q)));
  const post = await get("", "POST"), foreign = await get("", "GET", "foreign.example");
  const sameApi = JSON.stringify(summary.payload.data) === JSON.stringify(tools.themeStrengthTool({ view: "observed", limit: 1 }));
  const noApiWrites = before === JSON.stringify(tree());

  client = new Client({ name: "theme-unit2-fixture", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/theme-strength-mcp-probe.ts"], cwd: join(import.meta.dir, "../.."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "synthetic-legacy"), DESK_ENV_FILE: "/dev/null" }, stderr: "pipe" }));
  const registered = (await client.listTools()).tools.some(t => t.name === "theme_strength");
  const call = async (args: Record<string, unknown>) => {
    const result = await client!.callTool({ name: "theme_strength", arguments: args });
    return { error: result.isError === true, data: JSON.parse((result.content as { text: string }[])[0]!.text) };
  };
  const mcpSummary = await call({ view: "observed", limit: 1 }), mcpCurrent = await call({ limit: 100 });
  const mcpRows: any[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const result = await call({ view: "observed", date: "2026-12-02", basket: "alpha", limit: 31, offset });
    mcpRows.push(...result.data.rows); offset = result.data.nextOffset;
  }
  const invalidArgs = await client.callTool({ name: "theme_strength", arguments: { offset: -1 } });
  const unknown = await client.callTool({ name: "theme_strength", arguments: { view: "observed", basket: "unknown" } });
  const noMcpWrites = before === JSON.stringify(tree());
  await client.close(); client = undefined;
  const corrupt = JSON.parse(readFileSync(secondFile, "utf8")); corrupt.snapshot.baskets[0].rows[0].score = 999;
  writeFileSync(secondFile, JSON.stringify(corrupt));
  const malformed = await get("?view=observed");
  writeFileSync(secondFile, "{ malformed synthetic history");
  const unreadable = await get("?view=observed");
  const currentWithBadHistory = await get("?limit=100");
  console.log(JSON.stringify({ registered, retryUnchanged, sameApi,
    apiStatus: summary.status, cached: summary.payload.meta.dataAccess === "cached", summaryPaged: summary.payload.data.total === 2 && summary.payload.data.returned === 1 && summary.payload.data.nextOffset === 1,
    completeMembers: rows.length === 114 && new Set(rows.map(r => r.id)).size === 114 && rows.at(-1).score === null && Object.keys(rows[0].metrics).length === 5,
    breadthRetained: JSON.stringify(alphaPage.payload.data.basket.breadth) === JSON.stringify(second.snapshot.baskets.find(b => b.key === "alpha")!.breadth),
    sourcesRetained: alphaPage.payload.data.basket.sources[0].asOf === "2026-11-30" && alphaPage.payload.data.basket.sources[0].rawAsOf === "2026-12-01" && alphaPage.payload.data.basket.sources[0].excluded.cash === 2
      && alphaPage.payload.data.basket.scopeNote === basket.scopeNote && summary.payload.data.context.method.parts.length === 5,
    sameMcp: !mcpSummary.error && JSON.stringify(mcpSummary.data) === JSON.stringify(summary.payload.data) && JSON.stringify(mcpRows) === JSON.stringify(rows),
    currentDistinct: current.payload.data.basis === "current_cached_recomputation" && mcpCurrent.data.versusLatestSaved.savedCohortCount === 113 && current.payload.data.versusLatestSaved.currentCohortCount === 4
      && JSON.stringify(mcpCurrent.data) === JSON.stringify(current.payload.data),
    invalidArgs: invalidArgs.isError === true && unknown.isError === true && bad.every(r => r.status === 400), post: post.status, foreign: foreign.status,
    noApiWrites, noMcpWrites, firstIntact: originalFirst === readFileSync(firstFile, "utf8"),
    malformedUnavailable: malformed.payload.data.available === false && malformed.payload.data.history.status === "invalid" && unreadable.payload.data.available === false,
    currentSurvivesBadHistory: currentWithBadHistory.payload.data.available === true && currentWithBadHistory.payload.data.history.status === "invalid", fetches, accountCalls, brokerCalls }));
} finally { await client?.close(); rmSync(dir, { recursive: true, force: true }); }

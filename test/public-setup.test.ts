import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseFlexPositions } from "../src/data/flex";

// Each process has an empty synthetic home and data directory. Never read owner configuration.
const ROOT = join(import.meta.dir, "..");
const temp = () => mkdtempSync(join(tmpdir(), "desk-public-"));
const env = (dir: string) => ({ DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, IBKR_TWS_PORT: "1" });

async function withServer(run: (client: Client) => Promise<void>, prepare?: (dir: string) => void) {
  const dir = temp();
  const client = new Client({ name: "public-setup-test", version: "1.0" });
  try {
    prepare?.(dir);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["run", "--silent", "src/server.ts"], cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env(dir) }, stderr: "pipe" }));
    await run(client);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const data = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  expect(result.isError).toBeFalsy();
  return JSON.parse((result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text);
};

test("an unconfigured checkout returns explicit missing context/data and never invents zero market breadth", async () => {
  await withServer(async (client) => {
    const fresh = data(await client.callTool({ name: "whats_new", arguments: { peek: true } }));
    expect(fresh).toMatchObject({ ownerContext: null, account: "unavailable", lastSession: "unknown", ideasLogged: [], holdingMovers: [], holdingEarningsNext10d: [], marketdataBudget: { budget: 0, reserveFloor: 0 } });
    expect(fresh.setupNotes).toContain("No owner context: add owner.md in the data directory, or work generically and ask the owner for their context.");
    expect(fresh.setupNotes).toContain("No local market data: run scripts/collect-bars.sh to collect desk-owned daily bars; legacy OML_DIR remains an optional fallback.");
    expect(fresh.setupNotes).toContain("No benchmark session: set benchmark in the private desk.config.json, then run scripts/collect-bars.sh; legacy omlDir/data/market-history also works.");
    expect(fresh.setupNotes.some((s: string) => s.startsWith("No account data:"))).toBe(true);
    const market = data(await client.callTool({ name: "market", arguments: {} }));
    expect(market.lastSession).toBe("unknown");
    expect(market.breadth).toMatchObject({ stocks: 0, universeMembers: 0, latest: null, history: [], requestedSessions: 20, returnedSessions: 0 });
    const scan = await client.callTool({ name: "scan", arguments: { preset: "momentum", universe: "all" } });
    expect(scan.isError).toBe(true);
    expect((scan.content as Array<{ text: string }>)[0]!.text).toBe("Error: No local market data: run scripts/collect-bars.sh, or supply legacy omlDir/data/market-history.");
  });
}, 30000);

test("one private file merges nested settings, resolves source paths and respects environment precedence", async () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ dataDir: "ignored-redirection", omlDir: "input", universesFile: "input/themes.json", benchmark: "BENCH", ibkr: { clientId: 7, timeoutMs: 100 }, marketdata: { dailyBudget: 5 }, budgets: { singleStockMaxPctNav: 3, note: "Synthetic preference" } }));
    const proc = Bun.spawn([process.execPath, "-e", 'import { config } from "./src/config"; console.log(JSON.stringify(config()));'], { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env(dir), DESK_IBKR_CLIENT_ID: "9", OML_DIR: join(dir, "environment-input") }, stdout: "pipe", stderr: "pipe" });
    const cfg = JSON.parse(await new Response(proc.stdout).text());
    expect(await proc.exited).toBe(0);
    expect(cfg.dataDir).toBe(dir);
    expect(cfg.omlDir).toBe(join(dir, "environment-input"));
    expect(cfg.universesFile).toBe(join(dir, "input", "themes.json"));
    expect(cfg.benchmark).toBe("BENCH");
    expect(cfg.ibkr).toEqual({ clientId: 9, timeoutMs: 100 });
    expect(cfg.marketdata).toEqual({ mode: "cached", maxQuoteSymbols: 10, dailyBudget: 5, reserveFloor: 0 });
    expect(cfg.budgets).toEqual({ singleStockMaxPctNav: 3, note: "Synthetic preference" });
    const sourceProc = Bun.spawn([process.execPath, "-e", 'import { config } from "./src/config"; console.log(config().omlDir);'], { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env(dir) }, stdout: "pipe", stderr: "pipe" });
    expect((await new Response(sourceProc.stdout).text()).trim()).toBe(join(dir, "input"));
    expect(await sourceProc.exited).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("public instrument settings are generic and private instrument settings stay explicit", async () => {
  const dir = temp();
  const read = async () => {
    const proc = Bun.spawn([process.execPath, "-e", 'import {config} from "./src/config"; const {wealth,drivers,hyperliquid}=config(); console.log(JSON.stringify({wealth,drivers,hyperliquid}));'],
      { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env(dir) }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text(), err = await new Response(proc.stderr).text();
    expect(await proc.exited, err).toBe(0);
    return JSON.parse(out);
  };
  try {
    expect(await read()).toEqual({ wealth: { comparators: { currency: "USD", primary: { symbol: "SPY", currency: "USD" }, nasdaq: { symbol: "QQQ", currency: "USD" }, secondary: { symbol: "SPY", currency: "USD" } } },
      drivers: { nonDollarTwins: [], instrumentFactors: {} }, hyperliquid: { proxies: {} } });
    const settings = { wealth: { comparators: { currency: "EUR", primary: { symbol: "ZZZA", currency: "EUR" }, nasdaq: { symbol: "ZZZB", currency: "EUR" }, secondary: { symbol: "SPY", currency: "USD" } } },
      drivers: { nonDollarTwins: ["ZZZA", "ZZZB", "ZZZC", "ZZZD"], instrumentFactors: {
        ZZZA: { market: 1, tilt: 0, bitcoin: 0 }, ZZZB: { market: 1, tilt: 1, bitcoin: 0 },
        ZZZC: { market: 0, tilt: 0, bitcoin: 1 }, ZZZD: { market: 0, tilt: 0, bitcoin: 1 },
      } }, hyperliquid: { proxies: { ZZZA: "SP500", ZZZB: "XYZ100" } } };
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify(settings));
    expect(await read()).toEqual(settings);
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ drivers: { deal: { from: "2027-01-04", baseline: "2026-12-31", through: "2027-03-31" } } }));
    expect((await read()).drivers).toEqual({ nonDollarTwins: [], instrumentFactors: {}, deal: { from: "2027-01-04", baseline: "2026-12-31", through: "2027-03-31" } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("private comparator symbols, factor keys, non-dollar twins and proxy keys normalize to uppercase", async () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({
      wealth: { comparators: { currency: "EUR", primary: { symbol: "zzza", currency: "EUR" }, nasdaq: { symbol: "ZzZb", currency: "EUR" }, secondary: { symbol: "spy", currency: "USD" } } },
      drivers: { nonDollarTwins: ["zzza", "ZzZb"], instrumentFactors: { zzza: { market: 1, tilt: 0, bitcoin: 0 }, ZzZb: { market: 1, tilt: 1, bitcoin: 0 } } },
      hyperliquid: { proxies: { zzza: "SP500", ZzZb: "XYZ100" } },
    }));
    const proc = Bun.spawn([process.execPath, "-e", 'import {config} from "./src/config"; const {wealth,drivers,hyperliquid}=config(); console.log(JSON.stringify({wealth,drivers,hyperliquid}));'],
      { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env(dir) }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text(), err = await new Response(proc.stderr).text();
    expect(await proc.exited, err).toBe(0);
    expect(JSON.parse(out)).toEqual({
      wealth: { comparators: { currency: "EUR", primary: { symbol: "ZZZA", currency: "EUR" }, nasdaq: { symbol: "ZZZB", currency: "EUR" }, secondary: { symbol: "SPY", currency: "USD" } } },
      drivers: { nonDollarTwins: ["ZZZA", "ZZZB"], instrumentFactors: { ZZZA: { market: 1, tilt: 0, bitcoin: 0 }, ZZZB: { market: 1, tilt: 1, bitcoin: 0 } } },
      hyperliquid: { proxies: { ZZZA: "SP500", ZZZB: "XYZ100" } },
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("statement base currency is data rather than an owner's currency default", () => {
  const statement = parseFlexPositions('<FlexStatement currency="USD" toDate="20260101"><AccountInformation currency="CAD" /></FlexStatement>');
  expect(statement.baseCurrency).toBe("CAD");
  expect(parseFlexPositions('<FlexStatement currency="USD" toDate="20260101" />').baseCurrency).toBe("USD");
  expect(parseFlexPositions('<FlexStatement toDate="20260101" />').baseCurrency).toBeUndefined();
});


test("account fallback uses the statement currency and reports unknown when it is absent", async () => {
  const statement = (dir: string, info: string) => {
    mkdirSync(join(dir, "sources", "data"), { recursive: true });
    writeFileSync(join(dir, "sources", "data", "latest.xml"), `<FlexStatement toDate="20260101">${info}<CashReportCurrency currency="BASE_SUMMARY" endingCash="100" /></FlexStatement>`);
  };
  await withServer(async (client) => {
    const account = data(await client.callTool({ name: "account", arguments: {} }));
    expect(account.source).toBe("flex_eod");
    expect(account.baseCurrency).toBe("CAD");
  }, (dir) => statement(dir, '<AccountInformation currency="CAD" />'));
  await withServer(async (client) => {
    const account = data(await client.callTool({ name: "account", arguments: {} }));
    expect(account.source).toBe("flex_eod");
    expect(account.baseCurrency).toBe("unknown");
  }, (dir) => statement(dir, ""));
}, 30000);

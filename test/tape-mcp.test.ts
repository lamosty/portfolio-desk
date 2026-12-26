import { useScoringConfig } from "./fixtures/scoring-settings";
import { writeCheckPair } from "./fixtures/check-pair";
import { writeScoringConfig } from "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expectedHistorySessions } from "../src/data/volume";

test("MCP round-trips tape through amendments and readers, and detailed sectors keeps its old fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-tape-mcp-"));
  const client = new Client({ name: "Synthetic tape fixture", version: "1" });
  try {
    writeScoringConfig(dir);
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SPY", universesFile: "universes.json", ibkr: { timeoutMs: 25 } }));
    writeFileSync(join(dir, "universes.json"), JSON.stringify({ universes: { synthetic: ["SYNA", "SYNB"] }, universeMeta: { synthetic: { label: "Synthetic group" } } }));
    const pair = writeCheckPair(dir, ["SYNA"]);
    const history = join(dir, "sources/data/market-history"); mkdirSync(history, { recursive: true });
    const dates = expectedHistorySessions([], "2026-08-31", "2026-06-01").slice(-61);
    for (const [symbol, gain] of [["SPY", 6], ["QQQ", 12], ["SYNA", 30], ["SYNB", 18]] as const)
      writeFileSync(join(history, symbol.toLowerCase() + ".json"), JSON.stringify({ series: { TRADES: dates.map((date, i) => ({ date, close: 100 + gain * i / 60,
        provenance: { source: "synthetic", currency: "USD", adjustment: "none", session: "regular" } })) } }));
    const setup = `const NativeDate=Date;const now=NativeDate.parse("2026-09-01T13:00:00Z");globalThis.Date=new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now]),get:(t,k)=>k==="now"?()=>now:Reflect.get(t,k)});globalThis.fetch=async()=>{throw new Error("Synthetic network forbidden")};await import("./src/server.ts");`;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", setup], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!,
        DESK_RELEASE_ROOT: process.env.DESK_RELEASE_ROOT!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stderr: "pipe" }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    };
    const base = { ...pair, symbol: "SYNA", action: "buy", horizonDays: 30, source: "interactive", model: "Synthetic tape writer", thesis: "Synthetic group thesis.", price: 130 };
    const tape = { flow: "with", story: "Synthetic group leadership." };
    const first = await call("log_idea", { ...base, tape });
    expect(first.tape).toEqual(tape); expect(first.warning).toBeUndefined();
    const amended = await call("log_idea", { ...base, amends: first.logged });
    expect(amended.tape).toEqual(tape);
    const mixed = { flow: "mixed", story: "Synthetic leadership narrowed." };
    const changed = await call("log_idea", { ...base, amends: amended.logged, tape: mixed });
    const inherited = await call("log_idea", { ...base, amends: changed.logged });
    expect(inherited.tape).toEqual(mixed);
    const plain = await call("log_idea", base);
    expect(plain.tape).toBeUndefined(); expect(plain.warning).toBeUndefined();
    for (const bad of [{ flow: "up", story: "Invalid." }, { flow: "with", story: "x".repeat(201) }, { flow: "with" }, null]) {
      const r = await client.callTool({ name: "log_idea", arguments: { ...base, tape: bad } });
      expect(r.isError).toBe(true);
    }
    const boundary = await call("log_idea", { ...base, tape: { flow: "against", story: "x".repeat(200) } });
    expect(boundary.tape.story).toHaveLength(200);
    const rows = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map(s => JSON.parse(s));
    expect(rows).toHaveLength(6);
    expect(rows.slice(0, 4).map(i => i.tape)).toEqual([tape, tape, mixed, mixed]);
    expect(rows[4].tape).toBeUndefined();
    const board = await call("scoreboard", {});
    expect(board.recent.find((r: any) => r.id === inherited.logged).tape).toEqual(mixed);
    expect(board.summary.byTape.all.with).toMatchObject({ ideas: 2, linkedCalls: 1 });
    expect(board.summary.byTape.all.mixed).toMatchObject({ ideas: 2, linkedCalls: 2 });
    expect(board.summary.byTape.all.none.ideas).toBe(1);
    const wn = await call("whats_new", { peek: true, since: "2026-08-31T00:00:00Z" });
    expect(wn.ideasLogged.find((r: any) => r.id === inherited.logged).tape).toEqual(mixed);
    expect(wn.openIdeas.ideas.find((r: any) => r.id === inherited.logged).tape).toEqual(mixed);
    const sector = await call("sectors", { detail: true, theme: "Synthetic group", symbols: ["syna", "SYNA", "MISSING"] });
    expect(sector.themes[0]).toMatchObject({ theme: "Synthetic group", median20d: expect.any(Number), median60d: 24,
      changes4w: { benchmarkReturnPct: expect.any(Number) }, relativeReturns: { d60: { returnPct: 24, vsSpyPp: 18, vsQqqPp: 12 } } });
    expect(sector.relativePerformance.benchmarks).toMatchObject({ SPY: { d60: { returnPct: 6 } }, QQQ: { d60: { returnPct: 12 } } });
    expect(sector.relativePerformance.stocks).toHaveLength(2);
    expect(sector.relativePerformance.stocks[0]).toMatchObject({ symbol: "SYNA", d60: { returnPct: 30, vsSpyPp: 24, vsQqqPp: 18 } });
    expect(sector.relativePerformance.stocks[1].d60.returnPct).toBeNull();
    const compact = await call("sectors", { theme: "Synthetic group", symbols: ["SYNA"] });
    const compactRow = Object.fromEntries(compact.columns.map((key: string, i: number) => [key, compact.themes[0][i]]));
    expect(compactRow).toMatchObject({ theme: "Synthetic group", median60d: 24, relativeReturns60d: [24, 18, 12, 2, 2] });
    expect(compact.presentation).toMatchObject({ returnedThemes: 1, omitted: 0, limit: 15 });
    const tools = (await client.listTools()).tools;
    expect(tools.filter(t => t.name === "sectors")).toHaveLength(1);
    expect(tools.find(t => t.name === "log_idea")!.inputSchema.properties?.tape).toBeDefined();
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

useScoringConfig();

import { useScoringConfig } from "./fixtures/scoring-settings";
import { writeCheckPair } from "./fixtures/check-pair";
import { writeScoringConfig } from "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Through the real MCP server: its input schemas decide what reaches the idea log, so tests that
// call the tool functions directly can't see a field the schema drops.
test("log_idea keeps option legs' price source and quote time, refuses a hidden condition, and needs a price when bars lag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-mcp-"));
  writeScoringConfig(join(dir, "desk"));
  // OML's bar store: the market's last session is 09-25, but OLD's bars stop on 09-24.
  const history = join(dir, "oml", "data", "market-history");
  mkdirSync(history, { recursive: true });
  const series = (dates: string[]) => JSON.stringify({ series: { TRADES: dates.map((date) => ({ date, open: 50, high: 50, low: 50, close: 50, volume: 1 })) } });
  writeFileSync(join(history, "bench.json"), series(["2026-09-23", "2026-09-24", "2026-09-25"]));
  writeFileSync(join(history, "old.json"), series(["2026-09-23", "2026-09-24"]));
  mkdirSync(join(dir, "desk"), { recursive: true });
  writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "BENCH" }));
  const pair = writeCheckPair(join(dir, "desk"), ["ABC", "OLD"]);
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", "--silent", "src/server.ts"],
    cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, IBKR_TWS_PORT: "1", DESK_DATA_DIR: join(dir, "desk"), OML_DIR: join(dir, "oml") },
    stderr: "pipe",
  });
  const client = new Client({ name: "desk-test", version: "1.0" });
  await client.connect(transport);
  try {
    const legs = [
      { action: "buy", right: "call", strike: 120, price: 0.27, priceSource: "model" },
      { action: "sell", right: "call", strike: 130, price: 0.1, priceSource: "quote", quotedAt: "2026-09-25T19:59:00.000Z" },
    ];
    const logged = await client.callTool({ name: "log_idea", arguments: { symbol: "ABC", action: "call_debit_spread", thesis: "schema pass-through test", direction: "long", expiry: "2026-10-16", legs } });
    expect(logged.isError).toBeFalsy();
    expect(JSON.parse(readFileSync(join(dir, "desk", "ideas.jsonl"), "utf8").trim()).legs).toEqual(legs);

    const hidden = await client.callTool({ name: "log_idea", arguments: { symbol: "ABC", action: "buy only below 90", thesis: "conditional wording test" } });
    expect(hidden.isError).toBe(true);
    const plain = await client.callTool({ name: "log_idea", arguments: { ...pair, symbol: "ABC", action: "buy", entryMax: 90, thesis: "conditional field test" } });
    expect(plain.isError).toBeFalsy();

    // A symbol whose bars lag the market needs a current price, or its old close would be the entry.
    const stale = await client.callTool({ name: "log_idea", arguments: { ...pair, symbol: "OLD", action: "buy", thesis: "stale bars test" } });
    expect(stale.isError).toBe(true);
    const priced = await client.callTool({ name: "log_idea", arguments: { ...pair, symbol: "OLD", action: "buy", price: 52, thesis: "stale bars test" } });
    expect(priced.isError).toBeFalsy();
    const last = JSON.parse(readFileSync(join(dir, "desk", "ideas.jsonl"), "utf8").trim().split("\n").at(-1)!);
    expect(last).toMatchObject({ symbol: "OLD", entryDate: "2026-09-25", entryPrice: 52 });

    const terms = { symbol: "SYN", action: "buy", thesis: "Synthetic checked call evidence", price: 50 };
    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "log_idea", arguments: { ...terms, ...args } });
      expect(result.isError).toBeFalsy();
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    const unchecked = await client.callTool({ name: "log_idea", arguments: terms });
    expect(unchecked.isError).toBe(true);
    expect(JSON.stringify(unchecked.content)).toContain("Refused: a desk buy or add needs its check pair");
    const fields = { check: "2026-09-25-07-00--synthetic-check.md", review: "2026-09-25-08-00--synthetic-review.md", verdict: "agree" };
    for (const [file, at, symbols] of [[fields.check, "2026-09-25T07:00:00Z", ["SYN"]], [fields.review, "2026-09-25T08:00:00Z", []]] as const)
      writeFileSync(join(dir, "desk", "notes", file), `---\ntitle: Synthetic evidence\ncreatedAt: ${at}\nsymbols: ${JSON.stringify(symbols)}\n---\nSynthetic review.\n`);
    const checked = await call(fields);
    expect(checked.check).toEqual({ state: "checked", problems: [] });
    expect(checked.warning).toBeUndefined();
    const amended = await call({ amends: checked.logged });
    expect(amended.check.state).toBe("checked");
    const disagrees = await call({ amends: amended.logged, ...fields, verdict: "disagree" });
    expect(disagrees.check).toEqual({ state: "disagrees", problems: [] });
    expect(disagrees.warning).toBeUndefined();
    const rows = readFileSync(join(dir, "desk", "ideas.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows.filter(row => row.symbol === "SYN")).toHaveLength(3);
    expect(rows.find(row => row.id === checked.logged)).toMatchObject(fields);
    expect(rows.find(row => row.id === checked.logged).ownerAgreement).toBeUndefined();
    expect(rows.find(row => row.id === checked.logged).orderIntent).toBeUndefined();
    expect(rows.find(row => row.id === disagrees.logged)).toMatchObject({ ...fields, verdict: "disagree" });
    expect((await call({ action: "buy put", deskView: "wait" })).check.state).toBe("not_required");
    expect((await call({ action: "hold", origin: "owner" })).check.state).toBe("not_required");
    expect((await call({ action: "sell put", origin: "x:@synthetic", deskView: "act" })).check.state).toBe("not_checked");
    for (const bad of [{ check: "../escape.md" }, { review: "x".repeat(201) + ".md" }, { verdict: "approve" }]) {
      const invalid = await client.callTool({ name: "log_idea", arguments: { ...terms, ...bad } });
      expect(invalid.isError).toBe(true);
    }
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

useScoringConfig();

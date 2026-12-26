import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sourceCalls, scoreSources, saveSourceScores, readSourceScores, sourceDirectionLine } from "../src/source-direction";
import type { Idea } from "../src/store";
import type { Bar } from "../src/data/bars";
import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget } from "./fixtures/x-budget";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const asOf = "2026-07-01T22:00:00.000Z";
const days: string[] = [];
for (let time = Date.parse("2026-01-05"); days.length < 85; time += 864e5) {
  if (![0, 6].includes(new Date(time).getUTCDay())) days.push(new Date(time).toISOString().slice(0, 10));
}
const bars = (prices: (i: number) => number = () => 100): Bar[] => days.map((date, i) => ({ date, close: prices(i), complete: true }));
const call = (overrides: Record<string, unknown> = {}) => ({ account: "fixture_a", ticker: "FICX", direction: "long", postTimeUtc: `${days[0]}T12:00:00Z`, eligible: true, ...overrides });
const idea = (overrides: Partial<Idea> = {}): Idea => ({ id: "synthetic", createdAt: `${days[0]}T12:00:00Z`, source: "background", origin: "x:@fixture_a", symbol: "FICX", action: "buy", direction: "long", horizonDays: 63, thesis: "Fictional source call.", ...overrides });
const score = (rows = [call()], history: Bar[] = bars(i => 100 + i)) => scoreSources(sourceCalls(rows, []), s => s === "SPY" ? bars() : history, asOf);
const horizon = (s: ReturnType<typeof score>, direction = "bullish", h = 21) => s.sources[0]!.rows.find(r => r.direction === direction)!.horizons[h]!;

test("keeps first source/asset/direction across inputs, normalizes handles, retains opposite direction", () => {
  const calls = sourceCalls([call({ account: "@Fixture_A" }), call({ postTimeUtc: `${days[5]}T12:00:00Z` }), call({ direction: "short" })],
    [idea({ createdAt: `${days[2]}T12:00:00Z` }), idea({ amends: "earlier" })]);
  const s = scoreSources(calls, () => bars(), asOf);
  expect(s.cases).toHaveLength(2);
  expect(s.sources[0]!.source).toBe("fixture_a");
  expect(s.cases.every(c => c.date === days[0])).toBe(true);
});

test("exact 5, 21, 63 session outcomes, not legacy 20 or calendar days", () => {
  const s = score();
  for (const n of [5, 21, 63]) {
    expect(s.cases[0]!.windows[n]).toMatchObject({ status: "graded", through: days[n], rawPct: n, signedPct: n });
  }
});

test("bearish calls count falls avoided and rebounds missed separately", () => {
  const s = scoreSources(sourceCalls([call({ direction: "short" }), call({ direction: "short", ticker: "FICY" })], []),
    s => s === "FICX" ? bars(i => i ? 80 : 100) : s === "FICY" ? bars(i => i ? 130 : 100) : bars(), asOf);
  const h = horizon(s, "bearish");
  expect(h).toMatchObject({ graded: 2, shareRightPct: 50, averagePct: -5, medianPct: -5, record: "thin record",
    fallAvoidedWhenRight: { count: 1, averagePct: 20, medianPct: 20 }, reboundMissedWhenWrong: { count: 1, averagePct: 30, medianPct: 30 } });
});

test("bullish calls count gains caught, falls suffered and non-winning ties", () => {
  const s = scoreSources(sourceCalls([call(), call({ ticker: "FICY" }), call({ ticker: "FICZ" })], []),
    s => s === "FICX" ? bars(i => i ? 110 : 100) : s === "FICY" ? bars(i => i ? 70 : 100) : bars(), asOf);
  expect(horizon(s)).toMatchObject({ shareRightPct: 33.3333, gainCaughtWhenRight: { medianPct: 10 }, fallSufferedWhenWrong: { medianPct: 30 } });
});

test("preserves verified public entry instead of replacing it with a daily close", () => {
  const s = score([call({ priceBase: { date: days[0], entry: { price: 50, time: `${days[0]}T13:30:00Z`, basis: "regular-session daily open", source: "synthetic local bar" } } })], bars());
  expect(s.cases[0]!.entry).toMatchObject({ price: 50, basis: "regular-session daily open" });
  expect(horizon(s).averagePct).toBe(100);
});

test("same first publication in both inputs prefers verified frozen entry", () => {
  const frozen = call({ priceBase: { date: days[0], entry: { price: 50, time: `${days[0]}T13:30:00Z`, basis: "verified minute open", source: "synthetic" } } });
  const s = scoreSources(sourceCalls([frozen], [idea()]), () => bars(), asOf);
  expect(s.cases).toHaveLength(1);
  expect(s.cases[0]!.entry?.price).toBe(50);
});

test("conditional first calls remain excluded even if a later unconditional repeat wins", () => {
  const s = score([call({ conditional: true }), call({ postTimeUtc: `${days[2]}T12:00:00Z` })]);
  expect(s.cases).toHaveLength(1);
  expect(s.cases[0]!.windows[5]!.status).toBe("conditional, not graded");
  expect(s.sources[0]!.rows[0]!.conditionalNotGraded).toBe(1);
  expect(horizon(s).graded).toBe(0);
});

test("ineligible and retrospective records never become first calls", () => {
  const s = score([call({ eligible: false }), call({ postTimeUtc: `${days[2]}T12:00:00Z` })]);
  expect(s.cases[0]!.date).toBe(days[2]!);
});

test("journal mirrors cannot bypass frozen eligibility, conditions or verified entry", () => {
  const id = ((BigInt(Date.parse(`${days[0]}T12:00:00Z`)) - 1288834974657n) << 22n).toString();
  const mirror = idea({ post: `https://x.com/fixture_a/status/${id}` });
  expect(sourceCalls([call({ postId: id, eligible: false })], [mirror])).toHaveLength(0);
  const conditional = sourceCalls([call({ postId: id, conditional: true })], [mirror]);
  expect(conditional).toHaveLength(1);
  expect(conditional[0]!.conditional).toBe(true);
});

test("open windows stay open; gaps and incomplete candles never compress the session clock", () => {
  const s = score([call()], bars().filter((_, i) => i !== 3).map((b, i) => i === 6 ? { ...b, complete: false } : b));
  expect(s.cases[0]!.windows[5]!.status).toBe("unavailable");
  const open = scoreSources(sourceCalls([call()], []), () => bars().slice(0, 15), `${days[14]}T22:00:00Z`);
  expect(open.cases[0]!.windows[21]!.status).toBe("open");
  expect(open.cases[0]!.windows[63]!.status).toBe("open");
});

test("missing base, pre-coverage calls and missing SPY calendar stay unavailable", () => {
  expect(score([call()], bars().slice(1)).cases[0]!.windows[5]!.status).toBe("unavailable");
  expect(score([call({ postTimeUtc: "2025-01-01T12:00:00Z" })]).cases[0]!.windows[5]!.status).toBe("unavailable");
  const s = scoreSources(sourceCalls([call()], []), s => s === "SPY" ? [] : bars(), asOf);
  expect(s.cases[0]!.windows[5]!.status).toBe("unavailable");
});

test("crypto resolves to actual USD series, counts weekends and refuses missing daily candles", () => {
  const cryptoDays = Array.from({ length: 70 }, (_, i) => new Date(Date.parse(days[0]!) + i * 864e5).toISOString().slice(0, 10));
  const seen: string[] = [];
  const daily = cryptoDays.map((date, i) => ({ date, close: 100 + i }));
  const s = scoreSources(sourceCalls([call({ ticker: "BTC" })], []), symbol => { seen.push(symbol); return daily; }, asOf);
  expect(seen).toEqual(["BTCUSD"]);
  expect(s.cases[0]!.windows[5]).toMatchObject({ through: cryptoDays[5], rawPct: 5 });
  const gap = scoreSources(sourceCalls([call({ ticker: "ETH" })], []), () => daily.filter((_, i) => i !== 2), asOf);
  expect(gap.cases[0]!.windows[5]!.status).toBe("unavailable");
});

test("future calls and candles cannot leak into an as-of historical score", () => {
  const s = scoreSources(sourceCalls([call(), call({ ticker: "FICY", postTimeUtc: `${days[30]}T12:00:00Z` })], []), () => bars(), `${days[20]}T22:00:00Z`);
  expect(s.cases).toHaveLength(1);
  expect(s.cases[0]!.windows[21]!.status).toBe("open");
});

test("desk exit direction and publication date survive skipped desk calls", () => {
  const published = Date.parse(`${days[0]}T12:00:00Z`), id = ((BigInt(published) - 1288834974657n) << 22n).toString();
  const rows = sourceCalls([], [idea({ action: "sell", deskView: "skip", createdAt: `${days[5]}T12:00:00Z`, post: `Fictional source https://x.com/fixture_a/status/${id}` })]);
  expect(rows[0]).toMatchObject({ direction: "bearish", date: days[0], dateBasis: "publication time from post ID" });
});

test("record threshold applies per direction and horizon, never pooled", () => {
  const rows = Array.from({ length: 10 }, (_, i) => call({ ticker: `FIC${i}` }));
  const s = score(rows);
  expect(horizon(s).record).toBe("descriptive record; no skill claim");
  expect(horizon(s, "bearish").record).toBe("thin record");
});

test("atomic owner-only score file, absent and corrupt cache, dated stale projection", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-source-direction-store-")), scores = score();
  expect(readSourceScores(root)).toBeNull();
  expect(sourceDirectionLine("fixture_a", null)).toContain("missing");
  saveSourceScores(root, scores);
  expect(statSync(join(root, "source-direction.json")).mode & 0o777).toBe(0o600);
  expect(readSourceScores(root)?.cases).toEqual(scores.cases);
  const line = sourceDirectionLine("@Fixture_A", scores, Date.parse(asOf) + 15 * 864e5);
  expect(line).toContain("older than 14 days; stale");
  expect(line).toContain("thin record");
  expect(line).toContain("fall avoided/rebound missed");
  expect(sourceDirectionLine("fixture_b", scores, Date.parse(asOf))).toContain("no dated calls");
  writeFileSync(join(root, "source-direction.json"), "not JSON");
  expect(readSourceScores(root)).toBeNull();
  writeFileSync(join(root, "source-direction.json"), JSON.stringify({ version: 1, asOf, sources: [{ source: "fixture_a", rows: [] }] }));
  expect(readSourceScores(root)).toBeNull();
});

test("CLI merges only local journal and frozen calls, writes real score schema without fetching", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-source-direction-cli-")), history = join(root, "market-history"); mkdirSync(history);
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ omlDir: root, marketdata: { dailyBudget: 0 } }));
  for (const symbol of ["SPY", "FICX"]) writeFileSync(join(history, `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: bars(i => 100 + i) } }));
  const input = join(root, "synthetic-calls.jsonl"); writeFileSync(input, JSON.stringify(call()) + "\n");
  writeFileSync(join(root, "ideas.jsonl"), JSON.stringify(idea({ symbol: "FICY", action: "sell" })) + "\n");
  const p = Bun.spawnSync([process.execPath, "scripts/source-direction.ts", input], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: root }, stdout: "pipe", stderr: "pipe" });
  expect(p.exitCode).toBe(0);
  expect(JSON.parse(p.stdout.toString())).toMatchObject({ sources: 1, firstCalls: 2, paidRequestsMade: 0 });
  expect(JSON.parse(readFileSync(join(root, "source-direction.json"), "utf8")).sources[0].rows[0].horizons[21].graded).toBe(1);
});

test("stored-only feed shows dated direction record in compact and full posts without acknowledging", async () => {
  const root = mkdtempXBudget(join(tmpdir(), "desk-source-direction-feed-")), settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 2, cadenceMinutes: 5 };
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ xFeed: settings, marketdata: { dailyBudget: 0 } }));
  const fake = (async (input: any) => {
    const url = new URL(input);
    return url.pathname.includes("/by/username/") ? Response.json({ data: { id: "9007199254740993", username: "fixture_a" } })
      : Response.json({ data: [{ id: "9007199254740994", text: "Synthetic source call.", created_at: new Date(Date.parse(url.searchParams.get("end_time")!) - 1000).toISOString() }], meta: { result_count: 1 } });
  }) as typeof fetch;
  expect((await collectX({ dataDir: root, settings, getToken: () => "synthetic-test-token", fetch: fake })).status).toBe("complete");
  saveSourceScores(root, score());
  const client = new Client({ name: "synthetic-source-direction", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/x-feed-probe.ts", "mcp", root], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: "0", PATH: process.env.PATH!, HOME: root }, stderr: "pipe" }));
  try {
    for (const format of ["compact", "full"]) {
      const read = await client.callTool({ name: "read_x_feed", arguments: { format } });
      const data = JSON.parse((read.content as any)[0].text);
      expect(data.posts).toHaveLength(1);
      expect(data.posts[0].directionRecord).toContain("Direction record 2026-07-01");
      expect(data.posts[0].directionRecord).toContain("bearish");
      expect(data.acknowledgement).toBe("none");
    }
    writeFileSync(join(root, "source-direction.json"), "not JSON");
    const read = await client.callTool({ name: "read_x_feed", arguments: {} });
    expect(JSON.parse((read.content as any)[0].text).posts[0].directionRecord).toContain("missing or unreadable");
  } finally { await client.close(); }
});

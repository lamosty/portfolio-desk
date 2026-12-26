import { useScoringConfig } from "./fixtures/scoring-settings";
import { writeScoringConfig } from "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { grade, summarize } from "../src/grade";
import type { Idea } from "../src/store";
const idea: Idea = { id: "option", symbol: "TESTCO", source: "interactive", action: "long_call", direction: "long", createdAt: "2026-09-01T18:00:00Z", horizonDays: 10, thesis: "Synthetic option price quality", entryDate: "2026-09-01", entryPrice: 100, expiry: "2026-09-10", legs: [{ action: "buy", right: "call", strike: 100, price: 2, priceSource: "quote" }] };
const rows = Array.from({ length: 12 }, (_, n) => ({ date: new Date(Date.UTC(2026, 8, n + 1)).toISOString().slice(0, 10), close: 110 }));

test("crossed or invalid option price bases stay visible and out of expiry averages", () => {
  for (const q of ["crossed", "invalid"] as const) {
    const g = grade({ ...idea, priceQuality: q }, () => rows);
    expect(g.priceQuality).toBe(q);
    expect(g.ungraded).toBe(`option price basis ${q}; excluded from return averages`);
    expect(g.option?.returnOnRiskPct).toBeUndefined();
    expect(summarize([g]).all).toEqual({ ideas: 1, ungraded: 1 });
  }
  const good = grade({ ...idea, priceQuality: "valid" }, () => rows);
  expect(good.option?.returnOnRiskPct).toBe(400);
  const summary = summarize([good, grade({ ...idea, priceQuality: "crossed" }, () => rows)]);
  expect(summary.all.options).toEqual({ settled: 1, open: 0, avgReturnOnRiskPct: 400, winRatePct: 100 });
});

test("one invalid option leg makes the basis ungraded while preserving every leg flag", () => {
  const g = grade({ ...idea, legs: [{ ...idea.legs![0]!, priceQuality: "valid" }, { action: "sell", right: "call", strike: 120, price: 1, priceQuality: "invalid" }] }, () => rows);
  expect(g.legPriceQuality).toEqual(["valid", "invalid"]);
  expect(g.ungraded).toBe("option price basis invalid; excluded from return averages");
  expect(summarize([g]).all.options).toBeUndefined();
});

test("stale top-level or leg quotes cannot earn an expiry return", () => {
  const staleIdeas: Idea[] = [
    { ...idea, priceQuality: "stale" },
    { ...idea, legs: [{ ...idea.legs![0]!, priceQuality: "stale" }] },
    { ...idea, priceQuality: "valid", legs: [{ ...idea.legs![0]!, priceQuality: "stale" }] },
  ];
  for (const stale of staleIdeas) {
    const g = grade(stale, () => rows);
    expect(g.ungraded).toBe("option price basis stale; excluded from return averages");
    expect(g.option?.returnOnRiskPct).toBeUndefined();
    expect(summarize([g]).all).toEqual({ ideas: 1, ungraded: 1 });
  }
  // The same payoff from a usable basis is 10 intrinsic less 2 premium, divided by 2.
  expect(grade({ ...idea, priceQuality: "mid-only" }, () => rows).option?.returnOnRiskPct).toBe(400);
});

test("MCP log_idea preserves top-level and leg option price-quality flags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-quality-"));
  writeScoringConfig(dir);
  const client = new Client({ name: "quality-fixture", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", "src/server.ts"], cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: dir }, stderr: "pipe" });
  try {
    await client.connect(transport);
    const args = { symbol: "TESTCO", action: "long_call", source: "interactive", model: "synthetic / fixture", thesis: "Synthetic untradeable option basis", expiry: "2026-09-10", priceQuality: "crossed", legs: [{ action: "buy", right: "call", strike: 100, price: 2, priceSource: "quote", quotedAt: "2026-09-01T18:00:00Z", priceQuality: "invalid" }] };
    const result = await client.callTool({ name: "log_idea", arguments: args });
    expect(result.isError).toBeUndefined();
    const response = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(response.grading).toBe("ungraded option price basis; crossed, invalid or stale prices cannot earn a return. Refresh the prices and log an explicit amendment with amends.");
    const saved = JSON.parse(readFileSync(join(dir, "ideas.jsonl"), "utf8").trim());
    expect(saved.priceQuality).toBe("crossed");
    expect(saved.legs).toEqual(args.legs);
    expect(grade(saved, () => rows).ungraded).toBe("option price basis crossed; excluded from return averages");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

useScoringConfig();

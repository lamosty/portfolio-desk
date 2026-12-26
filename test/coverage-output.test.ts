import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
async function desk(fixture: string, args: string[], use: (call: (name: string, args: Record<string, unknown>) => Promise<any>) => Promise<void>) {
  const client = new Client({ name: "compact-coverage", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: "bun", args: [`test/fixtures/${fixture}.ts`, ...args], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
    await use(async (name, args) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBeFalsy();
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    });
  } finally { await client.close(); }
}
test("public account summarizes missing history in one line; market keeps counted ranges and detail retains full dates", async () => {
  await desk("price-evidence-probe", [], async call => {
    const compact = (await call("account", {})).holdings[0];
    expect(compact).not.toHaveProperty("dailyHistory");
    expect(compact).toHaveProperty("barsAsOf");
    expect(compact.coverage).toBe("2 missing benchmark sessions; 1 partial daily observation excluded.");
    const full = (await call("account", { detail: true })).holdings[0].dailyHistory;
    expect(full.missingSessions).toEqual(["2026-10-01", "2026-10-02"]);
    expect(full.incompleteDates).toEqual(["2026-10-02"]);
    expect(full.coverage).toBe(compact.coverage);
    const market = (await call("market", {})).rows.find((r: any) => r.symbol === "SPY").dailyHistory;
    expect(market.missingSessions).toEqual({ count: 3, first: "2026-09-30", last: "2026-10-02" });
    expect(market.coverage).toBe("No complete daily history; 3 missing benchmark sessions; 0 partial daily observations excluded.");
    expect((await call("market", { detail: true })).rows.find((r: any) => r.symbol === "SPY").dailyHistory.missingSessions).toEqual(["2026-09-30", "2026-10-01", "2026-10-02"]);
  });
});
test("public whats_new detail keeps its partial-evidence warning, full dates and fetch evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-compact-grade-"));
  try {
    await desk("grading-evidence-probe", [dir, "partial-v2"], async call => {
      const evidence = (await call("whats_new", { peek: true, detail: true })).openIdeas.ideas[0];
      expect(evidence.gradingEvidence).toEqual({ excludedStockDates: ["2026-09-30"], excludedBenchmarkDates: [], warning: "Partial daily observations are retained as evidence but excluded from grading and entry/exit signals." });
      expect(evidence.priceEvidence.fetchedAt).toBe("2026-10-01T22:00:00Z");
      expect(evidence.priceEvidence.verifiedRegularClose).toBe(true);
      const full = (await call("whats_new", { peek: true, detail: true })).openIdeas.ideas[0];
      expect(full.gradingEvidence.excludedStockDates).toEqual(["2026-09-30"]);
      expect(full.gradingEvidence.excludedBenchmarkDates).toEqual([]);
      expect(full.gradingEvidence.warning).toBe(evidence.gradingEvidence.warning);
      expect(full.priceEvidence.fetchedAt).toBe("2026-10-01T22:00:00Z");
      expect(full.result).toEqual(evidence.result);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

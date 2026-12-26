import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = resolve(import.meta.dir, "..");
const result = (r: any) => { expect(r.isError).toBeFalsy(); return JSON.parse(r.content[0].text); };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-marketdata-job-")), live = join(root, "live"), oml = join(root, "legacy"), calls = join(root, "calls");
  mkdirSync(live); mkdirSync(join(oml, "data"), { recursive: true });
  writeFileSync(join(live, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 9000, reserveFloor: 1500 }, ibkr: { timeoutMs: 20 }, xFeed: { enabled: false } }));
  const env = { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: live, OML_DIR: oml, DESK_ENV_FILE: join(root, "absent.env"), IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1", MARKETDATA_API_TOKEN: "synthetic-only", MONITOR_CALLS_FILE: calls };
  const prepare = (name: string, label: string) => {
    const draft = join(live, "job-drafts", name);
    const child = Bun.spawnSync([process.execPath, "ops/job-run.ts", "prepare", draft, `fixture-${name}`, label], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, ...env } });
    expect(child.exitCode).toBe(0);
    return draft;
  };
  const connect = async (draft?: string) => {
    const c = new Client({ name: "monitor-fixture", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: ["--preload", "./test/fixtures/marketdata-job-probe.ts", ...(draft ? ["ops/job-run.ts", "serve", draft] : ["src/server.ts"])], cwd: repo, env: { TMPDIR: process.env.TMPDIR!, ...env }, stderr: "pipe" });
    await c.connect(transport); return c;
  };
  const rows = () => existsSync(join(live, "logs/marketdata.jsonl")) ? readFileSync(join(live, "logs/marketdata.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
  const callCount = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0;
  return { root, live, oml, prepare, connect, rows, callCount, env };
}

test("actual prepare/serve MCP keeps overlapping job identities on live reservations and settlements; cache and budget reads spend nothing", async () => {
  const f = fixture(); const clients: Client[] = [];
  try {
    const a = f.prepare("a", "research"), b = f.prepare("b", "personas/options");
    const bases = [a, b].map(d => JSON.parse(readFileSync(join(d, "baseline.json"), "utf8")));
    expect(bases.map(x => x.job)).toEqual(["research", "personas/options"]);
    expect(bases[0].runId).not.toBe(bases[1].runId);
    expect(realpathSync(join(a, "logs"))).toBe(join(f.live, "logs"));
    clients.push(await f.connect(a), await f.connect(b));
    const [ca, cb] = clients;
    const first = result(await ca!.callTool({ name: "whats_new", arguments: { peek: true } }));
    expect(first.marketdataBudget).toMatchObject({ budget: 9000, reserveFloor: 1500, providerRemaining: null, usageLast24h: { consumedCredits: 0 } });
    expect(f.callCount()).toBe(0);
    const quotes = await Promise.all([ca!.callTool({ name: "quotes", arguments: { symbols: ["CHARGED"] } }), cb!.callTool({ name: "quotes", arguments: { symbols: ["ZERO"] } })]);
    for (const q of quotes) result(q);
    expect(f.callCount()).toBe(2);
    result(await ca!.callTool({ name: "quotes", arguments: { symbols: ["CHARGED"] } }));
    expect(f.callCount()).toBe(2);
    const failed = await cb!.callTool({ name: "quotes", arguments: { symbols: ["FAILED"] } });
    expect(result(failed).quotes[0].error).toContain("Synthetic wire failure");
    expect(f.callCount()).toBe(3);
    const rows = f.rows(); expect(rows).toHaveLength(6);
    for (const [draft, symbol] of [[a, "CHARGED"], [b, "ZERO"], [b, "FAILED"]]) {
      const base = JSON.parse(readFileSync(join(draft!, "baseline.json"), "utf8"));
      const pair = rows.filter(r => r.path.includes(symbol));
      expect(pair).toHaveLength(2);
      for (const row of pair) expect(row.attribution).toEqual({ source: "runner", job: base.job, runId: base.runId });
      expect(pair[0].reserved).toBe(1); expect(pair[0].id).toBe(pair[1].id);
    }
    // Shared provider balance movements are evidence, never inferred job debits.
    const day = new Date().toISOString().slice(0, 10);
    appendFileSync(join(f.oml, "data/provider-usage/marketdata-app", `${day}.jsonl`), JSON.stringify({ observedAt: new Date().toISOString(), consumed: 7, remaining: 8990, resetsAt: new Date(Date.now() + 3600000).toISOString() }) + "\n");
    const budget = result(await ca!.callTool({ name: "whats_new", arguments: { peek: true, detail: true } })).marketdataBudget;
    expect(budget).toMatchObject({ budget: 9000, usedLast24h: 4, inFlight: 0, usageLast24h: { consumedCredits: 10, deskConsumedCredits: 3, sharedOnlyConsumedCredits: 7, unclassifiedConsumedCredits: 7, unknownDebitRequests: 1, staleReservedCredits: 0, inFlightReservedCredits: 0 } });
    expect(budget.usageLast24h.byJob.find((g: any) => g.job === "research").consumedCredits).toBe(3);
    expect(budget.usageLast24h.byJob.find((g: any) => g.job === "personas/options")).toMatchObject({ consumedCredits: 0, unknownDebitRequests: 1 });
    expect(f.callCount()).toBe(3);
    expect(rows.every(r => !JSON.stringify(r).includes("synthetic-only"))).toBe(true);
    expect(readdirSync(join(f.oml, "data/provider-usage/marketdata-app"))).toHaveLength(1);
  } finally { for (const c of clients) await c.close(); rmSync(f.root, { recursive: true, force: true }); }
}, 20000);

test("native MCP and old drafts without runner job metadata remain explicitly unclassified", async () => {
  const f = fixture(); let c: Client | undefined;
  try {
    c = await f.connect();
    result(await c.callTool({ name: "quotes", arguments: { symbols: ["NATIVE"] } }));
    expect(f.rows().every(r => r.attribution === undefined)).toBe(true);
    const u = result(await c.callTool({ name: "whats_new", arguments: { peek: true } })).marketdataBudget.usageLast24h;
    expect(u).toMatchObject({ consumedCredits: 3, unclassifiedConsumedCredits: 3 });
    await c.close(); c = undefined;
    const draft = f.prepare("old", "research"), baseFile = join(draft, "baseline.json"), base = JSON.parse(readFileSync(baseFile, "utf8"));
    delete base.job; writeFileSync(baseFile, JSON.stringify(base));
    c = await f.connect(draft);
    result(await c.callTool({ name: "quotes", arguments: { symbols: ["OLD"] } }));
    expect(f.rows().every(r => r.attribution === undefined)).toBe(true);
  } finally { await c?.close(); rmSync(f.root, { recursive: true, force: true }); }
}, 15000);

test("prepare refuses malformed job labels before creating a draft", () => {
  const f = fixture();
  try {
    const draft = join(f.live, "job-drafts/invalid");
    const p = Bun.spawnSync([process.execPath, "ops/job-run.ts", "prepare", draft, "fixture", "../invented"], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, ...f.env } });
    expect(p.exitCode).not.toBe(0); expect(existsSync(draft)).toBe(false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { archiveFixture } from "./fixtures/archive";

async function fixture(run: (call: (name: string, args: Record<string, unknown>) => Promise<any>, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "desk-archive-test-"));
  archiveFixture(dir);
  const client = new Client({ name: "synthetic-archive-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, DESK_IBKR_CLIENT_ID: "98", IBKR_TWS_PORT: "1" }, stderr: "pipe" }));
    await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error((result.content as { text: string }[])[0]!.text);
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    }, dir);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("archive search cannot return unindexed replacement content or follow a replaced object outside the archive", async () => {
  await fixture(async (call, dir) => {
    const path = join(dir, "private-archive/newer-note.md");
    const outside = join(dir, "unindexed-private.txt");
    writeFileSync(outside, "UNINDEXED_PRIVATE_CANARY");
    rmSync(path); symlinkSync(outside, path);
    let result = await call("read_notes", { source: "archive", query: "UNINDEXED_PRIVATE_CANARY" });
    expect(result.total).toBe(0);
    expect(JSON.stringify(result)).not.toContain("UNINDEXED_PRIVATE_CANARY");
    rmSync(path); writeFileSync(path, "UNINDEXED_CHANGED_CANARY");
    result = await call("read_notes", { source: "archive", query: "UNINDEXED_CHANGED_CANARY" });
    expect(result.total).toBe(0);
    // Readable archive copies rewrite links and record their own hash alongside the original.
    const indexedText = "INDEXED_READABLE_COPY with an archive-relative link";
    writeFileSync(path, indexedText);
    const index = join(dir, "private-archive/index.jsonl");
    const rows = readFileSync(index, "utf8").trim().split("\n").map(line => JSON.parse(line));
    rows.find(row => row.path === path).archivedSha256 = createHash("sha256").update(indexedText).digest("hex");
    writeFileSync(index, rows.map(row => JSON.stringify(row)).join("\n"));
    result = await call("read_notes", { source: "archive", query: "INDEXED_READABLE_COPY" });
    expect(result.total).toBe(1);
    expect(result.results[0].excerpt).toBe(indexedText);
  });
});

test("archive MCP search combines text, symbol, kind, inclusive dates and model; compact deduplicated paths", async () => {
  await fixture(async (call, dir) => {
    const args = { source: "archive", query: "needle", symbol: "testco", kind: "note", model: "model a", since: "2026-09-20", until: "2026-09-20", limit: 1 };
    const result = await call("read_notes", args);
    expect(result).toMatchObject({ source: "archive", missing: false, total: 2, returned: 1, omitted: 1, unreadable: 0 });
    expect(result.results[0]).toMatchObject({ title: "Synthetic revenue memo", model: "Engine / Model A", createdAt: "2026-09-20T22:00:00Z", excerpt: "needle: synthetic revenue evidence", excerptClipped: false });
    expect(result.results[0].path).toBe(join(dir, "private-archive/newer-note.md"));
    const alias = await call("read_notes", { ...args, kind: "proof_report" });
    expect(alias.total).toBe(1);
    expect(alias.results[0].excerpt).toContain("needle: operating margin improved");
    expect(alias.results[0].excerptClipped).toBe(true);
    expect(alias.results[0].excerpt.length).toBeLessThanOrEqual(500);
    const full = await call("read_notes", { source: "archive", query: "needle", limit: 20 });
    expect(full.total).toBe(3); expect(full.unreadable).toBe(1);
    expect(full.results.map((r: any) => r.kind).sort()).toEqual(["eval_answer", "note", "note"]);
    const live = await call("read_notes", { query: "needle" });
    expect(live.notes.map((n: any) => n.title)).toEqual(["Live memory only"]);
    const file = join(dir, "private-archive/index.jsonl");
    const rows = readFileSync(file, "utf8").trim().split("\n").map((s) => JSON.parse(s));
    rows.find((r) => r.path.endsWith("newer-note.md")).sources = [{ sourceRunCopy: "synthetic-run-D", engine: "Engine", model: "Model D" }];
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
    const aliasModel = await call("read_notes", { ...args, model: "Model D" });
    expect(aliasModel.total).toBe(1);
    expect(aliasModel.results[0].authors).toEqual(["Engine / Model A", "Engine / Model D"]);
  });
}, 30000);

test("archive same-timestamp amendment chains use explicit dependencies, never another run's colliding IDs", async () => {
  await fixture(async (call, dir) => {
    const file = join(dir, "private-archive/index.jsonl");
    const rows = readFileSync(file, "utf8").trim().split("\n").map((s) => JSON.parse(s));
    const previous = rows.find((r) => r.loggedFields?.id === "stock-amendment");
    const loggedFields = { ...previous.loggedFields, id: "last-amendment", amends: "stock-amendment", model: "Engine / Model C" };
    const text = JSON.stringify(loggedFields), path = join(dir, "private-archive/last.json");
    writeFileSync(path, text);
    rows.unshift({ ...previous, path, loggedFields, sha256: createHash("sha256").update(text).digest("hex") });
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
    const result = await call("scoreboard", { source: "archive" });
    expect(result.eligible).toBe(7);
    const child = result.recent.find((g: any) => g.loggedId === "last-amendment");
    expect(child.rootId).toBe(result.recent.find((g: any) => g.loggedId === "same-id" && g.sourceRunCopy === "synthetic-run-A").id);
    expect(child.nowPct).toBe(45.5);
    expect(result.summary.all.now).toEqual({ n: 2, avgPct: 0, avgVsBenchPct: 0, beatBenchPct: 50 });
    expect(result.summary.byModel["Engine / Model C"]).toEqual({ ideas: 1, linkedCalls: 1 });
  });
}, 30000);

test("archive configuration defaults to the private proof directory and expands an explicit home path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-archive-config-"));
  try {
    for (const [settings, expected] of [[{}, join(dir, ".local/share/oml-desk-proof/archive")], [{ archiveDir: "~/custom-archive" }, join(dir, "custom-archive")]] as const) {
      writeFileSync(join(dir, "desk.config.json"), JSON.stringify(settings));
      const child = Bun.spawn([process.execPath, "-e", 'import {config} from "./src/config"; console.log(JSON.stringify(config().archiveDir));'], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir }, stdout: "pipe", stderr: "pipe" });
      expect(JSON.parse(await new Response(child.stdout).text())).toBe(expected);
      expect(await child.exited).toBe(0);
      expect(existsSync(expected)).toBe(false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("archive scoreboard reuses literal stock/option grades by model, origin and persona, keeps evidence and live results separate", async () => {
  await fixture(async (call, dir) => {
    const archiveBefore = readFileSync(join(dir, "private-archive/index.jsonl"), "utf8");
    const liveBefore = readFileSync(join(dir, "ideas.jsonl"), "utf8");
    const result = await call("scoreboard", { source: "archive", limit: 20 });
    expect(result).toMatchObject({ source: "archive", paper: true, eligible: 6, excluded: { fixtures: 2, unauthored: 1, incomplete: 1 }, omitted: 0 });
    expect(result.summary.all).toEqual({ ideas: 6, linkedCalls: 3, now: { n: 2, avgPct: 0, avgVsBenchPct: 0, beatBenchPct: 50 }, d5: { n: 2, avgPct: 0, avgVsBenchPct: 0, beatBenchPct: 50 }, options: { settled: 1, open: 0, avgReturnOnRiskPct: 100, winRatePct: 100 }, ungraded: 1 });
    expect(result.summary.byModel["Engine / Model A"]).toMatchObject({ ideas: 4, now: { n: 1, avgPct: 60 }, linkedCalls: 2, ungraded: 1 });
    expect(result.summary.byModel["Engine / Model B"]).toMatchObject({ ideas: 2, now: { n: 1, avgPct: -60 }, options: { settled: 1, avgReturnOnRiskPct: 100 } });
    expect(result.summary.byOrigin["x:@synthetic"].now.avgPct).toBe(-60);
    expect(result.summary.byPersona.trader.options).toEqual({ settled: 1, open: 0, avgReturnOnRiskPct: 100, winRatePct: 100 });
    expect(result.recent.find((i: any) => i.loggedId === "stock-amendment")).toMatchObject({ rootId: result.recent.find((i: any) => i.loggedId === "same-id" && i.sourceRunCopy === "synthetic-run-A").id, nowPct: 45.5 });
    expect(result.recent.find((i: any) => i.loggedId === "orphan").ungraded).toBe("Archive amendment target is missing or ambiguous; excluded from independent returns.");
    expect(result.summary.ownerTraded).toEqual({});
    expect(result).not.toHaveProperty("wealth"); expect(result).not.toHaveProperty("ownerTrading");
    expect(existsSync(join(dir, "grades/archive"))).toBe(true);
    expect(readdirSync(join(dir, "grades"))).toEqual(["archive"]);
    expect(readFileSync(join(dir, "private-archive/index.jsonl"), "utf8")).toBe(archiveBefore);
    expect(readFileSync(join(dir, "ideas.jsonl"), "utf8")).toBe(liveBefore);
    const live = await call("scoreboard", {});
    expect(live.summary.byModel["Engine / Live model"].ideas).toBe(1);
    expect(live.summary.byModel["Engine / Model A"]).toBeUndefined();
    const filtered = await call("scoreboard", { source: "archive", origin: "x:@synthetic" });
    expect(filtered.summary.all.now.avgPct).toBe(-60);
    const byModel = await call("scoreboard", { source: "archive", model: "Model B" });
    expect(byModel.summary.all.options).toEqual({ settled: 1, open: 0, avgReturnOnRiskPct: 100, winRatePct: 100 });
    const byPersona = await call("scoreboard", { source: "archive", persona: "trader" });
    expect(byPersona.summary.all.options.settled).toBe(1);
  });
}, 30000);

test("archive missing/configuration failures are explicit, unknown persona isn't invented and archive filters cannot silently affect live tools", async () => {
  await fixture(async (call, dir) => {
    await expect(call("read_notes", { source: "archive", since: "not-a-date" })).rejects.toThrow("Archive dates must be ISO timestamps or YYYY-MM-DD.");
    await expect(call("scoreboard", { source: "archive", period: "30d" })).rejects.toThrow("period selects actual live trading");
    await expect(call("read_notes", { model: "Model A" })).rejects.toThrow("kind/model filters require source=archive");
    const file = join(dir, "private-archive/index.jsonl");
    const rows = readFileSync(file, "utf8").trim().split("\n").map((s) => JSON.parse(s));
    for (const row of rows) if (row.loggedFields) delete row.loggedFields.persona;
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
    const unknown = await call("scoreboard", { source: "archive" });
    expect(Object.keys(unknown.summary.byPersona)).toEqual(["unknown"]);
    rmSync(file);
    const missing = await call("read_notes", { source: "archive" });
    expect(missing).toMatchObject({ source: "archive", missing: true, total: 0, results: [] });
    const score = await call("scoreboard", { source: "archive" });
    expect(score).toMatchObject({ source: "archive", missing: true, eligible: 0, summary: { all: { ideas: 0 } }, recent: [] });
  });
}, 30000);

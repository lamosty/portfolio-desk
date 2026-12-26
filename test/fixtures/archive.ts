import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

/** Entirely synthetic research: no account data, real recommendations or private archive. */
export function archiveFixture(dir: string) {
  const archive = join(dir, "private-archive");
  mkdirSync(archive, { recursive: true });
  mkdirSync(join(dir, "notes"), { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ archiveDir: "private-archive", benchmark: "BENCH", ibkr: { timeoutMs: 25 } }));
  const source = join(dir, "sources/data/market-history");
  mkdirSync(source, { recursive: true });
  const dates = ["2026-08-31", "2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04", "2026-09-08", "2026-09-09", "2026-09-10", "2026-09-11"];
  const closes = [90, 999, 100, 110, 120, 130, 140, 150, 160];
  writeFileSync(join(source, "testco.json"), JSON.stringify({ series: { TRADES: dates.map((date, n) => ({ date, close: closes[n], high: closes[n]! + 5, low: closes[n]! - 5 })) } }));
  writeFileSync(join(source, "bench.json"), JSON.stringify({ series: { TRADES: dates.map((date) => ({ date, close: 500 })) } }));
  const rows: Record<string, unknown>[] = [];
  function add(kind: string, name: string, content: unknown, extra: Record<string, unknown> = {}) {
    const text = typeof content === "string" ? content : JSON.stringify(content);
    const path = join(archive, name), sha256 = createHash("sha256").update(text).digest("hex");
    writeFileSync(path, text);
    const row = { kind, kinds: [kind], path, sha256, createdTime: "2026-09-20T19:00:00Z", sourceRunCopy: "synthetic-run-A", engine: null, model: null, symbols: ["TESTCO"], ...extra };
    rows.push(row); return row;
  }
  const common = { createdAt: "2026-09-01T12:00:00Z", source: "interactive", symbol: "TESTCO", action: "buy", direction: "long", horizonDays: 5, thesis: "Synthetic economics comparison", entryDate: "2026-09-01", entryPrice: 100, model: "Engine / Model A", persona: "patient", origin: "desk" };
  function idea(id: string, fields: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    const loggedFields = { id, ...common, ...fields };
    return add("idea", `${id}-${rows.length}.json`, loggedFields, { loggedFields, createdTime: loggedFields.createdAt || "2026-09-20T19:00:00Z", ...extra });
  }
  idea("same-id");
  idea("same-id", { model: "Engine / Model B", persona: "trader", origin: "x:@synthetic", deskView: "skip", direction: "short" }, { sourceRunCopy: "synthetic-run-B" });
  idea("stock-amendment", { amends: "same-id", createdAt: "2026-09-02T12:00:00Z" });
  const legs = [{ action: "buy", right: "call", strike: 150, price: 5 }];
  idea("option-proposal", { action: "long_call", entryMax: 100, pendingEntry: true, legs, expiry: "2026-09-11" });
  idea("option-priced", { action: "long_call", amends: "option-proposal", createdAt: "2026-09-03T12:00:00Z", entryDate: "2026-09-03", entryPrice: 110, model: "Engine / Model B", persona: "trader", legs, expiry: "2026-09-11" });
  idea("orphan", { amends: "not-in-archive" });
  idea("smoke", { origin: "smoke", model: "MCP smoke / no LLM" });
  idea("explicit-fixture", {}, { recordContext: "proof fixture" });
  idea("unauthored", { model: undefined });
  idea("incomplete", { createdAt: undefined });
  const first = add("note", "older-note.md", "x".repeat(2500) + " needle: operating margin improved", { model: "Model A", engine: "Engine", noteMetadata: { title: "Synthetic margin memo" }, kinds: ["note", "proof_report"] });
  add("note", "newer-note.md", "needle: synthetic revenue evidence", { createdTime: "2026-09-20T22:00:00Z", model: "Model A", engine: "Engine", noteMetadata: { title: "Synthetic revenue memo" } });
  rows.push(first); // Duplicate index row does not create another result or return observation.
  add("eval_answer", "evaluation.md", "Frozen synthetic needle answer", { symbols: ["OTHERCO"], model: "Model B", engine: "Engine" });
  rows.push({ kind: "note", path: join(archive, "missing-note.md"), sha256: "missing", createdTime: "2026-09-20T20:00:00Z", sourceRunCopy: "synthetic-run-C", symbols: [], engine: null, model: null });
  writeFileSync(join(archive, "index.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(dir, "notes/live.md"), '---\ntitle: "Live memory only"\ncreatedAt: 2026-09-21T12:00:00Z\nsource: interactive\nsymbols: ["TESTCO"]\nsources: []\n---\nLive needle evidence');
  writeFileSync(join(dir, "ideas.jsonl"), JSON.stringify({ id: "live", ...common, model: "Engine / Live model" }) + "\n");
  return { archive, rows };
}

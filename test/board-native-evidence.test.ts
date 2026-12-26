import { expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkNewerAstraEvidence } from "../src/board-native-evidence";

const after = "2026-01-01T10:00:00.000Z", later = "2026-01-02T10:00:00.000Z", now = Date.parse("2026-01-03T10:00:00.000Z");
const context = (model = "gpt-6-astra", effort = "xhigh", timestamp = after) => JSON.stringify({ timestamp, type: "turn_context", payload: { model, effort, instructions: "PRIVATE-NEVER-DECODE-OR-COPY" } }) + "\n";
const token = (id = "observed-default", minutes = 10080, timestamp = after, extra = {}) => JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count", rate_limits: { limit_id: id, plan_type: "pro", primary: { used_percent: 88, window_minutes: minutes, resets_at: 1790000000 }, secondary: null, account_id: "PRIVATE-NEVER-SELECT", credits: { identity: "PRIVATE-NEVER-SELECT" }, ...extra } } }) + "\n";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "native-board-")), sessions = join(root, "sessions"), baselineFile = "2026/01/01/rollout-invented.jsonl";
  mkdirSync(join(sessions, "2026/01/01"), { recursive: true });
  const file = join(sessions, baselineFile); writeFileSync(file, context() + token());
  const mapping = { evidence: { establishedAt: after }, windows: [{ limitId: "observed-default", minutes: 10080 }], nativeEvidence: { root: sessions, baselineFile, after, planType: "pro" } };
  return { root, sessions, file, mapping, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
test("attested actual Astra context and token_count prove baseline; skipped text/account/credit payloads never enter result", () => {
  const f = fixture();
  try {
    appendFileSync(f.file, JSON.stringify({ timestamp: later, type: "response_item", payload: { role: "user", content: "PRIVATE-NEVER-DECODE-OR-COPY" } }) + "\n" + token("observed-default", 10080, later));
    expect(checkNewerAstraEvidence(f.mapping, now)).toEqual({ status: "consistent" });
    expect(JSON.stringify(checkNewerAstraEvidence(f.mapping, now))).not.toContain("PRIVATE");
  } finally { f.cleanup(); }
});
for (const [name, record] of [
  ["changed bucket", token("new-observed", 10080, later)],
  ["changed window", token("observed-default", 300, later)],
  ["changed plan", token("observed-default", 10080, later, { plan_type: "other" })],
  ["unproved secondary", token("observed-default", 10080, later, { secondary: { window_minutes: 300 } })],
  ["missing limits", JSON.stringify({ timestamp: later, type: "event_msg", payload: { type: "token_count" } }) + "\n"],
  ["different Astra effort", context("gpt-6-astra", "high", later) + token("observed-default", 10080, later)],
  ["partial line", '{"timestamp":'],
] as const) test(`newer ${name} invalidates applicability`, () => {
  const f = fixture(); try { appendFileSync(f.file, record); expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("unknown"); } finally { f.cleanup(); }
});
test("entire root discovery sees new next-day files and refuses unassociated metadata", () => {
  const f = fixture(); try {
    mkdirSync(join(f.sessions, "2026/01/02")); const file = join(f.sessions, "2026/01/02/rollout-new.jsonl");
    writeFileSync(file, context("gpt-6-astra", "xhigh", later) + token("changed-new-file", 10080, later));
    expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("unknown");
    writeFileSync(file, token("observed-default", 10080, later)); expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("unknown");
    writeFileSync(file, context("other-model", "high", later) + token("different-other-model", 300, later)); expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("consistent");
  } finally { f.cleanup(); }
});
test("malformed model or effort cannot masquerade as a known other-model context", () => {
  for (const payload of [{ model: 123, effort: "xhigh" }, { model: {}, effort: "xhigh" }, { model: [], effort: "xhigh" }, { model: "", effort: "xhigh" },
    { model: "other-model", effort: null }, { model: "other-model", effort: 123 }, { model: "other-model", effort: "" }, { effort: "xhigh" }]) {
    const f = fixture(); try {
      appendFileSync(f.file, JSON.stringify({ timestamp: later, ordinal: 2, type: "turn_context", payload }) + "\n" + token("changed-bucket", 10080, later));
      expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("unknown");
    } finally { f.cleanup(); }
  }
});
test("wrong or empty roots, missing baseline, bad chronology, malformed and bounded scans fail unknown", () => {
  const f = fixture(); try {
    const check = (nativeEvidence: any) => checkNewerAstraEvidence({ ...f.mapping, nativeEvidence }, now).status;
    expect(check(undefined)).toBe("unknown");
    expect(check({ ...f.mapping.nativeEvidence, after: later })).toBe("unknown");
    expect(check({ ...f.mapping.nativeEvidence, root: "relative" })).toBe("unknown");
    expect(check({ ...f.mapping.nativeEvidence, maxBytes: 1 })).toBe("unknown");
    expect(check({ ...f.mapping.nativeEvidence, maxBytes: 512_000_001 })).toBe("unknown");
    expect(check({ ...f.mapping.nativeEvidence, baselineFile: "2026/01/01/rollout-missing.jsonl" })).toBe("unknown");
    expect(check({ ...f.mapping.nativeEvidence, baselineFile: "../rollout-invented.jsonl" })).toBe("unknown");
    writeFileSync(join(f.sessions, "2026/01/01/rollout-extra.jsonl"), context() + token());
    expect(check({ ...f.mapping.nativeEvidence, maxFiles: 1 })).toBe("unknown");
    symlinkSync(f.file, join(f.sessions, "2026/01/01/rollout-link.jsonl")); expect(check(f.mapping.nativeEvidence)).toBe("unknown");
  } finally { f.cleanup(); }
});
test("metadata does not replace Board quota or renew a reset timestamp", () => {
  const f = fixture(); try {
    appendFileSync(f.file, token("observed-default", 10080, later));
    const result = checkNewerAstraEvidence(f.mapping, now);
    expect(result).toEqual({ status: "consistent" }); expect("usedPercent" in result).toBe(false); expect("collectedAt" in result).toBe(false);
  } finally { f.cleanup(); }
});
test("actual opened sizes enforce the total byte bound when a candidate grows after discovery", async () => {
  const f = fixture(); try {
    const discoveredSize = statSync(f.file).size, padding = JSON.stringify({ timestamp: later, type: "response_item", payload: { content: "Synthetic skipped text.".repeat(100) } }) + "\n";
    const maxBytes = discoveredSize + Math.floor(Buffer.byteLength(padding) / 2);
    const mapping = { ...f.mapping, nativeEvidence: { ...f.mapping.nativeEvidence, maxBytes } };
    // Isolate the filesystem mock to a child. The real file grows exactly at
    // open, after discovery but before the first fstat, and stays stable after it.
    const code = `import {mock} from 'bun:test';
const fs=await import('node:fs'),original={...fs};let grew=false;
mock.module('node:fs',()=>({...original,openSync:(file,...args)=>{if(file===${JSON.stringify(f.file)}&&!grew){original.appendFileSync(file,${JSON.stringify(padding)});grew=true;}return original.openSync(file,...args);}}));
const {checkNewerAstraEvidence}=await import(${JSON.stringify(new URL("../src/board-native-evidence.ts", import.meta.url).pathname)});
const result=checkNewerAstraEvidence(${JSON.stringify(mapping)},${now});
console.log(JSON.stringify({result,grew,openedSize:original.statSync(${JSON.stringify(f.file)}).size,maxBytes:${maxBytes}}));`;
    const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
    const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(err).toBe(""); expect(exitCode).toBe(0);
    const proof = JSON.parse(out); expect(proof.grew).toBe(true); expect(proof.openedSize).toBeGreaterThan(proof.maxBytes); expect(proof.result.status).toBe("unknown");
  } finally { f.cleanup(); }
});
test("metadata selection accepts reordered/escaped keys and refuses duplicate selected keys", () => {
  const f = fixture(); try {
    const reordered = `{"payload":{"effort":"xhigh","m\\u006fdel":"gpt-6-astra"},"ordinal":2,"type":"turn_context","timestamp":"${later}"}\n`;
    appendFileSync(f.file, reordered + token("observed-default", 10080, later));
    expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("consistent");
    appendFileSync(f.file, `{"timestamp":"${later}","type":"turn_context","payload":{"model":"gpt-6-astra","m\\u006fdel":"other-model","effort":"xhigh"}}\n` + token("changed", 10080, later));
    expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("unknown");
  } finally { f.cleanup(); }
});
test("large skipped text is never decoded; exact four-MB line boundary is finite", () => {
  const f = fixture();
  const prefix = `{"payload":{"content":"PRIVATE-PAYLOAD-DO-NOT-DECODE`, suffix = `"},"type":"response_item","timestamp":"${later}"}`;
  const payload = prefix + "\\\"\\\\".repeat(10000) + "é".repeat(50000);
  const makeLine = (bytes: number) => payload + "x".repeat(bytes - Buffer.byteLength(payload + suffix)) + suffix + "\n";
  try {
    appendFileSync(f.file, makeLine(4_000_000));
    const original = Buffer.prototype.toString, marker = Buffer.from("PRIVATE-PAYLOAD-DO-NOT-DECODE");
    const decode = spyOn(Buffer.prototype, "toString").mockImplementation(function(this: Buffer, ...args: Parameters<Buffer["toString"]>) {
      if (this.includes(marker)) throw new Error("Skipped payload was decoded.");
      return original.apply(this, args);
    });
    try { expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("consistent"); }
    finally { decode.mockRestore(); }
    appendFileSync(f.file, makeLine(4_000_001));
    expect(checkNewerAstraEvidence(f.mapping, now).status).toBe("unknown");
  } finally { f.cleanup(); }
});

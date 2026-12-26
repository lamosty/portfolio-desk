import { expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";
import { projectBoardQuota, readBoardQuota, recheckAstra, validateBoardQuota } from "../src/board-allowance";
import { alarmRoute } from "../src/telegram-routing";
import { readExistingBoard } from "../scripts/board-usage-reader";

const now = Date.parse("2026-10-18T05:00:00Z");
const mapping = { model: "gpt-6-astra", effort: "xhigh", entitlement: "subscription-or-existing-credits", evidence: { establishedAt: "2026-10-17T12:00:00Z", reference: "Invented applicable-window and entitlement proof." }, windows: [{ limitId: "codex", minutes: 300 }, { limitId: "codex", minutes: 10080 }] };
function board(c = 100, a = 20, collectedAt = now - 1000.75) {
  return { sessions: [{ text: "PRIVATE-DO-NOT-RETAIN" }], hosts: [{ host: "invented", online: true, connected: true, identity: "PRIVATE-DO-NOT-RETAIN", usage: {
    claude: { collectedAt, windows: [{ limitId: "five_hour", minutes: 300, usedPercent: 10, resetsAt: (now + 3600_000) / 1000 }, { limitId: "seven_day", minutes: 10080, usedPercent: c, resetsAt: (now + 86400_000) / 1000 }] },
    codex: { collectedAt, windows: [{ limitId: "codex", minutes: 300, usedPercent: 10, resetsAt: (now + 3600_000) / 1000 }, { limitId: "codex", minutes: 10080, usedPercent: a, resetsAt: (now + 86400_000) / 1000 }] },
  } }] };
}
test("existing Board projection preserves native collection/reset units, fractional ms, duplicate bucket IDs and private-field redaction", () => {
  const projection = projectBoardQuota(board(), "invented", mapping, now), q = validateBoardQuota(projection, now);
  expect(q.claude.status).toBe("known"); expect(q.astra.status).toBe("known"); expect(alarmRoute(q.claude, q.astra)).toBe("astra");
  expect(q.claude.collectedAt).toBe(new Date(now - 1000.75).toISOString());
  expect(q.astra.windows?.map(w => w.limitId)).toEqual(["codex:300", "codex:10080"]);
  expect(q.astra.windows?.[0]?.resetsAt).toBe(new Date(now + 3600_000).toISOString());
  expect(JSON.stringify(projection)).not.toContain("PRIVATE-DO-NOT-RETAIN"); expect(JSON.stringify(projection)).not.toContain(mapping.evidence.reference);
});
test("Astra applicability is explicit; catalog/model name alone never proves it", () => {
  for (const m of [null, {}, { ...mapping, evidence: undefined }, { ...mapping, effort: "high" }, { ...mapping, entitlement: "assumed" }, { ...mapping, windows: [mapping.windows[0], mapping.windows[0]] }, { ...mapping, windows: [{ limitId: "guessed", minutes: 300 }] }]) {
    const q = validateBoardQuota(projectBoardQuota(board(), "invented", m, now), now);
    expect(q.claude.status).toBe("known"); expect(q.astra.status).toBe("unknown"); expect(alarmRoute(q.claude, q.astra)).toBe("unknown");
  }
});
test("an unproved extra cap on an applicable bucket cannot be ignored", () => {
  const b = board(); b.hosts[0]!.usage.codex.windows.push({ limitId: "codex", minutes: 60, usedPercent: 100, resetsAt: (now + 3600_000) / 1000 });
  const q = validateBoardQuota(projectBoardQuota(b, "invented", mapping, now), now);
  expect(q.astra.status).toBe("unknown"); expect(q.astra.reason).toBe("applicability_unproved"); expect(alarmRoute(q.claude, q.astra)).toBe("unknown");
});
test("missing, disconnected, stale, partial, malformed, expired-reset and wrong-host evidence stay unknown", () => {
  const stale = board(100, 20, now - 900001), reset = board(); reset.hosts[0]!.usage.codex.windows[0]!.resetsAt = now / 1000;
  const disconnected = board(); disconnected.hosts[0]!.connected = false;
  const offline = board(); offline.hosts[0]!.online = false;
  const partial = board(); partial.hosts[0]!.usage.codex.windows.pop();
  const duplicate = board(); duplicate.hosts[0]!.usage.codex.windows.push(duplicate.hosts[0]!.usage.codex.windows[0]!);
  const malformed = board(); (malformed.hosts[0]!.usage.codex.windows[0] as any).usedPercent = "20";
  for (const b of [{}, disconnected, offline, stale, reset, partial, duplicate, malformed, { hosts: [board().hosts[0], board().hosts[0]] }]) {
    expect(validateBoardQuota(projectBoardQuota(b, "invented", mapping, now), now).astra.status).toBe("unknown");
  }
  expect(validateBoardQuota(projectBoardQuota(board(), "other", mapping, now), now).claude.reason).toBe("host_missing");
  const expired = validateBoardQuota(projectBoardQuota(reset, "invented", mapping, now), now);
  expect(expired.astra.reason).toBe("reset_expired");
  expect(recheckAstra(validateBoardQuota(projectBoardQuota(board(), "invented", mapping, now), now).astra, now + 60001).reason).toBe("stale_read");
});
test("fresh post-reset collection restores Opus; advancing a clock never renews cache", () => {
  const exhausted = validateBoardQuota(projectBoardQuota(board(), "invented", mapping, now), now);
  expect(alarmRoute(exhausted.claude, exhausted.astra)).toBe("astra");
  const later = now + 2 * 86400_000;
  expect(validateBoardQuota(projectBoardQuota(board(), "invented", mapping, later), later).claude.status).toBe("unknown");
  const fresh = board(20, 20, later - 1000); for (const e of Object.values(fresh.hosts[0]!.usage)) for (const w of e.windows) w.resetsAt = (later + 3600_000) / 1000;
  const available = validateBoardQuota(projectBoardQuota(fresh, "invented", mapping, later), later);
  expect(alarmRoute(available.claude, available.astra)).toBe("opus");
});
test("combined executable reads once, is bounded and cannot refresh after run", async () => {
  const root = mkdtempSync(join(tmpdir(), "board-reader-"));
  try {
    const reader = join(root, "reader"), count = join(root, "count");
    writeFileSync(reader, `#!/bin/sh\ntest "$#" = 0 || exit 1\nprintf x >> '${count}'\nprintf '%s' '${JSON.stringify(projectBoardQuota(board(100, 20, Date.now() - 1000), "invented", mapping, Date.now()))}'\n`, { mode: 0o700 });
    // Reset dates in this intentionally old fixture are expired at the real clock;
    // the reader still executes only once and returns unknown, never refreshed room.
    await readBoardQuota(reader, new AbortController().signal); expect(readFileSync(count, "utf8")).toBe("x");
    writeFileSync(reader, "#!/bin/sh\nhead -c 17000 /dev/zero\n");
    expect((await readBoardQuota(reader, new AbortController().signal)).claude.reason).toBe("reader_failed");
    writeFileSync(reader, "#!/bin/sh\nsleep 30\n");
    const cancelled = new AbortController(); setTimeout(() => cancelled.abort(), 30);
    expect((await readBoardQuota(reader, cancelled.signal)).claude.reason).toBe("cancelled");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 8000);
test("MCP adapter performs only one direct list(hosts) call and strips raw private Board data", async () => {
  const root = mkdtempSync(join(tmpdir(), "board-mcp-"));
  try {
    const entry = join(root, "fake-mcp.ts"), calls = join(root, "calls"), file = join(root, "mapping.json");
    const sessionRoot = join(root, "sessions"), baselineFile = "2026/01/01/rollout-invented.jsonl", after = new Date(Date.now() - 1000).toISOString();
    mkdirSync(join(sessionRoot, "2026/01/01"), { recursive: true });
    const ctx = JSON.stringify({ ordinal: 1, payload: { model: "gpt-6-astra", effort: "xhigh", instructions: "PRIVATE-DO-NOT-RETAIN" }, timestamp: after, type: "turn_context" }) + "\n";
    const token = (id: string, timestamp: string) => JSON.stringify({ timestamp, ordinal: 2, type: "event_msg", payload: { type: "token_count", rate_limits: { limit_id: id, plan_type: "pro", primary: { used_percent: 20.5, window_minutes: 10080, resets_at: 1900000000 }, secondary: null, credits: { account: "PRIVATE-DO-NOT-RETAIN" } } } }) + "\n";
    writeFileSync(join(sessionRoot, baselineFile), ctx + token("codex", after));
    writeFileSync(file, JSON.stringify({ ...mapping, windows: [{ limitId: "codex", minutes: 10080 }], evidence: { ...mapping.evidence, establishedAt: after }, nativeEvidence: { root: sessionRoot, baselineFile, after, planType: "pro" } }));
    const nativeBoard = board(100, 20, Date.now() - 500); nativeBoard.hosts[0]!.usage.codex.windows.shift();
    for (const usage of Object.values(nativeBoard.hosts[0]!.usage)) for (const w of usage.windows) w.resetsAt = Math.floor((Date.now() + 3600_000) / 1000);
    writeFileSync(entry, `import{writeFileSync}from'node:fs';const input=await Bun.stdin.text();writeFileSync(${JSON.stringify(calls)},input);const m=JSON.parse(input);if(m.method!=='tools/call'||m.params.name!=='list'||JSON.stringify(m.params.arguments)!==JSON.stringify({host:'invented',include:['hosts']}))process.exit(3);console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{structuredContent:${JSON.stringify(nativeBoard)}}}));`);
    const projection = await readExistingBoard([entry, "https://invented.invalid", join(root, "not-read-by-stub.key"), "invented", file]);
    expect(JSON.parse(readFileSync(calls, "utf8")).params.arguments).toEqual({ host: "invented", include: ["hosts"] });
    expect(readFileSync(calls, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    expect(JSON.stringify(projection)).not.toContain("PRIVATE-DO-NOT-RETAIN");
    const q = validateBoardQuota(projection); expect(q.claude.status).toBe("known"); expect(q.astra.status).toBe("known");
    appendFileSync(join(sessionRoot, baselineFile), token("contradicting-new-bucket", new Date().toISOString()));
    const changed = validateBoardQuota(await readExistingBoard([entry, "https://invented.invalid", join(root, "not-read-by-stub.key"), "invented", file]));
    expect(changed.claude.status).toBe("known"); expect(changed.astra.reason).toBe("applicability_unproved");
    rmSync(file);
    const missing = validateBoardQuota(await readExistingBoard([entry, "https://invented.invalid", join(root, "not-read-by-stub.key"), "invented", file]));
    expect(missing.claude.status).toBe("known"); expect(missing.astra.reason).toBe("applicability_unproved");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("Morning, ordinary replies and accepted alarms use the same briefs, one snapshot, strict limit provenance and fresh recovery (invented fixtures)", async () => {
  const root = mkdtempSync(join(tmpdir(), "board-pipeline-"));
  try {
    const env = { DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, ...Object.fromEntries(["PATH", "HOME"].flatMap(k => process.env[k] ? [[k, process.env[k]!]] : [])), DESK_DATA_DIR: join(root, "data"), DESK_ENV_FILE: join(root, "empty.env"), OML_DIR: join(root, "legacy") };
    const child = Bun.spawn([process.execPath, "test/fixtures/board-allowance-probe.ts", root], { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(err).toBe(""); expect(code).toBe(0); expect(JSON.parse(out).checks).toBeGreaterThan(100);
    if (process.env.SYNTHETIC_PROOF_DIR) {
      mkdirSync(process.env.SYNTHETIC_PROOF_DIR, { recursive: true });
      for (const file of ["pipeline-proof.json", "engine-calls.jsonl", "pipeline-substitution.json", "morning-routing.jsonl", "caps.jsonl"]) cpSync(join(root, file), join(process.env.SYNTHETIC_PROOF_DIR, file));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60000);

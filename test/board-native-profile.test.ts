import { expect, test } from "bun:test";
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkNewerAstraEvidence } from "../src/board-native-evidence";
import { readBoardQuota } from "../src/board-allowance";
import { ROOT } from "../src/config";

// Independently chosen round synthetic stress sizes, not installation measurements.
const sizes = [64, 48, 32, 24, 16, 16, 8, 8, 8, 8, 4, 4, 4, 4, 4, 4].map(mb => mb * 1_000_000);
const after = "2026-01-01T10:00:00.000Z", later = "2026-01-02T10:00:00.000Z";
function profile(root: string) {
  const sessions = join(root, "sessions"), baselineFile = "2026/01/01/rollout-profile-10.jsonl";
  mkdirSync(join(sessions, "2026/01/01"), { recursive: true });
  const context = JSON.stringify({ ordinal: 1, payload: { effort: "xhigh", model: "gpt-6-astra" }, type: "turn_context", timestamp: after }) + "\n";
  const token = (timestamp: string) => JSON.stringify({ payload: { rate_limits: { secondary: null, primary: { window_minutes: 10080, used_percent: 40.5, resets_at: 1900000000 }, plan_type: "pro", limit_id: "invented-default" }, type: "token_count" }, ordinal: 2, timestamp, type: "event_msg" }) + "\n";
  const prefix = Buffer.from('{"payload":{"content":"'), suffix = Buffer.from(`"},"ordinal":3,"timestamp":"${later}","type":"response_item"}\n`);
  const filler = (total: number) => Buffer.concat([prefix, Buffer.alloc(total - prefix.length - suffix.length, 120), suffix]);
  const common = filler(1_000_000);
  const actualSizes: number[] = [];
  for (const [index, size] of sizes.entries()) {
    const fd = openSync(join(sessions, `2026/01/01/rollout-profile-${index}.jsonl`), "wx");
    let remaining = size;
    const write = (buffer: Buffer) => { let offset = 0; while (offset < buffer.length) offset += writeSync(fd, buffer, offset); remaining -= buffer.length; };
    try {
      write(Buffer.from(context + token(index === 10 ? after : later)));
      if (index === 1) write(filler(3_000_001)); // Synthetic 3 MB line plus newline.
      while (remaining > 1_000_000 + prefix.length + suffix.length) write(common);
      write(filler(remaining));
      if (remaining !== 0) throw new Error("Synthetic file-size mismatch.");
      const actual = fstatSync(fd).size; if (actual !== size) throw new Error("Synthetic opened file-size mismatch."); actualSizes.push(actual);
    } finally { closeSync(fd); }
  }
  let entries = 3 + sizes.length;
  // Add a round synthetic directory load without extra candidate files.
  outer: for (let year = 2030; year < 2200; year++) {
    const y = join(sessions, String(year)); mkdirSync(y); if (++entries === 5000) break;
    for (let month = 1; month <= 12; month++) {
      const m = join(y, String(month).padStart(2, "0")); mkdirSync(m); if (++entries === 5000) break outer;
      for (let day = 1; day <= 28; day++) { mkdirSync(join(m, String(day).padStart(2, "0"))); if (++entries === 5000) break outer; }
    }
  }
  const mapping = { model: "gpt-6-astra", effort: "xhigh", entitlement: "subscription-or-existing-credits", evidence: { establishedAt: after, reference: "Invented full-profile native applicability proof." },
    windows: [{ limitId: "invented-default", minutes: 10080 }], nativeEvidence: { root: sessions, baselineFile, after, planType: "pro", maxFiles: 1024, maxBytes: 512_000_000 } };
  return { mapping, counts: { entries, candidateFiles: actualSizes.length, candidateBytes: actualSizes.reduce((a, b) => a + b, 0), perFileBytes: actualSizes, maximumLineBytes: 3_000_000 } };
}

test("synthetic 256 MB multi-file stress fits one delayed-Board 15-second reader and failed Board never scans native logs", async () => {
  const root = mkdtempSync(join(process.env.SYNTHETIC_PROFILE_ROOT ?? tmpdir(), "native-full-profile-"));
  try {
    const p = profile(root), mappingFile = join(root, "mapping.json"), entry = join(root, "mcp.ts"), mode = join(root, "mode"), calls = join(root, "calls"), nativeMetrics = join(root, "native-metrics.json"), reader = join(root, "reader");
    expect(p.counts.entries).toBe(5000); expect(p.counts.candidateBytes).toBe(256_000_000);
    writeFileSync(mappingFile, JSON.stringify(p.mapping));
    const cpu = process.cpuUsage(), start = performance.now(), standalone = checkNewerAstraEvidence(p.mapping), used = process.cpuUsage(cpu);
    const standaloneMetrics = { result: standalone, elapsedMs: performance.now() - start, cpuUserMs: used.user / 1000, cpuSystemMs: used.system / 1000, testProcessLifetimeMaxRssKiB: process.resourceUsage().maxRSS };
    expect(standalone.status).toBe("consistent"); expect(standaloneMetrics.elapsedMs).toBeLessThan(2000);
    writeFileSync(entry, `import{appendFileSync,readFileSync}from'node:fs';const request=JSON.parse(await Bun.stdin.text());if(request.method!=='tools/call'||request.params.name!=='list'||JSON.stringify(request.params.arguments)!==JSON.stringify({host:'invented',include:['hosts']}))process.exit(2);appendFileSync(${JSON.stringify(calls)},'x');const mode=readFileSync(${JSON.stringify(mode)},'utf8');if(mode==='failed')process.exit(7);await Bun.sleep(mode==='timeout'?13000:11750);const now=Date.now(),window=(limitId,minutes,usedPercent)=>({limitId,minutes,usedPercent,resetsAt:Math.floor((now+3600000)/1000)});console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{structuredContent:{hosts:[{host:'invented',online:true,connected:true,usage:{claude:{collectedAt:now,windows:[window('five_hour',300,10),window('seven_day',10080,100)]},codex:{collectedAt:now,windows:[window('invented-default',10080,20)]}}}]}}}));`);
    const nativePath = join(ROOT, "src/board-native-evidence.ts");
    writeFileSync(reader, `#!${process.execPath}\nimport{mock}from'bun:test';import{writeFileSync}from'node:fs';const native=await import(${JSON.stringify(nativePath)}),checkNative=native.checkNewerAstraEvidence;mock.module(${JSON.stringify(nativePath)},()=>({...native,checkNewerAstraEvidence:(...args)=>{const start=performance.now(),cpu=process.cpuUsage(),result=checkNative(...args),used=process.cpuUsage(cpu);writeFileSync(${JSON.stringify(nativeMetrics)},JSON.stringify({result,elapsedMs:performance.now()-start,cpuUserMs:used.user/1000,cpuSystemMs:used.system/1000,maxRssKiB:process.resourceUsage().maxRSS}));return result;}}));const{readExistingBoard}=await import(${JSON.stringify(join(ROOT, "scripts/board-usage-reader.ts"))});try{console.log(JSON.stringify(await readExistingBoard(${JSON.stringify([entry, "https://invented.invalid", join(root, "stub-unused.key"), "invented", mappingFile])})));}catch{console.log(JSON.stringify({source:'board-quota-v1',claude:{status:'unknown',reason:'reader_failed'},astra:{status:'unknown',reason:'reader_failed'}}));process.exitCode=1;}`, { mode: 0o700 });
    const results: unknown[] = [];
    for (const scenario of ["success", "failed", "timeout"]) {
      writeFileSync(mode, scenario); rmSync(nativeMetrics, { force: true }); rmSync(calls, { force: true });
      const start = performance.now(), result = await readBoardQuota(reader, new AbortController().signal), elapsedMs = performance.now() - start;
      const native = existsSync(nativeMetrics) ? JSON.parse(readFileSync(nativeMetrics, "utf8")) : undefined;
      expect(readFileSync(calls, "utf8")).toBe("x");
      expect(elapsedMs).toBeLessThan(15_000);
      if (scenario === "success") { expect(result.astra.status).toBe("known"); expect(native.result.status).toBe("consistent"); expect(elapsedMs).toBeGreaterThan(11700); }
      else { expect(result.astra.status).toBe("unknown"); expect(native).toBeUndefined(); }
      results.push({ scenario, elapsedMs, result, nativeScanner: native ?? "not_started", boardReads: 1 });
    }
    if (process.env.SYNTHETIC_PROOF_DIR) {
      mkdirSync(process.env.SYNTHETIC_PROOF_DIR, { recursive: true });
      writeFileSync(join(process.env.SYNTHETIC_PROOF_DIR, "native-full-profile.json"), JSON.stringify({ profile: p.counts, standalone: standaloneMetrics, combined: results, inventedOnly: true, providerCalls: 0, modelCalls: 0, privatePayloadsDecodedOrLogged: false }, null, 2));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60000);

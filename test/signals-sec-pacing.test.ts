import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cwd = join(import.meta.dir, "..");

test("SEC request starts share 150ms pacing across four processes and data copies, including history ZIP/GZIP, news Atom and Form 4 submissions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-sec-pacing-"));
  mkdirSync(join(dir, "shared"));
  const calls = join(dir, "calls.jsonl"), startAt = Date.now() + 300;
  try {
    const children = ["events", "form4", "news", "history"].map((role) => Bun.spawn(["bun", "test/fixtures/signals-sec-pace.ts", role], {
      cwd, env: { ...process.env, DESK_DATA_DIR: join(dir, role), OML_DIR: join(dir, "absent"), TMPDIR: join(dir, "shared"), CALLS_FILE: calls, START_AT: String(startAt), SEC_USER_AGENT: "synthetic-test contact@example.test" }, stdout: "pipe", stderr: "pipe",
    }));
    const results = await Promise.all(children.map(async (p) => ({ exit: await p.exited, result: JSON.parse(await new Response(p.stdout).text()) })));
    expect(results).toEqual([{ exit: 0, result: { completed: 12, errors: 0 } }, { exit: 0, result: { completed: 12, errors: 0 } }, { exit: 0, result: { completed: 1, errors: 0 } }, { exit: 0, result: { completed: 1, errors: 0 } }]);
    const starts = readFileSync(calls, "utf8").trim().split("\n").map((s) => JSON.parse(s) as { at: number; pid: number; source: string; ua:boolean }).sort((a, b) => a.at - b.at);
    expect(starts.length).toBe(35);
    expect(starts.every(s=>s.ua)).toBe(true);
    expect(new Set(starts.map((s) => s.pid)).size).toBe(4);
    expect(starts.filter((s) => s.source.endsWith("company_tickers.json")).length).toBe(3);
    expect(starts.filter((s) => s.source.endsWith("synthetic-archive.json")).length).toBe(1);
    const maxInSecond = Math.max(...starts.map((s) => starts.filter((x) => x.at >= s.at && x.at < s.at + 1000).length));
    expect(maxInSecond).toBeLessThanOrEqual(10);
    const minGap = Math.min(...starts.slice(1).map((s, i) => s.at - starts[i]!.at));
    expect(minGap).toBeGreaterThanOrEqual(150);
    console.log(`SEC four-process proof: ${starts.length} starts; max ${maxInSecond}/rolling second; minimum gap ${minGap}ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 20_000);

test("SEC cache hits need no slot; failed network requests still occupy shared pacing before the next public call", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-sec-failure-pacing-"));
  mkdirSync(join(dir, "shared"));
  try {
    const script = `import {companyFor,form4} from './src/data/sec';import {withPoliteHttp} from './src/data/polite-http';let calls=[];globalThis.fetch=async(url)=>{calls.push(Date.now());if(url.endsWith('company_tickers.json'))return Response.json({0:{ticker:'SYNTH',cik_str:900000001,title:'Synthetic Company'}});throw new Error('Synthetic network failure');};await withPoliteHttp({stateDir:process.env.DESK_HTTP_STATE_DIR},async()=>{await companyFor('SYNTH');await companyFor('SYNTH');let failed=false;try{await form4('0900000001',{form:'4',filed:'2026-01-01',accession:'synthetic',doc:'filing.xml'})}catch{failed=true}console.log(JSON.stringify({calls,failed}));});`;
    const p = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd, env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), TMPDIR: join(dir, "shared"), SEC_USER_AGENT: "synthetic-test contact@example.test" } });
    expect(p.exitCode).toBe(0);
    const r = JSON.parse(p.stdout.toString());
    expect(r.failed).toBe(true);
    expect(r.calls.length).toBe(2);
    expect(r.calls[1] - r.calls[0]).toBeGreaterThanOrEqual(150);
    const state = JSON.parse(readFileSync(join(process.env.DESK_HTTP_STATE_DIR!, "sec.gov.json"), "utf8"));
    expect(state.next - r.calls[1]).toBeGreaterThanOrEqual(150);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a future shared SEC start survives a new process, rather than resetting its rate limiter", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-sec-persist-pacing-"));
  const pace = process.env.DESK_HTTP_STATE_DIR!;
  const earliest = Date.now() + 400;
  writeFileSync(join(pace, "sec.gov.json"), JSON.stringify({ next: earliest }));
  try {
    const script = `import {companyFor} from './src/data/sec';import {withPoliteHttp} from './src/data/polite-http';let at;globalThis.fetch=async()=>{at=Date.now();return Response.json({})};await withPoliteHttp({stateDir:process.env.DESK_HTTP_STATE_DIR},async()=>{await companyFor('SYNTH');console.log(JSON.stringify({at}));});`;
    const p = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd, env: { ...process.env, DESK_DATA_DIR: join(dir, "data"), OML_DIR: join(dir, "absent"), TMPDIR: dir, SEC_USER_AGENT: "synthetic-test contact@example.test" } });
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString()).at).toBeGreaterThanOrEqual(earliest);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

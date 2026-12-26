import { expect, test } from "bun:test";
import { appendFileSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

test("Codex jobs give desk tools 30 minutes within the 55-minute job cap", async () => {
  const root = resolve(import.meta.dir, "..");
  const dir = mkdtempSync(join(tmpdir(), "desk-job-test-"));
  const bin = join(dir, ".local/bin");
  const data = join(dir, "data");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex"), '#!/usr/bin/env bun\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  writeFileSync(join(bin, "opencode"), '#!/usr/bin/env bun\nconsole.log(JSON.stringify({args:process.argv.slice(2),config:JSON.parse(process.env.OPENCODE_CONFIG_CONTENT!),configHome:process.env.XDG_CONFIG_HOME,isolatedHome:process.env.OPENCODE_TEST_HOME,ignoreProject:process.env.OPENCODE_DISABLE_PROJECT_CONFIG,data:process.env.DESK_DATA_DIR,webSearch:process.env.OPENCODE_ENABLE_EXA,hasPlanKey:process.env.ZAI_API_KEY==="synthetic-not-a-credential"}));\n', { mode: 0o755 });
  writeFileSync(join(bin, "claude"), '#!/usr/bin/env bun\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  writeFileSync(join(bin, "timeout"), '#!/usr/bin/env bun\nconst args=process.argv.slice(2); while(args[0]?.startsWith("--")) args.shift();\nconsole.log(JSON.stringify({cap:args[0]}));\nconst child=Bun.spawn(args.slice(1),{stdout:"inherit",stderr:"inherit"});\nprocess.exit(await child.exited);\n', { mode: 0o755 });
  try {
    const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], {
      env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "97", DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "gpt-6.1-sol" },
      stdout: "pipe", stderr: "pipe",
    });
    await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).toBe(0);
    const log = readdirSync(join(data, "logs")).find((name) => name.endsWith(".log"))!;
    const [cap, argv] = readFileSync(join(data, "logs", log), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(cap).toEqual({ cap: "55m" });
    const config = Bun.TOML.parse(argv.find((arg: string) => arg.startsWith("mcp_servers="))) as { mcp_servers: Record<string, Record<string, unknown>> };
    expect(config.mcp_servers).toEqual({ desk: {
      command: "bun", tool_timeout_sec: 1800, default_tools_approval_mode: "approve",
      args: ["run", "--silent", "ops/job-run.ts", "serve", join(data, "job-drafts", log)], env_vars: ["DESK_DATA_DIR", "DESK_ENV_FILE", "OML_DIR", "DESK_IBKR_CLIENT_ID", "MARKETDATA_API_TOKEN", "IBKR_TWS_HOST", "IBKR_TWS_PORT", "FLEX_TOKEN", "FLEX_QUERY_ID", "FLEX_TRADES_QUERY_ID", "FRED_API_KEY", "SEC_USER_AGENT", "OWNER_ADDRESSES", "X_BEARER_TOKEN"],
    } });
    expect(argv.slice(-3, -1)).toEqual(["--model", "gpt-6.1-sol"]);
    expect(argv.at(-1)).toBe("Configured agent: Codex / gpt-6.1-sol. Use this exact label in every log_idea model field.\n\n" + readFileSync(join(root, "jobs/healthcheck.md"), "utf8").trimEnd());
    const authDir = join(dir, ".local/share/opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({ zai: { type: "api", key: "synthetic-not-a-credential" } }));
    const openEnv: NodeJS.ProcessEnv = { ...process.env, HOME: dir, XDG_DATA_HOME: join(dir, ".local/share"), DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "97", DESK_JOB_ENGINE: "opencode", DESK_JOB_MODEL: "fixture/model" };
    delete openEnv.ZAI_API_KEY;
    for (const name of ["DESK_ENV_FILE", "OML_DIR", "MARKETDATA_API_TOKEN", "IBKR_TWS_HOST", "IBKR_TWS_PORT", "FLEX_TOKEN", "FLEX_QUERY_ID", "FLEX_TRADES_QUERY_ID", "FRED_API_KEY", "SEC_USER_AGENT", "X_BEARER_TOKEN"]) delete openEnv[name];
    const opencode = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], {
      env: openEnv, stdout: "pipe", stderr: "pipe",
    });
    await Promise.all([new Response(opencode.stdout).text(), new Response(opencode.stderr).text()]);
    expect(await opencode.exited).toBe(0);
    const openLog = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").at(-1)!).logFile;
    const [openCap, open] = readFileSync(join(data, "logs", openLog), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(openCap).toEqual({ cap: "40m" });
    expect(open.args.slice(0, 4)).toEqual(["run", "--pure", "--model", "fixture/model"]);
    expect(open.args[4]).toBe("Configured agent: OpenCode / fixture/model. Use this exact label in every log_idea model field.\nFor z.ai web research, issue one request at a time and await its response (never parallel or batch searches); use an honest oml-desk identity and at least 10 seconds between requests to the same host; on 403, 429, 1302, or a block/captcha page, record a gap and stop requests to that source for this run without retrying. Honour Retry-After before any later run.\n\n" + readFileSync(join(root, "jobs/healthcheck.md"), "utf8").trimEnd());
    expect(open.config.permission).toEqual({ "*": "deny", "desk_*": "allow", "zai_search_*": "allow", "zai_reader_*": "allow", websearch: "deny", webfetch: "deny" });
    expect(open.config.tools).toEqual({ websearch: false, webfetch: false });
    expect(open.config.mcp).toEqual({ zai_search: { type: "remote", url: "https://api.z.ai/api/mcp/web_search_prime/mcp", oauth: false, timeout: 180000, headers: { Authorization: "Bearer {env:ZAI_API_KEY}" } }, zai_reader: { type: "remote", url: "https://api.z.ai/api/mcp/web_reader/mcp", oauth: false, timeout: 180000, headers: { Authorization: "Bearer {env:ZAI_API_KEY}" } }, desk: { type: "local", command: ["bun", "run", "--silent", "ops/job-run.ts", "serve", join(data, "job-drafts", openLog)], cwd: root, timeout: 1800000, environment: { DESK_DATA_DIR: "{env:DESK_DATA_DIR}", DESK_IBKR_CLIENT_ID: "{env:DESK_IBKR_CLIENT_ID}" } } });
    expect(open.config.instructions).toEqual([join(root, "AGENTS.md")]);
    expect(open.config.provider).toEqual({ zai: { options: { baseURL: "https://api.z.ai/api/coding/paas/v4" } } });
    expect(open.config.share).toBe("disabled");
    expect(open.configHome).toBe(open.isolatedHome);
    expect(open.ignoreProject).toBe("true");
    expect(open.webSearch).toBe("false");
    expect(open.hasPlanKey).toBe(true);
    expect(JSON.stringify(open.config)).not.toContain("synthetic-not-a-credential");
    expect(open.data).toBe(data);
    expect(dirname(open.configHome)).toBe(tmpdir());
    expect(existsSync(open.configHome)).toBe(false);
    expect(JSON.stringify(open)).not.toContain("synthetic-not-a-credential");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "97" };
    delete env.DESK_JOB_ENGINE;
    delete env.DESK_JOB_MODEL;
    for (const model of [undefined, "fixture-model", "glm-fixture"]) {
      const claude = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], {
        env: { ...env, ...(model ? { DESK_JOB_MODEL: model } : {}) }, stdout: "pipe", stderr: "pipe",
      });
      await Promise.all([new Response(claude.stdout).text(), new Response(claude.stderr).text()]);
      expect(await claude.exited).toBe(0);
      const latest = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").at(-1)!).logFile;
      const [, args] = readFileSync(join(data, "logs", latest), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(args).toContain("-p");
      expect(args[args.indexOf("-p") + 1]).toBe((model ? `Configured agent: Claude / ${model}. Use this exact label in every log_idea model field.\n\n` : "") + (model === "glm-fixture" ? "For z.ai web research, issue one request at a time and await its response (never parallel or batch searches); use an honest oml-desk identity and at least 10 seconds between requests to the same host; on 403, 429, 1302, or a block/captcha page, record a gap and stop requests to that source for this run without retrying. Honour Retry-After before any later run.\n\n" : "") + readFileSync(join(root, "jobs/healthcheck.md"), "utf8").trimEnd());
      expect(args.includes("--model")).toBe(!!model);
      const record = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").at(-1)!);
      expect({ engine: record.engine, model: record.model, effort: record.effort, outcome: record.outcome, marketDataCredits: record.marketDataCredits, notePaths: record.notePaths }).toEqual({ engine: "claude", model: model ?? null, effort: null, outcome: "ok", marketDataCredits: 0, notePaths: [] });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("job alerts use the final non-empty reply, while quiet and failures retain their status", async () => {
  const root = resolve(import.meta.dir, "..");
  const dir = mkdtempSync(join(tmpdir(), "desk-job-alert-test-"));
  const bin = join(dir, ".local/bin");
  mkdirSync(bin, { recursive: true });
  try {
    for (const [reply, agentExit, expectedExit, expectedLast] of [
      ["Earlier output\nALERT: Synthetic notification\n\n   \n", 0, 0, "ALERT: Synthetic notification"],
      ["ALERT: Superseded draft\nQUIET\n", 0, 0, null],
      ["ALERT: Incomplete failed run\n", 7, 7, null],
    ] as const) {
      writeFileSync(join(bin, "codex"), "#!/usr/bin/env bun\nprocess.stdout.write(" + JSON.stringify(reply) + ");\nprocess.exit(" + agentExit + ");\n", { mode: 0o755 });
      const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], {
        env: { ...process.env, HOME: dir, DESK_DATA_DIR: join(dir, "data"), DESK_JOB_ENGINE: "codex" },
        stdout: "pipe", stderr: "pipe",
      });
      const [out] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await child.exited).toBe(expectedExit);
      if (expectedLast) expect(out).toBe(expectedLast + "\n");
      else expect(out).not.toContain("ALERT:");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const noteCount of [1, 2]) {
  for (const outcome of [true, false, "missing"] as const) {
    const alert = outcome !== false, missing = outcome === "missing";
    test(missing ? `job alert survives a missing published note among ${noteCount} notes` : `job ${alert ? "alert prints" : "quiet omits"} ${noteCount} published note bodies without front matter`, async () => {
      const root = resolve(import.meta.dir, "..");
      const dir = mkdtempSync(join(tmpdir(), "desk-job-alert-notes-"));
      const bin = join(dir, ".local/bin"), data = join(dir, "data");
      for (const path of [bin, join(data, "notes")]) mkdirSync(path, { recursive: true });
      const note = (body: string) => `---\ntitle: Synthetic metadata\nsource: background\njob: healthcheck\n---\n${body}\n`;
      const bodies = ["First paragraph.\n\n---\n\nKeep this body divider and **markdown**.", "Second note.\nThe full last paragraph."];
      writeFileSync(join(data, "notes/changed.md"), note("Earlier version."));
      writeFileSync(join(data, "notes/prior.md"), note("Unchanged owner note."));
      writeFileSync(join(bin, "codex"), `#!/usr/bin/env bun
import {writeFileSync} from "node:fs";
const cfg=Bun.TOML.parse(process.argv.find(a=>a.startsWith("mcp_servers="))).mcp_servers.desk;
const draft=cfg.args.at(-1);
writeFileSync(draft+"/notes/changed.md",${JSON.stringify(note(bodies[0]!))});
${noteCount === 2 ? `writeFileSync(draft+"/notes/new.md",${JSON.stringify(note(bodies[1]!))});` : ""}
writeFileSync(process.env.DESK_DATA_DIR+"/notes/concurrent.md",${JSON.stringify(note("Concurrent session note."))});
console.log(${JSON.stringify(alert ? "ALERT: Synthetic notification" : "QUIET")});
`, { mode: 0o755 });
      if (missing) {
        // Remove a note after real publication, before the runner can display it.
        writeFileSync(join(bin, "bun"), `#!${process.execPath}
import {rmSync} from "node:fs";
import {join} from "node:path";
const args=process.argv.slice(2),publish=args[2]==="ops/job-run.ts"&&args[3]==="publish";
const child=Bun.spawn([process.execPath,...args],{stdin:"inherit",stdout:publish?"pipe":"inherit",stderr:"inherit"});
if(publish){
  const output=await new Response(child.stdout).text();
  if(await child.exited===0) rmSync(join(args[5],JSON.parse(output).at(-1)));
  process.stdout.write(output);
}
process.exit(await child.exited);
`, { mode: 0o755 });
      }
      try {
        const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], {
          env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_JOB_ENGINE: "codex" }, stdout: "pipe", stderr: "pipe",
        });
        const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect(err).toBe("");
        expect(await child.exited).toBe(0);
        const row = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8"));
        expect(row.notePaths).toEqual(noteCount === 2 ? ["notes/changed.md", "notes/new.md"] : ["notes/changed.md"]);
        if (missing) expect(out).toBe("Note text could not be shown.\nALERT: Synthetic notification\n");
        else if (alert) expect(out).toBe(bodies.slice(0, noteCount).join("\n\n") + "\nALERT: Synthetic notification\n");
        else expect(out).toBe(`done: ${join(data, "logs", row.logFile)}\n`);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
}


test("runs append literal records for success, failures, alerts and the cap, preserving logs and changed notes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-run-record-test-"));
  const bin = join(dir, ".local/bin");
  const data = join(dir, "data");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(data, "logs"), { recursive: true });
  mkdirSync(join(data, "notes"));
  writeFileSync(join(bin, "date"), '#!/bin/sh\ncase "$*" in *%H:%M) echo 08:00;; *%H-%M-%S) echo 2026-10-02T08-00-00;; *) echo 2026-10-02T08:00:00Z;; esac\n', { mode: 0o755 });
  try {
    for (const [engine, agentExit, capExit, reply, outcome, credits] of [
      ["codex", 0, null, "OK", "ok", 2],
      ["codex", 7, null, "ALERT: incomplete", "failed", 2],
      ["codex", 0, null, "ALERT: synthetic", "alert", 2],
      ["codex", 0, 124, "partial", "timeout", 2],
      ["claude", 0, null, "OK", "ok", null],
      ["opencode", 7, null, "partial", "failed", 2],
    ] as const) {
      writeFileSync(join(data, "logs/marketdata.jsonl"), '{"consumed":8}\n{"consumed":null}\n');
      writeFileSync(join(data, "notes/changed.md"), "old");
      utimesSync(join(data, "notes/changed.md"), 1, 1);
      rmSync(join(data, 'notes/new "note".md'), { force: true });
      writeFileSync(join(bin, engine), `#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from "node:fs";
const dir=process.env.DESK_DATA_DIR!;
appendFileSync(dir+"/logs/marketdata.jsonl", ${JSON.stringify('{"reserved":10}\n{"consumed":2}\n{"consumed":0}\n')});
${credits === null ? `appendFileSync(dir+"/logs/marketdata.jsonl", ${JSON.stringify('{"consumed":null}\n')});` : ""}
writeFileSync(dir+"/notes/changed.md", "new");
writeFileSync(dir+${JSON.stringify('/notes/new "note".md')}, "synthetic");
console.log(${JSON.stringify(reply)});
process.exit(${agentExit});
`, { mode: 0o755 });
      writeFileSync(join(bin, "timeout"), `#!/usr/bin/env bun
const args=process.argv.slice(2); while(args[0]?.startsWith("--")) args.shift();
if(args[0]!==${JSON.stringify(engine === "opencode" ? "40m" : "55m")}) process.exit(99);
const child=Bun.spawn(args.slice(1),{stdout:"inherit",stderr:"inherit"});
const status=await child.exited;
process.exit(${capExit ?? "status"});
`, { mode: 0o755 });
      const child = Bun.spawn(["bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), "healthcheck"], {
        env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "97", DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: "fixture/model", DESK_JOB_EFFORT: "low", ZAI_API_KEY: "synthetic-not-a-credential" },
        stdout: "pipe", stderr: "pipe",
      });
      const [, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(err).toBe("");
      expect(await child.exited).toBe(capExit ?? (outcome === "alert" ? 0 : agentExit));
      const rows = readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const record = rows.at(-1)!;
      expect(record.logFile).toMatch(/^job-healthcheck-2026-10-02T08-00-00-[A-Za-z0-9]{6}\.log$/);
      expect(record).toEqual({
        job: "healthcheck", startedAt: "2026-10-02T08:00:00Z", endedAt: "2026-10-02T08:00:00Z",
        engine, model: "fixture/model", effort: ["codex", "claude"].includes(engine) ? "low" : null,
        exitCode: capExit ?? (outcome === "alert" ? 0 : agentExit), outcome,
        logFile: record.logFile, marketDataCredits: credits,
        ...(credits === null ? { marketDataCreditsReason: "MarketData ledger contains unknown debits during this run." } : {}),
        notePaths: [], // This fixture writes directly, outside the runner-owned MCP draft.
      });
      expect(readFileSync(join(data, "logs", record.logFile), "utf8")).toBe(reply + "\n");
      expect(new Set(rows.map((r) => r.logFile)).size).toBe(rows.length);
      for (const r of rows) expect(readFileSync(join(data, "logs", r.logFile), "utf8").length).toBeGreaterThan(0);
    }
    expect(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n")).toHaveLength(6);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Use real process groups and timeout, with OpenCode-shaped children that ignore TERM.
function processFixture(engine = "opencode") {
  const dir = mkdtempSync(join(tmpdir(), "desk-job-process-test-"));
  const bin = join(dir, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, engine), `#!/usr/bin/env python3
import ctypes,json,os,signal,subprocess,time
from pathlib import Path
ctypes.CDLL(None).prctl(15,b'opencode',0,0,0)
data=Path(os.environ['DESK_DATA_DIR'])
children=[]
for name in ['serve','export','build-agent']:
    ready=data/(name+'.ready')
    code="import ctypes,signal,time; from pathlib import Path; ctypes.CDLL(None).prctl(15,b'opencode',0,0,0); signal.signal(signal.SIGTERM,signal.SIG_IGN); Path("+repr(str(ready))+").touch(); time.sleep(300)"
    children.append(subprocess.Popen(['python3','-c',code,name]))
while not all((data/(name+'.ready')).exists() for name in ['serve','export','build-agent']): time.sleep(.01)
(data/'processes.tmp').write_text(json.dumps({'group':os.getpgrp(),'pids':[os.getpid()]+[c.pid for c in children],'configHome':os.environ.get('XDG_CONFIG_HOME')}))
(data/'processes.tmp').replace(data/'processes.json')
mode=(data/'mode').read_text()
if mode=='normal': print('OK'); raise SystemExit(0)
if mode=='alert': print('ALERT: Synthetic notification'); raise SystemExit(0)
if mode=='failure': raise SystemExit(7)
if mode=='killed': raise SystemExit(137)
if mode=='timeout': signal.signal(signal.SIGTERM,signal.SIG_IGN)
time.sleep(300)
`, { mode: 0o755 });
  writeFileSync(join(bin, "timeout"), `#!/usr/bin/env python3
import os,sys
from pathlib import Path
args=sys.argv[1:]
Path(os.environ['DESK_DATA_DIR']+'/cap').write_text(next(a for a in args if not a.startswith('--')))
if Path(os.environ['DESK_DATA_DIR']+'/mode').read_text()=='timeout': args=[ '0.5s' if a in ['40m','55m'] else a for a in args ]
os.execv('/usr/bin/timeout',['timeout']+args)
`, { mode: 0o755 });
  const env = { ...process.env, HOME: dir, DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: "fixture/model", ZAI_API_KEY: "synthetic-not-a-credential" };
  return { dir, env };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("process fixture did not settle");
}

function groupProcesses(group: number) {
  return Bun.spawnSync(["ps", "-eo", "pid=,pgid=,comm="]).stdout.toString().trim().split("\n")
    .map(line => line.trim().split(/\s+/)).filter(row => Number(row[1]) === group);
}

for (const engine of ["opencode", "codex", "claude"]) for (const [mode, code, outcome] of [["normal", 0, "ok"], ["alert", 0, "alert"], ["failure", 7, "failed"], ["killed", 137, "failed"], ["timeout", 124, "timeout"], ["signal", 143, "failed"]] as const) {
  test(`${engine} ${mode} removes its complete process group and records exit ${code}`, async () => {
    const f = processFixture(engine);
    const data = join(f.dir, "data");
    mkdirSync(data);
    writeFileSync(join(data, "mode"), mode);
    const child = Bun.spawn(["setsid", "bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), "healthcheck"], {
      env: { ...f.env, DESK_DATA_DIR: data }, stdout: "ignore", stderr: "ignore",
    });
    let group = 0;
    try {
      await until(() => readdirSync(data).includes("processes.json"));
      const started = JSON.parse(readFileSync(join(data, "processes.json"), "utf8"));
      group = started.group;
      expect(started.pids.length).toBe(4);
      expect(group).not.toBe(child.pid);
      expect(readFileSync(join(data, "cap"), "utf8")).toBe(engine === "opencode" ? "40m" : "55m");
      if (mode === "signal") child.kill("SIGTERM");
      const result = await Promise.race([child.exited, Bun.sleep(3500).then(() => -999)]);
      expect(result).toBe(code);
      await until(() => groupProcesses(group).length === 0);
      expect(groupProcesses(group)).toEqual([]);
      const record = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8"));
      expect({ exitCode: record.exitCode, outcome: record.outcome }).toEqual({ exitCode: code, outcome });
      if (engine === "opencode") expect(existsSync(started.configHome)).toBe(false);
      expect(readFileSync(join(data, "logs", record.logFile), "utf8")).not.toContain("synthetic-not-a-credential");
      expect(JSON.stringify(record)).not.toContain("synthetic-not-a-credential");
    } finally {
      child.kill("SIGKILL");
      if (group) try { process.kill(-group, "SIGKILL"); } catch {}
      await child.exited;
      rmSync(f.dir, { recursive: true, force: true });
    }
  }, 15000);
}

test("stopping one OpenCode worker leaves a parallel worker alive", async () => {
  const f = processFixture();
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const groups: number[] = [];
  try {
    for (const name of ["first", "second"]) {
      const data = join(f.dir, name);
      mkdirSync(data);
      writeFileSync(join(data, "mode"), "signal");
      children.push(Bun.spawn(["setsid", "bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), "healthcheck"], {
        env: { ...f.env, DESK_DATA_DIR: data }, stdout: "ignore", stderr: "ignore",
      }));
      await until(() => readdirSync(data).includes("processes.json"));
      groups.push(JSON.parse(readFileSync(join(data, "processes.json"), "utf8")).group);
    }
    children[0]!.kill("SIGTERM");
    expect(await children[0]!.exited).toBe(143);
    await until(() => groupProcesses(groups[0]!).length === 0);
    expect(groupProcesses(groups[0]!)).toEqual([]);
    expect(groupProcesses(groups[1]!).filter(row => row[2] === "opencode").length).toBe(4);
    children[1]!.kill("SIGTERM");
    expect(await children[1]!.exited).toBe(143);
    await until(() => groupProcesses(groups[1]!).length === 0);
    expect(groupProcesses(groups[1]!)).toEqual([]);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    for (const group of groups) try { process.kill(-group, "SIGKILL"); } catch {}
    await Promise.all(children.map(child => child.exited));
    rmSync(f.dir, { recursive: true, force: true });
  }
}, 15000);
test("real timeouts and concurrent jobs keep their exit codes and complete JSON records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-run-concurrent-"));
  const bin = join(dir, ".local/bin"), data = join(dir, "data");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "timeout"), '#!/bin/bash\nargs=("$@"); for i in "${!args[@]}"; do [[ "${args[i]}" != 55m ]] || args[i]=0.3s; done\nexec /usr/bin/timeout "${args[@]}"\n', { mode: 0o755 });
  writeFileSync(join(bin, "codex"), '#!/bin/sh\ncase "$FIXTURE_JOB" in postclose) sleep 5;; research) exit 7;; *) echo "ALERT: synthetic";; esac\n', { mode: 0o755 });
  try {
    const results = await Promise.all(["postclose", "research", "newswatch"].map(async (job) => {
      const child = Bun.spawn(["bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), job], {
        env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_JOB_ENGINE: "codex", FIXTURE_JOB: job }, stdout: "pipe", stderr: "pipe",
      });
      await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return child.exited;
    }));
    expect(results).toEqual([124, 7, 0]);
    const rows = readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(3);
    expect(Object.fromEntries(rows.map(r => [r.job, [r.exitCode, r.outcome]]))).toEqual({ postclose: [124, "timeout"], research: [7, "failed"], newswatch: [0, "alert"] });
    expect(new Set(rows.map(r => r.logFile)).size).toBe(3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed run-record append cannot replace the engine exit code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-run-record-failure-"));
  const bin = join(dir, ".local/bin"), data = join(dir, "data");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(data, "logs/runs.jsonl"), { recursive: true });
  writeFileSync(join(bin, "codex"), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  try {
    const child = Bun.spawn(["bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), "healthcheck"], {
      env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_JOB_ENGINE: "codex" }, stdout: "pipe", stderr: "pipe",
    });
    await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).toBe(7);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const engine of ["codex", "claude", "opencode"] as const) {
  test(`${engine} forwards desk config and credential names without embedding values`, async () => {
    const root = resolve(import.meta.dir, "..");
    const dir = mkdtempSync(join(tmpdir(), "desk-job-env-test-"));
    const data = join(dir, "data");
    const bin = join(dir, ".local/bin");
    const legacy = join(dir, "legacy");
    const names = ["DESK_DATA_DIR", "DESK_ENV_FILE", "OML_DIR", "DESK_IBKR_CLIENT_ID", "MARKETDATA_API_TOKEN", "IBKR_TWS_HOST", "IBKR_TWS_PORT", "FLEX_TOKEN", "FLEX_QUERY_ID", "FLEX_TRADES_QUERY_ID", "FRED_API_KEY", "SEC_USER_AGENT", "OWNER_ADDRESSES", "X_BEARER_TOKEN"];
    for (const path of [data, bin, legacy]) mkdirSync(path, { recursive: true });
    writeFileSync(join(data, "desk.config.json"), JSON.stringify({ benchmark: "SYNTHBENCH", omlDir: "wrong-source" }));
    writeFileSync(join(dir, "external.env"), "MARKETDATA_API_TOKEN=synthetic-external\n");
    writeFileSync(join(legacy, ".env"), "FRED_API_KEY=synthetic-legacy\n");
    writeFileSync(join(bin, engine), `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const args=process.argv.slice(2),engine=${JSON.stringify(engine)};
const cfg=engine==="codex" ? Bun.TOML.parse(args.find(a=>a.startsWith("mcp_servers="))).mcp_servers.desk : engine==="opencode" ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.desk : JSON.parse(args[args.indexOf("--mcp-config")+1].startsWith("{") ? args[args.indexOf("--mcp-config")+1] : readFileSync(args[args.indexOf("--mcp-config")+1],"utf8")).mcpServers.desk;
const env={DESK_HTTP_STATE_DIR:process.env.DESK_HTTP_STATE_DIR,DESK_HTTP_PACE_MS:process.env.DESK_HTTP_PACE_MS,HOME:process.env.HOME,PATH:process.env.PATH};
for(const name of cfg.env_vars??[]) if(process.env[name]!==undefined) env[name]=process.env[name];
for(const [name,value] of Object.entries(cfg.env??cfg.environment??{})) env[name]=String(value).replace(/^\\$\\{([^}]+)\\}$|^\\{env:([^}]+)\\}$/,(all,a,b)=>process.env[a??b]??all);
const code='import {config,privateEnvFiles,secret} from "./src/config.ts"; const c=config(); console.log(JSON.stringify({benchmark:c.benchmark,clientId:c.ibkr.clientId,legacyOverride:c.omlDir.endsWith("/legacy"),externalFile:privateEnvFiles()[0].endsWith("/external.env"),credentials:process.argv[1]==="file" ? [secret("MARKETDATA_API_TOKEN")==="synthetic-external",secret("FRED_API_KEY")==="synthetic-legacy"] : ["MARKETDATA_API_TOKEN","IBKR_TWS_HOST","IBKR_TWS_PORT","FLEX_TOKEN","FLEX_QUERY_ID","FLEX_TRADES_QUERY_ID","FRED_API_KEY","SEC_USER_AGENT","X_BEARER_TOKEN"].map(n=>secret(n)==="synthetic-direct-"+n)}));';
const child=Bun.spawn([process.execPath,"-e",code,process.env.FIXTURE_INPUT],{env,stdout:"pipe",stderr:"pipe"});
const [out,err,status]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
if(status!==0) process.exit(status);
console.log(JSON.stringify({names:cfg.env_vars??Object.keys(cfg.env??cfg.environment??{}),embedded:JSON.stringify(cfg).includes("synthetic-direct-"),result:JSON.parse(out)}));
`, { mode: 0o755 });
    try {
      for (const input of ["file", "direct"]) {
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_ENV_FILE: join(dir, "external.env"), OML_DIR: legacy, DESK_IBKR_CLIENT_ID: "97", DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: "fixture/model", ZAI_API_KEY: "synthetic-not-a-credential", FIXTURE_INPUT: input };
        for (const name of names.slice(4)) { delete env[name]; if (input === "direct") env[name] = "synthetic-direct-" + name; }
        const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], { env, stdout: "ignore", stderr: "pipe" });
        const err = await new Response(child.stderr).text();
        expect(err).toBe("");
        expect(await child.exited).toBe(0);
        const record = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").at(-1)!);
        const output = JSON.parse(readFileSync(join(data, "logs", record.logFile), "utf8"));
        expect(output.names).toEqual(engine === "codex" || input === "direct" ? names : ["DESK_DATA_DIR", "DESK_ENV_FILE", "OML_DIR", "DESK_IBKR_CLIENT_ID"]);
        expect(output.embedded).toBe(false);
        expect(output.result).toEqual({ benchmark: "SYNTHBENCH", clientId: 97, legacyOverride: true, externalFile: true, credentials: input === "file" ? [true, true] : [true, true, true, true, true, true, true, true, true] });
        expect(existsSync(join(data, ".env"))).toBe(false);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("runner fixture publishes only complete process JSON, even while its writer is paused", async () => {
  const f = processFixture("codex");
  const data = join(f.dir, "data");
  mkdirSync(data);
  writeFileSync(join(data, "mode"), "normal");
  const cli = join(f.dir, ".local/bin/codex");
  writeFileSync(cli, readFileSync(cli, "utf8").replace("from pathlib import Path", `from pathlib import Path
original_write=Path.write_text
def paused_write(self,body,*args,**kwargs):
    with self.open('w') as out:
        out.write(body[:1]); out.flush()
        (data/'writing-ready').mkdir()
        while not (data/'continue').exists(): time.sleep(.01)
        out.write(body[1:])
Path.write_text=paused_write`));
  const child = Bun.spawn(["setsid", "bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), "healthcheck"], { env: { ...f.env, DESK_DATA_DIR: data }, stdout: "ignore", stderr: "ignore" });
  try {
    await until(() => existsSync(join(data, "writing-ready")));
    expect(existsSync(join(data, "processes.json"))).toBe(false);
    writeFileSync(join(data, "continue"), "");
    await until(() => existsSync(join(data, "processes.json")));
    const processes = JSON.parse(readFileSync(join(data, "processes.json"), "utf8"));
    expect({ count: processes.pids.length, configHome: processes.configHome }).toEqual({ count: 4, configHome: null });
    expect(await child.exited).toBe(0);
    await until(() => groupProcesses(processes.group).length === 0);
    expect(groupProcesses(processes.group)).toEqual([]);
  } finally {
    writeFileSync(join(data, "continue"), "");
    child.kill("SIGTERM");
    await child.exited;
    rmSync(f.dir, { recursive: true, force: true });
  }
}, 15000);

for (const [mode, job, expectedCredits, expectedReason] of [
  ["shared", "personas/trader", null, "Shared ledger does not identify which job used each credit."],
  ["angles", "angles", 10, null],
  ["invalid-offset", "angles", null, "Angles starting ledger offset is unavailable."],
  ["missing-offset", "angles", null, "Angles starting ledger offset is unavailable."],
] as const) {
  test(`${mode} run records count their own credits or an explicit unavailability reason`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-persona-credits-test-"));
    const data = join(dir, "data"), shared = join(dir, "shared"), bin = join(dir, ".local/bin");
    for (const path of [data, bin, join(data, "notes"), join(shared, "logs"), join(shared, "notes")]) mkdirSync(path, { recursive: true });
    if (mode === "shared") symlinkSync(join(shared, "logs"), join(data, "logs"), "dir");
    else mkdirSync(join(data, "logs"));
    const prefix = '{"consumed":8}\n';
    writeFileSync(join(data, "logs/marketdata.jsonl"), prefix);
    const context = join(dir, "context.md");
    writeFileSync(context, "Synthetic identical starting evidence.");
    writeFileSync(join(dir, "evidence.json"), JSON.stringify(mode === "missing-offset" ? {} : { ledgerBytes: mode === "invalid-offset" ? 9999 : Buffer.byteLength(prefix) }));
    if (job === "angles") appendFileSync(join(data, "logs/marketdata.jsonl"), '{"consumed":1}\n{"consumed":2}\n{"consumed":3}\n');
    writeFileSync(join(bin, "codex"), `#!/usr/bin/env bun
import {appendFileSync,writeFileSync} from "node:fs";
const data=process.env.DESK_DATA_DIR;
appendFileSync(data+"/logs/marketdata.jsonl",'{"reserved":4}\\n{"consumed":4}\\n');
const cfg=Bun.TOML.parse(process.argv.find(a=>a.startsWith("mcp_servers="))).mcp_servers.desk;
writeFileSync(cfg.args.at(-1)+"/notes/own.md","---\\ntitle: Synthetic\\nsource: background\\njob: healthcheck\\n---\\nSynthetic own note.\\n");
console.log("OK");
`, { mode: 0o755 });
    try {
      const child = Bun.spawn(["bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), job, context], {
        env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "fixture/model", DESK_IBKR_CLIENT_ID: "97" }, stdout: "ignore", stderr: "pipe",
      });
      expect(await new Response(child.stderr).text()).toBe("");
      expect(await child.exited).toBe(0);
      const record = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim());
      expect({ job: record.job, credits: record.marketDataCredits, reason: record.marketDataCreditsReason ?? null, notes: record.notePaths }).toEqual({ job, credits: expectedCredits, reason: expectedReason, notes: ["notes/own.md"] });
      if (mode === "shared") {
        rmSync(join(data, "logs")); mkdirSync(join(data, "logs"));
        const isolated = Bun.spawn(["bash", join(resolve(import.meta.dir, ".."), "scripts/run-job.sh"), job], {
          env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "fixture/model", DESK_IBKR_CLIENT_ID: "97" }, stdout: "ignore", stderr: "pipe",
        });
        expect(await new Response(isolated.stderr).text()).toBe("");
        expect(await isolated.exited).toBe(0);
        const own = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim());
        expect({ credits: own.marketDataCredits, reason: own.marketDataCreditsReason ?? null }).toEqual({ credits: 4, reason: null });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

// Capacity/Claude strings come from native CLI logs; 1302 is the retained z.ai error body.
// The reset-bearing Codex fixture follows its installed CLI's renderer, with a synthetic date.
for (const [engine, reply, agentExit, expectedExit, outcome, resetAt] of [
  ["codex", "ERROR: Selected model is at capacity. Please try a different model.", 1, 0, "limit", null],
  ["codex", "ERROR: You've hit your usage limit. Try again at Oct 2nd, 2026 5:00 PM.", 1, 0, "limit", "Oct 2nd, 2026 5:00 PM"],
  ["claude", "You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.", 0, 0, "limit", null],
  ["claude", "You've reached your Fable 5 limit. Run /usage-credits to continue or switch models with /model.", 1, 0, "limit", null],
  ["opencode", "Error: Rate limit reached for requests", 1, 0, "limit", null],
  ["claude", "You've hit your limit · resets 4pm (Europe/Berlin)", 0, 0, "limit", "4pm (Europe/Berlin)"],
  // Documented quota text, synthetic reset; no quota was deliberately exhausted to obtain it.
  ["opencode", 'Error: {"error":{"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-10-02 04:00:00"}}', 1, 0, "limit", "2026-10-02 04:00:00"],
  ["claude", 'API Error: 429 {"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-08 04:00:00"}}', 1, 0, "limit", "2026-10-08 04:00:00"],
  ["opencode", 'Error: {"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}', 1, 0, "limit", null],
  ["opencode", 'MCP error -429: {"error":{"code":"1302","message":"Rate limit reached for requests"}}', 1, 0, "limit", null],
  ["claude", 'API Error: 429 {"error":{"code":"1302","message":"Rate limit reached for requests"}}', 1, 0, "limit", null],
  ["opencode", 'MCP error -429: {"error":{"code":"1302","message":"Rate limit reached for requests"}}\nOK', 0, 0, "ok", undefined],
  ["codex", "ERROR: Selected model is at capacity. Please try a different model.", 124, 124, "timeout", undefined],
  ["codex", "ERROR: unrelated failure", 7, 7, "failed", undefined],
  ["codex", "ERROR: unrelated failure", 4, 1, "failed", undefined],
  ["claude", JSON.stringify({type:"result",is_error:true,result:"You've hit your limit · resets 4pm (Europe/Berlin)"}), 0, 0, "limit", "4pm (Europe/Berlin)"],
  ["claude", JSON.stringify({type:"result",is_error:true,result:"API Error: unrelated failure"}), 0, 1, "failed", undefined],
  ["codex", "ERROR: unrelated failure", 3, 1, "failed", undefined],
  ["codex", "ALERT: finished", 0, 0, "alert", undefined],
] as const) {
  test(`${engine} terminal ${outcome}/${agentExit} reports ${expectedExit} and publishes only completed research`, async () => {
    const root = resolve(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "desk-limit-test-"));
    const bin = join(dir, ".local/bin"), data = join(dir, "data");
    for (const path of [bin, join(data, "notes")]) mkdirSync(path, { recursive: true });
    writeFileSync(join(data, "notes/prior.md"), "Earlier owner decision.\n");
    writeFileSync(join(bin, engine), `#!/usr/bin/env bun
import { appendFileSync, writeFileSync, readFileSync } from "node:fs";
const original=process.env.DESK_DATA_DIR, args=process.argv.slice(2);
const cfg=${JSON.stringify(engine)}==="codex" ? Bun.TOML.parse(args.find(a=>a.startsWith("mcp_servers="))).mcp_servers.desk : ${JSON.stringify(engine)}==="opencode" ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.desk : JSON.parse(args[args.indexOf("--mcp-config")+1]).mcpServers.desk;
const command=cfg.command instanceof Array ? cfg.command : [cfg.command,...cfg.args];
process.env.DESK_DATA_DIR=command.includes("serve") ? command.at(-1) : original;
const {appendIdea,writeNote}=await import(${JSON.stringify(join(root, "src/store.ts"))});
appendIdea({id:"draft-idea",createdAt:"2026-10-02T08:00:00Z",source:"background",symbol:"SYNTH",action:"hold",direction:"long",horizonDays:30,thesis:"Synthetic draft.",model:"Fixture / model"});
writeNote({title:"Synthetic draft",body:"Complete paragraph, but the job has not finished.",source:"background",symbols:["SYNTH"],sources:[],model:"Fixture / model",job:"healthcheck",ideaIds:["draft-idea"]});
// Simulate another session writing while this worker still runs. Never roll it back.
appendFileSync(original+"/ideas.jsonl",'{"id":"concurrent-idea"}\\n');
writeFileSync(original+"/notes/concurrent.md","Other session.\\n");
appendFileSync(original+"/logs/marketdata.jsonl",'{"consumed":2}\\n');
console.log(${JSON.stringify(reply)}); process.exit(${agentExit});
`, { mode: 0o755 });
    try {
      const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], {
        env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "97", DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: "fixture/model", ZAI_API_KEY: "synthetic-not-a-credential" }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(err).toBe("");
      expect(await child.exited).toBe(expectedExit);
      const row = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8"));
      expect(row.notePaths.filter((n: string) => n.includes("concurrent"))).toEqual([]);
      if (outcome !== "ok" && outcome !== "alert") expect(row.notePaths).toEqual([]);
      expect({ engine: row.engine, model: row.model, exitCode: row.exitCode, outcome: row.outcome, marketDataCredits: row.marketDataCredits, resetAt: row.resetAt }).toEqual({ engine, model: "fixture/model", exitCode: expectedExit, outcome, marketDataCredits: 2, resetAt });
      const ids = readFileSync(join(data, "ideas.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)).filter(r => !r.journalKind).map(r => r.id);
      expect(ids).toEqual(outcome === "ok" || outcome === "alert" ? ["concurrent-idea", "draft-idea"] : ["concurrent-idea"]);
      const notes = readdirSync(join(data, "notes"));
      expect(notes.filter(n => n.includes("synthetic-draft")).length).toBe(outcome === "ok" || outcome === "alert" ? 1 : 0);
      expect(readFileSync(join(data, "notes/prior.md"), "utf8")).toBe("Earlier owner decision.\n");
      expect(readFileSync(join(data, "notes/concurrent.md"), "utf8")).toBe("Other session.\n");
      const drafts = readdirSync(join(data, "job-drafts"));
      expect(drafts.length).toBe(outcome === "ok" || outcome === "alert" ? 0 : 1);
      if (outcome === "limit") expect(out.trim()).toBe(`limit: ${engine} (fixture/model); drafts retained`);
      expect(JSON.stringify(row)).not.toContain("synthetic-not-a-credential");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const broken of ["note", "idea"] as const) {
  test(`incomplete ${broken} prevents publication of the whole otherwise successful job`, async () => {
    const root = resolve(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "desk-draft-validation-"));
    const bin = join(dir, ".local/bin"), data = join(dir, "data");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "codex"), `#!/usr/bin/env bun
import {writeFileSync} from "node:fs";
const cfg=Bun.TOML.parse(process.argv.find(a=>a.startsWith("mcp_servers="))).mcp_servers.desk;
const dir=cfg.args.includes("serve")?cfg.args.at(-1):process.env.DESK_DATA_DIR;
writeFileSync(dir+"/ideas.jsonl",${JSON.stringify(broken === "idea" ? '{"id":' : '{"id":"synthetic-draft"}\n')});
writeFileSync(dir+"/notes/draft.md",${JSON.stringify(broken === "note" ? '---\ntitle: truncated' : '---\ntitle: Synthetic\n---\nComplete sentence.\n')});
console.log("OK");
`, { mode: 0o755 });
    try {
      const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "healthcheck"], { env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, DESK_JOB_ENGINE: "codex" }, stdout: "ignore", stderr: "pipe" });
      await new Response(child.stderr).text();
      expect(await child.exited).toBe(1);
      expect(existsSync(join(data, "ideas.jsonl"))).toBe(false);
      expect(readdirSync(join(data, "notes"))).toEqual([]);
      const row = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8"));
      expect({ outcome: row.outcome, exitCode: row.exitCode, notes: row.notePaths }).toEqual({ outcome: "failed", exitCode: 1, notes: [] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

// Coplora shell schedules pass COPLORA_ENGINE (codex while Codex has room, claude while it is out); jobs
// follow it instead of retrying after a limit. Routed Telegram jobs keep their exit-4 fallback.
async function engineRun(job: string, env: Record<string, string>, codexReply = "OK", codexExit = 0, args: string[] = []) {
  const root = resolve(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "desk-engine-test-"));
  const bin = join(dir, ".local/bin"), data = join(dir, "data");
  mkdirSync(bin, { recursive: true });
  const calls = join(dir, "calls.jsonl");
  const stub = (name: string, reply: string, code: number) => writeFileSync(join(bin, name), `#!/usr/bin/env bun
import {appendFileSync} from "node:fs";
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({engine:${JSON.stringify(name)},args:process.argv.slice(2),apiRoutes:["OPENAI_API_KEY","CODEX_API_KEY","ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_BASE_URL"].filter(k=>process.env[k])})+"\\n");
console.log(${JSON.stringify(reply)}); process.exit(${code});
`, { mode: 0o755 });
  stub("codex", codexReply, codexExit);
  stub("claude", "OK", 0);
  const base: Record<string, string | undefined> = { ...process.env };
  for (const name of ["COPLORA_ENGINE", "DESK_JOB_ENGINE", "DESK_JOB_MODEL", "DESK_JOB_EFFORT", "DESK_JOB_LIMIT_EXIT"]) delete base[name];
  try {
    const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), job, ...args], {
      env: { ...base, HOME: dir, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "97", ...env }, stdout: "pipe", stderr: "pipe",
    });
    const [out] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    const rows = readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    const engines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
    return { code, out, rows, engines };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const curlyLimit = "ERROR: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 16th, 2026 1:20 PM.";
const flag = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

test("COPLORA_ENGINE claude runs the job on Claude Sonnet at high effort", async () => {
  const r = await engineRun("healthcheck", { COPLORA_ENGINE: "claude" });
  expect(r.code).toBe(0);
  expect(r.engines.map(e => [e.engine, flag(e.args, "--model"), flag(e.args, "--effort")])).toEqual([["claude", "claude-sonnet-5-5", "high"]]);
  expect(r.rows.map(x => [x.engine, x.model, x.effort, x.outcome])).toEqual([["claude", "claude-sonnet-5-5", "high", "ok"]]);
});

// With a gateway's key removed but its address kept, Claude Code sends the stored login to that gateway.
test("a job's engine receives no API key and no gateway address", async () => {
  for (const engine of ["claude", "codex"]) {
    const r = await engineRun("healthcheck", { COPLORA_ENGINE: engine, OPENAI_API_KEY: "synthetic-api-value", CODEX_API_KEY: "synthetic-api-value", ANTHROPIC_API_KEY: "synthetic-api-value", ANTHROPIC_AUTH_TOKEN: "synthetic-api-value", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
    expect(r.engines.map(e => [e.engine, e.apiRoutes])).toEqual([[engine, []]]);
  }
});

test("COPLORA_ENGINE codex runs the job on Codex Sol at high effort", async () => {
  const r = await engineRun("healthcheck", { COPLORA_ENGINE: "codex" });
  expect(r.engines.map(e => [e.engine, flag(e.args, "--model")])).toEqual([["codex", "gpt-6.1-sol"]]);
  expect(r.rows.map(x => [x.engine, x.model, x.effort, x.outcome])).toEqual([["codex", "gpt-6.1-sol", "high", "ok"]]);
});

test("explicit job model and effort win over the COPLORA_ENGINE defaults", async () => {
  const r = await engineRun("healthcheck", { COPLORA_ENGINE: "claude", DESK_JOB_MODEL: "claude-opus-5-5", DESK_JOB_EFFORT: "medium" });
  expect(r.rows.map(x => [x.engine, x.model, x.effort])).toEqual([["claude", "claude-opus-5-5", "medium"]]);
  // Claude's short names stay Claude models rather than dropping to the default.
  const alias = await engineRun("healthcheck", { COPLORA_ENGINE: "claude", DESK_JOB_MODEL: "opus" });
  expect(alias.rows.map(x => [x.engine, x.model])).toEqual([["claude", "opus"]]);
});

test("a scheduler engine switch replaces the other engine's configured model in both directions", async () => {
  for (const [engine, previousModel, model] of [["claude", "gpt-6.1-sol", "claude-sonnet-5-5"], ["codex", "claude-opus-5-5", "gpt-6.1-sol"]]) {
    const r = await engineRun("healthcheck", { COPLORA_ENGINE: engine!, DESK_JOB_MODEL: previousModel! });
    expect(r.code).toBe(0);
    expect(r.engines.map(e => [e.engine, flag(e.args, "--model")])).toEqual([[engine, model]]);
    expect(r.rows.map(x => [x.engine, x.model, x.effort])).toEqual([[engine, model, "high"]]);
  }
});

test("an explicit Codex engine follows COPLORA_ENGINE claude, because Codex is out", async () => {
  const r = await engineRun("healthcheck", { COPLORA_ENGINE: "claude", DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "gpt-6.1-sol" });
  expect(r.engines.map(e => [e.engine, flag(e.args, "--model"), flag(e.args, "--effort")])).toEqual([["claude", "claude-sonnet-5-5", "high"]]);
});

test("an explicit engine stands when COPLORA_ENGINE says codex", async () => {
  const r = await engineRun("healthcheck", { COPLORA_ENGINE: "codex", DESK_JOB_ENGINE: "claude", DESK_JOB_MODEL: "claude-sonnet-5-5" });
  expect(r.engines.map(e => e.engine)).toEqual(["claude"]);
});

test("a Codex limit with a curly apostrophe is recorded once and not re-run", async () => {
  const r = await engineRun("healthcheck", { DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "gpt-fixture" }, curlyLimit, 1);
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe("limit: codex (gpt-fixture); drafts retained");
  expect(r.engines.map(e => e.engine)).toEqual(["codex"]);
  expect(r.rows.map(x => [x.engine, x.outcome, x.resetAt])).toEqual([["codex", "limit", "Nov 16th, 2026 1:20 PM"]]);
});

test("a routed reply job keeps its explicit engine and exit-4 limit route", async () => {
  const ctxDir = mkdtempSync(join(tmpdir(), "desk-engine-ctx-"));
  const context = join(ctxDir, "context.json");
  writeFileSync(context, JSON.stringify({ newMessages: [] }));
  try {
    const r = await engineRun("reply", { COPLORA_ENGINE: "claude", DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "gpt-fixture", DESK_JOB_LIMIT_EXIT: "4" }, curlyLimit, 1, [context]);
    expect(r.code).toBe(4);
    expect(r.engines.map(e => e.engine)).toEqual(["codex"]);
    expect(r.rows.map(x => [x.engine, x.outcome])).toEqual([["codex", "limit"]]);
  } finally { rmSync(ctxDir, { recursive: true, force: true }); }
});

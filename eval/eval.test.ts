import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desk-eval-test-"));
  for (const sub of ["scripts", "ops", "eval/cases/alpha", "eval/cases/beta", "home/.local/bin", "data"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "scripts/eval.sh"), readFileSync(join(root, "scripts/eval.sh")), { mode: 0o755 });
  writeFileSync(join(dir, "ops/run-engine.sh"), readFileSync(join(root, "ops/run-engine.sh")), { mode: 0o755 });
  // run-engine.sh sources its neighbour for the timeout and setsid lookups.
  writeFileSync(join(dir, "ops/shell-env.sh"), readFileSync(join(root, "ops/shell-env.sh")));
  for (const file of ["scripts/engine-home.ts", "desk.config.json"]) writeFileSync(join(dir, file), readFileSync(join(root, file)));
  writeFileSync(join(dir, "AGENTS.md"), "Synthetic investing partner brief.\n");
  writeFileSync(join(dir, "eval/owner.md"), "# Synthetic owner\nEUR base; growth capital; ten-year core horizon.\n");
  writeFileSync(join(dir, "data/desk.config.json"), JSON.stringify({ benchmark: "BENCH", riskFreeRate: 0.02, marketdata: { dailyBudget: 5, reserveFloor: 3 }, budgets: { singleStockMaxPctNav: 3 } }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  symlinkSync(join(root, "src"), join(dir, "src"));
  symlinkSync(join(root, "scripts/demo-data.ts"), join(dir, "scripts/demo-data.ts"));
  const env = { ...process.env, HOME: join(dir, "home"), DESK_DATA_DIR: join(dir, "data"), OML_DIR: join(dir, "oml") };
  for (const command of [["git", "init", "-q"], ["git", "add", "--", "AGENTS.md", "scripts/eval.sh", "desk.config.json"], ["git", "-c", "user.name=Eval test", "-c", "user.email=eval@example.invalid", "commit", "-qm", "test fixture"]]) {
    expect(Bun.spawnSync(command, { cwd: dir, env }).exitCode).toBe(0);
  }
  for (const name of ["alpha", "beta"]) {
    const caseDir = join(dir, "eval/cases", name);
    writeFileSync(join(caseDir, "question.md"), `Synthetic ${name} question.\n`);
    writeFileSync(join(caseDir, "context.md"), `Only ${name} memory.\n`);
    writeFileSync(join(caseDir, "calls.json"), '[{"name":"read_notes","arguments":{"limit":1}}]\n');
  }
  const stub = `#!/usr/bin/env python3
import json,os,sys
from pathlib import Path
if '--version' in sys.argv:
    print('fixture-cli 1.0'); sys.exit(0)
prompt=sys.stdin.read()
settings=os.environ.get('CODEX_HOME' if Path(sys.argv[0]).name=='codex' else 'CLAUDE_CONFIG_DIR')
login=Path(settings)/'auth.json' if settings else None
with (Path.home()/'invocations.jsonl').open('a') as log:
    log.write(json.dumps({'settings':settings,'email':os.environ.get('CLAUDE_CODE_USER_EMAIL'),'settingsFiles':os.listdir(settings) if settings else None,'login':os.readlink(login) if login and login.is_symlink() else None,'cwd':os.getcwd(),'args':sys.argv[1:],'prompt':prompt,'initialFiles':os.listdir('.'),'config':json.loads(os.environ.get('OPENCODE_CONFIG_CONTENT','{}')),'configHome':os.environ.get('XDG_CONFIG_HOME'),'isolatedHome':os.environ.get('OPENCODE_TEST_HOME'),'ignoreProject':os.environ.get('OPENCODE_DISABLE_PROJECT_CONFIG')})+'\\n')
if '--output-last-message' in sys.argv:
    Path(sys.argv[sys.argv.index('--output-last-message')+1]).write_text('<!-- model: fixture-model; engine: codex; folder: private-run -->\\n# Engine: Codex\\nModel: fixture-model\\nFolder: private-run\\n\\nSynthetic completed answer.\\n')
    print(json.dumps({'type':'thread.started','thread_id':'fixture-thread'}))
    if os.environ.get('TEST_EVAL_TOOL_CALL'):
        print(json.dumps({'type':'item.completed','item':{'type':'web_search'}}))
    print(json.dumps({'type':'turn.completed','usage':{'input_tokens':123,'output_tokens':45}}))
elif Path(sys.argv[0]).name=='opencode':
    if os.environ.get('TEST_EVAL_TOOL_CALL'):
        print(json.dumps({'type':'tool_use','part':{'tool':'websearch'}}))
    print(json.dumps({'type':'text','sessionID':'fixture-session','part':{'text':'Synthetic OpenCode answer.'}}))
    print(json.dumps({'type':'step_finish','part':{'reason':'stop','tokens':{'total':188,'input':123,'output':45,'reasoning':20,'cache':{'read':0,'write':0}}}}))
else:
    print(json.dumps({'result':'Synthetic Claude answer.','usage':{'input_tokens':12},'modelUsage':{'fixture-resolved':{}},'session_id':'fixture-session'}))
`;
  for (const engine of ["codex", "claude", "opencode"]) writeFileSync(join(dir, "home/.local/bin", engine), stub, { mode: 0o755 });
  return { dir, env };
}

async function invoke(f: ReturnType<typeof fixture>, ...args: string[]) {
  const child = Bun.spawn(["bash", "scripts/eval.sh", ...args], { cwd: f.dir, env: f.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

async function freeze(f: ReturnType<typeof fixture>) {
  for (const name of ["alpha", "beta"]) expect((await invoke(f, "capture", name)).code).toBe(0);
}

function result(f: ReturnType<typeof fixture>) {
  const base = join(f.dir, "data/eval");
  const dir = join(base, readdirSync(base).find(name => existsSync(join(base, name, "run.json")))!);
  return { dir, run: JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) };
}

test("capture uses the real MCP server on a made-up desk and preserves the original snapshot", async () => {
  const f = fixture();
  try {
    const captured = await invoke(f, "capture", "alpha");
    expect(captured).toEqual({ code: 0, stdout: "captured alpha: 1 outputs, 0 unavailable\n", stderr: "" });
    const path = join(f.dir, "eval/cases/alpha/evidence/01-read_notes.json");
    const before = readFileSync(path, "utf8");
    const parsed = JSON.parse(before);
    expect(parsed.request).toEqual({ name: "read_notes", arguments: { limit: 1 } });
    expect(parsed.response.isError).not.toBe(true);
    expect(JSON.parse(parsed.response.content[0].text).notes).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(f.dir, "eval/cases/alpha/evidence/capture.json"), "utf8")).desk).toBe("made-up");
    expect((await invoke(f, "capture", "alpha")).code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(before);
    writeFileSync(join(f.dir, "eval/cases/beta/calls.json"), '[{"name":"write_note","arguments":{"title":"Synthetic","body":"Must never be saved"}}]');
    expect((await invoke(f, "capture", "beta")).code).toBe(1);
    expect(existsSync(join(f.dir, "eval/cases/beta/evidence"))).toBe(false);
    expect(existsSync(join(f.dir, "data/notes"))).toBe(false);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 20_000);

test("run requires every frozen case and isolates each Codex session with reproducible metadata", async () => {
  const f = fixture();
  try {
    expect((await invoke(f, "run", "codex", "fixture-model")).code).toBe(1);
    expect(existsSync(join(f.dir, "home/invocations.jsonl"))).toBe(false);
    await freeze(f);
    const snapshot = join(f.dir, "eval/cases/alpha/evidence/01-read_notes.json");
    const source = JSON.parse(readFileSync(snapshot, "utf8"));
    source.request.name = "whats_new";
    source.response.content[0].text = JSON.stringify({ ownerContext: "PRIVATE OWNER CONTEXT" });
    writeFileSync(snapshot, JSON.stringify(source));
    const frozen = readFileSync(snapshot, "utf8");
    expect((await invoke(f, "run", "codex", "fixture-model")).code).toBe(0);
    const { dir, run } = result(f);
    expect(run.completed).toBe(true);
    expect(run.requestedModel).toBe("fixture-model");
    expect(run.cliVersion).toBe("fixture-cli 1.0");
    expect(run.cases.map((c: any) => [c.case, c.completed, c.resolvedModel, c.toolCalls, c.usage.output_tokens])).toEqual([["alpha", true, "unknown", 0, 45], ["beta", true, "unknown", 0, 45]]);
    expect(readFileSync(join(dir, "alpha.md"), "utf8")).toContain("<!-- model: fixture-model; engine: codex; folder: private-run -->");
    expect(readFileSync(join(run.judgeDir, "alpha.md"), "utf8")).toBe("Synthetic completed answer.\n\n");
    expect(readFileSync(join(run.judgeDir, "beta.md"), "utf8")).toBe("Synthetic completed answer.\n\n");
    expect(readdirSync(run.judgeDir).sort()).toEqual(["alpha.md", "beta.md"]);
    expect(run.judgeDir.slice(run.judgeDir.indexOf("/eval/"))).toMatch(/^\/eval\/blind\/[a-f0-9-]{36}$/);
    expect(run.judgeDir.startsWith(join(f.dir, "data/eval/blind/"))).toBe(true);
    expect(existsSync(join(f.dir, "home/.oml-desk"))).toBe(false);
    expect(readFileSync(snapshot, "utf8")).toBe(frozen);
    const calls = readFileSync(join(f.dir, "home/invocations.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    expect(calls[0].cwd === calls[1].cwd).toBe(false);
    expect(calls.map((c: any) => c.initialFiles)).toEqual([[], []]);
    expect(calls[0].prompt.includes("Only alpha memory.")).toBe(true);
    expect(calls[0].prompt.includes("Only beta memory.")).toBe(false);
    const owner = "## ownerContext\n# Synthetic owner\nEUR base; growth capital; ten-year core horizon.\n";
    expect(calls.map((c: any) => c.prompt.includes(owner))).toEqual([true, true]);
    expect(calls[0].prompt.includes("PRIVATE OWNER CONTEXT")).toBe(false);
    const replayed = JSON.parse(calls[0].prompt.split("## 01-read_notes.json\n")[1]);
    expect(JSON.parse(replayed.response.content[0].text).ownerContext).toBe("# Synthetic owner\nEUR base; growth capital; ten-year core horizon.\n");
    expect(calls[0].args.includes("--ignore-user-config")).toBe(true);
    expect(calls[0].args.includes("--ephemeral")).toBe(true);
    expect(calls[0].args.includes('web_search="disabled"')).toBe(true);
    expect(calls[0].args.includes("features.shell_tool=false")).toBe(true);
    expect(calls[0].args.includes("mcp_servers={}")).toBe(true);
    expect(calls[0].args.includes("project_doc_max_bytes=0")).toBe(true);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 20_000);

test("a tool-using replay is incomplete; Claude is supported with a quota-free stub", async () => {
  const f = fixture();
  try {
    await freeze(f);
    f.env = { ...f.env, TEST_EVAL_TOOL_CALL: "1" } as typeof f.env;
    expect((await invoke(f, "run", "codex", "fixture-model")).code).toBe(1);
    const failed = result(f);
    expect(failed.run.completed).toBe(false);
    expect(failed.run.cases[0].toolCalls).toBe(1);
    expect(existsSync(join(failed.dir, "alpha.md"))).toBe(false);
    delete (f.env as any).TEST_EVAL_TOOL_CALL;
    expect((await invoke(f, "run", "claude", "fixture-model")).code).toBe(0);
    const base = join(f.dir, "data/eval");
    const run = JSON.parse(readFileSync(join(base, readdirSync(base).find((n) => n.endsWith("-claude-fixture-model"))!, "run.json"), "utf8"));
    expect(run.cases.map((c: any) => c.resolvedModel)).toEqual(["fixture-resolved", "fixture-resolved"]);
    const calls = readFileSync(join(f.dir, "home/invocations.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    const claudeCalls = calls.filter((call: any) => call.args.includes("--tools"));
    expect(claudeCalls).toHaveLength(2);
    expect(claudeCalls[0].args.slice(claudeCalls[0].args.indexOf("--tools"), claudeCalls[0].args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    expect(claudeCalls[0].args.includes("--safe-mode")).toBe(true);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 20_000);

test("run gives Codex and Claude an empty settings folder, so no private global text joins the request", async () => {
  const f = fixture();
  const sysTmp = join(f.dir, "sys-tmp");
  mkdirSync(sysTmp);
  try {
    await freeze(f);
    // Codex adds this file to every request by itself; Claude Code takes the account's address from the other one.
    mkdirSync(join(f.dir, "home/.codex"));
    writeFileSync(join(f.dir, "home/.codex/AGENTS.md"), "Invented private instructions.\n");
    writeFileSync(join(f.dir, "home/.claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "invented@example.invalid" } }));
    const base = { ...f.env, TMPDIR: sysTmp };
    const run = async (engine: string, extra: Record<string, string> = {}) => {
      const { CODEX_HOME: _, CLAUDE_CODE_OAUTH_TOKEN: __, CLAUDE_CONFIG_DIR: ___, ...clean } = { ...base } as Record<string, string | undefined>;
      f.env = { ...clean, ...extra } as typeof f.env;
      const done = await invoke(f, "run", engine, "fixture-model");
      expect(done.code).toBe(0);
      expect(readdirSync(sysTmp)).toEqual([]);
      return { stdout: done.stdout, calls: readFileSync(join(f.dir, "home/invocations.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).slice(-2) };
    };
    const codex = await run("codex");
    expect(codex.calls.map(c => [c.settingsFiles, c.login])).toEqual(Array(2).fill([["auth.json"], join(f.dir, "home/.codex/auth.json")]));
    expect(new Set(codex.calls.map(c => c.settings)).size).toBe(2);
    // The working folder is named in the request, so it must not lie in the user's own folders.
    expect(codex.calls.every(c => c.cwd.startsWith(sysTmp) && c.settings.startsWith(sysTmp))).toBe(true);
    expect((await run("codex", { CODEX_HOME: join(f.dir, "other") })).calls[0].login).toBe(join(f.dir, "other/auth.json"));

    const token = await run("claude", { CLAUDE_CODE_OAUTH_TOKEN: "invented-token", CLAUDE_CODE_USER_EMAIL: "invented@example.invalid" });
    expect(token.calls.map(c => [c.settingsFiles, c.email])).toEqual([[[], null], [[], null]]);
    expect(token.stdout).not.toContain("email address");
    // After an ordinary login the address comes from the account itself, so the run says so.
    const login = await run("claude");
    expect(login.calls.map(c => c.settings)).toEqual([null, null]);
    expect(login.stdout).toContain("adds your account's email address");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 30_000);

test("capture refuses values typed into the checkout's own settings file, also when Git is told to overlook them", async () => {
  const f = fixture();
  try {
    const file = join(f.dir, "desk.config.json"), shipped = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(shipped), budgets: { singleStockMaxPctNav: 7.25 } }));
    expect(Bun.spawnSync(["git", "update-index", "--skip-worktree", "desk.config.json"], { cwd: f.dir, env: f.env }).exitCode).toBe(0);
    const refused = await invoke(f, "capture", "alpha");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("desk.config.json in this checkout differs from the commit");
    expect(readdirSync(join(f.dir, "eval/cases/alpha")).sort()).toEqual(["calls.json", "context.md", "question.md"]);
    writeFileSync(file, shipped);
    expect((await invoke(f, "capture", "alpha")).code).toBe(0);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 20_000);

for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
  test(`capture stopped by ${signal} leaves nothing behind, though its server writes until it ends`, async () => {
    const f = fixture();
    const sysTmp = join(f.dir, "sys-tmp");
    mkdirSync(sysTmp);
    try {
      rmSync(join(f.dir, "src"));
      mkdirSync(join(f.dir, "src"));
      // Starts normally, never answers the call, and writes for a while after its input has closed.
      writeFileSync(join(f.dir, "src/server.ts"), `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const cache = join(process.env.DESK_DATA_DIR!, "cache/late");
setInterval(() => { mkdirSync(cache, { recursive: true }); writeFileSync(join(cache, "x"), "x"); }, 2);
process.stdin.on("end", () => setTimeout(() => process.exit(0), 400));
const server = new McpServer({ name: "late-writer", version: "1.0" });
server.registerTool("read_notes", { description: "never answers", inputSchema: {} }, async () => {
  writeFileSync(${JSON.stringify(join(f.dir, "called"))}, String(process.pid));
  return await new Promise<never>(() => {});
});
await server.connect(new StdioServerTransport());
`);
      const child = Bun.spawn(["bash", "scripts/eval.sh", "capture", "alpha"], { cwd: f.dir, env: { ...f.env, TMPDIR: sysTmp }, stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 1000 && !existsSync(join(f.dir, "called")); i++) await Bun.sleep(10);
      const server = Number(readFileSync(join(f.dir, "called"), "utf8"));
      child.kill(signal);
      // The impatient second signal must not cut the clean-up short.
      await Bun.sleep(50);
      child.kill(signal);
      expect(await child.exited).toBe(code);
      expect(() => process.kill(server, 0)).toThrow();
      expect(readdirSync(sysTmp)).toEqual([]);
      expect(readdirSync(join(f.dir, "eval/cases/alpha")).sort()).toEqual(["calls.json", "context.md", "question.md"]);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  }, 20_000);
}


test("OpenCode replay disables every tool and ignores user configuration; Codex efforts are explicit", async () => {
  const f = fixture();
  try {
    await freeze(f);
    expect((await invoke(f, "run", "opencode", "fixture/model")).code).toBe(0);
    const { dir, run } = result(f);
    expect(dir.endsWith("-opencode-fixture-model")).toBe(true);
    expect(run.cases.map((c: any) => [c.completed, c.toolCalls, c.usage.total])).toEqual([[true, 0, 188], [true, 0, 188]]);
    expect(readFileSync(join(run.judgeDir, "alpha.md"), "utf8")).toBe("Synthetic OpenCode answer.\n");
    let calls = readFileSync(join(f.dir, "home/invocations.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    expect(calls[0].args).toEqual(["run", "--pure", "--format", "json", "--model", "fixture/model"]);
    expect(calls[0].config).toEqual({ share: "disabled", autoupdate: false, tools: { websearch: false, webfetch: false }, mcp: {}, permission: { "*": "deny" }, provider: { zai: { options: { baseURL: "https://api.z.ai/api/coding/paas/v4" } } }, default_agent: "desk", agent: { desk: { mode: "primary", prompt: "Answer the supplied frozen market-partner evaluation. Use no tools." } } });
    expect(calls[0].configHome).toBe(calls[0].cwd);
    expect(calls[0].isolatedHome).toBe(calls[0].cwd);
    expect(calls[0].ignoreProject).toBe("true");
    for (const effort of ["low", "medium", "high", "default"]) expect((await invoke(f, "run", "codex", "fixture-model", effort)).code).toBe(0);
    calls = readFileSync(join(f.dir, "home/invocations.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    expect(calls.slice(2).map((c: any) => c.args.filter((a: string) => a.startsWith("model_reasoning_effort=")))).toEqual([
      ['model_reasoning_effort="low"'], ['model_reasoning_effort="low"'], ['model_reasoning_effort="medium"'], ['model_reasoning_effort="medium"'], ['model_reasoning_effort="high"'], ['model_reasoning_effort="high"'], [], [],
    ]);
    f.env = { ...f.env, TEST_EVAL_TOOL_CALL: "1" } as typeof f.env;
    expect((await invoke(f, "run", "opencode", "fixture/model")).code).toBe(1);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 20_000);

for (const mode of ["normal", "signal"] as const) {
  test(`OpenCode eval ${mode} cleans children holding its output pipe open`, async () => {
    const f = fixture();
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const groups = () => existsSync(join(f.dir, "home/groups.jsonl")) ? readFileSync(join(f.dir, "home/groups.jsonl"), "utf8").trim().split("\n").map(Number) : [];
    const remaining = () => Bun.spawnSync(["ps", "-eo", "pgid=,comm="]).stdout.toString().trim().split("\n")
      .map(line => line.trim().split(/\s+/)).filter(row => groups().includes(Number(row[0])));
    try {
      await freeze(f);
      const cli = join(f.dir, "home/.local/bin/opencode");
      writeFileSync(cli, readFileSync(cli, "utf8").replace("prompt=sys.stdin.read()", `import ctypes,signal,subprocess,time
ctypes.CDLL(None).prctl(15,b'opencode',0,0,0)
subprocess.Popen(['python3','-c',"import ctypes,signal,time; ctypes.CDLL(None).prctl(15,b'opencode',0,0,0); signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(300)",'serve'])
with (Path.home()/'groups.jsonl').open('a') as log: log.write(str(os.getpgrp())+'\\n')
${mode === "signal" ? "time.sleep(300)" : ""}
prompt=sys.stdin.read()`));
      child = Bun.spawn(["setsid", "bash", "scripts/eval.sh", "run", "opencode", "fixture/model"], { cwd: f.dir, env: f.env, stdout: "ignore", stderr: "ignore" });
      for (let i = 0; i < 300 && groups().length === 0; i++) await Bun.sleep(10);
      expect(groups().length).toBeGreaterThan(0);
      if (mode === "signal") child.kill("SIGTERM");
      expect(await Promise.race([child.exited, Bun.sleep(4000).then(() => -999)])).toBe(mode === "normal" ? 0 : 143);
      for (let i = 0; i < 100 && remaining().length; i++) await Bun.sleep(10);
      expect(remaining()).toEqual([]);
      expect(groups().length).toBe(mode === "normal" ? 2 : 1);
    } finally {
      child?.kill("SIGKILL");
      for (const group of groups()) try { process.kill(-group, "SIGKILL"); } catch {}
      if (child) await child.exited;
      rmSync(f.dir, { recursive: true, force: true });
    }
  }, 15000);
}

function snapshotTree(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) Object.assign(out, snapshotTree(full, rel));
    else out[rel] = readFileSync(full, "utf8");
  }
  return out;
}

test("capture isolates from planted real desks, env keys and local broker, and returns made-up holdings", async () => {
  const f = fixture();
  const sysTmp = join(f.dir, "sys-tmp");
  mkdirSync(sysTmp, { recursive: true });
  let connections = 0;
  const listener = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener port.");
  const port = address.port;

  try {
    const homeDesk = join(f.dir, "home/.oml-desk");
    const dataDesk = join(f.dir, "data");
    mkdirSync(join(homeDesk, "notes"), { recursive: true });
    mkdirSync(join(dataDesk, "notes"), { recursive: true });
    mkdirSync(join(dataDesk, "sources/data"), { recursive: true });

    const markers = [
      "MARKER_HOME_CONFIG",
      "MARKER_HOME_OWNER",
      "MARKER_HOME_NOTE",
      "MARKER_HOME_IDEA",
      "MARKER_HOME_KEYFILE",
      "MARKER_DATA_CONFIG",
      "MARKER_DATA_OWNER",
      "MARKER_DATA_NOTE",
      "MARKER_DATA_IDEA",
      "MARKER_DATA_KEYFILE",
      "MARKER_DATA_FLEX",
      "MARKER_CHECKOUT_KEYFILE",
      "MARKER_ENV_FLEX_TOKEN",
      "MARKER_ENV_FLEX_QUERY",
      "MARKER_ENV_FLEX_TRADES",
      "MARKER_ENV_FRED_KEY",
      "MARKER_ENV_XAI_KEY",
      "MARKER_ENV_MARKETDATA_KEY",
    ];

    writeFileSync(join(homeDesk, "desk.config.json"), JSON.stringify({
      benchmark: "FICX", riskFreeRate: 0.03,
      budgets: { note: "MARKER_HOME_CONFIG" },
      marketdata: { dailyBudget: 0, reserveFloor: 0 },
      ibkr: { enabled: true, host: "127.0.0.1", port, clientId: 77, timeoutMs: 250 },
    }));
    writeFileSync(join(homeDesk, "owner.md"), "# Planted home owner\nMARKER_HOME_OWNER\n");
    writeFileSync(join(homeDesk, "notes/2026-12-20--home-planted.md"), "---\ntitle: Planted home note\ncreatedAt: 2026-12-20T10:00:00Z\nsource: interactive\nsymbols: [\"FICX\"]\nsources: []\n---\nMARKER_HOME_NOTE\n");
    writeFileSync(join(homeDesk, "ideas.jsonl"), JSON.stringify({
      id: "home-idea-1", createdAt: "2026-12-20T11:00:00Z", source: "interactive", origin: "owner",
      model: "fixture", symbol: "FICX", action: "buy", direction: "long", bucket: "active",
      horizonDays: 30, sizePctNav: 2, thesis: "MARKER_HOME_IDEA", invalidation: "FICX misses",
    }) + "\n");
    writeFileSync(join(homeDesk, ".env"), `FLEX_TOKEN=MARKER_HOME_KEYFILE\nIBKR_TWS_HOST=127.0.0.1\nIBKR_TWS_PORT=${port}\n`);

    writeFileSync(join(dataDesk, "desk.config.json"), JSON.stringify({
      benchmark: "FICY", riskFreeRate: 0.03, omlDir: "sources",
      budgets: { note: "MARKER_DATA_CONFIG" },
      marketdata: { dailyBudget: 0, reserveFloor: 0 },
      ibkr: { enabled: true, host: "127.0.0.1", port, clientId: 78, timeoutMs: 250 },
    }));
    writeFileSync(join(dataDesk, "owner.md"), "# Planted data owner\nMARKER_DATA_OWNER\n");
    writeFileSync(join(dataDesk, "notes/2026-12-20--data-planted.md"), "---\ntitle: Planted data note\ncreatedAt: 2026-12-20T10:00:00Z\nsource: interactive\nsymbols: [\"FICY\"]\nsources: []\n---\nMARKER_DATA_NOTE\n");
    writeFileSync(join(dataDesk, "ideas.jsonl"), JSON.stringify({
      id: "data-idea-1", createdAt: "2026-12-20T11:00:00Z", source: "interactive", origin: "owner",
      model: "fixture", symbol: "FICY", action: "buy", direction: "long", bucket: "active",
      horizonDays: 30, sizePctNav: 2, thesis: "MARKER_DATA_IDEA", invalidation: "FICY misses",
    }) + "\n");
    writeFileSync(join(dataDesk, ".env"), `FLEX_TOKEN=MARKER_DATA_KEYFILE\nIBKR_TWS_HOST=127.0.0.1\nIBKR_TWS_PORT=${port}\n`);
    writeFileSync(join(f.dir, ".env"), `FLEX_TOKEN=MARKER_CHECKOUT_KEYFILE\nIBKR_TWS_HOST=127.0.0.1\nIBKR_TWS_PORT=${port}\n`);
    writeFileSync(join(dataDesk, "sources/data/latest.xml"), `<FlexStatement accountId="MARKER_DATA_FLEX" currency="EUR" fromDate="2026-12-01" toDate="2026-12-20" whenGenerated="2026-12-20T20:00:00Z"><AccountInformation currency="EUR"/><EquitySummaryByReportDateInBase reportDate="2026-12-20" total="50000"/><ConversionRate fromCurrency="USD" toCurrency="EUR" rate="0.9" reportDate="2026-12-20"/><CashTransactions></CashTransactions><OpenPosition symbol="FICY" assetCategory="STK" currency="USD" position="100" positionValue="10000" fxRateToBase="0.9" markPrice="100" costBasisMoney="9000" fifoPnlUnrealized="1000" levelOfDetail="SUMMARY"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="41000"/></FlexStatement>`);

    writeFileSync(join(f.dir, "eval/cases/alpha/calls.json"), JSON.stringify([
      { name: "account", arguments: {} },
      { name: "whats_new", arguments: { peek: true } },
      { name: "read_notes", arguments: { limit: 20 } },
      { name: "scoreboard", arguments: { limit: 8 } },
    ], null, 2));

    const homeBefore = snapshotTree(homeDesk);
    const dataBefore = snapshotTree(dataDesk);

    f.env = {
      ...f.env,
      OML_DIR: join(dataDesk, "sources"),
      TMPDIR: sysTmp,
      FLEX_TOKEN: "MARKER_ENV_FLEX_TOKEN",
      FLEX_QUERY_ID: "MARKER_ENV_FLEX_QUERY",
      FLEX_TRADES_QUERY_ID: "MARKER_ENV_FLEX_TRADES",
      FRED_API_KEY: "MARKER_ENV_FRED_KEY",
      XAI_API_KEY: "MARKER_ENV_XAI_KEY",
      MARKETDATA_API_TOKEN: "MARKER_ENV_MARKETDATA_KEY",
      IBKR_TWS_HOST: "127.0.0.1",
      IBKR_TWS_PORT: String(port),
    } as typeof f.env;

    const captured = await invoke(f, "capture", "alpha");
    expect(captured).toEqual({ code: 0, stdout: "captured alpha: 4 outputs, 0 unavailable\n", stderr: "" });
    expect(connections).toBe(0);

    const evidenceDir = join(f.dir, "eval/cases/alpha/evidence");
    const evidenceTree = snapshotTree(evidenceDir);
    const combined = [captured.stdout, captured.stderr, ...Object.values(evidenceTree)].join("\n");
    for (const marker of markers) {
      expect(combined).not.toContain(marker);
    }

    expect(snapshotTree(homeDesk)).toEqual(homeBefore);
    expect(snapshotTree(dataDesk)).toEqual(dataBefore);
    expect(readdirSync(sysTmp)).toEqual([]);

    const meta = JSON.parse(evidenceTree["capture.json"]!);
    expect(meta.desk).toBe("made-up");

    const accountReply = JSON.parse(evidenceTree["01-account.json"]!);
    expect(accountReply.response.isError).not.toBe(true);
    const accountData = JSON.parse(accountReply.response.content[0].text);
    const symbols = accountData.holdings.map((h: { symbol: string }) => h.symbol);
    expect(symbols).toEqual(expect.arrayContaining(["AAA", "BBB", "CCC", "DDD"]));
    expect(symbols).not.toContain("FICX");
    expect(symbols).not.toContain("FICY");
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    rmSync(f.dir, { recursive: true, force: true });
  }
}, 25_000);

test("capture passes only the allow-listed environment to the generator and server and cleans temp folders", async () => {
  const f = fixture();
  const sysTmp = join(f.dir, "sys-tmp");
  mkdirSync(sysTmp, { recursive: true });
  try {
    // Replace symlinked src and demo-data with tiny probes that still run the real generator.
    rmSync(join(f.dir, "src"));
    rmSync(join(f.dir, "scripts/demo-data.ts"));
    mkdirSync(join(f.dir, "src"), { recursive: true });
    const genLog = join(f.dir, "gen-env.json");
    writeFileSync(join(f.dir, "scripts/demo-data.ts"), `
import { writeFileSync } from "node:fs";
import { generateDemoData } from ${JSON.stringify(join(root, "scripts/demo-data.ts"))};
writeFileSync(${JSON.stringify(genLog)}, JSON.stringify(process.env));
generateDemoData(process.argv[2]);
`);
    writeFileSync(join(f.dir, "src/server.ts"), `
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "env-probe", version: "1.0" });
server.registerTool("read_notes", { description: "probe", inputSchema: {} }, async () => {
  const cfg = JSON.parse(readFileSync(join(process.env.DESK_DATA_DIR!, "desk.config.json"), "utf8"));
  const child = Bun.spawnSync([process.execPath, "-e", "console.log(JSON.stringify(Object.keys(process.env)))"], { env: process.env });
  return { content: [{ type: "text", text: JSON.stringify({ env: process.env, childKeys: JSON.parse(child.stdout.toString()), ibkr: cfg.ibkr, marketdata: cfg.marketdata }) }] };
});
await server.connect(new StdioServerTransport());
`);
    // Bun loads this file by itself for a program started in the checkout.
    writeFileSync(join(f.dir, ".env"), "FLEX_TOKEN=planted-checkout\nFLEX_TRADES_QUERY_ID=planted-checkout\nMARKETDATA_API_TOKEN=planted-checkout\n");

    const baseEnv: Record<string, string | undefined> = {
      ...f.env,
      TMPDIR: sysTmp,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TZ: "UTC",
      USER: "planted-user",
      LOGNAME: "planted-logname",
      SHELL: "/bin/sh",
      TERM: "xterm-256color",
      FLEX_TOKEN: "planted-flex",
      FLEX_QUERY_ID: "planted-query",
      FRED_API_KEY: "planted-fred",
      XAI_API_KEY: "planted-xai",
      DESK_IBKR_CLIENT_ID: "99",
      EXTRA_SECRET_VAR: "planted-extra",
    };
    delete baseEnv.MARKETDATA_API_TOKEN;
    f.env = baseEnv as typeof f.env;

    const withoutToken = await invoke(f, "capture", "alpha");
    expect(withoutToken).toEqual({ code: 0, stdout: "captured alpha: 1 outputs, 0 unavailable\n", stderr: "" });
    const genWithout = JSON.parse(readFileSync(genLog, "utf8"));
    const probeWithout = JSON.parse(JSON.parse(readFileSync(join(f.dir, "eval/cases/alpha/evidence/01-read_notes.json"), "utf8")).response.content[0].text);
    const expectedKeys = ["BUN_OPTIONS", "DESK_DATA_DIR", "DESK_DEMO", "DESK_ENV_FILE", "HOME", "LANG", "LC_ALL", "OML_DIR", "PATH", "TMPDIR", "TZ"];
    expect(Object.keys(genWithout).sort()).toEqual(expectedKeys);
    expect(Object.keys(probeWithout.env).sort()).toEqual(expectedKeys);
    expect(probeWithout.childKeys.sort()).toEqual(expectedKeys);
    expect(probeWithout.env.DESK_DEMO).toBe("1");
    expect(probeWithout.env.DESK_ENV_FILE).toBe("/dev/null");
    expect(probeWithout.env.OML_DIR).toBe(join(probeWithout.env.DESK_DATA_DIR, "sources"));
    const sandboxWithout = dirname(probeWithout.env.HOME);
    expect(dirname(probeWithout.env.DESK_DATA_DIR)).toBe(sandboxWithout);
    expect(dirname(probeWithout.env.TMPDIR)).toBe(sandboxWithout);
    expect(sandboxWithout.startsWith(sysTmp)).toBe(true);
    expect(existsSync(sandboxWithout)).toBe(false);
    expect(probeWithout.ibkr.enabled).toBe(false);
    expect(probeWithout.marketdata.dailyBudget).toBe(0);
    expect(readdirSync(sysTmp)).toEqual([]);

    f.env = { ...baseEnv, MARKETDATA_API_TOKEN: "INVENTED_MD_TOKEN" } as typeof f.env;
    const withToken = await invoke(f, "capture", "beta");
    expect(withToken).toEqual({ code: 0, stdout: "captured beta: 1 outputs, 0 unavailable\n", stderr: "" });
    const genWith = JSON.parse(readFileSync(genLog, "utf8"));
    const probeWith = JSON.parse(JSON.parse(readFileSync(join(f.dir, "eval/cases/beta/evidence/01-read_notes.json"), "utf8")).response.content[0].text);
    const expectedWithToken = [...expectedKeys, "MARKETDATA_API_TOKEN"].sort();
    expect(Object.keys(genWith).sort()).toEqual(expectedWithToken);
    expect(Object.keys(probeWith.env).sort()).toEqual(expectedWithToken);
    expect(probeWith.env.MARKETDATA_API_TOKEN).toBe("INVENTED_MD_TOKEN");
    expect(probeWith.ibkr.enabled).toBe(false);
    expect(probeWith.marketdata.dailyBudget).toBe(200);
    expect(existsSync(dirname(probeWith.env.HOME))).toBe(false);
    expect(readdirSync(sysTmp)).toEqual([]);

    // Failure cleanup: a write tool aborts capture after creating the sandbox.
    rmSync(join(f.dir, "eval/cases/beta/evidence"), { recursive: true, force: true });
    writeFileSync(join(f.dir, "eval/cases/beta/calls.json"), '[{"name":"write_note","arguments":{"title":"Synthetic","body":"Refused"}}]');
    const failed = await invoke(f, "capture", "beta");
    expect(failed.code).toBe(1);
    expect(existsSync(join(f.dir, "eval/cases/beta/evidence"))).toBe(false);
    expect(readdirSync(sysTmp)).toEqual([]);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 25_000);

test("run refuses repo evidence without made-up desk marker but still replays an explicit pack", async () => {
  const f = fixture();
  try {
    for (const name of ["alpha", "beta"]) {
      const ev = join(f.dir, "eval/cases", name, "evidence");
      mkdirSync(ev, { recursive: true });
      writeFileSync(join(ev, "capture.json"), JSON.stringify({ startedAt: "2026-12-20T10:00:00Z", outputs: 1, unavailable: 0 }));
      writeFileSync(join(ev, "01-read_notes.json"), JSON.stringify({ request: { name: "read_notes", arguments: { limit: 1 } }, response: { content: [{ type: "text", text: '{"notes":[]}' }] } }));
    }
    // Naming the repository's own folder as the pack is no way around the refusal, nor is a pack that links into it.
    const ownCase = join(f.dir, "eval/cases/alpha"), linked = (name: string, link: (dir: string) => void) => {
      const dir = join(f.dir, name);
      mkdirSync(join(dir, "cases"), { recursive: true });
      writeFileSync(join(dir, "owner.md"), "# Linking pack owner\n");
      link(dir);
      return ["default", dir];
    };
    const plainCase = (dir: string) => {
      mkdirSync(join(dir, "cases/one"));
      for (const file of ["question.md", "context.md"]) writeFileSync(join(dir, "cases/one", file), "Synthetic.\n");
      return join(dir, "cases/one/evidence");
    };
    symlinkSync(join(f.dir, "eval"), join(f.dir, "link-to-eval"));
    const packs = [[], ["default", join(f.dir, "eval")], ["default", join(f.dir, "link-to-eval")],
      linked("linked-cases", dir => { rmSync(join(dir, "cases"), { recursive: true }); symlinkSync(join(f.dir, "eval/cases"), join(dir, "cases")); }),
      linked("linked-case", dir => symlinkSync(ownCase, join(dir, "cases/alpha"))),
      linked("linked-evidence", dir => symlinkSync(join(ownCase, "evidence"), plainCase(dir))),
      // Also when the pack calls itself made-up: only the mark beside the real file counts.
      ...[{ outputs: 1 }, { outputs: 1, desk: "made-up" }].map((capture, i) => linked(`linked-file-${i}`, dir => {
        const evidence = plainCase(dir);
        mkdirSync(evidence);
        writeFileSync(join(evidence, "capture.json"), JSON.stringify(capture));
        symlinkSync(join(ownCase, "evidence/01-read_notes.json"), join(evidence, "01-read_notes.json"));
      }))];
    for (const named of packs) {
      const refused = await invoke(f, "run", "codex", "fixture-model", ...named);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("real account");
      expect(refused.stderr).toContain("evidence");
    }
    expect(existsSync(join(f.dir, "home/invocations.jsonl"))).toBe(false);
    expect(existsSync(join(f.dir, "data/eval"))).toBe(false);

    // An explicit pack directory without the desk marker still runs.
    const pack = join(f.dir, "external-pack");
    mkdirSync(join(pack, "cases/gamma/evidence"), { recursive: true });
    writeFileSync(join(pack, "owner.md"), "# External pack owner\n");
    writeFileSync(join(pack, "cases/gamma/question.md"), "Synthetic pack question.\n");
    writeFileSync(join(pack, "cases/gamma/context.md"), "Synthetic pack context.\n");
    writeFileSync(join(pack, "cases/gamma/evidence/capture.json"), JSON.stringify({ startedAt: "2026-12-20T10:00:00Z", outputs: 1, unavailable: 0 }));
    writeFileSync(join(pack, "cases/gamma/evidence/01-read_notes.json"), JSON.stringify({ request: { name: "read_notes", arguments: { limit: 1 } }, response: { content: [{ type: "text", text: '{"notes":[]}' }] } }));
    const allowed = await invoke(f, "run", "codex", "fixture-model", "default", pack);
    expect(allowed.code).toBe(0);
    expect(existsSync(join(f.dir, "home/invocations.jsonl"))).toBe(true);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
}, 20_000);

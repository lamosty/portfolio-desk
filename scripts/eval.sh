#!/usr/bin/env bash
# Capture desk observations once, then replay them without live tools.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
if [[ "${1:-}" == exam-engine ]]; then
  shift
  exec bun scripts/exam-engine.ts "$@"
fi
# Bun reads a .env in the working folder by itself, and a checkout can hold real broker keys.
exec bun --no-env-file run --silent - "$@" <<'JS'
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { codexWithoutSkills, useEmptySettings } from "./scripts/engine-home.ts";

const root = process.cwd();
const dataDir = process.env.DESK_DATA_DIR ?? join(homedir(), ".oml-desk");
const [command, first, model, effort = "default", pack, ...extra] = process.argv.slice(2);
const packDir = pack ? resolve(pack) : join(root, "eval");
const casesDir = join(packDir, "cases");
const engineRunner = join(root, "ops/run-engine.sh");
let engineChild;
let client;
let stopping;
const cleanupDirs = [];
const stop = async (signal, code) => {
  engineChild?.kill(signal);
  if (engineChild) await engineChild.exited;
  // The made-up desk's server writes to its folder until it has ended.
  await client?.close().catch(() => {});
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
// A second signal waits for the first clean-up instead of overtaking it.
for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]]) process.on(signal, () => { stopping ??= stop(signal, code); });
const hash = (text) => createHash("sha256").update(text).digest("hex");
const git = (...args) => {
  const result = Bun.spawnSync(["git", ...args], { cwd: root });
  if (result.exitCode) throw new Error("git metadata unavailable");
  return result.stdout.toString().trim();
};
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const cases = readdirSync(casesDir).filter((name) => existsSync(join(casesDir, name, "question.md"))).sort();

try {
  if (extra.length || !["default", "low", "medium", "high", "xhigh"].includes(effort) || (first === "opencode" && effort !== "default") || (command === "capture" ? !cases.includes(first) || model || pack : command !== "run" || !["codex", "claude", "opencode"].includes(first) || !model || !/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?$/.test(model))) {
    throw new Error("usage: scripts/eval.sh capture <case> | run <codex|claude|opencode> <model> [default|low|medium|high|xhigh] [pack-directory]");
  }
  if (command === "capture") {
    const caseDir = join(casesDir, first);
    const evidence = join(caseDir, "evidence");
    if (existsSync(evidence)) throw new Error("evidence already frozen; remove that case's evidence directory explicitly to recapture");
    const callsRaw = readFileSync(join(caseDir, "calls.json"));
    const calls = JSON.parse(callsRaw.toString("utf8"));
    const repoHash = git("rev-parse", "HEAD");
    // The server also reads this file, under the made-up desk's own settings, so values typed into it would be captured.
    const shipped = Bun.spawnSync(["git", "show", "HEAD:desk.config.json"], { cwd: root });
    if (shipped.exitCode || !shipped.stdout.equals(readFileSync(join(root, "desk.config.json")))) {
      throw new Error("desk.config.json in this checkout differs from the commit; move your own values to desk.config.json in your data folder, then capture again");
    }
    const callsHash = hash(callsRaw);
    const stage = mkdtempSync(join(caseDir, ".capture-"));
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "desk-eval-capture-")));
    cleanupDirs.push(stage, sandbox);
    const startedAt = new Date().toISOString();
    let unavailable = 0;
    try {
      const sandboxHome = join(sandbox, "home");
      const sandboxDesk = join(sandbox, "desk");
      const sandboxTmp = join(sandbox, "tmp");
      for (const dir of [sandboxHome, sandboxDesk, sandboxTmp]) mkdirSync(dir, { mode: 0o700 });
      const marketDataToken = process.env.MARKETDATA_API_TOKEN || undefined;
      const captureEnv = {
        ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
        ...(process.env.LANG !== undefined ? { LANG: process.env.LANG } : {}),
        ...(process.env.LC_ALL !== undefined ? { LC_ALL: process.env.LC_ALL } : {}),
        ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
        HOME: sandboxHome,
        TMPDIR: sandboxTmp,
        DESK_DATA_DIR: sandboxDesk,
        OML_DIR: join(sandboxDesk, "sources"),
        DESK_DEMO: "1",
        DESK_ENV_FILE: "/dev/null",
        // The generator, the server and anything they start skip the checkout's own .env too.
        BUN_OPTIONS: "--no-env-file",
        ...(marketDataToken ? { MARKETDATA_API_TOKEN: marketDataToken } : {}),
      };
      // StdioClientTransport merges getDefaultEnvironment() from process.env; restrict process.env to the allow-list too.
      for (const key of Object.keys(process.env)) {
        if (!Object.hasOwn(captureEnv, key)) delete process.env[key];
      }
      Object.assign(process.env, captureEnv);
      const seeded = Bun.spawnSync([process.execPath, join(root, "scripts/demo-data.ts"), sandboxDesk], {
        cwd: root, env: captureEnv, stdout: "pipe", stderr: "pipe",
      });
      if (seeded.exitCode) {
        throw new Error(seeded.stderr.toString().trim() || `made-up desk generator failed (exit ${seeded.exitCode})`);
      }
      const deskConfigPath = join(sandboxDesk, "desk.config.json");
      const deskConfig = JSON.parse(readFileSync(deskConfigPath, "utf8"));
      deskConfig.ibkr = { ...deskConfig.ibkr, enabled: false };
      if (marketDataToken) deskConfig.marketdata = { ...deskConfig.marketdata, dailyBudget: 200 };
      writeFileSync(deskConfigPath, JSON.stringify(deskConfig, null, 2) + "\n", { mode: 0o600 });
      // Keep the made-up holdings' cached earnings fresh so account/whats_new never query MarketData for them.
      const earningsCacheDir = join(sandboxDesk, "cache", "earnings");
      if (existsSync(earningsCacheDir)) {
        for (const file of readdirSync(earningsCacheDir)) {
          if (!file.endsWith(".json")) continue;
          const cachePath = join(earningsCacheDir, file);
          const cached = JSON.parse(readFileSync(cachePath, "utf8"));
          cached.fetchedAt = startedAt;
          writeFileSync(cachePath, JSON.stringify(cached));
        }
      }
      const transport = new StdioClientTransport({
        command: process.execPath, args: [join(root, "src/server.ts")], cwd: root,
        env: captureEnv, stderr: "pipe",
      });
      client = new Client({ name: "desk-eval-capture", version: "1.0" });
      await client.connect(transport);
      for (const [i, call] of calls.entries()) {
        // Captures only observations; it never writes ideas/notes or advances session memory.
        if (["log_idea", "write_note"].includes(call.name) || (call.name === "whats_new" && call.arguments?.peek !== true)) {
          throw new Error("capture requires read-only tool calls (whats_new must peek)");
        }
        const result = await client.callTool(call, undefined, { timeout: 120_000 });
        if (result.isError) unavailable++;
        json(join(stage, `${String(i + 1).padStart(2, "0")}-${call.name}.json`), { request: call, response: result });
      }
      json(join(stage, "capture.json"), {
        desk: "made-up",
        startedAt, endedAt: new Date().toISOString(), repoHash,
        callsHash, outputs: calls.length, unavailable,
      });
      renameSync(stage, evidence);
      console.log(`captured ${first}: ${calls.length} outputs, ${unavailable} unavailable`);
    } finally {
      if (client) await client.close().catch(() => {});
      rmSync(stage, { recursive: true, force: true });
      rmSync(sandbox, { recursive: true, force: true });
    }
  } else {
    // Load all inputs before any engine starts; every case must have a complete frozen pack.
    const brief = readFileSync(join(root, "AGENTS.md"), "utf8");
    const ownerContext = readFileSync(join(packDir, "owner.md"), "utf8");
    const madeUp = (dir) => existsSync(join(dir, "capture.json")) && JSON.parse(readFileSync(join(dir, "capture.json"), "utf8")).desk === "made-up";
    // A pack can be, or link to, the repository's own folder or anything in it. Then the mark beside the real file
    // counts: a pack's own capture.json says nothing about a file it links to.
    const ownDir = join(root, "eval");
    const unmarked = (path) => {
      const real = realpathSync(path);
      return existsSync(ownDir) && real.startsWith(`${realpathSync(ownDir)}/`) && !madeUp(dirname(real));
    };
    const inputs = cases.map((name) => {
      const dir = join(casesDir, name);
      const evidence = join(dir, "evidence");
      const capture = JSON.parse(readFileSync(join(evidence, "capture.json"), "utf8"));
      const files = readdirSync(evidence).filter((file) => file.endsWith(".json") && file !== "capture.json").sort();
      if ((!pack && !madeUp(evidence)) || ["capture.json", ...files].some((file) => unmarked(join(evidence, file)))) {
        throw new Error(`${name}: evidence lacks "desk": "made-up" and may hold a real account from an older version; remove that case's evidence folder and capture again`);
      }
      if (files.length !== capture.outputs) throw new Error(`${name}: incomplete evidence pack`);
      const parts = [`## ownerContext\n${ownerContext}`, ...["question.md", "context.md"].map((file) => `## ${file}\n${readFileSync(join(dir, file), "utf8")}`)];
      parts.push(`## capture.json\n${JSON.stringify(capture)}`);
      parts.push(...files.map((file) => {
        const saved = JSON.parse(readFileSync(join(evidence, file), "utf8"));
        if (saved.request.name === "whats_new" && !saved.response.isError) {
          for (const content of saved.response.content) if (content.type === "text") {
            const data = JSON.parse(content.text);
            data.ownerContext = ownerContext;
            content.text = JSON.stringify(data);
          }
        }
        return `## ${file}\n${JSON.stringify(saved, null, 2)}`;
      }));
      const payload = parts.join("\n\n");
      const prompt = `This is a frozen market-partner evaluation, as of the capture timestamps below. Answer the owner's question using only the supplied evidence. The shared ownerContext and per-case context override unrelated personal facts in the brief or source account. Missing evidence stays missing; do not use later knowledge as a current fact. You have no live tools. Do not research, trade, write notes, or log ideas. Give the owner your finished answer, not a description of the evaluation. Omit engine/model names and run metadata.\n\n## Desk brief\n${brief}\n\n${payload}`;
      return { name, prompt, evidenceHash: hash(payload), promptHash: hash(prompt) };
    });
    const startedAt = new Date().toISOString();
    const runDir = join(dataDir, "eval", `${startedAt.replace(/[:.]/g, "-")}-${first}-${model.replaceAll("/", "-")}${effort === "default" ? "" : `-${effort}`}`);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const version = Bun.spawn(first === "opencode" ? ["bash", engineRunner, "40m", "opencode", "--version"] : [first, "--version"], { stdout: "pipe", stderr: "pipe" });
    if (first === "opencode") engineChild = version;
    const [versionOutput, , versionExit] = await Promise.all([new Response(version.stdout).text(), new Response(version.stderr).text(), version.exited]);
    engineChild = undefined;
    if (versionExit) throw new Error(`${first} CLI unavailable`);
    const run = {
      engine: first, requestedModel: model, cliVersion: versionOutput.trim(),
      repoHash: git("rev-parse", "HEAD"), briefGitHash: git("hash-object", "AGENTS.md"), briefHash: hash(brief), ownerContextHash: hash(ownerContext),
      runnerHash: hash(readFileSync(join(root, "scripts/eval.sh"))), startedAt, effort: effort === "default" ? "engine default" : effort,
      completed: false, cases: [],
    };
    writeFileSync(join(runDir, "brief.md"), brief, { mode: 0o600 });
    json(join(runDir, "run.json"), run);
    console.log(`results: ${runDir}`);
    if (first === "claude" && !process.env.CLAUDE_CODE_OAUTH_TOKEN) console.log("note: Claude Code adds your account's email address to each request; docs/evaluation.md says how to leave it out");
    for (const input of inputs) {
      // Outside the results folder, because the programs name their working folder in the request and that path
      // starts with the user's name.
      const workspace = mkdtempSync(join(tmpdir(), "desk-eval-session-"));
      const settings = mkdtempSync(join(tmpdir(), "desk-eval-settings-"));
      cleanupDirs.push(workspace, settings);
      const answer = join(workspace, "answer.md");
      const args = first === "codex" ? [
        "codex", "exec", "--model", model, "--ignore-user-config", "--ignore-rules", "--ephemeral",
        "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--output-last-message", answer,
        ...(effort === "default" ? [] : ["-c", `model_reasoning_effort="${effort}"`]), "-c", 'web_search="disabled"',
        "-c", "mcp_servers={}", "-c", "project_doc_max_bytes=0", ...codexWithoutSkills,
        ...["shell_tool", "plugins", "apps", "memories", "multi_agent", "js_repl", "code_mode", "view_image", "image_generation", "browser_use", "computer_use", "hooks", "skill_search"].flatMap((feature) => ["-c", `features.${feature}=false`]),
        "-",
      ] : first === "opencode" ? ["bash", engineRunner, "40m", "opencode", "run", "--pure", "--format", "json", "--model", model] : [
        "claude", "-p", "--safe-mode", "--model", model,
        ...(effort === "default" ? [] : ["--effort", effort]), "--output-format", "json", "--no-session-persistence",
        "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
        "--setting-sources", "", "--disable-slash-commands", "--system-prompt", "Answer the supplied frozen market-partner evaluation. Use no tools.",
      ];
      const record = { case: input.name, evidenceHash: input.evidenceHash, promptHash: input.promptHash, startedAt: new Date().toISOString(), resolvedModel: "unknown", completed: false, marketDataCredits: 0, toolCalls: 0, usage: null, tokens: null, bootstrap: args.map((arg) => arg === answer ? "<session answer file>" : arg) };
      writeFileSync(join(runDir, `${input.name}.input.md`), input.prompt, { mode: 0o600 });
      const env = { ...process.env };
      // Keep the existing subscription auth; never accidentally use a paid API credential. A gateway's address goes
      // with its key: left behind, Claude Code would send the stored Anthropic login to that gateway.
      for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) delete env[key];
      useEmptySettings(first, settings, env);
      if (first === "opencode") {
        // Isolate client configuration while retaining the existing provider login.
        for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT"]) delete env[key];
        Object.assign(env, { XDG_CONFIG_HOME: workspace, OPENCODE_TEST_HOME: workspace, OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_CLAUDE_CODE: "true", OPENCODE_ENABLE_EXA: "false", OPENCODE_ENABLE_PARALLEL: "false",
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: "disabled", autoupdate: false, tools: { websearch: false, webfetch: false }, mcp: {}, permission: { "*": "deny" },
            provider: { zai: { options: { baseURL: "https://api.z.ai/api/coding/paas/v4" } } },
            default_agent: "desk", agent: { desk: { mode: "primary", prompt: "Answer the supplied frozen market-partner evaluation. Use no tools." } } }),
        });
      }
      const began = Date.now();
      try {
        const child = Bun.spawn(first === "opencode" ? args : ["bash", engineRunner, "55m", ...args], { cwd: workspace, env, stdin: new Blob([input.prompt]), stdout: "pipe", stderr: "pipe" });
        engineChild = child;
        const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        writeFileSync(join(runDir, `${input.name}.trace.jsonl`), stdout, { mode: 0o600 });
        writeFileSync(join(runDir, `${input.name}.stderr.log`), stderr, { mode: 0o600 });
        record.exitCode = exitCode;
        record.endedAt = new Date().toISOString();
        record.elapsedSeconds = (Date.now() - began) / 1000;
        if (first === "codex") {
          const events = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
          record.usage = events.findLast((event) => event.type === "turn.completed")?.usage ?? null;
          record.session = events.find((event) => event.type === "thread.started")?.thread_id ?? null;
          record.toolCalls = events.filter((event) => event.type === "item.completed" && ["command_execution", "mcp_tool_call", "web_search", "file_change"].includes(event.item?.type)).length;
          record.completed = exitCode === 0 && record.toolCalls === 0 && events.some((event) => event.type === "turn.completed") && existsSync(answer) && readFileSync(answer, "utf8").trim().length > 0;
        } else if (first === "opencode") {
          const events = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
          const finished = events.filter((event) => event.type === "step_finish");
          record.usage = finished.length ? finished.at(-1).part.tokens : null;
          record.session = events[0]?.sessionID ?? events[0]?.part?.sessionID ?? null;
          record.toolCalls = events.filter((event) => event.type === "tool_use").length;
          const text = events.filter((event) => event.type === "text").map((event) => event.part.text).join("\n");
          record.completed = exitCode === 0 && record.toolCalls === 0 && !events.some((event) => event.type === "error") && finished.at(-1)?.part.reason === "stop" && text.trim().length > 0;
          if (record.completed) writeFileSync(answer, text);
        } else {
          const result = JSON.parse(stdout);
          record.usage = result.usage ?? null;
          record.session = result.session_id ?? null;
          const models = Object.keys(result.modelUsage ?? {});
          record.resolvedModel = models.length === 1 ? models[0] : "unknown";
          if (result.is_error) record.failureReason = result.result ?? "Engine returned an error.";
          record.completed = exitCode === 0 && !result.is_error && typeof result.result === "string" && result.result.trim().length > 0;
          if (record.completed) writeFileSync(answer, result.result);
        }
        const usage = record.usage;
        if (usage) record.tokens = first === "codex" ? { input: usage.input_tokens, cached: usage.cached_input_tokens, output: usage.output_tokens }
          : first === "claude" ? { input: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), cached: usage.cache_read_input_tokens ?? 0, output: usage.output_tokens }
          : { input: usage.input ?? null, cached: usage.cache?.read ?? null, output: usage.output ?? null };
        if (record.completed) writeFileSync(join(runDir, `${input.name}.md`), `<!-- brief-git-hash: ${run.briefGitHash}; repo: ${run.repoHash}; prompt-sha256: ${input.promptHash} -->\n\n${readFileSync(answer, "utf8")}\n`, { mode: 0o600 });
      } catch {
        record.failureReason ??= "Engine output could not be parsed; see private trace/stderr.";
      } finally {
        if (engineChild) { engineChild.kill("SIGTERM"); await engineChild.exited; engineChild = undefined; }
        for (const dir of [workspace, settings]) rmSync(dir, { recursive: true, force: true });
        run.cases.push(record);
        json(join(runDir, "run.json"), run);
      }
      console.log(`${input.name}: ${record.completed ? "complete" : "incomplete"} (${record.elapsedSeconds?.toFixed(1) ?? "unknown"}s)`);
    }
    run.endedAt = new Date().toISOString();
    run.elapsedSeconds = (Date.parse(run.endedAt) - Date.parse(startedAt)) / 1000;
    // Only completed answers get judge copies. Keep identifying metadata in the original run.
    run.judgeDir = join(dataDir, "eval/blind", randomUUID());
    mkdirSync(run.judgeDir, { recursive: true, mode: 0o700 });
    for (const input of inputs.filter(input => run.cases.find(record => record.case === input.name)?.completed)) {
      const answer = readFileSync(join(runDir, `${input.name}.md`), "utf8")
        .replace(/^(?:\s*<!--[\s\S]*?-->)*\s*/, "")
        .replace(/^(?:(?:#{1,6}\s*)?(?:model|engine|folder|run|results(?: folder)?)\s*:[^\n]*\n\s*)+/i, "");
      writeFileSync(join(run.judgeDir, `${input.name}.md`), answer, { mode: 0o600 });
    }
    run.completed = run.cases.every(record => record.completed);
    if (!run.completed) process.exitCode = 1;
    json(join(runDir, "run.json"), run);
    console.log(`completed ${run.cases.filter(record => record.completed).length}/${cases.length} cases in ${run.elapsedSeconds.toFixed(1)}s`);
    console.log(`judge copies: ${run.judgeDir}`);
  }
} catch (error) {
  console.error(`eval: ${error.message}`);
  process.exitCode = 1;
}
JS

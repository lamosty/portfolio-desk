import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { codexWithoutSkills, useEmptySettings } from "./engine-home";
import { privateRead, replayCoverage, savePrivate, type Choice } from "./exam-core";

export type EngineInput = {
  choice: Choice; directory: string; instructions: string; prompt: string; root: string;
  replay?: { caseFile: string; catalogFile: string; trace: string; asOf: string; gatesDir: string };
};
export function replayReady(init: any) {
  return init?.type === "system" && init.subtype === "init"
    && ["desk", "coplora"].every(name => init.mcp_servers?.some((s: any) => s.name === name && s.status === "connected"))
    && Array.isArray(init.tools) && init.tools.some((t: string) => t.startsWith("mcp__desk__") || t === "ToolSearch")
    && init.tools.every((t: string) => t.startsWith("mcp__desk__") || t.startsWith("mcp__coplora__") || t === "ToolSearch");
}
export async function runExamEngine(input: EngineInput) {
  const { choice, directory, root, replay } = input;
  const workspace = mkdtempSync(join(directory, ".session-"));
  const answerFile = join(directory, "answer.md");
  const mcpServers = replay ? Object.fromEntries(["desk", "coplora"].map(name => [name, {
    command: process.execPath, args: [join(root, "scripts/exam-replay-mcp.ts"), replay.caseFile, replay.catalogFile, replay.trace, name],
  }])) : {};
  const claudeReplay = choice.engine === "claude" && replay;
  // The isolated workspace has no project scripts. Point the installed hook at this runtime.
  const settings = claudeReplay ? readFileSync(join(root, "ops/desk-gates-settings.json"), "utf8").replaceAll("$CLAUDE_PROJECT_DIR", "$DESK_GATES_ROOT")
    : '{"disableAllHooks":true}';
  const args = choice.engine === "claude" ? [
    // Safe mode suppresses even explicitly configured MCPs. Isolate settings
    // explicitly for replay; retain safe mode for the tool-free judge path.
    "claude", "-p", ...(replay ? [] : ["--safe-mode"]), "--model", choice.model, "--effort", choice.effort,
    "--output-format", replay ? "stream-json" : "json", ...(replay ? ["--verbose"] : ["--no-session-persistence"]), "--tools", "", "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers }), ...(replay ? ["--allowedTools", "mcp__desk", "mcp__coplora"] : []),
    "--setting-sources", "", "--settings", settings, "--disable-slash-commands", "--system-prompt", input.instructions,
  ] : [
    "codex", "exec", "--model", choice.model, "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
    "--sandbox", "read-only", "--json", "--output-last-message", answerFile, "-c", `model_reasoning_effort=${JSON.stringify(choice.effort)}`,
    "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", ...codexWithoutSkills,
    ...["shell_tool", "plugins", "apps", "memories", "multi_agent", "js_repl", "code_mode", "view_image", "image_generation", "browser_use", "computer_use", "hooks", "skill_search"].flatMap(f => ["-c", `features.${f}=false`]),
    "-c", `mcp_servers={${Object.entries(mcpServers).map(([name, cfg]) => `${name}={command=${JSON.stringify(cfg.command)},args=${JSON.stringify(cfg.args)},tool_timeout_sec=120,default_tools_approval_mode="approve"}`).join(",")}}`, "-",
  ];
  // Keep subscription authentication, remove API routes and inherited job hooks.
  const env = { ...process.env };
  // A scheduler started at boot has no login PATH; the Codex CLI is a Node script and node may live only on fnm's
  // default alias. Without it judges can exit 127. Same folders as scripts/run-job.sh.
  const home = homedir();
  // Appended, so a PATH the caller set still wins.
  env.PATH = [env.PATH, join(home, ".local/bin"), join(home, ".bun/bin"), join(home, ".local/share/fnm/aliases/default/bin")].filter(Boolean).join(":");
  for (const key of Object.keys(env)) if (/^(?:OPENAI_API_KEY|CODEX_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDECODE|DESK_JOB_.*|DESK_TELEGRAM_.*)$/.test(key)) delete env[key];
  const engineSettings = mkdtempSync(join(tmpdir(), "desk-exam-settings-"));
  useEmptySettings(choice.engine, engineSettings, env);
  if (claudeReplay) Object.assign(env, { DESK_GATES: "reply", DESK_GATES_ROOT: root,
    DESK_GATES_NOW: claudeReplay.asOf, DESK_GATES_DIR: claudeReplay.gatesDir });
  writeFileSync(join(directory, "instructions.md"), input.instructions, { mode: 0o600, flag: "wx" });
  writeFileSync(join(directory, "input.md"), input.prompt, { mode: 0o600, flag: "wx" });
  const started = Date.now();
  const record: any = { engine: choice.engine, requestedModel: choice.model, effort: choice.effort, resolvedModel: "unknown", startedAt: new Date(started).toISOString(), completed: false, usage: null,
    bootstrap: args.map(a => a === input.instructions ? "<released instructions>" : a), workspace };
  savePrivate(join(directory, "run.json"), record);
  const child = Bun.spawn(["bash", join(root, "ops/run-engine.sh"), "55m", ...args], {
    cwd: workspace, env, stdin: new Blob([choice.engine === "codex" ? `${input.instructions}\n\n${input.prompt}` : input.prompt]), stdout: "pipe", stderr: "pipe",
  });
  record.pid = child.pid; savePrivate(join(directory, "run.json"), record);
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
  try {
    let init: any, bootstrapFailed = false;
    const stdoutText = async () => {
      if (choice.engine !== "claude" || !replay) return new Response(child.stdout).text();
      const reader = child.stdout.getReader(), decoder = new TextDecoder(); let all = "", pending = "";
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        const chunk = decoder.decode(value, { stream: true }); all += chunk; pending += chunk;
        let end: number;
        while ((end = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          let event: any; try { event = JSON.parse(line); } catch { continue; }
          if (event.type === "system" && event.subtype === "init") {
            init = event;
            record.replayReady = replayReady(init);
            if (!record.replayReady) { bootstrapFailed = true; stop(); }
          }
        }
      }
      return all + decoder.decode();
    };
    const [stdout, stderr, exitCode] = await Promise.all([stdoutText(), new Response(child.stderr).text(), child.exited]);
    writeFileSync(join(directory, "trace.jsonl"), stdout, { mode: 0o600, flag: "wx" });
    writeFileSync(join(directory, "stderr.log"), stderr, { mode: 0o600, flag: "wx" });
    record.exitCode = exitCode; record.endedAt = new Date().toISOString(); record.elapsedSeconds = (Date.now() - started) / 1000;
    if (choice.engine === "claude") {
      const events = replay ? stdout.split("\n").filter(Boolean).map(l => JSON.parse(l)) : [JSON.parse(stdout)];
      const result = replay ? events.findLast(e => e.type === "result") : events[0];
      record.usage = result?.usage ?? null;
      const models = Object.keys(result?.modelUsage ?? {}); record.resolvedModel = models.length === 1 ? models[0] : "unknown";
      record.completed = exitCode === 0 && !!result && !result.is_error && typeof result.result === "string" && !!result.result.trim()
        && (!replay || !bootstrapFailed && replayReady(init));
      if (replay && !replayReady(init)) record.failureReason = "Replay MCPs were not available as the agent's only tools. No judgment comparison is valid.";
      if (record.completed) writeFileSync(answerFile, result.result, { mode: 0o600, flag: "wx" });
    } else {
      const events = stdout.split("\n").filter(Boolean).map(l => JSON.parse(l));
      record.usage = events.findLast(e => e.type === "turn.completed")?.usage ?? null;
      record.completed = exitCode === 0 && events.some(e => e.type === "turn.completed") && existsSync(answerFile) && !!readFileSync(answerFile, "utf8").trim();
      // Ignore unconfirmed labels: the requested model is not runtime proof.
      record.resolvedModel = events.find(e => e.type === "session_meta" && e.model)?.model ?? "unknown";
      // Codex subscription refusals can appear as an "error" event or a
      // "turn.failed" event whose message opens with this sentence.
      record.usageLimit = events.some(e => /^You[’']ve hit your usage limit\./.test(e.type === "turn.failed" ? e.error?.message ?? "" : e.type === "error" ? e.message ?? "" : ""));
      record.forbiddenToolCalls = events.filter(e => e.type === "item.completed" && ["command_execution", "web_search", "file_change"].includes(e.item?.type)).length;
      if (record.forbiddenToolCalls) record.completed = false;
    }
    const u = record.usage;
    if (u) record.tokens = choice.engine === "codex" ? { input: u.input_tokens, cached: u.cached_input_tokens, output: u.output_tokens }
      : { input: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), cached: u.cache_read_input_tokens ?? 0, output: u.output_tokens };
  } finally {
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop);
    rmSync(engineSettings, { recursive: true, force: true });
    if (replay && existsSync(replay.trace)) {
      const calls = readFileSync(replay.trace, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
      record.replayCoverage = replayCoverage(calls);
      record.replayProjections = calls.filter(call => call.projection).map(({ order, name, projection }) => ({ order, name, ...projection }));
      if (record.replayProjections.some((p: any) => p.error)) {
        record.replayProjectionFailed = true; record.completed = false;
        record.failureReason = "Frozen evidence could not pass the current desk projection. No judgment comparison is valid.";
      }
    }
    savePrivate(join(directory, "run.json"), record);
  }
  if (!record.completed) throw new Error("Exam engine did not complete; private diagnostics retained, attempt will not be repeated.");
  return { answer: readFileSync(answerFile, "utf8"), record };
}
if (import.meta.main) {
  try { await runExamEngine(privateRead<EngineInput>(process.argv[2]!)); }
  catch { console.error("Exam engine failed; inspect its private run files."); process.exitCode = 1; }
}

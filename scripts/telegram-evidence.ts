import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/config";
import type { Allowance, EngineChoice } from "../src/telegram-routing";

export type TelegramAttempt = {
  answerId: string; attempt: number; role: "primary" | "fallback"; routeReason: string; choice: EngineChoice;
  input: { text: boolean; image: boolean; trigger?: true }; contextKind?: "owner_reply" | "alarm_reply" | "agreed_price_trigger"; triggerBatchId?: string; guard: unknown; allowanceBefore: Allowance; allowanceAfter?: Allowance;
  sharedAllowanceNotice: string; sharedAllowanceDelta?: unknown; startedAt: string; endedAt?: string; elapsedMs?: number;
  replyMinutes?: number; exitCode?: number; thrownFailure?: boolean; answer?: unknown;
};
export type TelegramMeta = { dataDir: string; telegram: TelegramAttempt };
export const EVIDENCE_TIMEOUT_SECONDS = 15;

// Bound both flock's wait and its writer, and own their complete process group.
export async function recordTelegramEvidence(metaFile: string, signal: AbortSignal, seconds = EVIDENCE_TIMEOUT_SECONDS, wait = true) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > EVIDENCE_TIMEOUT_SECONDS) throw new Error("Invalid evidence deadline.");
  if (signal.aborted) return "cancelled" as const;
  try {
    const meta = JSON.parse(readFileSync(metaFile, "utf8")) as TelegramMeta;
    const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), `${seconds}s`, "flock", ...(wait ? ["-w", String(seconds)] : ["-n"]),
      join(meta.dataDir, "logs/runs.lock"), process.execPath, join(ROOT, "scripts/telegram-evidence.ts"), "finish", metaFile], { cwd: ROOT, stdout: "ignore", stderr: "ignore" });
    const stop = () => child.kill("SIGTERM");
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try { const code = await child.exited; return signal.aborted ? "cancelled" as const : code === 0 ? "recorded" as const : "failed" as const; }
    finally { signal.removeEventListener("abort", stop); }
  } catch { return signal.aborted ? "cancelled" as const : "failed" as const; }
}
const label = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e12;

export function cliEvidence(engine: string, raw: string) {
  let model: string | undefined;
  const initModels = new Set<string>(), respondingModels = new Set<string>(), terminalModels = new Set<string>();
  const usage: Record<string, number> = {};
  const collect = (u: unknown, target = usage) => {
    if (!u || typeof u !== "object") return;
    const v = u as Record<string, unknown>;
    const fields = { inputTokens: [v.input_tokens, v.inputTokens], outputTokens: [v.output_tokens, v.outputTokens],
      cacheReadTokens: [v.cache_read_input_tokens, v.cached_input_tokens, v.cacheReadInputTokens, (v.cache as any)?.read],
      cacheCreationTokens: [v.cache_creation_input_tokens, v.cacheCreationInputTokens, (v.cache as any)?.write],
      totalTokens: [v.total_tokens, v.totalTokens, v.total], costUsd: [v.total_cost_usd, v.cost], reasoningTokens: [v.reasoning, (v.output_tokens_details as any)?.reasoning_tokens] };
    fields.inputTokens.push(v.input); fields.outputTokens.push(v.output);
    for (const [name, values] of Object.entries(fields)) { const value = values.find(count); if (value !== undefined) target[name] = value; }
  };
  let events: any[] = [];
  try { const parsed = JSON.parse(raw); events = Array.isArray(parsed) ? [] : [parsed]; }
  catch { events = raw.split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  for (const event of events) {
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    if (engine === "claude" && event.type === "system" && event.subtype === "init" && label(event.model)) initModels.add(event.model);
    if (engine === "claude" && event.type === "assistant" && label(event.message?.model)) respondingModels.add(event.message.model);
    if (engine === "claude" && (event.type === "result" || typeof event.result === "string")) {
      if (label(event.model)) terminalModels.add(event.model);
      collect(event.usage); collect(event);
      if (event.modelUsage && typeof event.modelUsage === "object") for (const name of Object.keys(event.modelUsage).filter(label)) terminalModels.add(name);
    }
    if (engine === "codex" && event.type === "turn.completed") {
      const turn: Record<string, number> = {}; collect(event.usage, turn);
      for (const [name, value] of Object.entries(turn)) usage[name] = (usage[name] ?? 0) + value;
    }
    if (engine === "opencode" && event.type === "step_finish") {
      const step: Record<string, number> = {}; collect(event.part?.tokens, step); collect(event.part, step);
      for (const [name, value] of Object.entries(step)) usage[name] = (usage[name] ?? 0) + value;
    }
  }
  if (engine === "codex") {
    // Only the CLI's initial header can establish the model, not later agent prose.
    const header = raw.slice(0, 8192).split(/\n(?:user|assistant|thinking|mcp)\b/)[0]!;
    const name = header.match(/^model:\s*(\S+)\s*$/m)?.[1]; if (label(name)) model = name;
    const used = raw.match(/(?:^|\n)tokens used\r?\n([\d,]+)(?:\r?\n|$)/)?.[1];
    if (used && count(Number(used.replaceAll(",", "")))) usage.totalTokens = Number(used.replaceAll(",", ""));
  }
  const observed = [...new Set([...respondingModels, ...terminalModels])];
  const conflict = respondingModels.size > 0 && terminalModels.size > 0 &&
    (respondingModels.size !== terminalModels.size || [...respondingModels].some(name => !terminalModels.has(name)));
  if (engine === "claude") model = observed.length === 1 && !conflict ? observed[0] : undefined;
  return { model, usage: Object.keys(usage).length ? usage : null, modelEvidence: {
    initModels: [...initModels], respondingModels: [...respondingModels], terminalModels: [...terminalModels],
    observedModels: engine === "claude" ? observed : model ? [model] : [],
    status: conflict ? "conflict" : observed.length > 1 ? "multiple" : model ? "observed" : "unknown",
    initDiffers: initModels.size > 0 && observed.some(name => !initModels.has(name)),
  } };
}

export function telegramJobEvidence(metaFile: string | undefined, log: string, engine: string) {
  if (!metaFile) return {};
  const meta = JSON.parse(readFileSync(metaFile, "utf8")) as TelegramMeta;
  const cli = cliEvidence(engine, existsSync(log) ? readFileSync(log, "utf8") : "");
  return { model: cli.model ?? null, effort: meta.telegram.choice.effort === "default" ? null : meta.telegram.choice.effort,
    telegram: { ...meta.telegram, cliUsage: cli.usage, modelEvidence: cli.modelEvidence, modelBasis: cli.model ? "cli" : cli.modelEvidence.status,
      effortBasis: meta.telegram.choice.effort && meta.telegram.choice.effort !== "default" ? "argument" : "unknown" } };
}

// Caller holds the existing runs.lock. Enrich the attempt's row in place, retaining
// other writers' exact lines, note receipts and ledger totals; do not add fake runs.
export function finishTelegramEvidence(metaFile: string) {
  const meta = JSON.parse(readFileSync(metaFile, "utf8")) as TelegramMeta;
  const file = join(meta.dataDir, "logs/runs.jsonl");
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
  // The outer process cap owns the attempt's result. A terminated inner job may
  // have recorded 143 while its owning timeout correctly returned 124.
  const exitCode = meta.telegram.exitCode;
  const outcome = exitCode === 4 ? "limit" : exitCode === 124 ? "timeout" : exitCode === 0 ? "ok" : "failed";
  let found = false;
  let next = raw.split("\n").map(line => {
    try { const row = JSON.parse(line);
      if (row.telegram?.answerId !== meta.telegram.answerId || row.telegram?.attempt !== meta.telegram.attempt) return line;
      found = true; return JSON.stringify({ ...row, exitCode, outcome, elapsedMs: meta.telegram.elapsedMs,
        telegram: { ...row.telegram, ...meta.telegram, evidenceCompletion: "recorded" } });
    } catch { return line; }
  }).join("\n");
  if (!found) {
    // Covers a spawn/preparation failure before the job runner could make its receipt.
    if (next && !next.endsWith("\n")) next += "\n";
    next += JSON.stringify({ job: meta.telegram.contextKind === "agreed_price_trigger" ? "price-alert" : "reply", startedAt: meta.telegram.startedAt, endedAt: meta.telegram.endedAt,
      engine: meta.telegram.choice.engine, model: null, effort: meta.telegram.choice.effort,
      exitCode, outcome, elapsedMs: meta.telegram.elapsedMs, marketDataCredits: null, notePaths: [], logFile: null,
      telegram: { ...meta.telegram, runnerRecordMissing: true, modelBasis: "unknown", cliUsage: null, evidenceCompletion: "recorded" } }) + "\n";
  }
  const pending = file + ".telegram-" + process.pid;
  writeFileSync(pending, next, { mode: 0o600 }); renameSync(pending, file); chmodSync(file, 0o600);
}

if (import.meta.main) {
  try { if (process.argv[2] !== "finish" || !process.argv[3]) throw new Error(); finishTelegramEvidence(process.argv[3]); }
  catch { console.error("Telegram routing evidence could not be recorded."); process.exitCode = 1; }
}

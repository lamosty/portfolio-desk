import { secret, ROOT } from "./config";
import { join } from "node:path";

export type EngineChoice = { engine: "claude" | "codex" | "opencode"; model: string | null; effort: string | null };
export const ROUTING_GUARD = { usedPercent: 99, provisional: true, basis: "near_full_operational_guard", sourceMaxAgeSeconds: 900, readReuseSeconds: 60 } as const;
export const SHARED_ALLOWANCE_NOTICE = "Shared account allowance; changes are not exact Telegram attribution.";
const ENGINES = ["claude", "codex", "opencode"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "default"];
const FALLBACK_ERROR = "DESK_TELEGRAM_FALLBACK_ENGINE, DESK_TELEGRAM_FALLBACK_MODEL and DESK_TELEGRAM_FALLBACK_EFFORT must be set together with a supported engine and effort.";
const setting = (name: string) => process.env[name] ?? secret(name);

export function parseFallback(engine?: string, model?: string, effort?: string): EngineChoice | null {
  if ([engine, model, effort].every(v => v === undefined)) return null;
  if (!engine || !ENGINES.includes(engine) || !model || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(model) || !effort || !EFFORTS.includes(effort)) throw new Error(FALLBACK_ERROR);
  return { engine: engine as EngineChoice["engine"], model, effort };
}

export function telegramRoutingSettings() {
  const fallback = parseFallback(setting("DESK_TELEGRAM_FALLBACK_ENGINE"), setting("DESK_TELEGRAM_FALLBACK_MODEL"), setting("DESK_TELEGRAM_FALLBACK_EFFORT"));
  const usageReader = setting("DESK_TELEGRAM_USAGE_READER");
  const astraUsageReader = setting("DESK_TELEGRAM_ASTRA_USAGE_READER");
  const boardUsageReader = setting("DESK_BOARD_USAGE_READER");
  if ([usageReader, astraUsageReader, boardUsageReader].some(v => v !== undefined && (!v.trim() || v.length > 4096 || /[\0\r\n]/.test(v)))) throw new Error("DESK_TELEGRAM_USAGE_READER must name one executable path.");
  return { fallback, usageReader, astraUsageReader, boardUsageReader };
}

export function primaryEngine(): EngineChoice {
  const engine = (process.env.DESK_JOB_ENGINE || "claude") as EngineChoice["engine"];
  return { engine, model: process.env.DESK_JOB_MODEL || null, effort: process.env.DESK_JOB_EFFORT || (engine === "codex" ? "high" : null) };
}

type Window = { limitId: string; usedPercent: number; resetsAt: string };
export type Allowance = {
  status: "known" | "unknown"; reason?: string; checkedAt: string; reused: boolean;
  source?: string; collectedAt?: string; readAt?: string; sourceAgeSeconds?: number; windows?: Window[]; applicability?: { model: string; effort: string; entitlement: string; limitIds: string[] };
};
const iso = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const parts = value.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/);
  if (!parts || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day, hour, minute, second] = parts.slice(1).map(Number) as [number, number, number, number, number, number];
  const days = new Date(Date.UTC(year < 100 ? year + 400 : year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= days && hour < 24 && minute < 60 && second < 60;
};
const unknown = (reason: string, now: number): Allowance => ({ status: "unknown", reason, checkedAt: new Date(now).toISOString(), reused: false });

/** An installation's own usage reader may put its name before the label. */
export const sourceIs = (source: unknown, label: string): source is string => typeof source === "string" && new RegExp(`^(?:[a-z0-9]+-)?${label}$`).test(source);

export function validateAllowance(value: unknown, now = Date.now(), reused = false): Allowance {
  if (!value || typeof value !== "object") return unknown("malformed", now);
  const v = value as Record<string, unknown>;
  if (!sourceIs(v.source, "shared-claude") || !iso(v.collectedAt) || !iso(v.readAt) || !Array.isArray(v.windows) || v.windows.length !== 2) return unknown("malformed", now);
  const windows: Window[] = [];
  for (const item of v.windows) {
    if (!item || typeof item !== "object" || !["five_hour", "seven_day"].includes(item.limitId) || typeof item.usedPercent !== "number" || !Number.isFinite(item.usedPercent) || item.usedPercent < 0 || item.usedPercent > 100 || !iso(item.resetsAt)) return unknown("malformed", now);
    windows.push({ limitId: item.limitId, usedPercent: item.usedPercent, resetsAt: item.resetsAt });
  }
  if (new Set(windows.map(w => w.limitId)).size !== 2) return unknown("malformed", now);
  const collected = Date.parse(v.collectedAt), read = Date.parse(v.readAt);
  if (collected > read || read > now || collected > now) return unknown("future_or_reversed_time", now);
  const result: Allowance = { status: "known", checkedAt: new Date(now).toISOString(), reused, source: v.source,
    collectedAt: v.collectedAt, readAt: v.readAt, sourceAgeSeconds: Math.round((now - collected) / 1000), windows };
  // A new read never renews an old collection or an expired allowance window.
  if (now - collected > ROUTING_GUARD.sourceMaxAgeSeconds * 1000) return { ...result, status: "unknown", reason: "stale_collection" };
  if (now - read > ROUTING_GUARD.readReuseSeconds * 1000) return { ...result, status: "unknown", reason: "stale_read" };
  if (windows.some(w => Date.parse(w.resetsAt) <= now)) return { ...result, status: "unknown", reason: "reset_expired" };
  return result;
}

export function allowanceInsufficient(allowance: Allowance, engine: string): boolean {
  return engine === "claude" && allowance.status === "known" && allowance.windows!.some(w => w.usedPercent >= ROUTING_GUARD.usedPercent);
}

export const ASTRA_CHOICE: EngineChoice = { engine: "codex", model: "gpt-6-astra", effort: "xhigh" };
/** The installation adapter must establish applicable buckets and entitlement. Raw quota
 * windows alone do not establish either. No account/identity fields survive validation. */
export function validateAstraAllowance(value: unknown, now = Date.now(), reused = false): Allowance {
  if (!value || typeof value !== "object") return unknown("malformed", now);
  const v = value as any, a = v.applicability;
  if (!sourceIs(v.source, "codex-astra-adapter-v1") || a?.model !== ASTRA_CHOICE.model || a?.effort !== ASTRA_CHOICE.effort
    || a?.entitlement !== "subscription-or-existing-credits" || !Array.isArray(a.limitIds) || !a.limitIds.length || a.limitIds.length > 16
    || a.limitIds.some((s: unknown) => typeof s !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(s)) || new Set(a.limitIds).size !== a.limitIds.length
    || !iso(v.collectedAt) || !iso(v.readAt) || !Array.isArray(v.windows) || v.windows.length !== a.limitIds.length) return unknown("applicability_unproved", now);
  const windows: Window[] = [];
  for (const w of v.windows) {
    if (!w || !a.limitIds.includes(w.limitId) || windows.some(x => x.limitId === w.limitId) || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100 || !iso(w.resetsAt)) return unknown("malformed", now);
    windows.push({ limitId: w.limitId, usedPercent: w.usedPercent, resetsAt: w.resetsAt });
  }
  const collected = Date.parse(v.collectedAt), read = Date.parse(v.readAt);
  if (collected > read || read > now) return unknown("future_or_reversed_time", now);
  if (now - collected > ROUTING_GUARD.sourceMaxAgeSeconds * 1000) return unknown("stale_collection", now);
  if (now - read > ROUTING_GUARD.readReuseSeconds * 1000) return unknown("stale_read", now);
  if (windows.some(w => Date.parse(w.resetsAt) <= now)) return unknown("reset_expired", now);
  return { status: "known", checkedAt: new Date(now).toISOString(), reused, source: v.source, collectedAt: v.collectedAt, readAt: v.readAt,
    sourceAgeSeconds: Math.round((now - collected) / 1000), windows, applicability: { model: a.model, effort: a.effort, entitlement: a.entitlement, limitIds: [...a.limitIds] } };
}
export function alarmRoute(claude: Allowance, astra: Allowance, claudeLimit = false, astraLimit = false): "opus" | "astra" | "short" | "unknown" {
  const c = claudeLimit ? "short" : claude.status === "unknown" ? "unknown" : allowanceInsufficient(claude, "claude") ? "short" : "room";
  if (c === "room") return "opus";
  const a = astraLimit ? "short" : astra.status === "unknown" ? "unknown" : astra.windows!.some(w => w.usedPercent >= ROUTING_GUARD.usedPercent) ? "short" : "room";
  if (a === "room") return "astra";
  return c === "short" && a === "short" ? "short" : "unknown";
}
const readers = new Map<string, (signal: AbortSignal, refresh?: boolean) => Promise<Allowance>>();
export function usageReader(command?: string) { return boundedUsageReader(command, validateAllowance, "claude"); }
export function astraUsageReader(command?: string) { return boundedUsageReader(command, validateAstraAllowance, "astra"); }
function boundedUsageReader(command: string | undefined, validate: typeof validateAllowance, kind: string) {
  if (!command) return async (_signal: AbortSignal, _refresh = false) => unknown("reader_not_configured", Date.now());
  const key = kind + ":" + command;
  const existing = readers.get(key);
  if (existing) return existing;
  let cached: unknown;
  const read = async (signal: AbortSignal, refresh = false): Promise<Allowance> => {
    if (signal.aborted) return unknown("cancelled", Date.now());
    if (!refresh && cached) {
      const current = validate(cached, Date.now(), true);
      if (current.status === "known") return current;
    }
    try {
      const parsed = await boundedUsageJson(command, signal), result = validate(parsed, Date.now());
      cached = result.status === "known" ? parsed : undefined;
      return result;
    } catch { cached = undefined; return unknown(signal.aborted ? "cancelled" : "reader_failed", Date.now()); }
  };
  readers.set(key, read);
  return read;
}

/** One executable, no arguments, bounded output and complete process-group cleanup.
 * Reader stderr and unprojected data never enter a model prompt. */
export async function boundedUsageJson(command: string, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) throw new Error("cancelled");
  const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), "15s", command], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const stop = () => child.kill("SIGTERM");
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    const stream = child.stdout.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) { const { done, value } = await stream.read(); if (done) break; size += value.length; if (size > 16384) throw new Error(); chunks.push(value); }
    } finally { await stream.cancel().catch(() => {}); }
    if (await child.exited !== 0 || signal.aborted) throw new Error();
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { stop(); await child.exited; throw new Error("reader_failed"); }
  finally { signal.removeEventListener("abort", stop); }
}

export function sharedAllowanceDelta(before: Allowance, after: Allowance) {
  if (before.status !== "known" || after.status !== "known" || before.source !== after.source
    || before.windows!.some(w => !after.windows!.some(a => a.limitId === w.limitId))) return null;
  return before.windows!.map(a => { const b = after.windows!.find(w => w.limitId === a.limitId)!;
    return { limitId: a.limitId, resetChanged: a.resetsAt !== b.resetsAt, usedPercentDelta: a.resetsAt === b.resetsAt ? b.usedPercent - a.usedPercent : null };
  });
}

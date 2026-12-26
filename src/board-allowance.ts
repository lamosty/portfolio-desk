import { ASTRA_CHOICE, boundedUsageJson, sourceIs, validateAllowance, validateAstraAllowance, type Allowance } from "./telegram-routing";
import type { NativeEvidence } from "./board-native-evidence";

export type BoardQuota = { claude: Allowance; astra: Allowance };
const unknown = (reason: string, now: number): Allowance => ({ status: "unknown", reason, checkedAt: new Date(now).toISOString(), reused: false });
const pairUnknown = (reason: string, now: number): BoardQuota => ({ claude: unknown(reason, now), astra: unknown(reason, now) });
const reasons = new Set(["host_missing", "host_disconnected", "usage_missing", "malformed", "applicability_unproved", "reader_not_configured", "reader_failed", "cancelled"]);
const validReason = (v: unknown) => typeof v === "string" && reasons.has(v) ? v : "malformed";
const epoch = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v < 8640000000000000;
const label = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9._:-]{1,120}$/.test(v);

/** Explicit installation evidence, never inferred from a model name or quota bucket.
 * The installation owner must verify this mapping and entitlement independently. */
export type AstraBoardMapping = {
  model: "gpt-6-astra"; effort: "xhigh"; entitlement: "subscription-or-existing-credits";
  evidence: { establishedAt: string; reference: string };
  nativeEvidence?: NativeEvidence;
  windows: { limitId: string; minutes: number }[];
};
function mappingValid(value: any): value is AstraBoardMapping {
  return value?.model === ASTRA_CHOICE.model && value?.effort === ASTRA_CHOICE.effort && value?.entitlement === "subscription-or-existing-credits"
    && typeof value.evidence?.establishedAt === "string" && Number.isFinite(Date.parse(value.evidence.establishedAt))
    && typeof value.evidence?.reference === "string" && !!value.evidence.reference.trim() && value.evidence.reference.length <= 1024
    && Array.isArray(value.windows) && value.windows.length > 0 && value.windows.length <= 16
    && value.windows.every((w: any) => label(w?.limitId) && Number.isSafeInteger(w.minutes) && w.minutes > 0 && w.minutes <= 525600)
    && new Set(value.windows.map((w: any) => JSON.stringify([w.limitId, w.minutes]))).size === value.windows.length;
}

/** Pure projection of EXISTING Board cache. collectedAt is native epoch milliseconds;
 * resetsAt is epoch seconds. A Board response time cannot renew either observation.
 * Raw hosts, sessions, identities and evidence references do not survive projection. */
export function projectBoardQuota(board: unknown, hostName: string, mapping: unknown, now = Date.now()) {
  const b = board as any;
  const candidates = Array.isArray(b?.hosts) ? b.hosts.filter((h: any) => h?.host === hostName) : [];
  const failure = (reason: string) => ({ source: "board-quota-v1", claude: { status: "unknown", reason }, astra: { status: "unknown", reason } });
  if (candidates.length !== 1) return failure("host_missing");
  const host = candidates[0];
  if (host.online !== true || host.connected !== true) return failure("host_disconnected");
  const project = (engine: "claude" | "codex") => {
    const usage = host.usage?.[engine];
    if (!usage) return { status: "unknown", reason: "usage_missing" };
    if (!epoch(usage.collectedAt) || !Array.isArray(usage.windows)) return { status: "unknown", reason: "malformed" };
    if (engine === "codex" && !mappingValid(mapping)) return { status: "unknown", reason: "applicability_unproved" };
    const wanted = engine === "claude" ? [{ limitId: "five_hour", minutes: 300 }, { limitId: "seven_day", minutes: 10080 }] : (mapping as AstraBoardMapping).windows;
    // A mapping must cover every observed cap on an applicable native bucket.
    // Silently ignoring a new primary/secondary window could hide exhausted usage.
    if (engine === "codex" && usage.windows.some((w: any) => !label(w?.limitId) || !Number.isSafeInteger(w.minutes) || w.minutes <= 0
      || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100 || !epoch(w.resetsAt)
      || wanted.some(a => a.limitId === w.limitId) && !wanted.some(a => a.limitId === w.limitId && a.minutes === w.minutes))) return { status: "unknown", reason: "applicability_unproved" };
    const windows = [];
    for (const w of wanted) {
      const matches = usage.windows.filter((n: any) => n?.limitId === w.limitId && n.minutes === w.minutes);
      const n = matches[0];
      if (matches.length !== 1 || !epoch(n.resetsAt) || !epoch(n.resetsAt * 1000)) return { status: "unknown", reason: "malformed" };
      windows.push({ limitId: engine === "claude" ? w.limitId : `${w.limitId}:${w.minutes}`, usedPercent: n.usedPercent, resetsAt: new Date(n.resetsAt * 1000).toISOString() });
    }
    return { source: engine === "claude" ? "shared-claude" : "codex-astra-adapter-v1", collectedAt: new Date(usage.collectedAt).toISOString(), readAt: new Date(now).toISOString(), windows,
      ...(engine === "codex" ? { applicability: { model: ASTRA_CHOICE.model, effort: ASTRA_CHOICE.effort, entitlement: "subscription-or-existing-credits", limitIds: windows.map(w => w.limitId) } } : {}) };
  };
  return { source: "board-quota-v1", claude: project("claude"), astra: project("codex") };
}

export function validateBoardQuota(value: unknown, now = Date.now()): BoardQuota {
  const v = value as any;
  if (!sourceIs(v?.source, "board-quota-v1")) return pairUnknown("malformed", now);
  const validate = (row: any, astra: boolean) => row?.status === "unknown" ? unknown(validReason(row.reason), now)
    : (astra ? validateAstraAllowance : validateAllowance)(row, now);
  return { claude: validate(v.claude, false), astra: validate(v.astra, true) };
}

/** Exactly one bounded read per routed answer. No provider refresh, after-run read,
 * interval, or process-level cache. Both engines use the same Board snapshot. */
export async function readBoardQuota(command: string | undefined, signal: AbortSignal): Promise<BoardQuota> {
  if (!command) return pairUnknown("reader_not_configured", Date.now());
  try { return validateBoardQuota(await boundedUsageJson(command, signal)); }
  catch { return pairUnknown(signal.aborted ? "cancelled" : "reader_failed", Date.now()); }
}

/** Recheck the ORIGINAL snapshot at fallback time without fetching anything. */
export function recheckAstra(allowance: Allowance, now = Date.now()): Allowance {
  return allowance.status === "known" ? validateAstraAllowance(allowance, now, true) : allowance;
}

import { deskTimeZone } from "../config";
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync, writeFileSync, mkdirSync, renameSync, fsyncSync } from "node:fs";
import { join } from "node:path";
import { safeRoot } from "../idea-journal";
import type { XFeedResult } from "./x-feed";
import type { XRecord } from "./x-feed-store";

export type XCollectorStatus = { ranAt: string; status: XFeedResult["status"]; stopReason: XFeedResult["stopReason"] | null; collected: number; lastCompletedAt: string | null };
const statuses = ["disabled", "cadence", "busy", "no_token", "complete", "partial", "budget", "bounded", "unavailable"];
const reasons = [null, "pricing_unverified", "provider_request_rejected", "payment_or_credit", "images_pending"];
const instant = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d\d-\d\dT/.test(s) && Number.isFinite(Date.parse(s));
const invalid = () => new Error("X collector status is unavailable.");
export function xCollectorNeedsPerson(result: Pick<XFeedResult, "status" | "stopReason">) {
  return result.status === "unavailable" || result.stopReason === "pricing_unverified" || result.stopReason === "provider_request_rejected" || result.stopReason === "payment_or_credit";
}
// Routine runs often end partial or bounded after storing posts; those still count as
// collecting. Only a stop that needs a person, or a pause at the spending limit, does not.
function collected(result: Pick<XFeedResult, "status" | "stopReason">) {
  return ["complete", "partial", "bounded"].includes(result.status) && !xCollectorNeedsPerson(result);
}
export function readXCollectorStatus(root: string): XCollectorStatus | null {
  try {
    const directory = safeRoot(join(root, "x-feed/private")), fd = openSync(join(directory, "collector-status.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o600 || s.size > 2048) throw invalid();
      const v = JSON.parse(readFileSync(fd, "utf8"));
      if (!instant(v.ranAt) || !statuses.includes(v.status) || !reasons.includes(v.stopReason) || !Number.isSafeInteger(v.collected) || v.collected < 0 || v.lastCompletedAt !== null && !instant(v.lastCompletedAt)) throw invalid();
      return { ranAt: v.ranAt, status: v.status, stopReason: v.stopReason, collected: v.collected, lastCompletedAt: v.lastCompletedAt };
    } finally { closeSync(fd); }
  } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw invalid(); }
}
export function saveXCollectorStatus(root: string, result: XFeedResult, at: number) {
  safeRoot(root);
  for (const directory of [join(root, "x-feed"), join(root, "x-feed/private")]) {
    try { mkdirSync(directory, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw invalid(); }
    const s = lstatSync(directory);
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700) throw invalid();
  }
  const previous = readXCollectorStatus(root), ranAt = new Date(at).toISOString();
  const value: XCollectorStatus = { ranAt, status: result.status, stopReason: result.stopReason ?? null, collected: result.collected, lastCompletedAt: collected(result) ? ranAt : previous?.lastCompletedAt ?? null };
  const directory = join(root, "x-feed/private"), file = join(directory, "collector-status.json"), temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  const fd = openSync(temp, constants.O_RDONLY | constants.O_NOFOLLOW); try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
  const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try { fsyncSync(dir); } finally { closeSync(dir); }
}
export function xCollectorView(root: string, records: XRecord[], now = Date.now()) {
  let collector: XCollectorStatus | null = null, statusUnavailable = false;
  try { collector = readXCollectorStatus(root); } catch { statusUnavailable = true; }
  // Older installations have timeline evidence but no completed-run receipt.
  const history = new Set(records.flatMap(r => { const e = r.event as any; return e.type === "reserve" && e.reservation.archive ? [e.reservation.id] : []; }));
  const lastTimeline = records.reduce((at, r) => { const e = r.event as any; return e.type === "response" && e.timeline && !history.has(e.reservationId) ? Math.max(at, e.settled.at) : at; }, 0);
  const since = collector?.lastCompletedAt ?? (lastTimeline ? new Date(lastTimeline).toISOString() : null);
  const stale = collector ? !collector.lastCompletedAt || now - Date.parse(collector.lastCompletedAt) > 2 * 3600000 : !since || now - Date.parse(since) > 2 * 3600000;
  if (statusUnavailable || collector && xCollectorNeedsPerson({ ...collector, stopReason: collector.stopReason ?? undefined }) || stale) {
    const cause = statusUnavailable ? "The collector's status is unavailable" : collector?.stopReason === "pricing_unverified" ? "Provider prices could not be verified" : collector?.stopReason === "provider_request_rejected" ? "The provider rejected the collector's request" : collector?.stopReason === "payment_or_credit" ? "The X account is out of prepaid credit" : collector?.status === "unavailable" ? "The collector could not run safely" : collector?.status === "budget" ? "The feed is paused at its monthly spending limit" : "No collection has completed in over two hours";
    const missingSince = since ? `${new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(since))} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")} time` : "collection began (no completed collection is recorded)";
    return { collector, warning: `${cause}. Posts may be missing since ${missingSince}; this X read is incomplete.` };
  }
  return { collector };
}

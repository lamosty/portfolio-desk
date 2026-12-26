import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { deskTimeZone, config, privateEnvFiles, ROOT, secret } from "../config";
import { requireProviderAccess } from "./access";
import { statementDate } from "./account-readings";
import { fetchFlex, flexPositions, flexTrades, type FlexResponse } from "./flex";

type Collection = { startedAt: string; completedAt?: string; status: "running" | "complete" | "failed"; responses: FlexResponse[]; message?: string };
type Refresh = { day: string; startedAt: string; deadline: string; status: "running" | "complete" | "failed"; responses?: FlexResponse[]; results?: { kind: string; status: string; message?: string; fetchedAt?: string; missingSections?: string[] }[];
  tradeRequestPending?: boolean; collections?: Collection[]; collectionRefusedAt?: string; autoRetriedAt?: string };
const directory = () => join(config().dataDir, "flex", "refresh");
const clock = () => {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
};
function read(file: string): Refresh | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value.day) || !Number.isFinite(Date.parse(value.deadline)) || !Number.isFinite(Date.parse(value.startedAt)) || !["running", "complete", "failed"].includes(value.status)
      || value.collections !== undefined && (!Array.isArray(value.collections) || value.collections.some((c: Collection) => !c || !["running", "complete", "failed"].includes(c.status) || !Array.isArray(c.responses) || !Number.isFinite(Date.parse(c.startedAt))))) return undefined;
    return value;
  } catch { return undefined; }
}
function status(value?: Refresh) {
  return value?.status === "running" && Date.now() >= Date.parse(value.deadline) ? { ...value, status: "failed" as const, results: [{ kind: "both", status: "failed", message: "Refresh timed out; existing statements retained." }] } : value;
}
export function flexRefreshStatus() { return status(read(join(directory(), `${clock().day}.json`))); }
function save(file: string, value: Refresh) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, file);
}
const pendingFile = (file: string) => file.replace(/\.json$/, "-trades-request.json");
function keepReference(file: string, day: string, reference: string) {
  const path = pendingFile(file), temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ day, reference }), { mode: 0o600 }); renameSync(temp, path);
}
/** First agent read after the existing 06:30 local morning slot; no HTTP refresh. */
export function startFlexRefresh(explicit = false) {
  try { requireProviderAccess("IBKR"); } catch { return undefined; }
  const { day, minute } = clock();
  if (!explicit && minute < 390) return undefined;
  if (!secret("FLEX_TOKEN") || !secret("FLEX_QUERY_ID") || !secret("FLEX_TRADES_QUERY_ID")) return undefined;
  const dir = directory(); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${day}.json`), current = flexRefreshStatus();
  if (current?.status === "running" || (!explicit && existsSync(file))) return current;
  const value: Refresh = { day, startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 1320_000).toISOString(), status: "running",
    ...(current?.collections ? { collections: current.collections } : {}) };
  // Automatic reads may claim an absent day with wx. An explicit retry must not
  // replace existing status until its worker owns refresh.lock: a collection can
  // be consuming an attempt between this read and the detached child's start.
  try { if (!explicit) writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 }); }
  catch { return flexRefreshStatus(); } // Atomic daily claim shared by all agents/drafts.
  // Resolve the shared Flex store: successful job publication removes its draft directory.
  const shared = realpathSync(join(config().dataDir, "flex"));
  const envFile = privateEnvFiles()[0]!;
  const failedStart = () => {
    value.status = "failed";
    value.results = [{ kind: "both", status: "failed", message: "Could not start statement refresh; existing statements retained." }];
    if (!explicit && read(file)?.startedAt === value.startedAt) save(file, value);
  };
  try {
    const child = spawn("bash", ["-c", 'source "$1/ops/shell-env.sh"; shift; desk_require_timeout || exit; exec flock -n "$1" "$DESK_TIMEOUT_BIN" 1320 "${@:2}"',
      "flex-refresh", ROOT, join(shared, "refresh.lock"), process.execPath, join(ROOT, "scripts/refresh-flex.ts"),
      ...(explicit ? ["--retry"] : []), join(realpathSync(dir), `${day}.json`)], {
      detached: true, stdio: "ignore", cwd: ROOT,
      env: { ...process.env, DESK_DATA_DIR: dirname(shared), OML_DIR: config().omlDir, ...(existsSync(envFile) ? { DESK_ENV_FILE: realpathSync(envFile) } : {}) },
    });
    child.on("error", failedStart);
    child.unref();
  } catch { failedStart(); }
  return value;
}
/** Two ten-minute retrieval windows plus bounded HTTP overhead, outside account calls. */
export async function runFlexRefresh(file: string, replaceClaim = false) {
  if (replaceClaim) {
    // The --retry worker reaches here only after flock succeeds. Re-read the
    // collection count under that same lock; never copy the starter's stale view.
    const { day } = clock(), previous = read(file);
    if (basename(file) !== `${day}.json`) throw new Error("Explicit refresh day changed before startup; retained status unchanged.");
    save(file, { day, startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 1320_000).toISOString(), status: "running",
      ...(previous?.collections ? { collections: previous.collections } : {}), ...(previous?.autoRetriedAt ? { autoRetriedAt: previous.autoRetriedAt } : {}) });
  }
  const initial = read(file);
  if (!initial || initial.status !== "running") throw new Error("Missing statement refresh claim.");
  const remaining = Date.parse(initial.deadline) - Date.now();
  const signal = AbortSignal.timeout(Math.max(1, remaining));
  const results: NonNullable<Refresh["results"]> = [];
  const responses: FlexResponse[] = [];
  for (const kind of ["account", "trades"] as const) {
    try {
      if (signal.aborted) throw new Error("Statement refresh deadline exceeded; existing statements retained.");
      const fetched = await fetchFlex(kind, signal, { pollPending: true,
        ...(kind === "trades" ? { onReference: (reference: string) => {
          keepReference(file, initial.day, reference); initial.tradeRequestPending = true; save(file, { ...initial, results, responses });
        } } : {}), onResponse: response => {
        responses.push(response); save(file, { ...initial, results, responses });
      } }); results.push({ ...fetched, status: "complete" });
      if (kind === "trades") { rmSync(pendingFile(file), { force: true }); delete initial.tradeRequestPending; }
    } catch (error) { results.push({ kind, status: "failed", message: error instanceof Error ? error.message : "Statement refresh failed; existing statements retained." }); }
    // Even an immediate SendRequest failure must not violate the one-request/second limit.
    if (kind === "account" && !signal.aborted) await new Promise(resolve => setTimeout(resolve, 1100));
  }
  save(file, { ...initial, status: results.every(result => result.status === "complete") ? "complete" : "failed", results, responses });
}

/** IBKR answers 1003 when the day's statement is not ready yet. The later trades
 * collection retries such a morning refresh once, with the same read-only requests and pacing, so the statement
 * never waits for a manual retry. A second failure waits for tomorrow's morning refresh. Called under refresh.lock. */
export async function retryNotReadyRefresh(file = join(directory(), `${clock().day}.json`)) {
  const initial = status(read(file));
  if (!initial || initial.day !== clock().day || initial.status !== "failed" || initial.autoRetriedAt
    || !(initial.responses ?? []).some(r => r.step === "SendRequest" && r.code === "1003")) return { status: "not_needed" as const };
  save(file, { ...initial, autoRetriedAt: new Date().toISOString() }); // Consume the one retry before any request.
  await runFlexRefresh(file, true);
  return { status: read(file)?.status ?? "failed" };
}

/** Called under refresh.lock, with the same day file; never generates without a saved reference. */
export async function runFlexCollection(file = join(directory(), `${clock().day}.json`)) {
  const initial = read(file);
  if (!initial || initial.day !== clock().day) return { status: "not_pending" };
  const collections = initial.collections ?? [];
  if (collections.length >= 2) {
    save(file, { ...initial, collectionRefusedAt: new Date().toISOString() });
    return { status: "limit_reached" };
  }
  if (!existsSync(pendingFile(file))) return { status: "not_pending" };
  let reference: string;
  try {
    const pending = JSON.parse(readFileSync(pendingFile(file), "utf8"));
    if (pending.day !== initial.day || typeof pending.reference !== "string" || !/^\d{1,100}$/.test(pending.reference)) throw new Error();
    reference = pending.reference;
  } catch { throw new Error("Private pending trade request is invalid; no collection started."); }
  const collection: Collection = { startedAt: new Date().toISOString(), status: "running", responses: [] };
  collections.push(collection);
  const responses = initial.responses ?? [], results = initial.results ?? [];
  const persist = () => save(file, { ...initial, collections, responses, results });
  persist(); // Consume the attempt durably before the first request, including a crashed worker.
  try {
    const fetched = await fetchFlex("trades", AbortSignal.timeout(600_000), { pollPending: true, reference,
      onReference: reference => { keepReference(file, initial.day, reference); initial.tradeRequestPending = true; },
      onResponse: response => { collection.responses.push(response); responses.push(response); persist(); } });
    const index = results.findIndex(r => r.kind === "trades"), result = { ...fetched, status: "complete" };
    if (index < 0) results.push(result); else results[index] = result;
    rmSync(pendingFile(file), { force: true }); initial.tradeRequestPending = false;
    collection.status = "complete";
  } catch (error) {
    collection.status = "failed";
    collection.message = error instanceof Error && error.message.startsWith("Flex ") ? error.message : "Trade statement collection failed; existing statements retained.";
  }
  collection.completedAt = new Date().toISOString();
  initial.status = ["account", "trades"].every(kind => results.some(r => r.kind === kind && r.status === "complete")) ? "complete" : "failed";
  persist();
  return { status: collection.status, attempts: collections.length };
}
/** Only local timestamps; a returned older broker report never certifies newer coverage. */
export function statementCoverage() {
  const statement = flexPositions(), trades = flexTrades("1900-01-01"), asOf = statementDate(statement?.asOf ?? "") || null;
  const today = clock().day, ageDays = asOf ? Math.max(0, Math.floor((Date.parse(today) - Date.parse(asOf)) / 864e5)) : null;
  const refresh = flexRefreshStatus();
  const tradeRecordThrough = trades?.coveredUntil || null;
  const pendingTimeout = refresh?.results?.filter(result => result.message?.includes("still being generated")).map(result => result.message).join(" ");
  const notReadyRetryDue = !refresh?.autoRetriedAt && !!refresh?.responses?.some(r => r.step === "SendRequest" && r.code === "1003");
  return { asOf, ageDays, refresh: refresh ?? { status: "not_started" }, tradeRecordThrough,
    note: `${asOf ? `End-of-day statement covers ${asOf} (${ageDays} calendar day${ageDays === 1 ? "" : "s"} old).` : "No end-of-day statement is available."}${refresh?.status === "running" ? " Statement and trade refresh is running; showing retained coverage." : refresh?.status === "failed" ? pendingTimeout ? ` ${pendingTimeout}` : notReadyRetryDue ? " IBKR had not prepared the statement yet; showing retained coverage. The next scheduled trades collection (09:30 or 12:30) retries once." : " Statement or trade refresh failed; showing retained coverage. No automatic retry today." : ""}`,
    ...(asOf && (!tradeRecordThrough || tradeRecordThrough < asOf) ? { tradeRecordNote: tradeRecordThrough ? `Trades after ${tradeRecordThrough} are not in the record; the statement covers ${asOf}.` : `Trade-record coverage is unavailable; the statement covers ${asOf}.` } : {}) };
}
/** Includes legacy per-file fallback; invalidates a cached book after an atomic refresh. */
export function flexRevision() {
  return [join(config().dataDir, "flex/latest.xml"), join(config().omlDir, "data/latest.xml")].map(file => {
    try { const s = statSync(file); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return "missing"; }
  }).join("|");
}

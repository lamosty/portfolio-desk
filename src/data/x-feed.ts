import { createHash } from "node:crypto";
import { secret, type DeskConfig } from "../config";
import { politeFetch, PoliteRefusal } from "./polite-http";
import type { XHttpPolicy } from "./x-http";
import { guardXSpend, type XBudgetDecision, type XAllowanceApproval } from "./x-budget";
import { XFeedStore, type XRecord } from "./x-feed-store";
import { saveXCollectorStatus } from "./x-feed-status";
import { X_MEDIA_LIMITS, originalPhotoUrl, imageKind, contextProblem, eligibleXMedia, expectedXMediaKeys, mediaKeys, collectXImages, validateXIncludes, validateXPrimaryAuthorResponse, validImageRef, rejectPercentEncodedSecret, XMediaSecretError, X_TIMELINE_FIELDS, X_PRIMARY_AUTHOR_FIELDS, xFailureBodyShape, X_EXPANSIONS, X_PRIMARY_AUTHOR_EXPANSIONS, validXPrimaryAuthor, X_MEDIA_FIELDS, X_POLL_FIELDS, validXFields, type XIncludes, type XImageRef } from "./x-feed-media";

export const X_LIMITS = { requestMs: 15000, runMs: 120000, requests: 96, responseBytes: 8 * 1024 * 1024, postPage: 20, memberPage: 5, accounts: 25, listPages: 6, accountPages: 2, batchPages: 100, initialPages: 20, backfillMs: 86400000, listReuseMs: 7 * 86400000, tokenUnits: 2048 } as const;
// One dollar = 10000 integer subcents. Daily billing dedup is only a soft
// guarantee: conservative cost counts EVERY returned resource, never refunds it.
export const X_PRICES = { post: 50, user: 100, media: 50, poll: 50, place: 50, usdUnits: 10000 } as const;
const fail = (message = "X feed could not complete safely.") => new Error(message);
class XDeadlineFailure extends Error {}
class XRateWait extends Error { constructor(readonly delay: number) { super("Archive request pacing."); } }
class XPaymentFailure extends Error {}
class XMediaPending extends Error {}
class XRequestRejected extends Error {}
class XSpendGuardStop extends Error { constructor(readonly decision:XBudgetDecision){super(decision.message)} }
class GlobalXFailure extends Error { constructor(cause?: unknown) { super("X feed could not complete safely.", { cause }); } }
const globalFail = (cause?: unknown) => new GlobalXFailure(cause);
export function waitX(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
type UnknownAcknowledgement = { reservationId: string; units: number; at: number; note: "unknown response, charged at hold"; automaticTimeout?: true };
type TimelineTransportFailure = { reservationId: string; kind: "timeout" | "transport" | "cancelled"; elapsedMs: number; responseReceived: boolean; responseBytes: number; at: number };
const timeoutRecoveryMs = 3600000;
const globalStop = (e: unknown) => e instanceof XSpendGuardStop || e instanceof XRateWait || e instanceof XDeadlineFailure || e instanceof XPaymentFailure || e instanceof XMediaPending || e instanceof XRequestRejected || e instanceof GlobalXFailure || e instanceof Error && ["budget", "bounded"].includes(e.message);
export const X_SKIP_REASONS = ["lookup_unavailable", "timeline_unavailable", "timeline_slice_pending", "timeline_page_limit"] as const;
export type XSkipReason = typeof X_SKIP_REASONS[number];
type AccountSkip = { key: string; reason: XSkipReason; at: number };
const id = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,18}$/.test(v);
const handle = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_]{1,15}$/.test(v);
const instant = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v));
const opaque = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= X_LIMITS.tokenUnits && !/[\x00-\x1f\x7f]/.test(v);
// Inspect decoded keys and values too: JSON Unicode escapes can hide the bearer
// from the raw-byte check. Iteration avoids recursion; the response byte cap and
// owned deadline bound this scan before any response settlement or persistence.
function rejectDecodedSecret(data: unknown, token: string, guard: () => void) {
  const inspect = (value: string) => {
    try { rejectPercentEncodedSecret(value, token, guard); }
    catch (e) { if (e instanceof XMediaSecretError) throw globalFail(); throw e; }
  };
  const pending: unknown[] = [data];
  while (pending.length) {
    guard(); const value = pending.pop();
    if (typeof value === "string") inspect(value);
    else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) { guard(); inspect(key); pending.push(child); }
    }
  }
}
const maxId = (a: string | undefined, b: string) => !a || b.length > a.length || b.length === a.length && b > a ? b : a;
const month = (at: number) => new Date(at).toISOString().slice(0, 7);
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
export type XFeedSettings = { enabled: true; handles: string[]; replyHandles: string[]; listId?: string; budgetUnits: number; cadenceMinutes: number; permanentImageRetentionHandles: string[] };
export function xFeedSettings(raw: DeskConfig["xFeed"]): XFeedSettings | undefined {
  if (raw === undefined || raw?.enabled === false) return;
  if (!raw || raw.enabled !== true || !Array.isArray(raw.handles) || raw.handles.length > X_LIMITS.accounts || raw.handles.some(h => !handle(h))
    || new Set(raw.handles.map(h => h.toLowerCase())).size !== raw.handles.length || raw.listId !== undefined && !id(raw.listId) || !raw.handles.length && !raw.listId
    || raw.replyHandles !== undefined && (!Array.isArray(raw.replyHandles) || raw.replyHandles.some(h => !handle(h) || !raw.handles!.some(followed => followed.toLowerCase() === h.toLowerCase())) || new Set(raw.replyHandles.map(h => h.toLowerCase())).size !== raw.replyHandles.length)
    || raw.permanentImageRetentionHandles !== undefined && (!Array.isArray(raw.permanentImageRetentionHandles) || raw.permanentImageRetentionHandles.some(h => !handle(h)) || new Set(raw.permanentImageRetentionHandles.map(h => h.toLowerCase())).size !== raw.permanentImageRetentionHandles.length)
    || typeof raw.monthlyBudgetUsd !== "number" || !Number.isFinite(raw.monthlyBudgetUsd) || raw.monthlyBudgetUsd <= 0 || raw.monthlyBudgetUsd > 1000
    || !/^\d+(?:\.\d{1,4})?$/.test(String(raw.monthlyBudgetUsd)) || !Number.isSafeInteger(raw.cadenceMinutes) || raw.cadenceMinutes! < 5 || raw.cadenceMinutes! > 10080) throw new Error("X feed settings are invalid.");
  const [whole, fraction = ""] = String(raw.monthlyBudgetUsd).split(".");
  const budgetUnits = Number(whole) * X_PRICES.usdUnits + Number(fraction.padEnd(4, "0"));
  return { enabled: true, handles: raw.handles.map(h => h.toLowerCase()), replyHandles: (raw.replyHandles ?? []).map(h => h.toLowerCase()), listId: raw.listId, budgetUnits, cadenceMinutes: raw.cadenceMinutes!, permanentImageRetentionHandles: (raw.permanentImageRetentionHandles ?? []).map(h => h.toLowerCase()) };
}
type User = { id: string; username: string };
type Post = { id: string; text: string; created_at: string; note_post?: { text: string; [key: string]: unknown }; note_tweet?: { text: string; [key: string]: unknown }; [key: string]: unknown };
type Batch = { selfRepliesOnly?: true; until?: string; since?: string; start?: string; end: string; next?: string; newest?: string; pages: number; tokens: string[] };
type PendingList = { id: string; startedAt: number; next?: string; users: User[]; pages: number; tokens: string[] };
type ArchiveBudget = { id: string; limitUnits: number };
type ExpansionResources = { media: string[]; poll: string[]; place: string[] };
type ExpansionMaximum = Record<keyof ExpansionResources, number>;
type Reservation = { expansionMaximum?: ExpansionMaximum; oneOff?: true; primaryAuthorOnly?: true; referencePostId?: string; archive?: ArchiveBudget; id: string; kind: "post" | "user"; maximum: number; units: number; months: string[]; at: number; backfillUserId?: string; settled?: { expansions?: ExpansionResources; units: number; expectedUnits: number; at: number; ids: string[] } };
const accountKey = (v: unknown): v is string => typeof v === "string" && (/^handle:[a-z0-9_]{1,15}$/.test(v) || /^user:[1-9][0-9]{0,18}$/.test(v));
type ExternalCharge = { id: string; sourceSha256: string; month: string; units: number; postResources: number; recordedAt: number };
type MediaSave = { at: number; sequence: number; digest: string };
type MediaSource = { primaryAuthorOnly?: true; authors: string[]; digest: string; includes: XIncludes; rows: Post[]; images: XImageRef[]; saves: Map<string, MediaSave>; attempts: Map<string, number>; reservationId: string; at: number };
export type XArchiveRecovery = { reservationId: string; archiveId: string; userId: string; start: string; end: string; selfRepliesOnly: boolean; at: number; retry?: "started" | "complete" | "failed" };
type State = {
  // Derived replay indexes; the observation array retains its original order.
  mediaObservationIds: Set<string>;
  mediaObservationResources: Map<string, ExpansionResources>;
  paidPostIds: bigint[];
  coverageIndex: Map<string, [bigint, bigint][]>;
  primaryAuthorCoverageIndex: Map<string, [bigint, bigint][]>;
  transportFailures: Map<string, TimelineTransportFailure>; archiveLaneStops: Map<string, XArchiveRecovery>; archiveFailures: Set<string>; archiveRecoveries: Map<string, XArchiveRecovery>; archiveCounts: Map<string, { archive: ArchiveBudget; settled: boolean; refused?: true; recovered?: true; at: number }>; primaryAuthorCoverage: Map<string, [bigint, bigint][]>; primaryAuthorArchives: Map<string, { since?: string; pending?: Batch }>; originalImages: Map<string, number>; primaryIds: Set<string>; coverage: Map<string, [bigint, bigint][]>; mediaPending: Set<string>; mediaSources: Map<number, MediaSource>; mediaTurn?: { sourceSequence: number; mediaKey: string }; externalCharges: Map<string, ExternalCharge>; mediaObservations: { reservationId: string; count: number; polls?: number; resources?: ExpansionResources; at: number }[]; turn?: { key: string; at: number }; skips: Map<string, AccountSkip>; enabledAt?: number; lastRun?: number; handles: Map<string, User>; list?: { id: string; at: number; users: User[] }; listAttempt?: { id: string; at: number }; pendingList?: PendingList; backfills: Map<string, { since?: string; pending?: Batch }>; streams: Map<string, { since?: string; pending?: Batch }>; reservations: Map<string, Reservation>; seen: Set<string>; paid: Set<string> };
type Timeline = { selfRepliesOnly?: true; coverage?: { since: string; until: string }; backfill?: true; deferredImages?: true; rows?: Post[]; includes?: XIncludes; images?: XImageRef[]; userId: string; since?: string; pending?: Batch; posts: { source: "x"; poster: string; userId: string; retrievedAt: string; post: Post }[] };
type PrimaryAuthorTimeline = Omit<Timeline, "since" | "rows" | "backfill"> & { backfill: true; since?: never; rows?: never };
type Event =
  | { type: "provider-stop"; reservationId: string; status: number; at: number }
  | ({ type: "archive-lane-stop" } & XArchiveRecovery)
  | ({ type: "archive-recovery" } & XArchiveRecovery)
  | { type: "archive-retry"; reservationId: string; phase: "started" | "complete" | "failed"; at: number }
  | { type: "archive-http-failure"; reservationId: string; status: number; errorBody: unknown; at: number }
  | { type: "archive-count-reserve"; id: string; archive: ArchiveBudget; query: string; start: string; end: string; at: number }
  | { type: "archive-count-refused"; reservationId: string; status: 401 | 403 | 429; errorBody: unknown; at: number }
  | { type: "archive-count-recovery"; reservationId: string; at: number }
  | { type: "archive-count-response"; reservationId: string; rawResponse: unknown; count: number; at: number }
  | { type:"image-original"; sourceSequence:number; sourceDigest:string; mediaKey:string; priorImageId:string; requestedUrl:string; image:XImageRef; at:number }
  | { type:"reference-response"; reservationId:string; requestedId:string; sourceSequence:number; sourceDigest:string; settled:NonNullable<Reservation["settled"]>; rows:Post[]; includes?:XIncludes }
  | { type: "request-reconciled"; reservationId: string; at: number; httpStatus: 0 | 400; units: 0; sourceSha256: string; rawResponse: unknown; balanceBeforeUsd: number; balanceAfterUsd: number }
  | { type: "image-update"; sourceSequence: number; sourceDigest: string; images: XImageRef[]; at: number }
  | { type: "image-expired"; sourceSequence: number; sourceDigest: string; keys: { mediaKey: string; imageId: string; savedSequence: number }[]; at: number }
  | { type: "image-turn"; sourceSequence: number; sourceDigest: string; mediaKey: string; at: number }
  | { type: "media-checked"; reservationId: string; at: number }
  | { type: "external-charge"; charge: ExternalCharge }
  | { type: "media-observed"; reservationId: string; count: number; polls?: number; at: number; rawResponse?: unknown }
  | { type: "run"; at: number; transportFailure?: TimelineTransportFailure; operatorAcknowledgement?: UnknownAcknowledgement; historyCovered?: { userId: string; since: string; clearPending?: true } }
  | { type: "turn"; key: string; at: number }
  | { type: "account-skip"; skip: AccountSkip }
  | { type: "enabled"; at: number }
  | { type: "list-start"; pending: PendingList }
  | { type: "list-failed" }
  | { type: "primary-author-batch"; userId: string; pending: Batch }
  | { type: "primary-author-response"; accountKey?: string; reservationId: string; settled: NonNullable<Reservation["settled"]>; timeline: PrimaryAuthorTimeline; resolved?: never; list?: never }
  | { type: "batch"; userId: string; pending: Batch; backfill?: true }
  | { type: "reserve"; reservation: Reservation }
  | { type: "response"; accountKey?: string; reservationId: string; settled: NonNullable<Reservation["settled"]>; resolved?: { requested: string; user: User }; list?: { pending?: PendingList; complete?: { id: string; at: number; users: User[] } }; timeline?: Timeline };
const empty = (): State => ({ mediaObservationIds: new Set(), mediaObservationResources: new Map(), paidPostIds: [], coverageIndex: new Map(), primaryAuthorCoverageIndex: new Map(), transportFailures: new Map(), archiveLaneStops: new Map(), archiveFailures: new Set(), archiveRecoveries: new Map(), archiveCounts: new Map(), primaryAuthorCoverage: new Map(), primaryAuthorArchives: new Map(), originalImages: new Map(), primaryIds: new Set(), coverage: new Map(), mediaPending: new Set(), mediaSources: new Map(), externalCharges: new Map(), mediaObservations: [], skips: new Map(), handles: new Map(), backfills: new Map(), streams: new Map(), reservations: new Map(), seen: new Set(), paid: new Set() });
function validNotePost(v: any): boolean { return v === undefined || !!(v && typeof v === "object" && !Array.isArray(v) && typeof v.text === "string" && v.text.length > 0 && v.text.length <= 40000); }
function validUser(u: any): u is User { return u && id(u.id) && handle(u.username); }
const expansionKinds = ["media", "poll", "place"] as const;
function expansionResources(raw: any): ExpansionResources {
  const out: ExpansionResources = { media: [], poll: [], place: [] };
  for (const kind of expansionKinds) {
    const rows = raw?.includes?.[kind === "poll" ? "polls" : kind === "place" ? "places" : "media"] ?? [];
    if (!Array.isArray(rows)) throw fail();
    out[kind] = rows.map(row => {
      const key = kind === "media" ? row?.media_key : row?.id;
      if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(key)) throw fail();
      return key;
    });
  }
  return out;
}
function expansionUnits(resources: ExpansionResources) {
  return expansionKinds.reduce((sum, kind) => sum + resources[kind].length * X_PRICES[kind], 0);
}
function expectedExpansionUnits(s: State, resources: ExpansionResources, at: number) {
  return expansionKinds.reduce((sum, kind) => sum + new Set(resources[kind].filter(i => !s.paid.has(`${day(at)}:${kind}:${i}`))).size * X_PRICES[kind], 0);
}
function validPricedSettlement(s: State, r: Reservation, paid: NonNullable<Reservation["settled"]>) {
  if (!r.expansionMaximum) return paid.expansions === undefined && paid.units === paid.ids.length * X_PRICES[r.kind];
  const observed = s.mediaObservationResources.get(r.id);
  if (!observed || !paid.expansions || JSON.stringify(observed) !== JSON.stringify(paid.expansions)) return false;
  const expectedPosts = new Set(paid.ids.filter(i => !s.paid.has(`${day(paid.at)}:${r.kind}:${i}`))).size * X_PRICES[r.kind];
  return paid.units === paid.ids.length * X_PRICES[r.kind] + expansionUnits(observed)
    && paid.expectedUnits === expectedPosts + expectedExpansionUnits(s, observed, paid.at);
}
function rememberExpansions(s: State, paid: NonNullable<Reservation["settled"]>) {
  if (paid.expansions) for (const kind of expansionKinds) for (const resource of paid.expansions[kind]) s.paid.add(`${day(paid.at)}:${kind}:${resource}`);
}
function validBatch(b: any): b is Batch {
  return b && (b.until === undefined || id(b.until)) && (b.since === undefined || id(b.since)) && (b.start === undefined || instant(b.start)) && instant(b.end) && (b.next === undefined || opaque(b.next)) && (b.newest === undefined || id(b.newest)) && Number.isSafeInteger(b.pages) && b.pages >= 0 && b.pages <= X_LIMITS.batchPages && Array.isArray(b.tokens) && b.tokens.length === b.pages && b.tokens.every(opaque) && new Set(b.tokens).size === b.tokens.length;
}
function validList(p: any): p is PendingList { return p && id(p.id) && Number.isSafeInteger(p.startedAt) && p.startedAt >= 0 && (p.next === undefined || opaque(p.next)) && Array.isArray(p.users) && p.users.length <= X_LIMITS.accounts && p.users.every(validUser) && new Set(p.users.map((u: User) => u.id)).size === p.users.length && Number.isSafeInteger(p.pages) && p.pages >= 0 && p.pages <= X_LIMITS.listPages && Array.isArray(p.tokens) && p.tokens.length === p.pages && p.tokens.every(opaque) && new Set(p.tokens).size === p.tokens.length; }
export class XFeedReplayError extends Error {}
// Only fixed schema names and a basename/line may leave replay diagnostics.
const replayEventTypes = new Set(["provider-stop", "archive-lane-stop", "archive-recovery", "archive-retry", "archive-http-failure", "archive-count-reserve", "archive-count-refused", "archive-count-recovery", "archive-count-response", "image-original", "reference-response", "request-reconciled", "image-update", "image-expired", "image-turn", "media-checked", "external-charge", "media-observed", "run", "turn", "account-skip", "enabled", "list-start", "list-failed", "primary-author-batch", "primary-author-response", "batch", "reserve", "response"]);
function apply(s: State, e: Event, record?: XRecord) {
  try { applyEvent(s, e, record); } catch (error) {
    if (!record) throw error;
    const location = error instanceof Error ? error.stack?.split("\n").find(line => !/\bat fail\b/.test(line) && /x-feed\.ts:\d+:\d+/.test(line))?.match(/x-feed\.ts:(\d+):\d+/)?.[1] : undefined;
    const sequence = Number.isSafeInteger(record.sequence) ? record.sequence : "unknown";
    const type = replayEventTypes.has(e?.type) ? e.type : "unsupported";
    const unsupported = type === "unsupported" ? "; event type is not supported by this runtime" : "";
    throw new XFeedReplayError(`Stored X feed replay failed at record ${sequence} (${type}, x-feed.ts:${location ?? "unknown"})${unsupported}; no posts were marked read.`);
  }
}
function applyEvent(s: State, e: Event, record?: XRecord) {
  if (!e || typeof e !== "object") throw fail();
  if (e.type === "provider-stop") {
    const r = s.reservations.get(e.reservationId);
    if (!r?.archive || r.settled || !Number.isSafeInteger(e.status) || e.status < 200 || e.status > 599 || !Number.isSafeInteger(e.at) || e.at < r.at) throw fail();
    return; // Expected provider refusal is evidence, never a refunded reservation.
  }
  if (e.type === "archive-lane-stop") {
    const r = s.reservations.get(e.reservationId), pending = s.primaryAuthorArchives.get(e.userId + (e.selfRepliesOnly ? ":self" : ""))?.pending;
    if (!r?.primaryAuthorOnly || r.settled || r.archive?.id !== e.archiveId || r.backfillUserId !== e.userId || !s.archiveFailures.has(r.id) || e.retry !== undefined
      || s.archiveLaneStops.has(r.id) || !instant(e.start) || !instant(e.end) || pending?.start !== e.start || pending.end !== e.end || !!pending.selfRepliesOnly !== e.selfRepliesOnly
      || !Number.isSafeInteger(e.at) || e.at < r.at) throw fail();
    s.archiveLaneStops.set(r.id, { ...e }); return;
  }
  if (e.type === "archive-recovery") {
    const r = s.reservations.get(e.reservationId), pending = s.primaryAuthorArchives.get(e.userId + (e.selfRepliesOnly ? ":self" : ""))?.pending;
    if (!r?.primaryAuthorOnly || r.settled || r.archive?.id !== e.archiveId || r.backfillUserId !== e.userId || e.retry !== undefined
      || s.archiveRecoveries.has(e.reservationId) || !instant(e.start) || !instant(e.end)
      || [...s.archiveRecoveries.values()].some(v => v.archiveId === e.archiveId && Date.parse(v.start) < Date.parse(e.end) && Date.parse(e.start) < Date.parse(v.end))
      || pending?.start !== e.start || pending.end !== e.end || !!pending.selfRepliesOnly !== e.selfRepliesOnly
      || !Number.isSafeInteger(e.at) || e.at < r.at) throw fail();
    s.archiveRecoveries.set(e.reservationId, { ...e }); return;
  }
  if (e.type === "archive-retry") {
    const r = s.archiveRecoveries.get(e.reservationId);
    if (!r || !Number.isSafeInteger(e.at) || e.at < r.at || (e.phase === "started" ? r.retry !== undefined : r.retry !== "started")) throw fail();
    if (e.phase === "complete" && uncovered(snowflake(r.start)-1n, snowflake(r.end), s.primaryAuthorCoverageIndex.get(r.userId + (r.selfRepliesOnly ? ":self" : "")) ?? [], s.paidPostIds).length) throw fail();
    r.retry = e.phase; return;
  }
  if (e.type === "archive-http-failure") {
    if (!s.reservations.has(e.reservationId) || !Number.isSafeInteger(e.status) || e.status < 0 || e.status > 599 || !Number.isSafeInteger(e.at)) throw fail();
    if (["transport", "body", "json", "provider", "primary_schema", "window_validation", "storage"].includes((e.errorBody as any)?.phase)) s.archiveFailures.add(e.reservationId);
    return; // Evidence only: the full uncertain reservation is never refunded.
  }
  if (e.type === "archive-count-reserve") {
    if (!/^[a-f0-9-]{36}$/.test(e.id) || s.archiveCounts.has(e.id) || !/^[A-Za-z0-9_-]{1,80}$/.test(e.archive?.id)
      || !Number.isSafeInteger(e.archive.limitUnits) || e.archive.limitUnits < 100 || e.archive.limitUnits > 100000
      || !/^from:[A-Za-z0-9_]{1,15} (?:-is:retweet -is:reply|to:[A-Za-z0-9_]{1,15} -is:retweet)$/.test(e.query)
      || !instant(e.start) || !instant(e.end) || Date.parse(e.start) >= Date.parse(e.end) || !Number.isSafeInteger(e.at)) throw fail();
    s.archiveCounts.set(e.id, { archive: e.archive, settled: false, at: e.at }); return;
  }
  if (e.type === "archive-count-refused" || e.type === "archive-count-recovery") {
    const r = s.archiveCounts.get(e.reservationId);
    if (!r || r.settled || !Number.isSafeInteger(e.at) || e.at < r.at) throw fail();
    if (e.type === "archive-count-refused") { if (r.refused || ![401,403,429].includes(e.status)) throw fail(); r.refused = true; }
    else { if (!r.refused || r.recovered) throw fail(); r.recovered = true; }
    r.at = e.at; return;
  }
  if (e.type === "archive-count-response") {
    const r = s.archiveCounts.get(e.reservationId), raw = e.rawResponse as any;
    if (!r || r.settled || r.refused || !Number.isSafeInteger(e.count) || e.count < 0 || (raw?.meta?.total_tweet_count ?? raw?.meta?.total_post_count) !== e.count
      || !Number.isSafeInteger(e.at)) throw fail();
    r.settled = true; r.at = e.at; return;
  }
  if (e.type === "request-reconciled") {
    const r = s.reservations.get(e.reservationId);
    if (!r?.archive || r.settled || ![0,400].includes(e.httpStatus) || e.units !== 0 || !/^[a-f0-9]{64}$/.test(e.sourceSha256) || !Number.isSafeInteger(e.at) || e.at < r.at || !Number.isFinite(e.balanceBeforeUsd) || e.balanceBeforeUsd < 0 || e.balanceBeforeUsd !== e.balanceAfterUsd) throw fail();
    r.settled = { units: 0, expectedUnits: 0, ids: [], at: e.at }; s.mediaPending.delete(r.id);
  } else if (["image-update", "image-expired", "image-turn"].includes(e.type)) {
    const update = e as Extract<Event, { type: "image-update" | "image-expired" | "image-turn" }>;
    const source = s.mediaSources.get(update.sourceSequence);
    if (!record || !source || source.digest !== update.sourceDigest || !Number.isSafeInteger(update.at) || update.at < source.at) throw fail();
    if (update.type === "image-update") {
      if (!Array.isArray(update.images) || update.images.length > 160 || new Set(update.images.map(r => r.mediaKey)).size !== update.images.length) throw fail();
      for (const ref of update.images) {
        const i = source.images.findIndex(r => r.mediaKey === ref.mediaKey);
        if (!validImageRef(ref) || i < 0 || !["unavailable", "bounded"].includes(source.images[i]!.status) || ref.status === "saved" && (ref.savedAt === undefined || ref.savedAt > update.at || ref.savedAt < source.at)) throw fail();
        if (ref.metadata) { const origin=s.mediaSources.get(ref.metadata.sourceSequence); if (!origin || origin.digest!==ref.metadata.sourceDigest || !origin.includes.media?.some(m=>JSON.stringify(m)===JSON.stringify(ref.metadata!.raw))) throw fail(); }
        source.images[i] = { ...ref };
        if (ref.status === "saved") source.saves.set(ref.mediaKey, { at: ref.savedAt!, sequence: record.sequence, digest: record.digest });
      }
    } else if (update.type === "image-expired") {
      if (!Array.isArray(update.keys) || !update.keys.length || update.keys.length > 160 || new Set(update.keys.map(k => k.mediaKey)).size !== update.keys.length) throw fail();
      for (const key of update.keys) {
        const i = source.images.findIndex(r => r.mediaKey === key.mediaKey), saved = source.saves.get(key.mediaKey);
        if (i < 0 || !saved || source.images[i]!.status !== "saved" || key.imageId !== source.images[i]!.imageId || key.savedSequence !== saved.sequence || update.at - saved.at <= X_MEDIA_LIMITS.retentionMs) throw fail();
        source.images[i] = { ...source.images[i]!, status: "expired", expiredAt: update.at };
      }
    } else {
      if (!source.images.some(r => r.mediaKey === update.mediaKey && ["unavailable", "bounded"].includes(r.status))) throw fail();
      source.attempts.set(update.mediaKey, update.at);
      s.mediaTurn = { sourceSequence: update.sourceSequence, mediaKey: update.mediaKey };
    }
  }
  else if (e.type === "image-original") {
    const source=s.mediaSources.get(e.sourceSequence),prior=source?.images.find(r=>r.mediaKey===e.mediaKey),raw=source?.includes.media?.find(m=>m.media_key===e.mediaKey)??prior?.metadata?.raw,key=`${e.sourceSequence}:${e.mediaKey}`;
    if(!record||!source||source.digest!==e.sourceDigest||prior?.status!=="saved"||prior.imageId!==e.priorImageId||s.originalImages.has(key)||raw?.type!=="photo"||originalPhotoUrl(raw)!==e.requestedUrl
      ||!validImageRef(e.image)||e.image.status!=="saved"||e.image.mediaKey!==e.mediaKey||e.image.metadata!==undefined||e.image.imageId===prior.imageId||e.image.savedAt!==e.at||!Number.isSafeInteger(e.at)||e.at<(prior.savedAt??source.at))throw fail();
    // A separate image-only source preserves the smaller prior capture and its
    // old reader arguments. Both versions keep ordinary source-dated retention.
    s.mediaSources.set(record.sequence,{primaryAuthorOnly:source.primaryAuthorOnly,authors:source.authors,digest:record.digest,includes:{media:[raw]},rows:[],images:[{...e.image}],saves:new Map([[e.mediaKey,{at:e.at,sequence:record.sequence,digest:record.digest}]]),attempts:new Map(),reservationId:source.reservationId,at:e.at});
    s.originalImages.set(key,record.sequence);
  }
  else if (e.type === "reference-response") {
    const r=s.reservations.get(e.reservationId),source=s.mediaSources.get(e.sourceSequence),paid=e.settled;
    if (!record || !r || r.kind!=="post" || r.maximum!==1 || r.referencePostId!==e.requestedId || r.settled || !source || source.digest!==e.sourceDigest
      || ![...source.rows,...(source.includes.posts??source.includes.tweets??[])].some(p=>p.id===e.requestedId)
      || !paid || !Number.isSafeInteger(paid.at) || paid.at<r.at || !r.months.includes(month(paid.at)) || !Array.isArray(paid.ids) || paid.ids.length>1 || paid.ids.some(i=>i!==e.requestedId)
      || !validPricedSettlement(s,r,paid) || !Number.isSafeInteger(paid.expectedUnits) || paid.expectedUnits<0 || paid.expectedUnits>paid.units
      || !Array.isArray(e.rows) || e.rows.length!==paid.ids.length || e.rows.some(p=>p.id!==e.requestedId || typeof p.text!=="string" || p.text.length>40000 || !validXFields(p) || !validNotePost(p.note_post) || !instant(p.created_at))) throw fail();
    const includes=validateXIncludes(e.includes,e.rows); if ((includes?.posts??includes?.tweets??[]).length) throw fail();
    const images:XImageRef[]=expectedXMediaKeys(includes,e.rows,!!r.expansionMaximum).map(mediaKey=>({mediaKey,status:"unavailable"}));
    s.mediaSources.set(record.sequence,{authors:source.authors,digest:record.digest,includes:includes??{},rows:e.rows,images,saves:new Map(),attempts:new Map(),reservationId:r.id,at:paid.at});
    if(images.length)s.mediaPending.add(r.id);r.settled=paid;
    rememberPaidPosts(s, r, paid);
    for(const resource of paid.ids)s.paid.add(`${day(paid.at)}:post:${resource}`); rememberExpansions(s,paid);
  }
  else if (e.type === "media-checked") {
    const r = s.reservations.get(e.reservationId);
    if (!r?.settled || !s.mediaPending.has(e.reservationId) || !Number.isSafeInteger(e.at) || e.at < r.settled.at) throw fail();
    s.mediaPending.delete(e.reservationId);
  }
  else if (e.type === "external-charge") {
    const c = e.charge;
    if (!validExternalCharge(c) || s.externalCharges.has(c.id) || [...s.externalCharges.values()].some(prior => prior.sourceSha256 === c.sourceSha256)) throw fail();
    s.externalCharges.set(c.id, c);
  }
  else if (e.type === "media-observed") {
    const r = s.reservations.get(e.reservationId);
    if (!r || r.kind !== "post" || r.settled || s.mediaObservationIds.has(r.id) || !Number.isSafeInteger(e.count) || e.count < 0 || e.count > 160 || e.polls !== undefined && (!Number.isSafeInteger(e.polls) || e.polls < 0 || e.polls > 40) || !Number.isSafeInteger(e.at) || e.at < r.at) throw fail();
    const body=e.rawResponse as any, resources = r.expansionMaximum ? expansionResources(body) : undefined;
    if(Array.isArray(body?.data))for(const p of body.data)if(id(p?.id))s.primaryIds.add(p.id);
    s.mediaObservationIds.add(r.id);
    if (resources) s.mediaObservationResources.set(r.id, resources);
    s.mediaObservations.push({ reservationId: r.id, count: e.count, ...(resources ? { resources } : {}), ...(e.polls !== undefined ? { polls: e.polls } : {}), at: e.at });
  }
  else if (e.type === "run") {
    if (!Number.isSafeInteger(e.at) || e.at < 0) throw fail();
    const transport = e.transportFailure;
    if (transport !== undefined) {
      const r = s.reservations.get(transport.reservationId);
      if (!r || r.kind !== "post" || r.oneOff || r.archive || r.referencePostId || r.settled || s.transportFailures.has(r.id)
        || !["timeout", "transport", "cancelled"].includes(transport.kind) || !Number.isSafeInteger(transport.elapsedMs) || transport.elapsedMs < 0
        || typeof transport.responseReceived !== "boolean" || !Number.isSafeInteger(transport.responseBytes) || transport.responseBytes < 0 || transport.responseBytes > X_LIMITS.responseBytes
        || !transport.responseReceived && transport.responseBytes !== 0 || !Number.isSafeInteger(transport.at) || transport.at < r.at
        || e.operatorAcknowledgement !== undefined || e.historyCovered !== undefined) throw fail();
      s.transportFailures.set(r.id, { ...transport });
    }
    const ack = e.operatorAcknowledgement;
    if (ack !== undefined) {
      const r = s.reservations.get(ack.reservationId);
      if (!r || r.archive || r.settled || s.mediaObservationIds.has(r.id) || e.historyCovered !== undefined
        || ack.note !== "unknown response, charged at hold" || ack.units !== r.units || !Number.isSafeInteger(ack.at) || ack.at < r.at
        || ack.automaticTimeout !== undefined && (ack.automaticTimeout !== true || !recoverableTimeout(s, r, ack.at))) throw fail();
      // Old readers accept run and ignore this extra metadata, retaining the
      // same full hold. New collectors settle that cost without inventing post
      // IDs, provider responses or interval coverage.
      r.settled = { units: r.units, expectedUnits: r.units, ids: [], at: ack.at };
    }
    const covered = e.historyCovered;
    if (covered) {
      const stream = s.streams.get(covered.userId);
      if (!id(covered.userId) || !id(covered.since) || stream?.pending && (!covered.clearPending || !pendingCovered(s, covered.userId, covered.since)) || stream?.since && maxId(stream.since, covered.since) !== covered.since) throw fail();
      s.streams.set(covered.userId, { since: covered.since });
      if (covered.clearPending) for (const key of s.skips.keys()) if (key === `user:${covered.userId}` || key.startsWith("handle:") && s.handles.get(key.slice(7))?.id === covered.userId) s.skips.delete(key);
    }
    s.lastRun = e.at;
  }
  else if (e.type === "turn") { if (!accountKey(e.key) || !Number.isSafeInteger(e.at) || e.at < (s.lastRun ?? 0)) throw fail(); s.turn = { key: e.key, at: e.at }; }
  else if (e.type === "account-skip") {
    const k = e.skip; if (!k || !accountKey(k.key) || k.key !== s.turn?.key || !X_SKIP_REASONS.includes(k.reason) || !Number.isSafeInteger(k.at) || k.at < s.turn.at) throw fail(); s.skips.set(k.key, { ...k });
  }
  else if (e.type === "enabled") { if (s.enabledAt !== undefined || !Number.isSafeInteger(e.at) || e.at < 0) throw fail(); s.enabledAt = e.at; }
  else if (e.type === "list-start") { if (!validList(e.pending)) throw fail(); s.pendingList = e.pending; s.listAttempt = { id: e.pending.id, at: e.pending.startedAt }; }
  else if (e.type === "list-failed") s.pendingList = undefined;
  else if (e.type === "primary-author-batch") {
    if (!id(e.userId) || !validBatch(e.pending) || !e.pending.since || !e.pending.until || BigInt(e.pending.since) >= BigInt(e.pending.until)) throw fail();
    if (e.pending.selfRepliesOnly !== undefined && e.pending.selfRepliesOnly !== true) throw fail();
    s.primaryAuthorArchives.set(e.userId + (e.pending.selfRepliesOnly ? ":self" : ""), { pending: e.pending });
  }
  else if (e.type === "batch") { if (!id(e.userId) || !validBatch(e.pending)) throw fail(); if (e.backfill !== undefined && e.backfill !== true) throw fail(); const streams = e.backfill ? s.backfills : s.streams; const old = streams.get(e.userId); if (old?.pending && !e.backfill) throw fail(); streams.set(e.userId, { since: old?.since, pending: e.pending }); }
  else if (e.type === "reserve") {
    const r = e.reservation;
    if (r?.expansionMaximum && (r.kind !== "post" || Object.keys(r.expansionMaximum).length !== 3 || r.expansionMaximum.media !== r.maximum * 4 || r.expansionMaximum.poll !== 0 || r.expansionMaximum.place !== 0)) throw fail();
    if (r?.archive && (!/^[A-Za-z0-9_-]{1,80}$/.test(r.archive.id) || !Number.isSafeInteger(r.archive.limitUnits) || r.archive.limitUnits < 1 || r.archive.limitUnits > 10000000)) throw fail();
    if (r && ["post", "user"].includes(r.kind) && Number.isSafeInteger(r.maximum) && r.maximum > (r.kind === "post" ? 40 : 20))
      throw fail(`Stored X ${r.kind} reservation requests ${r.maximum} resources, above this runtime's limit of ${r.kind === "post" ? 40 : 20}.`);
    if (!r || !/^[a-f0-9-]{36}$/.test(r.id) || s.reservations.has(r.id) || !["post", "user"].includes(r.kind) || !Number.isSafeInteger(r.maximum) || r.maximum < 1 || r.maximum > (r.kind === "post" ? 40 : 20) || r.units !== r.maximum * X_PRICES[r.kind] + (r.expansionMaximum ? expansionKinds.reduce((sum, kind) => sum + r.expansionMaximum![kind] * X_PRICES[kind], 0) : 0) || !Number.isSafeInteger(r.at) || r.at < 0 || !Array.isArray(r.months) || r.months.length < 1 || r.months.length > 2 || new Set(r.months).size !== r.months.length || r.months.some(m => !/^\d{4}-\d{2}$/.test(m)) || r.settled !== undefined || r.backfillUserId !== undefined && (r.kind !== "post" || !id(r.backfillUserId))) throw fail();
    if(r.oneOff!==undefined&&r.oneOff!==true)throw fail();
    if(r.referencePostId!==undefined && (!id(r.referencePostId) || r.kind!=="post" || r.maximum!==1 || s.primaryIds.has(r.referencePostId)))throw fail();
    if (r.primaryAuthorOnly !== undefined && (r.primaryAuthorOnly !== true || !r.archive || !r.backfillUserId || r.kind !== "post" || r.referencePostId !== undefined)) throw fail();
    if(r.referencePostId)s.primaryIds.add(r.referencePostId);
    s.reservations.set(r.id, { ...r, months: [...r.months] });
  } else if (e.type === "response" || e.type === "primary-author-response") {
    const primaryAuthorOnly = e.type === "primary-author-response";
    const r = s.reservations.get(e.reservationId), paid = e.settled;
    if (primaryAuthorOnly !== (r?.primaryAuthorOnly === true)) throw fail();
    if (primaryAuthorOnly && (!r?.archive || !e.timeline || e.resolved !== undefined || e.list !== undefined || r.backfillUserId !== e.timeline.userId)) throw fail();
    if (e.accountKey !== undefined && !accountKey(e.accountKey)) throw fail();
    if (!r || r.settled || !paid || !Number.isSafeInteger(paid.at) || paid.at < r.at || !Array.isArray(paid.ids) || paid.ids.length > r.maximum || paid.ids.some(v => !id(v)) || !validPricedSettlement(s, r, paid) || !Number.isSafeInteger(paid.expectedUnits) || paid.expectedUnits < 0 || paid.expectedUnits > paid.units || !r.months.includes(month(paid.at))) throw fail();
    if ([e.resolved, e.list, e.timeline].filter(v => v !== undefined).length !== 1) throw fail();
    if (e.resolved) { if (r.kind !== "user" || !handle(e.resolved.requested) || !validUser(e.resolved.user) || e.resolved.requested !== e.resolved.user.username.toLowerCase() || paid.ids.length !== 1 || paid.ids[0] !== e.resolved.user.id) throw fail(); if (e.accountKey !== undefined && e.accountKey !== `handle:${e.resolved.requested}`) throw fail(); s.handles.set(e.resolved.requested, e.resolved.user); if (e.accountKey && s.skips.get(e.accountKey)?.reason === "lookup_unavailable") s.skips.delete(e.accountKey); }
    if (e.list) {
      if (r.kind !== "user" || !s.pendingList || !!e.list.pending === !!e.list.complete) throw fail();
      if (e.list.pending) { if (!validList(e.list.pending) || e.list.pending.id !== s.pendingList.id) throw fail(); s.pendingList = e.list.pending; }
      else { const c = e.list.complete!; if (!id(c.id) || c.id !== s.pendingList.id || !Number.isSafeInteger(c.at) || !Array.isArray(c.users) || c.users.length > X_LIMITS.accounts || c.users.some(u => !validUser(u)) || new Set(c.users.map(u => u.id)).size !== c.users.length || new Set(c.users.map(u => u.username.toLowerCase())).size !== c.users.length) throw fail(); s.list = c; s.pendingList = undefined; }
    }
    if (e.timeline) {
      const t = e.timeline; if (t.backfill !== undefined && t.backfill !== true) throw fail();
      if (t.selfRepliesOnly !== undefined && (t.selfRepliesOnly !== true || !primaryAuthorOnly)) throw fail();
      const streamKey = t.userId + (t.selfRepliesOnly ? ":self" : "");
      const streams = primaryAuthorOnly ? s.primaryAuthorArchives : t.backfill ? s.backfills : s.streams, stream = streams.get(streamKey);
      if (!!stream?.pending?.selfRepliesOnly !== !!t.selfRepliesOnly) throw fail();
      if (primaryAuthorOnly && (t.backfill !== true || t.since !== undefined || t.rows !== undefined)) throw fail();
      if (e.accountKey !== undefined && e.accountKey !== `user:${t.userId}` && (!e.accountKey.startsWith("handle:") || s.handles.get(e.accountKey.slice(7))?.id !== t.userId)) throw fail();
      if (r.kind !== "post" || !id(t.userId) || !stream?.pending || (t.since !== undefined && !id(t.since)) || (t.pending !== undefined && !validBatch(t.pending)) || !Array.isArray(t.posts) || t.posts.length > r.maximum) throw fail();
      if (t.rows !== undefined && (!Array.isArray(t.rows) || t.rows.length > 20 || t.rows.some(p => !p || !id(p.id) || typeof p.text !== "string" || !validXFields(p) || p.text.length > 40000 || !validNotePost(p.note_post) || !instant(p.created_at) || !paid.ids.includes(p.id)) || new Set(t.rows.map(p => p.id)).size !== t.rows.length)) throw fail();
      if (t.coverage && (!t.backfill || !id(t.coverage.since) || !id(t.coverage.until) || BigInt(t.coverage.since) >= BigInt(t.coverage.until) || stream.pending.since && BigInt(t.coverage.since) < BigInt(stream.pending.since) || stream.pending.until && BigInt(t.coverage.until) > BigInt(stream.pending.until))) throw fail();
      const coverage = primaryAuthorOnly ? s.primaryAuthorCoverage : s.coverage;
      if (t.coverage) {
        const lower = BigInt(t.coverage.since), upper = BigInt(t.coverage.until);
        coverage.set(streamKey, [...(coverage.get(streamKey) ?? []), [lower, upper]]);
        const index = primaryAuthorOnly ? s.primaryAuthorCoverageIndex : s.coverageIndex;
        const ranges = index.get(streamKey) ?? []; addCoverage(ranges, lower, upper); index.set(streamKey, ranges);
      }
      const originalRows = [...(t.rows ?? []), ...t.posts.map(p => p.post)];
      if (t.includes !== undefined && originalRows.length > 20) throw fail();
      const includes = validateXIncludes(t.includes, originalRows);
      if (primaryAuthorOnly && (originalRows.some(p => !validXPrimaryAuthor(p, t.userId, !!t.selfRepliesOnly)) || (includes?.tweets ?? includes?.posts ?? []).length || paid.ids.length !== originalRows.length || new Set(paid.ids).size !== paid.ids.length)) throw fail();
      if (includes && (includes.tweets ?? includes.posts ?? []).some(p => !paid.ids.includes(p.id))) throw fail();
      if (t.images !== undefined && (!Array.isArray(t.images) || t.images.length > 160 || t.images.some(ref => !validImageRef(ref) || !expectedXMediaKeys(includes, originalRows, !!r.expansionMaximum).includes(ref.mediaKey)) || new Set(t.images.map(r => r.mediaKey)).size !== t.images.length)) throw fail();
      if (includes || expectedXMediaKeys(includes, originalRows, !!r.expansionMaximum).length) {
        if (!record) throw fail();
        // Old receipts sometimes listed only root images although their free
        // captured references declared more. Rebuild the omitted queue entries.
        const declared=expectedXMediaKeys(includes,originalRows,!!r.expansionMaximum),provided=t.images??[];
        const images:XImageRef[]=[...provided.map(r=>({...r})),...declared.filter(k=>!provided.some(r=>r.mediaKey===k)).map(mediaKey=>({mediaKey,status:"unavailable" as const}))];
        const source: MediaSource = { ...(primaryAuthorOnly ? { primaryAuthorOnly: true } : {}), authors: [], digest: record.digest, includes: includes ?? {}, rows: originalRows, images, saves: new Map(), attempts: new Map(), reservationId: r.id, at: paid.at };
        for (const ref of images) if (ref.status === "saved") source.saves.set(ref.mediaKey, { at: ref.savedAt ?? paid.at, sequence: record.sequence, digest: record.digest });
        s.mediaSources.set(record.sequence, source);
        if (t.deferredImages !== undefined) { if (t.deferredImages !== true || !images.length) throw fail(); s.mediaPending.add(r.id); }
      }
      for (const p of t.posts) {
        if (!p || p.source !== "x" || !handle(p.poster) || p.userId !== t.userId || !instant(p.retrievedAt) || !p.post || !id(p.post.id) || typeof p.post.text !== "string" || !validNotePost(p.post.note_post) || !instant(p.post.created_at) || !paid.ids.includes(p.post.id) || s.seen.has(p.post.id)) throw fail();
        s.seen.add(p.post.id); s.primaryIds.add(p.post.id);
      }
      for(const p of t.rows??[])s.primaryIds.add(p.id);
      const source = record && s.mediaSources.get(record.sequence);
      if (source) {
        // Freeze the validated timeline's author names at this source, including
        // repeated-row imports resolved by user ID. Enrichment and original-image
        // sources inherit this provenance, never names from text or file paths.
        source.authors = [...new Set([...t.posts.map(p => p.poster.toLowerCase()), ...[...s.handles.values(), ...(s.list?.users ?? [])].filter(u => u.id === t.userId).map(u => u.username.toLowerCase())])];
      }
      streams.set(streamKey, { since: t.pending ? stream.since : t.since ?? stream.since, pending: t.pending });
      if (e.accountKey) s.skips.delete(e.accountKey);
    }
    r.settled = paid;
    rememberPaidPosts(s, r, paid);
    for (const resource of paid.ids) s.paid.add(`${day(paid.at)}:${r.kind}:${resource}`); rememberExpansions(s,paid);
  } else throw fail("Stored X event type is not supported by this collector runtime.");
}
function recoverableTimeout(state: State, r: Reservation, at: number): boolean {
  const t = state.transportFailures.get(r.id);
  return !!(t && t.kind === "timeout" && !t.responseReceived && t.responseBytes === 0 && at - t.at >= timeoutRecoveryMs
    && r.kind === "post" && !r.archive && !r.oneOff && !r.referencePostId && !r.settled
    && !state.mediaObservationIds.has(r.id));
}
function used(s: State, m: string) { let units = [...s.externalCharges.values()].filter(c => c.month === m).reduce((sum, c) => sum + c.units, 0); for (const r of s.reservations.values()) if (!r.archive) units += r.settled && !s.mediaPending.has(r.id) ? r.months.includes(m) ? r.settled.units : 0 : r.units; return units; }
function archiveUsed(s: State, scope: ArchiveBudget) { let units = 0; for (const r of s.archiveCounts.values()) if (r.archive.id === scope.id) { if (r.archive.limitUnits !== scope.limitUnits) throw fail("Archive allowance changed without reconciliation."); units += r.refused ? 0 : 100; } for (const r of s.reservations.values()) if (r.archive?.id === scope.id) { if (r.archive.limitUnits !== scope.limitUnits) throw fail("Archive allowance changed without reconciliation."); units += r.settled?.units ?? r.units; } return units; }

/** Count requests share the persistent archive allowance with post pages. */
export function xArchiveAllowanceFromRecords(records: XRecord[], archive: { id: string; budgetUsd: number }) {
  const state = empty(); for (const r of records) apply(state, r.event as Event, r);
  return archiveUsed(state, { id: archive.id, limitUnits: Math.round(archive.budgetUsd * 10000) }) / 10000;
}

/** Explicit operator recovery, confined to one archive and frozen window. It
 * acknowledges uncertainty; it never settles/refunds the original reservation. */
export async function recordXArchiveRecovery(dataDir: string, input: { archiveId: string; start: string; end: string; selfRepliesOnly: boolean }, at = Date.now()) {
  const store = new XFeedStore(dataDir), signal = new AbortController().signal;
  try {
    if (!await store.lock(signal)) throw fail(); const records = store.load(() => {}), state = empty();
    for (const r of records) apply(state, r.event as Event, r);
    const prior = [...state.archiveRecoveries.values()].find(r => r.archiveId === input.archiveId && r.start === input.start && r.end === input.end && r.selfRepliesOnly === input.selfRepliesOnly);
    if (prior) return { ...prior };
    // Bind each unknown reservation to the batch that preceded that request,
    // not today's pending batch (two lanes can hold different failed windows).
    const batches = new Map<string, Batch>(), frozen = new Map<string, Batch>();
    for (const record of records) {
      const e = record.event as Event;
      if (e.type === "primary-author-batch") batches.set(e.userId, e.pending);
      if (e.type === "primary-author-response" && e.timeline.pending) batches.set(e.timeline.userId, e.timeline.pending);
      if (e.type === "reserve" && e.reservation.primaryAuthorOnly && e.reservation.backfillUserId) {
        const batch = batches.get(e.reservation.backfillUserId); if (batch) frozen.set(e.reservation.id, { ...batch });
      }
    }
    const candidates = [...state.reservations.values()].filter(r => !r.settled && r.primaryAuthorOnly && r.archive?.id === input.archiveId
      && frozen.get(r.id)?.start === input.start && frozen.get(r.id)?.end === input.end && !!frozen.get(r.id)?.selfRepliesOnly === input.selfRepliesOnly);
    if (candidates.length !== 1) throw fail(); const r = candidates[0]!;
    const event: Event = { type: "archive-recovery", ...input, reservationId: r.id, userId: r.backfillUserId!, at };
    apply(state, event, store.preview(event)); store.append(event, () => {});
    return { ...state.archiveRecoveries.get(r.id)! };
  } finally { await store.close(); }
}

/** Explicit lane isolation: never retry this lane; only its other query lane
 * in this same archive may continue past a newly recorded failed reservation. */
export async function recordXArchiveLaneStop(dataDir: string, archiveId: string, reservationId: string, at = Date.now()) {
  const store = new XFeedStore(dataDir), signal = new AbortController().signal;
  try {
    if (!await store.lock(signal)) throw fail(); const records = store.load(() => {}), state = empty();
    for (const r of records) apply(state, r.event as Event, r);
    const prior = state.archiveLaneStops.get(reservationId); if (prior) return { ...prior };
    const r = state.reservations.get(reservationId); if (!r?.primaryAuthorOnly || r.archive?.id !== archiveId || r.settled || !state.archiveFailures.has(r.id)) throw fail();
    let batch: Batch | undefined;
    for (const record of records) {
      const e = record.event as Event;
      if (e.type === "primary-author-batch" && e.userId === r.backfillUserId) batch = e.pending;
      if (e.type === "primary-author-response" && e.timeline.userId === r.backfillUserId && e.timeline.pending) batch = e.timeline.pending;
      if (e.type === "reserve" && e.reservation.id === r.id) break;
    }
    if (!batch?.start) throw fail();
    const event: Event = { type: "archive-lane-stop", reservationId, archiveId, userId: r.backfillUserId!, start: batch.start, end: batch.end, selfRepliesOnly: !!batch.selfRepliesOnly, at };
    apply(state, event, store.preview(event)); store.append(event, () => {}); return { ...state.archiveLaneStops.get(r.id)! };
  } finally { await store.close(); }
}

export async function recordXArchiveRetry(dataDir: string, reservationId: string, phase: "started" | "complete" | "failed", at = Date.now()) {
  const store = new XFeedStore(dataDir), signal = new AbortController().signal;
  try {
    if (!await store.lock(signal)) throw fail(); const records = store.load(() => {}), state = empty();
    for (const r of records) apply(state, r.event as Event, r);
    const prior = state.archiveRecoveries.get(reservationId); if (!prior) throw fail();
    if (prior.retry === phase) return;
    const event: Event = { type: "archive-retry", reservationId, phase, at };
    apply(state, event, store.preview(event)); store.append(event, () => {});
  } finally { await store.close(); }
}
export type XFeedResult = { spendGuard?: XBudgetDecision; providerStatus?: number; acknowledgedUnknownRequests?: number; acknowledgedUnknownUnits?: number; automaticallyAcknowledgedTimeoutRequests?: number; automaticallyAcknowledgedTimeoutUnits?: number; retryAfterMs?: number; archiveUnits?: number; stopReason?: "payment_or_credit" | "images_pending" | "pricing_unverified" | "provider_request_rejected"; mediaUnavailable?: number; mediaDownloadAttempts?: number; expiredImages?: number; prunedFiles?: number; postContextUnavailable?: number; apiMediaPricing?: number; pricedMediaResources?: number; apiPollPricing?: number; pricedPollResources?: number; apiPlacePricing?: number; pricedPlaceResources?: number; status: "disabled" | "cadence" | "busy" | "no_token" | "complete" | "partial" | "budget" | "bounded" | "unavailable"; requests: number; collected: number; conservativeUnits?: number; uncertainUnits?: number; expectedSoftDedupUnits?: number; skippedAccounts?: number; skipReasons?: Partial<Record<XSkipReason, number>> };
export type XBackfill = { allowanceApproval?: XAllowanceApproval; handles: string[]; startTime: string; archive?: { id: string; budgetUsd: number; endTime: string; pagesPerHandle?: number; primaryAuthorOnly?: boolean; originalsOnly?: boolean; selfRepliesOnly?: boolean; retainImagesForever?: boolean; recoveryRetryId?: string; pacedRequests?: boolean; allowanceApproval?: XAllowanceApproval } };
export type XFeedFailureContext = { stage: "storage" | "replay" | "collection"; recordSequence?: number };
export type XFeedOptions = { httpPolicy?: XHttpPolicy; allowanceApproval?: XAllowanceApproval; acknowledgeUnknown?: string[]; acknowledgeOnly?: boolean; requestLimit?: number; completeCapture?: boolean; backfill?: XBackfill; dataDir: string; settings?: DeskConfig["xFeed"]; fetch?: typeof fetch; getToken?: () => string | undefined; signal?: AbortSignal; wallNow?: () => number; monotonicNow?: () => number;
  // Installer diagnostics receive sanitized errors for primary-author requests.
  // Other exceptions still need CLI redaction; the bearer supports that scrub.
  onError?: (error: unknown, context: XFeedFailureContext, bearer: string) => void };
/** Local coverage only: the provider's unknown page count is never inferred
 * from elapsed days or posting pace. Shared by execution and offline planning. */
const snowflake = (at: string) => (BigInt(Date.parse(at)) - 1288834974657n) << 22n;
/** Subtract inclusive integer ranges, then return exclusive API boundaries.
 * Known primary AND expanded IDs are isolated paid points, not evidence that
 * the time between them was read. Coverage is indexed as inclusive integers;
 * legacy reply-excluding pages prove no reply coverage. */
function uncovered(lower: bigint, upper: bigint, covered: [bigint,bigint][], known: readonly bigint[]) {
  // Paid IDs are sorted once as they settle. A narrow coverage check must not
  // convert or visit every paid post in the journal on every replayed run.
  const ranges: [bigint,bigint][] = [];
  let lo = 0, hi = covered.length;
  while (lo < hi) { const mid = lo + Math.floor((hi - lo) / 2); if (covered[mid]![1] <= lower) lo = mid + 1; else hi = mid; }
  if (covered[lo] && covered[lo]![0] <= lower + 1n && covered[lo]![1] >= upper - 1n) return [];
  for (let i = lo; i < covered.length && covered[i]![0] < upper; i++) ranges.push(covered[i]!);
  for (let i = paidIdBound(known, lower + 1n); i < known.length && known[i]! < upper; i++) ranges.push([known[i]!, known[i]!]);
  ranges.sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const gaps: [bigint,bigint][] = []; let cursor = lower+1n;
  for (const [a,b] of ranges) { if (a > cursor) gaps.push([cursor-1n,a < upper ? a : upper]); if (b >= cursor) cursor=b+1n; if (cursor >= upper) break; }
  if (cursor < upper) gaps.push([cursor-1n,upper]);
  return gaps;
}
/** Coalesce inclusive covered integers without filling a missing boundary ID.
 * Keep the original exclusive receipts separately for replay/state consumers. */
function addCoverage(ranges: [bigint,bigint][], lower: bigint, upper: bigint) {
  let start = lower + 1n, end = upper - 1n;
  if (start > end) return;
  let lo = 0, hi = ranges.length;
  while (lo < hi) { const mid = lo + Math.floor((hi - lo) / 2); if (ranges[mid]![1] < start - 1n) lo = mid + 1; else hi = mid; }
  let next = lo;
  while (next < ranges.length && ranges[next]![0] <= end + 1n) {
    const [a,b] = ranges[next++]!; if (a < start) start = a; if (b > end) end = b;
  }
  ranges.splice(lo, next - lo, [start, end]);
}
/** First ID at or above the boundary; duplicates represent the same paid point. */
function paidIdBound(ids: readonly bigint[], value: bigint) {
  let lo = 0, hi = ids.length;
  while (lo < hi) { const mid = lo + Math.floor((hi - lo) / 2); if (ids[mid]! < value) lo = mid + 1; else hi = mid; }
  return lo;
}
function rememberPaidPosts(state: State, r: Reservation, paid: NonNullable<Reservation["settled"]>) {
  if (r.kind !== "post") return;
  for (const resource of paid.ids) {
    const value = BigInt(resource), i = paidIdBound(state.paidPostIds, value);
    if (state.paidPostIds[i] !== value) state.paidPostIds.splice(i, 0, value);
  }
}
function pendingCovered(state: State, userId: string, since: string) {
  const p = state.streams.get(userId)?.pending; if (!p) return false;
  const upper=snowflake(p.end), lower=p.since ? BigInt(p.since) : snowflake(p.start!)-1n;
  return BigInt(since) === upper-1n && !uncovered(lower,upper,state.coverageIndex.get(userId) ?? [],state.paidPostIds).length;
}
type RecoveryScope = { archiveId: string; start: string; end: string; selfRepliesOnly: boolean; retryId?: string };
function unsettledHistoryBlocks(state: State, records: XRecord[], userId: string, lower: bigint, upper: bigint, scope?: RecoveryScope) {
  if (scope && [...state.archiveLaneStops.values()].some(s => s.archiveId === scope.archiveId && s.userId === userId && s.selfRepliesOnly === scope.selfRepliesOnly)) return true;
  const unsettled = [...state.reservations.values()].filter(r => {
    if (r.backfillUserId !== userId || r.settled) return false;
    const stopped = state.archiveLaneStops.get(r.id);
    if (scope && stopped?.archiveId === scope.archiveId && stopped.selfRepliesOnly !== scope.selfRepliesOnly) return false;
    const recovery = state.archiveRecoveries.get(r.id);
    if (scope && recovery?.archiveId === scope.archiveId) {
      const disjoint = Date.parse(scope.end) <= Date.parse(recovery.start) || Date.parse(scope.start) >= Date.parse(recovery.end);
      const exactRetry = scope.retryId === r.id && recovery.retry === "started" && scope.start === recovery.start && scope.end === recovery.end && scope.selfRepliesOnly === recovery.selfRepliesOnly;
      if (disjoint || exactRetry || recovery.retry === "complete") return false;
    }
    return true;
  });
  if (!unsettled.length) return false;
  // Recover only the native ordered request chain: batch -> reserve -> raw,
  // or its next page after a response with the same frozen bounds. An import
  // can write reserve -> batch instead; that association is unknown here.
  // Freeze each request's own batch, never the user's newest pending batch.
  const batches = new Map<string, Batch>(), observed = new Set<string>();
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  for (let i = 0; i < records.length; i++) {
    const e = records[i]!.event as Event;
    if (e.type !== "reserve" || e.reservation.backfillUserId !== userId) continue;
    // Native media completion may sit between this page's proved response and
    // its next reservation. Traverse only its ordered, source-bound lifecycle;
    // no intervening request, batch, response or unrelated event is transparent.
    let previousIndex = i-1;
    while (previousIndex >= 0 && ["image-turn", "image-update", "media-checked"].includes((records[previousIndex]!.event as Event).type)) previousIndex--;
    const previousRecord = records[previousIndex], previous = previousRecord?.event as Event | undefined, next = records[i+1]?.event as Event | undefined;
    let batch: Batch | undefined;
    if (previousIndex === i-1 && (previous?.type === "primary-author-batch" || previous?.type === "batch" && previous.backfill) && previous.userId === userId) batch = previous.pending;
    if ((previous?.type === "response" || previous?.type === "primary-author-response") && previous.timeline?.backfill && previous.timeline.userId === userId && previous.timeline.pending) {
      const prior = batches.get(previous.reservationId), pending = previous.timeline.pending;
      let turn: string | undefined, checked = false, linked = true;
      for (let j = previousIndex+1; j < i; j++) {
        const media = records[j]!.event as Event;
        if (media.type === "media-checked") {
          if (checked || turn || media.reservationId !== previous.reservationId) { linked = false; break; }
          checked = true;
        } else if (media.type === "image-turn" || media.type === "image-update") {
          if (checked || media.sourceSequence !== previousRecord!.sequence || media.sourceDigest !== previousRecord!.digest) { linked = false; break; }
          if (media.type === "image-turn") {
            if (turn) { linked = false; break; } turn = media.mediaKey;
          } else {
            if (!turn || media.images.length !== 1 || media.images[0]!.mediaKey !== turn) { linked = false; break; } turn = undefined;
          }
        } else { linked = false; break; }
      }
      if (linked && !turn && (previousIndex === i-1 || checked) && prior && prior.since === pending.since && prior.until === pending.until && prior.start === pending.start && prior.end === pending.end) batch = pending;
    }
    const primaryBatch = previous?.type === "primary-author-batch" || previous?.type === "primary-author-response";
    if (batch && primaryBatch !== (e.reservation.primaryAuthorOnly === true)) batch = undefined;
    if (batch) batches.set(e.reservation.id, { ...batch });
    // Only an otherwise ordinary empty page qualifies. Included resources can
    // lie outside these author bounds and are not in the settled paid-ID gaps.
    // Errors and unknown/malformed response fields keep the entire hold blocked.
    if (next?.type === "media-observed" && next.reservationId === e.reservation.id) {
      const raw = next.rawResponse;
      if (!object(raw) || !object(raw.meta) || Object.keys(raw).some(k => !["data", "meta", "includes"].includes(k))
        || Object.keys(raw.meta).some(k => !["result_count", "next_token"].includes(k))) continue;
      const includes = raw.includes;
      if (includes !== undefined && (!object(includes) || "posts" in includes && "tweets" in includes
        || Object.entries(includes).some(([k, rows]) => !["posts", "tweets", "media", "polls"].includes(k) || !Array.isArray(rows) || rows.length))) continue;
      if ((raw.data === undefined || Array.isArray(raw.data) && !raw.data.length) && raw.meta.result_count === 0
        && opaque(raw.meta.next_token) && batch?.tokens.includes(raw.meta.next_token)) observed.add(e.reservation.id);
    }
  }
  for (const r of unsettled) {
    const batch = batches.get(r.id);
    if (!observed.has(r.id) || !batch?.since || !batch.until || BigInt(batch.since) >= BigInt(batch.until)
      || lower < BigInt(batch.until) && upper > BigInt(batch.since)) return true;
  }
  // The exception permits fresh bounded requests only, never resuming a cursor.
  return [state.backfills.get(userId)?.pending, state.primaryAuthorArchives.get(userId)?.pending].some(pending =>
    !!pending?.next && (!pending.since || !pending.until || BigInt(pending.since) >= BigInt(pending.until) || lower < BigInt(pending.until) && upper > BigInt(pending.since)));
}
function historyGaps(state: State, records: XRecord[], u: User, start: string, endTime: string, archive = false, complete = false, ordinary = false, primaryAuthorOnly = false, selfRepliesOnly = false, recovery?: RecoveryScope) {
  const forward = state.streams.get(u.id), pending=ordinary ? forward?.pending : undefined;
  const lower = pending?.since ? BigInt(pending.since) : snowflake(start)-1n;
  // Complete hourly collection uses the same ID-gap route as the archive, so a
  // legacy opaque cursor never silently keeps its old exclude-replies filter.
  const upper = snowflake(endTime);
  const blocked = !complete && !archive && !!(forward?.pending || forward?.since && BigInt(forward.since) < lower);
  let newest = forward?.since;
  const known=new Set<string>(), nonMatching = new Set<string>(), batches = new Map<string, Batch>(), covered: [bigint,bigint][] = [];
  // The two author lanes are disjoint. Splitting the self-reply search at every
  // newly saved original would buy no posts but issue one empty request per
  // original. Retain every already-paid ID that could match the chosen query;
  // legacy replies with missing target authors stay conservative known points.
  const couldMatch = (post: any) => {
    if (!primaryAuthorOnly) return true;
    if (contextProblem(post)) return true;
    const refs = [...(post.referenced_posts ?? []), ...(post.referenced_tweets ?? [])];
    return selfRepliesOnly ? post.in_reply_to_user_id !== undefined ? post.in_reply_to_user_id === u.id : refs.some(r => r.type === "replied_to")
      : post.in_reply_to_user_id === undefined && refs.every(r => r.type === "quoted");
  };
  const markKnown = (post: any) => { (couldMatch(post) ? known : nonMatching).add(post.id); };
  for (const record of records) {
    const e=record.event as Event;
    if (e.type === "batch" && e.userId === u.id) batches.set(e.backfill ? "history" : "forward",e.pending);
    if (archive && e.type === "reference-response") for (const post of e.rows) if (post.author_id === u.id) markKnown(post);
    if ((e.type !== "response" && e.type !== "primary-author-response") || !e.timeline) continue;
    const t=e.timeline,batch=batches.get(t.backfill ? "history" : "forward");
    const sameLane = primaryAuthorOnly === (e.type === "primary-author-response") && selfRepliesOnly === !!t.selfRepliesOnly;
    if (sameLane && t.userId === u.id && t.coverage) covered.push([BigInt(t.coverage.since),BigInt(t.coverage.until)]);
    else if (sameLane && !primaryAuthorOnly && !complete && t.userId === u.id && !t.pending && batch) covered.push([batch.since ? BigInt(batch.since) : snowflake(batch.start!)-1n,batch.until ? BigInt(batch.until) : snowflake(batch.end)]);
    if (t.userId === u.id) for (const p of t.posts) { newest=maxId(newest,p.post.id); markKnown(p.post); }
    // Other known authors cannot match from:this-user. Splitting on their IDs
    // creates thousands of free but useless empty queries across a follow list.
    for (const post of [...(t.rows ?? []),...(t.includes?.posts ?? t.includes?.tweets ?? [])]) if (post.author_id === undefined || post.author_id === u.id) markKnown(post);
  }
  // Older lane coverage excluded every stored ID. Those tiny remaining holes
  // need no request when their only IDs provably cannot match this query.
  const coverageIndex: [bigint,bigint][] = []; for (const [a,b] of covered) addCoverage(coverageIndex, a, b);
  const gaps = uncovered(lower,upper,coverageIndex,[...known].map(BigInt).sort((a,b) => a < b ? -1 : a > b ? 1 : 0)).filter(([a,b]) => {
    if (b-a-1n > BigInt(nonMatching.size)) return true;
    for (let n=a+1n;n<b;n++) if (!nonMatching.has(String(n))) return true;
    return false;
  });
  return { blocked,unreconciled:unsettledHistoryBlocks(state,records,u.id,lower,upper,recovery),newest,known,covered,gaps };
}

/** Read-only estimate of a bounded timeline or explicitly armed archive route.
 * Archive age is unrestricted; each archive window is still at most 60 days.
 * The remote population is unknown, so only the known
 * post/user component has an upper bound. No credential or provider is used. */
export function xBackfillPlanFromRecords(records: XRecord[], settings: DeskConfig["xFeed"], backfill: XBackfill, now = Date.now()) {
  return xBackfillPlansFromRecords(records, settings, [backfill], now)[0]!;
}
/** Replay a large immutable journal once for a multi-window offline plan. */
export function xBackfillPlansFromRecords(records: XRecord[], settings: DeskConfig["xFeed"], backfills: XBackfill[], now = Date.now()) {
  const cfg = xFeedSettings(settings);
  const state = empty(); for (const r of records) apply(state, r.event as Event, r);
  return backfills.map(backfill => {
  if (!cfg || !Array.isArray(backfill.handles) || !backfill.handles.length || backfill.handles.length > X_LIMITS.accounts
    || backfill.handles.some(h => !handle(h) || !cfg.handles.includes(h.toLowerCase()))
    || new Set(backfill.handles.map(h => h.toLowerCase())).size !== backfill.handles.length
    || !instant(backfill.startTime) || Date.parse(backfill.startTime) >= now - 10000
    || (backfill.archive ? !instant(backfill.archive.endTime) || Date.parse(backfill.archive.endTime) > now - 1000
      || Date.parse(backfill.startTime) >= Date.parse(backfill.archive.endTime)
      || Date.parse(backfill.startTime) < Date.parse(backfill.archive.endTime) - 60 * 86400000
      : Date.parse(backfill.startTime) < now - 60 * 86400000)) throw new Error("X backfill settings are invalid.");
  const accounts = backfill.handles.map(h => {
    const u = state.handles.get(h.toLowerCase());
    const plan = u ? historyGaps(state, records, u, backfill.startTime, backfill.archive?.endTime ?? new Date(now - 10000).toISOString(), !!backfill.archive, !!backfill.archive, false, !!backfill.archive?.primaryAuthorOnly, !!backfill.archive?.selfRepliesOnly, backfill.archive?.primaryAuthorOnly ? { archiveId: backfill.archive.id, start: backfill.startTime, end: backfill.archive.endTime, selfRepliesOnly: !!backfill.archive.selfRepliesOnly, retryId: backfill.archive.recoveryRetryId } : undefined) : undefined;
    const blocked = plan?.unreconciled ? "unreconciled_paid_response" : plan?.blocked ? "ordinary_catchup_pending" : undefined;
    const intervals = plan?.gaps.length ?? 1;
    const timelineRequestsUpperBound = blocked ? 0 : intervals ? backfill.archive?.pagesPerHandle ?? X_LIMITS.initialPages : 0;
    const lookupRequests = u ? 0 : 1;
    return { handle: h, ...(blocked ? { blocked } : {}), uncoveredIntervals: intervals,
      lookupRequests, initialTimelineRequests: blocked || !intervals ? 0 : 1,
      // Only the next request is fixed. Later pages/empty gaps depend on X.
      timelineRequestsUpperBound, knownPostUserCostUpperBoundUsd: (timelineRequestsUpperBound * X_LIMITS.postPage * 2 * X_PRICES.post + lookupRequests * X_PRICES.user) / X_PRICES.usdUnits };
  });
  const knownPostUserCostUpperBoundUsd = Math.min(accounts.reduce((n, a) => n + a.knownPostUserCostUpperBoundUsd, 0), X_LIMITS.requests * X_LIMITS.postPage * 2 * X_PRICES.post / X_PRICES.usdUnits);
  return { dryRun: true, paidRequestsMade: 0, startTime: backfill.startTime, plannedInitialRequests: accounts.reduce((n, a) => n + a.lookupRequests + a.initialTimelineRequests, 0),
    requestsUpperBound: Math.min(X_LIMITS.requests, accounts.reduce((n, a) => n + a.lookupRequests + a.timelineRequestsUpperBound, 0)),
    exactRequestCount: null, exactCostUsd: null, totalCostUpperBoundUsd: null, knownPostUserCostUpperBoundUsd,
    currentMonthKnownCostUsd: used(state, month(now)) / X_PRICES.usdUnits,
    monthlyBudgetUsd: cfg.budgetUnits / X_PRICES.usdUnits,
    remainingKnownBudgetUsd: Math.max(0, cfg.budgetUnits - used(state, month(now))) / X_PRICES.usdUnits,
    paidExecutionSupportsRequestedWindow: !!backfill.archive || Date.parse(backfill.startTime) >= now - 7 * 86400000,
    endpoint: backfill.archive ? "/2/tweets/search/all" : "/2/users/:id/tweets",
    ...(backfill.archive ? { separateArchiveBudgetUsd: backfill.archive.budgetUsd } : {}),
    completenessVerified: false, unpricedResources: [],
    limits: { timelineRecentPosts: 3200, timelineWithRepliesExcluded: 800, currentHistoricalPagesPerHandle: X_LIMITS.initialPages, globalRequests: X_LIMITS.requests, runSeconds: X_LIMITS.runMs / 1000 },
    accounts };
  });
}

export async function collectX(options: XFeedOptions): Promise<XFeedResult> {
  const result = await collectXRun(options);
  // A status-write failure must also fail visibly. Offline recovery and history
  // do not claim a completed ordinary feed collection.
  if (!options.backfill && !options.acknowledgeOnly) saveXCollectorStatus(options.dataDir, result, (options.wallNow ?? Date.now)());
  return result;
}
async function collectXRun(options: XFeedOptions): Promise<XFeedResult> {
  if (options.acknowledgeOnly !== undefined && (typeof options.acknowledgeOnly !== "boolean" || options.acknowledgeOnly && !options.acknowledgeUnknown)) throw new Error("Acknowledgement-only requires named unknown requests.");
  if (options.requestLimit !== undefined && (!Number.isSafeInteger(options.requestLimit) || options.requestLimit < 1 || options.requestLimit > X_LIMITS.requests)) throw new Error("X request limit is invalid.");
  const cfg = xFeedSettings(options.settings); if (!cfg) return { status: "disabled", requests: 0, collected: 0 };
  const backfill = options.backfill, archive = backfill?.archive;
  const scope: ArchiveBudget | undefined = archive ? { id: archive.id, limitUnits: Math.round(archive.budgetUsd * X_PRICES.usdUnits) } : undefined;
  if (archive && (!/^[A-Za-z0-9_-]{1,80}$/.test(archive.id) || !Number.isFinite(archive.budgetUsd) || archive.budgetUsd <= 0 || archive.budgetUsd > 1000 || !/^\d+(?:\.\d{1,4})?$/.test(String(archive.budgetUsd)) || !instant(archive.endTime) || Date.parse(archive.endTime) > (options.wallNow ?? Date.now)() - 1000 || Date.parse(archive.endTime) <= Date.parse(backfill!.startTime) || archive.pagesPerHandle !== undefined && (!Number.isSafeInteger(archive.pagesPerHandle) || archive.pagesPerHandle < 1 || archive.pagesPerHandle > 100) || archive.primaryAuthorOnly !== undefined && typeof archive.primaryAuthorOnly !== "boolean")) throw new Error("X archive settings are invalid.");
  const primaryAuthorOnly = archive?.primaryAuthorOnly === true;
  const selfRepliesOnly = archive?.selfRepliesOnly === true;
  if (archive?.selfRepliesOnly !== undefined && (typeof archive.selfRepliesOnly !== "boolean" || selfRepliesOnly && !primaryAuthorOnly)) throw new Error("X archive settings are invalid.");
  if (archive?.retainImagesForever !== undefined && typeof archive.retainImagesForever !== "boolean") throw new Error("X archive settings are invalid.");
  if (archive?.pacedRequests !== undefined && typeof archive.pacedRequests !== "boolean") throw new Error("X archive settings are invalid.");
  if (archive?.originalsOnly !== undefined && typeof archive.originalsOnly !== "boolean") throw new Error("X archive settings are invalid.");
  const complete = !!options.completeCapture || !!archive;
  const pageSize = complete ? 10 : X_LIMITS.postPage;
  const wall = options.wallNow ?? Date.now, clock = options.monotonicNow ?? performance.now.bind(performance), end = clock() + X_LIMITS.runMs, signal = options.signal ?? new AbortController().signal;
  const guard = () => { if (signal.aborted || !Number.isSafeInteger(wall()) || wall() < 0) throw globalFail(); if (clock() >= end) throw new XDeadlineFailure(); };
  if (backfill && (!Array.isArray(backfill.handles) || !backfill.handles.length || backfill.handles.length > X_LIMITS.accounts || backfill.handles.some(h => !handle(h) || !cfg.handles.includes(h.toLowerCase())) || new Set(backfill.handles.map(h => h.toLowerCase())).size !== backfill.handles.length || !instant(backfill.startTime) || Date.parse(backfill.startTime) < (archive ? Date.parse(archive.endTime) - 60 * 86400000 : wall() - 7 * 86400000) || Date.parse(backfill.startTime) >= wall() - 10000)) throw new Error("X backfill settings are invalid.");
  let store: XFeedStore | undefined, state = empty(), requests = 0, collected = 0, listFailed = false, expiredImages = 0, prunedFiles = 0, postContextUnavailable = 0;
  const runSkips = new Map<string, XSkipReason>(), mediaWork: {downloads:number;bytes:number;paused?:boolean} = { downloads: 0, bytes: 0 };
  const missingMedia = () => [...state.mediaSources.values()].reduce((sum, source) => sum + source.images.filter(r => ["unavailable", "bounded"].includes(r.status)).length, 0);
  let acknowledged = 0, acknowledgedUnits = 0, automaticTimeouts = 0, automaticTimeoutUnits = 0, providerStatus: number | undefined;
  const result = (status: XFeedResult["status"]): XFeedResult => ({ status, requests, collected, ...(providerStatus !== undefined ? { providerStatus } : {}), ...(acknowledged ? { acknowledgedUnknownRequests: acknowledged, acknowledgedUnknownUnits: acknowledgedUnits } : {}), ...(automaticTimeouts ? { automaticallyAcknowledgedTimeoutRequests: automaticTimeouts, automaticallyAcknowledgedTimeoutUnits: automaticTimeoutUnits } : {}), ...(scope ? { archiveUnits: archiveUsed(state, scope) } : {}), mediaUnavailable: missingMedia(), expiredImages, prunedFiles, postContextUnavailable, mediaDownloadAttempts: mediaWork.downloads, apiMediaPricing: .005, apiPollPricing: .005, apiPlacePricing: .005, pricedMediaResources: state.mediaObservations.reduce((sum, m) => sum + (m.resources?.media.length ?? 0), 0), pricedPollResources: state.mediaObservations.reduce((sum, m) => sum + (m.resources?.poll.length ?? 0), 0), pricedPlaceResources: state.mediaObservations.reduce((sum, m) => sum + (m.resources?.place.length ?? 0), 0), skippedAccounts: runSkips.size, skipReasons: Object.fromEntries(X_SKIP_REASONS.filter(reason => [...runSkips.values()].includes(reason)).map(reason => [reason, [...runSkips.values()].filter(r => r === reason).length])), conservativeUnits: used(state, month(wall())), uncertainUnits: [...state.reservations.values()].filter(r => !r.settled || state.mediaPending.has(r.id)).reduce((sum, r) => sum + r.units, 0), expectedSoftDedupUnits: [...state.reservations.values()].filter(r => r.settled && r.months.includes(month(wall()))).reduce((sum, r) => sum + r.settled!.expectedUnits, 0) });
  let replayRecords: XRecord[] = [];
  const commit = (e: Event) => { guard(); try { const record = store!.preview(e); apply(state, e, record); const written = store!.append(e, guard); if (written.digest !== record.digest) throw fail(); replayRecords.push(written); } catch (error) { throw globalFail(error); } };
  const skip = (key: string, reason: XSkipReason) => { guard(); commit({ type: "account-skip", skip: { key, reason, at: wall() } }); runSkips.set(key, reason); };
  let token = "", failureStage: XFeedFailureContext["stage"] = "storage", failureRecord: number | undefined;
  async function request(path: string, query: Record<string, string>, kind: Reservation["kind"], maximum: number, backfillUserId?: string, referencePostId?: string, beforeRaw?: (data: any) => void): Promise<{ data: any; reservation: Reservation }> {
    guard();
    if (archive?.pacedRequests) {
      const at = wall(), times = [...state.reservations.values(), ...state.archiveCounts.values()].map(r => r.at).filter(t => t > at - 900000).sort((a, b) => a - b);
      const last = Math.max(0, ...[...state.reservations.values()].map(r => r.settled?.at ?? r.at), ...[...state.archiveCounts.values()].map(r => r.at));
      const delay = Math.max(0, last + 1050 - at, times.length >= 250 ? times[times.length - 250]! + 900050 - at : 0);
      if (delay > Math.max(0, end - clock() - X_LIMITS.requestMs - 1000)) throw new XRateWait(delay);
      if (delay) await waitX(delay, signal);
      guard(); if (end - clock() < X_LIMITS.requestMs + 1000) throw new Error("bounded");
    }
    if (primaryAuthorOnly && referencePostId) throw globalFail();
    // Preserve the paid response first, then finish its public CDN images before
    // buying another page. A failed/bounded image cannot masquerade as complete.
    if (complete && kind === "post" && !referencePostId) { await drainMedia(); if (availableMissingMedia()) throw new XMediaPending(); }
    if (path === "/2/tweets/search/all") {
      const last = Math.max(0,...[...state.reservations.values()].filter(r => r.kind === "post").map(r => r.settled?.at ?? r.at));
      const delay = Math.max(0,last+1050-wall());
      if (delay) await waitX(delay, signal); guard();
    }
    if (!store!.requestCapacity()) throw new Error("bounded");
    if (requests >= Math.min(X_LIMITS.requests, options.requestLimit ?? X_LIMITS.requests)) throw new Error("bounded");
    if (archive?.pacedRequests && end - clock() < X_LIMITS.requestMs + 1000) throw new Error("bounded");
    // Only attachment media are expanded: four per returned primary/reference
    // post. Full capture requests 10 rows, ordinary timelines 20.
    if (kind === "post") maximum = referencePostId ? 1 : Number(query.max_results) * (query.expansions?.includes("referenced_posts") ? 2 : 1);
    const expansionMaximum: ExpansionMaximum | undefined = kind === "post" ? { media: maximum * 4, poll: 0, place: 0 } : undefined;
    const at = wall(), months = [...new Set([month(at), month(at + X_LIMITS.requestMs)])], units = maximum * X_PRICES[kind] + (expansionMaximum ? expansionMaximum.media * X_PRICES.media : 0);
    if (scope ? archiveUsed(state, scope) + units > scope.limitUnits : months.some(m => used(state, m) + units > cfg!.budgetUnits)) throw new Error("budget");
    const reservation: Reservation = { id: crypto.randomUUID(), kind, maximum, units, months, at, ...(expansionMaximum ? { expansionMaximum } : {}), ...(backfill?{oneOff:true as const}:{}), ...(scope ? { archive: scope } : {}), ...(primaryAuthorOnly && backfillUserId ? { primaryAuthorOnly: true } : {}), ...(referencePostId?{referencePostId}:{}), ...(backfillUserId ? { backfillUserId } : {}) };
    // The host gate waits before either spend ledger reserves or the owned
    // request timer starts. A cancelled queue therefore creates no paid hold.
    const controller = new AbortController(), joined = AbortSignal.any([signal, controller.signal]);
    let deadline = end, timer: ReturnType<typeof setTimeout> | undefined, dispatched = false, requestStarted = 0, responseReceived = false, responseBytes = 0;
    const check = () => { guard(); if (joined.aborted || clock() >= deadline) throw fail(); };
    const owned = async <T>(p: Promise<T>): Promise<T> => {
      check(); return new Promise<T>((resolve, reject) => { const stop = () => { cleanup(); reject(fail()); }, t = setTimeout(stop, Math.max(0, deadline - clock())), cleanup = () => { clearTimeout(t); joined.removeEventListener("abort", stop); }; joined.addEventListener("abort", stop, { once: true }); p.then(v => { cleanup(); try { check(); resolve(v); } catch { reject(fail()); } }, error => { cleanup(); reject(dispatched && !(error instanceof PoliteRefusal) ? fail() : error); }); if (joined.aborted) stop(); });
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, httpStatus = 0, failureRecorded = false;
    let failurePhase = "transport", safeErrorBody: unknown, safeBodyShape: unknown;
    const recordFailure = (errorBody: unknown) => {
      const event: Event = { type: "archive-http-failure", reservationId: reservation.id, status: httpStatus, errorBody, at: wall() };
      // A response deadline must not prevent this small bounded evidence write.
      const record = store!.preview(event); apply(state, event, record); store!.append(event, () => {}); failureRecorded = true;
    };
    try {
      check(); const url = new URL(path, "https://api.x.com"); for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const p = politeFetch(url, { method: "GET", headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: joined }, {
        ...options.httpPolicy, fetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const response = await (options.fetch ?? fetch)(input, init);
          // Observe headers before the polite transport inspects error bodies;
          // a timeout during that inspection must remain a manual recovery.
          responseReceived = true;
          return response;
        }, deadline: (options.httpPolicy?.now ?? Date.now)() + Math.max(0,end-clock()),
        beforeRequest: async () => {
          guard();
          const spendGuard = await guardXSpend({ dataDir:options.dataDir, kind:backfill?"one-off":"feed", requestId:reservation.id, reserveUsd:units/10000,
            maximumSpendUsd:scope?Math.max(0,(scope.limitUnits-archiveUsed(state,scope))/10000):backfill?Math.max(0,(cfg!.budgetUnits-used(state,month(wall())))/10000):units/10000, approval:archive?.allowanceApproval ?? backfill?.allowanceApproval ?? options.allowanceApproval, now:wall(), signal }).catch(error=>{throw globalFail(error)});
          if(!spendGuard.allowed)throw new XSpendGuardStop(spendGuard);
          reservation.at=wall();reservation.months=[...new Set([month(reservation.at),month(reservation.at+X_LIMITS.requestMs)])];
          if(!scope&&reservation.months.some(m=>used(state,m)+units>cfg!.budgetUnits))throw new Error("budget");
          commit({type:"reserve",reservation});guard();dispatched=true;requests++;requestStarted=clock();
          deadline=Math.min(end,requestStarted+X_LIMITS.requestMs);timer=setTimeout(()=>controller.abort(),Math.max(0,deadline-clock()));
        },
        isRefusal: async response => {
          if(response.status!==403||archive)return true;
          const reader=response.clone().body?.getReader();let body="";
          if(reader)try{let bytes=0;while(bytes<16384){check();const row=await owned(reader.read());if(row.done)break;bytes+=row.value.length;body+=new TextDecoder().decode(row.value.subarray(0,Math.max(0,16384-(bytes-row.value.length))))}}finally{void reader.cancel().catch(()=>{})}
          return /(?:monthly\s+)?spend(?:ing)?[ _-]+(?:cap|limit).{0,80}(?:reach|exceed)|(?:reach|exceed).{0,80}spend(?:ing)?[ _-]+(?:cap|limit)/i.test(body);
        }
      });
      p.then(r => { if (joined.aborted || clock() >= deadline) void r.body?.cancel().catch(() => {}); }, () => {});
      const response = await owned(p); httpStatus = response.status; if (response.redirected || !response.body) { void response.body?.cancel().catch(() => {}); throw fail(); }
      failurePhase = "body";
      reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      while (true) { check(); const p = await owned(reader.read()); check(); if (p.done) break; bytes += p.value.byteLength; responseBytes = Math.min(bytes, X_LIMITS.responseBytes); if (bytes > X_LIMITS.responseBytes) throw fail(); chunks.push(p.value); }
      failurePhase = "json";
      check(); const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); if (raw.includes(token)) throw globalFail();
      let data: any;
      try { data = JSON.parse(raw); }
      catch (error) { if (response.ok) throw error; data = { title: "Provider returned a non-JSON error response." }; }
      rejectDecodedSecret(data, token, check); check();
      if (archive?.pacedRequests) {
        safeBodyShape = xFailureBodyShape(data);
        // Keep bounded, credential-scrubbed failure evidence without turning an
        // unsuccessful request into a zero-cost settlement or a paid post page.
        const scrub = (v: unknown): string => typeof v === "string" ? v.replace(/(?:Bearer\s+\S+|https?:\/\/\S+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi, "[redacted]").slice(0, 2000) : "";
        safeErrorBody = { title: scrub(data?.title), detail: scrub(data?.detail), status: response.status,
          errors: (Array.isArray(data?.errors) ? data.errors : []).slice(0, 20).map((e: any) => ({ title: scrub(e?.title), detail: scrub(e?.detail), message: scrub(e?.message), code: Number.isSafeInteger(e?.code) ? e.code : null })) };
        if (!response.ok) recordFailure({ phase: "provider", provider: safeErrorBody, bodyShape: xFailureBodyShape(data) });
      }
      failurePhase = "provider";
      const providerError = JSON.stringify([data?.title, data?.type, data?.detail, ...(Array.isArray(data?.errors) ? data.errors.map((e: any) => [e?.title, e?.type, e?.detail]) : [])]);
      const paymentFailure = response.status === 402 || /credits?[-_ ]?(?:depleted|exhausted)|payment[-_ ]?required|insufficient[-_ ]?credits?/i.test(providerError);
      if (!response.ok || paymentFailure) {
        providerStatus = response.status;
        // Sign-in, provider limits and service refusals are expected job findings.
        // Preserve their reservation and status, then stop paid work with partial.
        if (archive?.pacedRequests) commit({ type: "provider-stop", reservationId: reservation.id, status: response.status, at: wall() });
        if (paymentFailure) throw new XPaymentFailure();
        const tokenRefused = [401, 429].includes(response.status) || response.status === 403 && /(?:monthly\s+)?spend(?:ing)?[ _-]+(?:cap|limit).{0,80}(?:reach|exceed)|(?:reach|exceed).{0,80}spend(?:ing)?[ _-]+(?:cap|limit)/i.test(providerError);
        if (primaryAuthorOnly || archive && response.status === 400 || tokenRefused) throw new XRequestRejected();
        // Ordinary per-account failures (for example a deleted account) retain
        // the existing skip/fairness behavior so other accounts can progress.
        throw fail();
      }
      if (!response.ok || !data || typeof data !== "object" || Array.isArray(data) || kind !== "post" && data.includes !== undefined) throw fail();
      if (reservation.primaryAuthorOnly) {
        failurePhase = "primary_schema";
        validateXPrimaryAuthorResponse(data, backfillUserId!, Number(query.max_results), selfRepliesOnly);
        failurePhase = "window_validation";
        if (!beforeRaw) throw fail(); beforeRaw(data);
      }
      // Missing/deleted referenced posts are provider evidence, not grounds to
      // discard an otherwise paid page. Keep the full response for offline repair.
      failurePhase = "storage";
      if (kind === "post") commit({ type: "media-observed", reservationId: reservation.id, count: Math.min(160, Array.isArray(data.includes?.media) ? data.includes.media.length : 0), polls: Math.min(40, Array.isArray(data.includes?.polls) ? data.includes.polls.length : 0), at: wall(), rawResponse: data });
      if (data.errors !== undefined && (!Array.isArray(data.errors) || data.errors.some((e: any) => !e || typeof e.type !== "string" || !/\/(?:resource-not-found|not-authorized-for-resource)$/.test(e.type)))) throw fail();
      return { data, reservation };
    } catch (error) {
      if (dispatched && !backfill && kind === "post" && !referencePostId && ["transport", "body"].includes(failurePhase)) {
        const transportFailure: TimelineTransportFailure = { reservationId: reservation.id,
          kind: signal.aborted ? "cancelled" : controller.signal.aborted || clock() >= deadline ? "timeout" : "transport",
          elapsedMs: Math.max(0, Math.round(clock() - requestStarted)), responseReceived, responseBytes, at: wall() };
        // A run/request deadline cannot discard this small, source-bound receipt.
        // Store only typed facts, never exception text, URLs or response bytes.
        const event: Event = { type: "run", at: state.lastRun ?? wall(), transportFailure };
        try {
          const record = store!.preview(event); apply(state, event, record); store!.append(event, () => {}); replayRecords.push(record);
        } catch { throw globalFail(); }
      }
      if(error instanceof PoliteRefusal){
        providerStatus=error.status;
        if(dispatched&&archive?.pacedRequests&&!failureRecorded)recordFailure({phase:"provider",title:"Shared HTTP transport refused this host.",status:error.status});
        throw new XRequestRejected();
      }
      if(!dispatched){
        if(globalStop(error))throw error;
        if(error instanceof Error&&/^Outside-source (?:request cancelled or expired|pacing exceeds request deadline|pacing busy)\./.test(error.message))throw new XDeadlineFailure();
        throw globalFail();
      }
      if (archive?.pacedRequests && !failureRecorded && !(error instanceof XPaymentFailure) && !(error instanceof XRequestRejected)) {
        // No raw transport exception can enter the journal or diagnostics.
        recordFailure({ title: "Request or validation failed.", phase: failurePhase, ...(safeErrorBody ? { provider: safeErrorBody } : {}), ...(safeBodyShape ? { bodyShape: safeBodyShape } : {}) });
      }
      // Parser/transport exceptions may contain rejected response text. Do not
      // pass them, or their causes, to diagnostics or an account-local fallback.
      if (primaryAuthorOnly && !(error instanceof XPaymentFailure) && !(error instanceof XRequestRejected)) throw globalFail();
      throw error;
    } finally { clearTimeout(timer); controller.abort(); if (reader) void reader.cancel().catch(() => {}); }
  }
  function settlement(r: Reservation, ids: string[]): NonNullable<Reservation["settled"]> {
    const at = wall(); guard(); if (at < r.at || !r.months.includes(month(at))) throw fail();
    const fresh = new Set(ids.filter(i => !state.paid.has(`${day(at)}:${r.kind}:${i}`)));
    const resources = r.expansionMaximum ? state.mediaObservationResources.get(r.id) : undefined;
    if (r.expansionMaximum && !resources) throw fail();
    return { ...(resources ? { expansions: resources } : {}), units: ids.length * X_PRICES[r.kind] + (resources ? expansionUnits(resources) : 0), expectedUnits: fresh.size * X_PRICES[r.kind] + (resources ? expectedExpansionUnits(state, resources, at) : 0), ids, at };
  }
  function page(data: any, maximum: number): { rows: any[]; next?: string } {
    const rows = data.data ?? [];
    if (!Array.isArray(rows) || rows.length > maximum || !data.meta || data.meta.result_count !== rows.length || data.meta.next_token !== undefined && !opaque(data.meta.next_token)) throw fail();
    return { rows, next: data.meta.next_token };
  }
  async function collectHistory(u: User, key: string, ordinary = false) {
    // Excluding replies also drops the author's own thread continuations; the
    // owner keeps those only for replyHandles (or an unfiltered history run).
    const excludeReplies = primaryAuthorOnly || (ordinary ? !cfg!.replyHandles.includes(u.username.toLowerCase()) : archive?.originalsOnly === true);
    const pending=ordinary ? state.streams.get(u.id)?.pending : undefined;
    const start = ordinary ? pending!.start ?? new Date(Number(BigInt(pending!.since!) >> 22n)+1288834974657).toISOString() : backfill!.startTime;
    const endTime = ordinary ? pending!.end : archive?.endTime ?? new Date(wall() - 10000).toISOString();
    const plan = historyGaps(state,replayRecords,u,start,endTime,!!archive,complete,ordinary,primaryAuthorOnly,selfRepliesOnly, archive && primaryAuthorOnly ? { archiveId: archive.id, start, end: endTime, selfRepliesOnly, retryId: archive.recoveryRetryId } : undefined);
    if (plan.unreconciled) { skip(key, "timeline_unavailable"); return; }
    if (plan.blocked) { skip(key, "timeline_slice_pending"); return; }
    const { known, gaps } = plan, forward = state.streams.get(u.id);
    let newest = plan.newest, pages = 0;
    for (const [lo,hi] of [...gaps].reverse()) {
      const since=lo.toString(); let until=hi.toString();
      const prior=(primaryAuthorOnly ? state.primaryAuthorArchives : state.backfills).get(u.id + (selfRepliesOnly ? ":self" : ""))?.pending;
      let p: Batch = complete && prior?.since === since && prior.until === until && prior.next ? {...prior} : { until,since,start,end:endTime,pages:0,tokens:[], ...(selfRepliesOnly ? { selfRepliesOnly: true } : {}) };
      commit(primaryAuthorOnly ? { type: "primary-author-batch", userId: u.id, pending: p } : { type: "batch", backfill: true, userId: u.id, pending: p });
      while (true) {
        guard(); if (pages >= (ordinary ? 1 : archive?.pagesPerHandle ?? X_LIMITS.initialPages)) { skip(key, "timeline_page_limit"); return; }
        const validatePage = (data: any) => {
          const { rows, next } = page(data, X_LIMITS.postPage);
          if (rows.some(post => !post || !id(post.id) || BigInt(post.id) <= BigInt(since) || BigInt(post.id) >= BigInt(until) || known.has(post.id) || state.seen.has(post.id) || typeof post.text !== "string" || post.text.length > 40000 || !validXFields(post) || !validNotePost(post.note_post) || !instant(post.created_at) || Date.parse(post.created_at) < Date.parse(start) || Date.parse(post.created_at) > Date.parse(endTime) || post.author_id !== undefined && post.author_id !== u.id) || new Set(rows.map(p => p.id)).size !== rows.length || next && ((!complete && !rows.length) || p.tokens.includes(next))) throw fail();
          const includes = validateXIncludes(data.includes, rows);
          if ((!complete || primaryAuthorOnly) && (includes?.tweets ?? includes?.posts ?? []).length) throw fail();
          if (primaryAuthorOnly && rows.some(post => !validXPrimaryAuthor(post, u.id, selfRepliesOnly))) throw fail();
          return { rows, next, includes };
        };
        // Full search rejects time bounds combined with ID bounds. The exclusive
        // snowflake bounds already encode the frozen window and stored-ID gaps.
        // Expanded references still reserve conservatively; users are not expanded.
        // New malformed filtered cursors retain no raw evidence. Their full
        // holds therefore block even disjoint windows; only already-retained
        // legacy empty-cycle receipts can prove the existing narrow exception.
        // The archive explicitly requests primary reference IDs as post fields.
        // Never substitute a referenced-post expansion to obtain these IDs.
        const { data, reservation } = await request(complete ? "/2/tweets/search/all" : `/2/users/${u.id}/tweets`, { max_results: String(pageSize), ...(complete ? { query: selfRepliesOnly ? `from:${u.username} to:${u.username} -is:retweet` : `from:${u.username} -is:retweet${excludeReplies ? " -is:reply" : ""}`, sort_order: "recency" } : { exclude: complete ? "retweets" : "replies,retweets" }), "post.fields": primaryAuthorOnly ? X_PRIMARY_AUTHOR_FIELDS : X_TIMELINE_FIELDS, expansions: primaryAuthorOnly ? X_PRIMARY_AUTHOR_EXPANSIONS : complete ? X_EXPANSIONS : X_PRIMARY_AUTHOR_EXPANSIONS, "media.fields": X_MEDIA_FIELDS, "poll.fields": X_POLL_FIELDS, ...(complete ? p.next ? {next_token:p.next} : {} : { start_time: start, end_time: endTime }), since_id: since, until_id: until }, "post", X_LIMITS.postPage * 2, u.id, undefined, primaryAuthorOnly ? validatePage : undefined);
        const { rows, next, includes } = validatePage(data);
        const settled = settlement(reservation, [...rows.map(post => post.id), ...(includes?.tweets ?? includes?.posts ?? []).map(post => post.id)]);
        const images: XImageRef[] = expectedXMediaKeys(includes, rows, true).map(mediaKey => ({ mediaKey, status: primaryAuthorOnly && !includes?.media?.some(m => m.media_key === mediaKey) ? "unavailable" : "bounded" }));
        postContextUnavailable += rows.filter(p => contextProblem(p)).length;
        const posts = rows.map(post => ({ source: "x" as const, poster: u.username, userId: u.id, retrievedAt: new Date(settled.at).toISOString(), post: post as Post }));
        for (const post of rows) newest = maxId(newest, post.id);
        p = { ...p, next: next && !rows.length ? next : undefined, pages: p.pages + 1, tokens: [...p.tokens, ...(next ? [next] : ["end"])] };
        commit({ type: primaryAuthorOnly ? "primary-author-response" : "response", accountKey: key, reservationId: reservation.id, settled, timeline: { ...(selfRepliesOnly ? { selfRepliesOnly: true } : {}), ...(complete && (rows.length || !next) ? { coverage: { since: next ? rows.reduce((a, post) => BigInt(post.id) < BigInt(a) ? post.id : a, until) : since, until } } : {}), backfill: true, userId: u.id, posts, ...(next ? { pending: p } : {}), ...(includes ? { includes, images } : {}), ...(images.length ? { deferredImages: true as const } : {}) } });
        collected += posts.length; pages++;
        if (!next) break;
        // Strictly decreasing ID boundaries replace opaque pagination: even if
        // the provider shifts pages, no stored primary post is requested again.
        if (!rows.length) continue;
        until = rows.reduce((a, post) => BigInt(post.id) < BigInt(a) ? post.id : a, until);
      }
    }
    // Filtered evidence can never advance or clear reply-inclusive work, even
    // through the legacy completed-timeline fallback.
    if (primaryAuthorOnly) return;
    // Only a fully covered import can seed/advance the ordinary high-water
    // mark. This also prevents re-billing newly configured accounts next hour.
    // Additive run metadata remains readable by already-running older readers.
    if (forward?.pending && pendingCovered(state,u.id,(snowflake(forward.pending.end)-1n).toString())) {
      commit({ type:"run",at:state.lastRun ?? wall(),historyCovered:{userId:u.id,since:(snowflake(forward.pending.end)-1n).toString(),clearPending:true} }); runSkips.delete(key);
    } else if (forward?.pending) skip(key,"timeline_slice_pending");
    if (newest && newest !== forward?.since && !forward?.pending) commit({ type: "run", at: state.lastRun ?? wall(), historyCovered: { userId: u.id, since: newest } });
  }
  // Old external-reference gaps stay visible in mediaUnavailable, but cannot
  // force this lane to buy a parent or prevent collecting its own author pages.
  const availableMissingMedia = () => [...state.mediaSources.values()].filter(source => !primaryAuthorOnly || source.primaryAuthorOnly).reduce((n,source)=>n+source.images.filter(r=>["unavailable","bounded"].includes(r.status)).length,0);
  function knownMedia() {
    const all=new Map<string,{raw:any;sourceSequence:number;sourceDigest:string}>();
    for(const [sequence,source]of state.mediaSources)for(const raw of source.includes.media??[])all.set(raw.media_key,{raw,sourceSequence:sequence,sourceDigest:source.digest});
    return all;
  }
  async function drainMedia() {
    // A self-contained research store retains evidence, including reused photos
    // whose old live-store lifecycle already says expired. Live runs keep their
    // existing age-based retention and never receive this archive-only option.
    if (!archive?.retainImagesForever) {
    // Source-confirmed age, oldest-first; never infer age from mtime.
    const cutoff = wall() - X_MEDIA_LIMITS.retentionMs;
    const permanentAuthors = new Set(cfg!.permanentImageRetentionHandles);
    for (const [sequence, source] of state.mediaSources) {
      guard();
      // Leave saved references live so shared-file pruning also protects their
      // bytes. Existing expired/missing references are never revived by policy.
      if (source.authors.some(author => permanentAuthors.has(author))) continue;
      const keys = source.images.filter(r => r.status === "saved" && source.saves.get(r.mediaKey)!.at < cutoff).map(r => ({ mediaKey: r.mediaKey, imageId: r.imageId!, savedSequence: source.saves.get(r.mediaKey)!.sequence }));
      if (keys.length) { commit({ type: "image-expired", sourceSequence: sequence, sourceDigest: source.digest, keys, at: wall() }); expiredImages += keys.length; }
    }
    const assets = new Map<string, { ref: XImageRef; save: MediaSave; fresh: boolean }>();
    for (const source of state.mediaSources.values()) for (const ref of source.images) {
      guard(); if (!ref.file || !["saved", "expired"].includes(ref.status)) continue;
      const saved = source.saves.get(ref.mediaKey)!; const prior = assets.get(ref.file);
      assets.set(ref.file, { ref, save: prior && prior.save.at < saved.at ? prior.save : saved, fresh: !!prior?.fresh || ref.status === "saved" });
    }
    for (const [file, asset] of [...assets].sort((a, b) => a[1].save.at - b[1].save.at)) {
      guard(); if (!asset.fresh && store!.pruneMedia(file.slice("x-feed/media/".length), asset.save, wall(), guard)) prunedFiles++;
    }
    }
    // Article expansions on quoted posts can provide image keys without media
    // objects. Read that reference as a PRIMARY at most once; no original is
    // repeated, and no billed post/user expansions are added to this lookup.
    if(complete && !primaryAuthorOnly){let lookups=0;
      for(const [sequence,source]of [...state.mediaSources])for(const ref of source.images){
        guard();if(!["unavailable","bounded"].includes(ref.status)||knownMedia().has(ref.mediaKey))continue;
        const parent=[...source.rows,...(source.includes.posts??source.includes.tweets??[])].find(p=>mediaKeys(p).includes(ref.mediaKey));
        if(!parent||state.primaryIds.has(parent.id))continue;
        if(lookups++>=10)throw new XMediaPending();
        const {data,reservation}=await request("/2/tweets",{ids:parent.id,"post.fields":X_TIMELINE_FIELDS,expansions:X_PRIMARY_AUTHOR_EXPANSIONS,"media.fields":X_MEDIA_FIELDS,"poll.fields":X_POLL_FIELDS},"post",1,undefined,parent.id);
        const rows=data.data??[];if(!Array.isArray(rows)||rows.length>1||rows.some(p=>p.id!==parent.id))throw globalFail();
        commit({type:"reference-response",reservationId:reservation.id,requestedId:parent.id,sourceSequence:sequence,sourceDigest:source.digest,settled:settlement(reservation,rows.map(p=>p.id)),rows,...(data.includes?{includes:data.includes}:{})});
      }
    }
    const metadata=knownMedia();
    // Least-recently attempted sources first; new charts cannot starve behind 404s.
    const pending = [...state.mediaSources].flatMap(([sequence, source]) => source.images.filter(r => ["unavailable", "bounded"].includes(r.status) && metadata.has(r.mediaKey) && source.at <= wall()).map(ref => ({ sequence, source, ref })))
      .sort((a,b) => (a.source.attempts.get(a.ref.mediaKey) ?? -1) - (b.source.attempts.get(b.ref.mediaKey) ?? -1) || a.sequence - b.sequence);
    let mediaItems = 0;
    for (const item of pending) {
      guard(); if (mediaItems++ >= X_MEDIA_LIMITS.downloads || mediaWork.downloads >= X_MEDIA_LIMITS.downloads || mediaWork.bytes >= X_MEDIA_LIMITS.runBytes) break;
      rejectDecodedSecret(item.source.includes, token, guard);
      commit({ type: "image-turn", sourceSequence: item.sequence, sourceDigest: item.source.digest, mediaKey: item.ref.mediaKey, at: wall() });
      const observed=metadata.get(item.ref.mediaKey)!;rejectDecodedSecret(observed.raw,token,guard);
      const images = await collectXImages({ media: [observed.raw] }, { store: store!, work: mediaWork, fetch: options.fetch ?? fetch, httpPolicy:options.httpPolicy, signal, clock, end, guard, token, wall });
      if(!item.source.includes.media?.some(m=>m.media_key===item.ref.mediaKey))for(const image of images)if(image.status==="saved")image.metadata=observed;
      commit({ type: "image-update", sourceSequence: item.sequence, sourceDigest: item.source.digest, images, at: wall() });
      if(mediaWork.paused)break;
    }
    // Bounded/missing images do not make known post charges or coverage partial.
    // Cancellation/secret/storage failure instead retains the worst-case reservation.
    for (const reservationId of state.mediaPending) commit({ type: "media-checked", reservationId, at: wall() });
  }
  try {
    guard(); store = new XFeedStore(options.dataDir); if (!await store.lock(signal)) return { status: "busy", requests: 0, collected: 0 };
    const initialRecords = store.load(guard); replayRecords=initialRecords.slice();
    failureStage = "replay";
    for (const r of initialRecords) { failureRecord = r.sequence; guard(); apply(state, r.event as Event, r); }
    failureStage = "collection"; failureRecord = undefined;
    if (options.acknowledgeUnknown !== undefined) {
      const ids = options.acknowledgeUnknown;
      if (backfill || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length || ids.some(id => !/^[a-f0-9-]{36}$/.test(id))) throw globalFail();
      const pending: Reservation[] = [];
      for (const id of ids) {
        const r = state.reservations.get(id);
        const prior = initialRecords.some(row => (row.event as any).type === "run" && (row.event as any).operatorAcknowledgement?.reservationId === id);
        if (prior) continue;
        if (!r || r.archive || r.settled || state.mediaObservationIds.has(id)) throw globalFail();
        pending.push(r);
      }
      for (const r of pending) {
        commit({ type: "run", at: state.lastRun ?? wall(), operatorAcknowledgement: { reservationId: r.id, units: r.units, at: wall(), note: "unknown response, charged at hold" } });
        acknowledged++; acknowledgedUnits += r.units;
      }
    }
    // Offline recovery still owns the collector lock, but never looks up a
    // credential, contacts a provider or starts normal collection.
    if (options.acknowledgeOnly) return result("complete");
    if (!backfill) for (const r of state.reservations.values()) {
      if (!recoverableTimeout(state, r, wall())) continue;
      // Keep the full hold charged. Only the next normal invocation, after an
      // hour with no returned response, may retry through the ordinary caps.
      commit({ type: "run", at: state.lastRun ?? wall(), operatorAcknowledgement: {
        reservationId: r.id, units: r.units, at: wall(), note: "unknown response, charged at hold", automaticTimeout: true } });
      automaticTimeouts++; automaticTimeoutUnits += r.units;
    }
    if (!acknowledged && !backfill && state.lastRun !== undefined && (wall() < state.lastRun || wall() - state.lastRun < cfg.cadenceMinutes * 60000)) return result("cadence");
    const candidate = (options.getToken ?? (() => secret("X_BEARER_TOKEN")))();
    if (!candidate || candidate.length < 16 || candidate.length > 4096 || /[\x00-\x20\x7f]/.test(candidate)) return result("no_token"); token = candidate;
    if (cfg.handles.some(h => h.includes(token)) || cfg.listId?.includes(token)) throw globalFail();
    const admission = await guardXSpend({ dataDir:options.dataDir, kind:backfill?"one-off":"feed", maximumSpendUsd:scope?Math.max(0,(scope.limitUnits-archiveUsed(state,scope))/10000):backfill?Math.max(0,(cfg!.budgetUnits-used(state,month(wall())))/10000):0, approval:archive?.allowanceApproval ?? backfill?.allowanceApproval ?? options.allowanceApproval, now:wall(), signal });
    if(!admission.allowed)throw new XSpendGuardStop(admission);
    if (complete) {
      // Verify the current tariff before paying; an added expansion fee must
      // never silently escape either the monthly or the separate history cap.
      const priceController = new AbortController();
      let priceTimer: ReturnType<typeof setTimeout> | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const priceSignal = AbortSignal.any([signal, priceController.signal]);
        const expired = new Promise<never>((_, reject) => { priceTimer = setTimeout(() => { priceController.abort(); reject(fail()); }, Math.min(X_LIMITS.requestMs, Math.max(0, end - clock()))); });
        const pending = politeFetch("https://console.x.com/api/credits/pricing", { method: "GET", redirect: "error", signal: priceSignal }, {...options.httpPolicy, fetch:options.fetch, deadline:(options.httpPolicy?.now ?? Date.now)()+Math.min(X_LIMITS.requestMs,Math.max(0,end-clock()))});
        pending.then(r => { if (priceSignal.aborted) void r.body?.cancel().catch(() => {}); }, () => {});
        const response = await Promise.race([pending, expired]);
        if (!response.ok || !response.body || response.redirected) throw fail();
        reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
        while (true) { guard(); const chunk = await Promise.race([reader.read(), expired]); if (chunk.done) break; bytes += chunk.value.byteLength; if (bytes > 16384) throw fail(); chunks.push(chunk.value); }
        const p = JSON.parse(Buffer.concat(chunks).toString("utf8")), rates = p.eventTypePricing;
        if (p.defaultCost !== 0 || rates?.Post !== .005 || rates?.User !== .01 || ["Media", "Poll", "Place"].some(k => rates[k] !== .005) || (rates.Article ?? p.defaultCost) !== 0) throw fail();
      } catch { return { ...result("partial"), stopReason: "pricing_unverified" }; }
      finally { if (priceTimer) clearTimeout(priceTimer); priceController.abort(); if (reader) void reader.cancel().catch(() => {}); }
    }
    if (!backfill) commit({ type: "run", at: wall() });

    if (!backfill && cfg.listId) {
      if (state.pendingList && state.pendingList.id !== cfg.listId) commit({ type: "list-failed" });
      if (!state.pendingList && (!state.listAttempt || state.listAttempt.id !== cfg.listId || wall() >= state.listAttempt.at + X_LIMITS.listReuseMs)) commit({ type: "list-start", pending: { id: cfg.listId, startedAt: wall(), users: [], pages: 0, tokens: [] } });
      while (state.pendingList) {
        guard(); const previous = state.pendingList;
        try {
          if (previous.pages >= X_LIMITS.listPages) throw fail();
          const { data, reservation } = await request(`/2/lists/${previous.id}/members`, { max_results: String(X_LIMITS.memberPage), ...(previous.next ? { pagination_token: previous.next } : {}) }, "user", X_LIMITS.memberPage);
          const { rows, next } = page(data, X_LIMITS.memberPage);
          if (!rows.every(validUser) || new Set(rows.map(u => u.id)).size !== rows.length || next && (next === previous.next || previous.tokens.includes(next))) throw fail();
          const users = [...previous.users]; for (const u of rows) { if (users.some(p => p.id === u.id || p.username.toLowerCase() === u.username.toLowerCase())) throw fail(); users.push({ id: u.id, username: u.username }); }
          if (users.length > X_LIMITS.accounts || new Set([...cfg.handles, ...users.map(u => u.username.toLowerCase())]).size > X_LIMITS.accounts) throw fail();
          const settled = settlement(reservation, rows.map(u => u.id));
          commit({ type: "response", reservationId: reservation.id, settled, list: next ? { pending: { ...previous, users, next, pages: previous.pages + 1, tokens: [...previous.tokens, next] } } : { complete: { id: previous.id, at: wall(), users } } });
        } catch (e) { if (globalStop(e)) throw e; guard(); commit({ type: "list-failed" }); listFailed = true; break; }
      }
    }
    if (!backfill && cfg.listId && state.list?.id !== cfg.listId) listFailed = true;
    const accounts = new Map<string, { key: string; handle?: string; user?: User }>();
    for (const h of backfill ? backfill.handles.map(h => h.toLowerCase()) : cfg.handles) accounts.set(`handle:${h}`, { key: `handle:${h}`, handle: h, user: state.handles.get(h) });
    if (!backfill && cfg.listId && state.list?.id === cfg.listId) for (const u of state.list.users) {
      if (!accounts.has(`handle:${u.username.toLowerCase()}`)) accounts.set(`user:${u.id}`, { key: `user:${u.id}`, user: u });
    }
    if (accounts.size > X_LIMITS.accounts) throw globalFail();
    const order = [...accounts.values()], last = order.findIndex(a => a.key === state.turn?.key);
    const rotated = backfill ? order : [...order.slice(last + 1), ...order.slice(0, last + 1)], visited = new Set<string>();
    for (const account of rotated) {
      // Advance before owned work: even an abort/slow source cannot monopolize
      // the next cadence. Account windows/cursors are independently durable.
      guard(); commit({ type: "turn", key: account.key, at: wall() });
      let u = account.user;
      if (!u) {
        try {
          const { data, reservation } = await request(`/2/users/by/username/${encodeURIComponent(account.handle!)}`, {}, "user", 1);
          if (!validUser(data.data) || data.data.username.toLowerCase() !== account.handle) throw fail();
          u = { id: data.data.id, username: data.data.username };
          commit({ type: "response", accountKey: account.key, reservationId: reservation.id, settled: settlement(reservation, [u.id]), resolved: { requested: account.handle!, user: u } });
        } catch (e) { if (globalStop(e)) throw e; guard(); skip(account.key, "lookup_unavailable"); continue; }
      }
      if (visited.has(u.id)) continue; visited.add(u.id);
      if (backfill) {
        try { await collectHistory(u, account.key); }
        catch (e) { if (globalStop(e)) throw e; guard(); skip(account.key, "timeline_unavailable"); }
        continue;
      }
      guard(); let stream = state.streams.get(u.id);
      if (!stream?.pending) {
        const endTime = wall() - 10000;
        commit({ type: "batch", userId: u.id, pending: { since: stream?.since, ...(stream?.since ? {} : { start: new Date(endTime - X_LIMITS.backfillMs).toISOString() }), end: new Date(endTime).toISOString(), pages: 0, tokens: [] } }); stream = state.streams.get(u.id)!;
      }
      if (complete) {
        try {
          for (let slice=0; slice<X_LIMITS.accountPages && state.streams.get(u.id)?.pending; slice++) {
            runSkips.delete(account.key); await collectHistory(u,account.key,true);
            const p=state.streams.get(u.id)?.pending;
            if (p && pendingCovered(state,u.id,(snowflake(p.end)-1n).toString())) commit({type:"run",at:state.lastRun ?? wall(),historyCovered:{userId:u.id,since:(snowflake(p.end)-1n).toString(),clearPending:true}});
            // An unresolved paid response cannot progress in another slice.
            // Preserve that failure instead of disguising it as normal paging.
            if (runSkips.get(account.key) === "timeline_unavailable") break;
          }
          if (!state.streams.get(u.id)?.pending) runSkips.delete(account.key);
          else if (runSkips.get(account.key) !== "timeline_unavailable") skip(account.key,"timeline_slice_pending");
        } catch (e) { if (globalStop(e)) throw e; guard(); skip(account.key,"timeline_unavailable"); }
        continue;
      }
      let pages = 0;
      try {
        while (stream.pending && pages < X_LIMITS.accountPages) {
          const p = stream.pending; guard();
          if (p.pages >= (p.since ? X_LIMITS.batchPages : X_LIMITS.initialPages)) { skip(account.key, "timeline_page_limit"); break; }
          const { data, reservation } = await request(`/2/users/${u.id}/tweets`, { max_results: String(pageSize), exclude: complete ? "retweets" : "replies,retweets", "post.fields": X_TIMELINE_FIELDS, expansions: X_EXPANSIONS, "media.fields": X_MEDIA_FIELDS, "poll.fields": X_POLL_FIELDS, end_time: p.end, ...(p.since ? { since_id: p.since } : { start_time: p.start! }), ...(p.next ? { pagination_token: p.next } : {}) }, "post", X_LIMITS.postPage * 2);
          const { rows, next } = page(data, X_LIMITS.postPage);
          if (rows.some(post => !post || !id(post.id) || typeof post.text !== "string" || !validXFields(post) || post.text.length > 40000 || !validNotePost(post.note_post) || !instant(post.created_at) || Date.parse(post.created_at) > Date.parse(p.end) || p.start && Date.parse(post.created_at) < Date.parse(p.start) || post.author_id !== undefined && post.author_id !== u.id || p.since && maxId(p.since, post.id) === p.since) || new Set(rows.map(post => post.id)).size !== rows.length || next && (next === p.next || p.tokens.includes(next))) throw fail();
          const includes = validateXIncludes(data.includes, rows);
          const settled = settlement(reservation, [...rows.map(post => post.id), ...(includes?.tweets ?? includes?.posts ?? []).map(post => post.id)]);
            const images: XImageRef[] = expectedXMediaKeys(includes, rows, true).map(mediaKey => ({ mediaKey, status: "bounded" }));
          postContextUnavailable += rows.filter(p => contextProblem(p)).length;
          let newest = p.newest; for (const post of rows) newest = maxId(newest, post.id);
          const posts = rows.filter(post => !state.seen.has(post.id)).map(post => ({ source: "x" as const, poster: u.username, userId: u.id, retrievedAt: new Date(settled.at).toISOString(), post: post as Post }));
          commit({ type: "response", accountKey: account.key, reservationId: reservation.id, settled, timeline: { ...(images.length ? { deferredImages: true as const } : {}), ...(includes ? { rows: rows.filter(post => state.seen.has(post.id)), includes, images } : images.length ? { images } : {}), userId: u.id, ...(next ? { pending: { ...p, newest, next, pages: p.pages + 1, tokens: [...p.tokens, next] } } : { since: newest ?? p.since }), posts } });
          collected += posts.length; pages++; stream = state.streams.get(u.id)!;
        }
        if (stream.pending && !runSkips.has(account.key)) skip(account.key, "timeline_slice_pending");
      } catch (e) { if (globalStop(e)) throw e; guard(); skip(account.key, "timeline_unavailable"); }
    }
    if (!backfill && !listFailed && !runSkips.size && state.enabledAt === undefined) commit({ type: "enabled", at: wall() });
    try { await drainMedia(); }
    catch (e) { if (!(e instanceof XDeadlineFailure)) throw e; if (signal.aborted) throw globalFail(); }
    if (complete && availableMissingMedia()) return { ...result("partial"), stopReason: "images_pending" };
    return result(listFailed || runSkips.size ? "partial" : "complete");
  } catch (e) {
    if (e instanceof XSpendGuardStop) return {...result("budget"),spendGuard:e.decision};
    if (e instanceof XDeadlineFailure) return result("bounded");
    if (e instanceof XRateWait) return { ...result("bounded"), retryAfterMs: e.delay };
    if (e instanceof XRequestRejected) return { ...result("partial"), stopReason: "provider_request_rejected" };
    if (e instanceof XPaymentFailure) return { ...result("partial"), stopReason: "payment_or_credit" };
    if (e instanceof XMediaPending) return { ...result("partial"), stopReason: "images_pending" };
    const status = e instanceof Error && e.message === "budget" ? "budget" : e instanceof Error && e.message === "bounded" ? "bounded" : "unavailable";
    if (status === "unavailable") options.onError?.(e, { stage: failureStage, ...(failureRecord !== undefined ? { recordSequence: failureRecord } : {}) }, token);
    return result(status);
  }
  finally { await store?.close(); }
}
/** Text-only projection for chain-verified committed suffix records. */
export function xTextPostsFromRecords(records: XRecord[]): Pick<Post, "id" | "text" | "created_at">[] {
  // Committed response.timeline.posts is already the writer's accepted post
  // membership. The full fold emits every one, including backfills and primary
  // authors; it never removes posts on later events. rows, rawResponse, includes
  // and reference-response are context only and do not enter that membership.
  // Replaying apply() here would need reservations/batches/media before the
  // suffix. Media overlays affect images only, not these three text fields.
  const posts = new Map<string, Pick<Post, "id" | "text" | "created_at">>();
  for (const r of records) {
    const e = r.event as Event;
    if ((e.type !== "response" && e.type !== "primary-author-response") || !e.timeline) continue;
    if (!e.settled || !Array.isArray(e.settled.ids) || !Array.isArray(e.timeline.posts)) throw fail();
    for (const p of e.timeline.posts) {
      if (p.source !== "x" || p.userId !== e.timeline.userId || !id(p.post?.id) || !e.settled.ids.includes(p.post.id)
        || typeof p.post.text !== "string" || !instant(p.post.created_at)) throw fail();
      if (!posts.has(p.post.id)) posts.set(p.post.id, { id: p.post.id, text: p.post.text, created_at: p.post.created_at });
    }
  }
  return [...posts.values()];
}

/** Minimal stored-only raw retrieval seam: no provider call or judgment. */
export function xPostsFromRecords(records: XRecord[], throughSequence = records.length) {
  const state = empty(), posts: (NonNullable<Extract<Event, { type: "response" }>["timeline"]>["posts"][number] & { includes?: XIncludes; images?: XImageRef[] })[] = [];
  for (const r of records) {
    const e = r.event as Event; apply(state, e, r);
    if (r.sequence <= throughSequence && (e.type === "response" || e.type === "primary-author-response") && e.timeline) posts.push(...e.timeline.posts.map(p => ({ ...p, ...(state.mediaSources.has(r.sequence) ? { includes: state.mediaSources.get(r.sequence)!.includes, images: state.mediaSources.get(r.sequence)!.images } : {}) })));
  }
  // Overlay only source-bound media lifecycle state; raw post/snapshot membership
  // stays unchanged. Expiry can never revive via a new shared-byte reference.
  let i = 0;
  for (const r of records) {
    const e = r.event as Event;
    if (r.sequence <= throughSequence && (e.type === "response" || e.type === "primary-author-response") && e.timeline) for (const _p of e.timeline.posts) { const source = state.mediaSources.get(r.sequence); if (source) posts[i]!.images = source.images.map(ref => {const replacement=state.originalImages.get(`${r.sequence}:${ref.mediaKey}`),captured=replacement&&replacement<=throughSequence?state.mediaSources.get(replacement):undefined;return captured?{...captured.images[0]!,sourceSequence:replacement!,sourceDigest:captured.digest}:{...ref,sourceSequence:r.sequence,sourceDigest:r.digest};}); i++; }
  }
  return posts;
}

/** Author-owned posts already bought as another post's quoted context count as
 * local reuse too. Keep their source media separate from the quoting author's. */
export function xAuthorPosts(posts: ReturnType<typeof xPostsFromRecords>, handle: string, records: XRecord[] = []) {
  const own = posts.filter(p => p.poster.toLowerCase() === handle.toLowerCase());
  const uid = own[0]?.userId, seen = new Set(own.map(p => p.post.id));
  if (!uid) return own;
  for (const row of posts) for (const post of row.includes?.posts ?? row.includes?.tweets ?? []) {
    if (post.author_id === uid && !seen.has(post.id)) { seen.add(post.id); own.push({ ...row, post: post as Post, poster: handle, userId: uid }); }
  }
  for (const r of records) {
    const e = r.event as Event;
    if (e.type !== "reference-response") continue;
    for (const post of e.rows) if (post.author_id === uid && !seen.has(post.id)) {
      seen.add(post.id); own.push({ source: "x", poster: handle, userId: uid, retrievedAt: new Date(e.settled.at).toISOString(), post,
        ...(e.includes ? { includes: e.includes } : {}) });
    }
  }
  return own;
}

/** Includes reference-only image captures; source membership remains bounded,
 * while the established current image-lifecycle rules still govern availability. */
export function xImagesFromRecords(records:XRecord[],throughSequence=records.length){
 const state=empty();for(const r of records)apply(state,r.event as Event,r);
 return [...state.mediaSources].filter(([sequence])=>sequence<=throughSequence).flatMap(([sequence,source])=>source.images.map(ref=>({...ref,sourceSequence:sequence,sourceDigest:source.digest})));
}

/** Source-qualified last observed skips for private MCP context, never CLI logs.
 * Attempt time is an observation, not a fabricated post timestamp or instruction. */
export function xSkipsFromRecords(records: XRecord[]) {
  const state = empty(); for (const r of records) apply(state, r.event as Event, r);
  return [...state.skips.values()].sort((a, b) => b.at - a.at).slice(0, X_LIMITS.accounts).map(s => ({
    source: "x" as const, ...(s.key.startsWith("handle:") ? { poster: s.key.slice(7) } : { userId: s.key.slice(5) }), reason: s.reason, attemptedAt: new Date(s.at).toISOString(),
  }));
}

function validExternalCharge(c: any): c is ExternalCharge {
  return c && Object.keys(c).every(k => ["id", "sourceSha256", "month", "units", "postResources", "recordedAt"].includes(k)) && typeof c.id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(c.id) && typeof c.sourceSha256 === "string" && /^[a-f0-9]{64}$/.test(c.sourceSha256) && typeof c.month === "string" && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(c.month) && Number.isSafeInteger(c.units) && c.units > 0 && c.units <= 10000000 && Number.isSafeInteger(c.postResources) && c.postResources > 0 && c.postResources <= 100000 && c.units === c.postResources * X_PRICES.post && Number.isSafeInteger(c.recordedAt) && c.recordedAt >= 0;
}
/** Installer-only explicit evidence entry. No API call or synthetic request receipt.
 * The operator supplies a digest; this function never reads their source file. */
export async function recordExternalXCharge(dataDir: string, charge: ExternalCharge, signal = new AbortController().signal) {
  if (!validExternalCharge(charge)) throw fail();
  const end = performance.now() + 2000, guard = () => { if (signal.aborted || performance.now() >= end) throw fail(); };
  guard(); const store = new XFeedStore(dataDir);
  try {
    if (!await store.lock(signal)) throw fail(); const state = empty(); for (const r of store.load(guard)) apply(state, r.event as Event, r);
    const prior = state.externalCharges.get(charge.id) ?? [...state.externalCharges.values()].find(c => c.sourceSha256 === charge.sourceSha256);
    if (prior) { if ((["id", "sourceSha256", "month", "units", "postResources", "recordedAt"] as const).some(k => prior[k] !== charge[k])) throw fail(); return { recorded: false, alreadyRecorded: true }; }
    guard(); const event: Event = { type: "external-charge", charge: { ...charge } }; const record = store.append(event, guard); apply(state, event, record); return { recorded: true, alreadyRecorded: false };
  } finally { await store.close(); }
}

/** Installer seam for a response already bought and durably retained during a
 * sample. It never calls X. Raw receipts and caller-supplied CDN bytes remain
 * bound to the immutable source record; importing twice cannot charge twice. */
export async function importCapturedXPage(options: {
  dataDir: string; settings: DeskConfig["xFeed"]; handle: string; raw: string;
  retrievedAt: string; startTime: string; endTime: string;
  archiveId: string; budgetUsd: number; images: { ref: XImageRef; bytes: Uint8Array }[];
}) {
  const cfg = xFeedSettings(options.settings), scope = { id: options.archiveId, limitUnits: Math.round(options.budgetUsd * X_PRICES.usdUnits) };
  if (!cfg || !cfg.handles.includes(options.handle.toLowerCase()) || !/^[A-Za-z0-9_-]{1,80}$/.test(scope.id) || !Number.isSafeInteger(scope.limitUnits) || scope.limitUnits < 1 || scope.limitUnits > 10000000 || Buffer.byteLength(options.raw) > X_LIMITS.responseBytes || !instant(options.retrievedAt) || !instant(options.startTime) || !instant(options.endTime) || Date.parse(options.startTime) >= Date.parse(options.endTime)) throw fail();
  const captureSha256 = createHash("sha256").update(options.raw).digest("hex"), data = parseXReceipt(options.raw);
  const store = new XFeedStore(options.dataDir), signal = new AbortController().signal, deadline = performance.now() + 30000;
  const guard = () => { if (performance.now() >= deadline) throw fail(); };
  try {
    if (!await store.lock(signal)) throw fail(); const records = store.load(guard), state = empty();
    for (const r of records) apply(state, r.event as Event, r);
    const priorCapture = records.find(r => (r.event as any).captureSha256 === captureSha256 || (r.event as any).type === "media-observed" && (r.event as any).rawResponse && createHash("sha256").update(JSON.stringify((r.event as any).rawResponse)).digest("hex") === captureSha256)?.event as Extract<Event, { type: "media-observed" }> | undefined;
    const priorReservation = priorCapture ? state.reservations.get(priorCapture.reservationId) : undefined;
    if (priorReservation?.settled) return { imported: false, alreadyImported: true };
    // The ordinary capture importer must never turn a held filtered response
    // into reply-inclusive coverage, even when an ordinary batch also exists.
    if (priorReservation?.primaryAuthorOnly) throw fail();
    const u = state.handles.get(options.handle.toLowerCase()), rows = data.data ?? [];
    // A rejected filtered page intentionally has no raw receipt to match by
    // digest. Do not let an ordinary import bypass its still-unresolved hold.
    if (u && [...state.reservations.values()].some(r => r.primaryAuthorOnly && !r.settled && r.backfillUserId === u.id)) throw fail();
    if (!u || !Array.isArray(rows) || rows.length > X_LIMITS.postPage || !data.meta || data.meta.result_count !== rows.length || rows.some(p => !id(p.id) || typeof p.text !== "string" || !validXFields(p) || !instant(p.created_at) || p.author_id !== undefined && p.author_id !== u.id)) throw fail();
    const includes = validateXIncludes(data.includes, rows), ids = [...rows.map(p => p.id), ...(includes?.posts ?? includes?.tweets ?? []).map(p => p.id)];
    if (ids.length > 40 || archiveUsed(state, scope) + (priorReservation ? 0 : 40 * X_PRICES.post) > scope.limitUnits) throw fail();
    const at = Date.parse(options.retrievedAt), since = (((BigInt(Date.parse(options.startTime)) - 1288834974657n) << 22n) - 1n).toString(), until = ((BigInt(Date.parse(options.endTime)) - 1288834974657n) << 22n).toString();
    const append = (event: Event | (Extract<Event, { type: "media-observed" }> & { captureSha256: string })) => { guard(); const record = store.preview(event); apply(state, event, record); const written = store.append(event, guard); if (record.digest !== written.digest) throw fail(); };
    const reservation: Reservation = priorReservation ?? { id: crypto.randomUUID(), kind: "post", maximum: 40, units: 40 * X_PRICES.post, months: [month(at)], at, archive: scope, backfillUserId: u.id };
    if (!priorReservation) append({ type: "reserve", reservation });
    const batch: Batch = priorReservation ? state.backfills.get(u.id)?.pending! : { since, until, start: options.startTime, end: options.endTime, pages: 0, tokens: [] };
    if (!batch) throw fail();
    append({ type: "batch", backfill: true, userId: u.id, pending: batch });
    if (!priorCapture) append({ type: "media-observed", reservationId: reservation.id, at, count: includes?.media?.length ?? 0, polls: includes?.polls?.length ?? 0, rawResponse: data, captureSha256 });
    const expected = expectedXMediaKeys(includes, rows), images: XImageRef[] = [];
    for (const mediaKey of expected) {
      const supplied = options.images.find(i => i.ref.mediaKey === mediaKey);
      if (!supplied) { images.push({ mediaKey, status: "unavailable" }); continue; }
      const { ref, bytes } = supplied;
      if (!validImageRef(ref) || ref.status !== "saved" || imageKind(bytes)?.mimeType !== ref.mimeType || ref.bytes !== bytes.byteLength || createHash("sha256").update(bytes).digest("hex") !== ref.imageId) throw fail();
      if (!store.putMedia(ref.imageId!, ref.file!.split(".").at(-1)!, Buffer.from(bytes), guard)) throw fail();
      images.push({ ...ref });
    }
    const paid = { units: ids.length * X_PRICES.post, expectedUnits: ids.length * X_PRICES.post, ids, at };
    const fresh = rows.filter(p => !state.seen.has(p.id)), repeated = rows.filter(p => state.seen.has(p.id));
    const lower = rows.length ? rows.reduce((v, p) => BigInt(p.id) < BigInt(v) ? p.id : v, until) : since;
    append({ type: "response", reservationId: reservation.id, settled: paid, timeline: { backfill: true, userId: u.id, ...(rows.length || !data.meta.next_token ? { coverage: { since: data.meta.next_token ? lower : batch.since!, until:batch.until! } } : {}), ...(data.meta.next_token ? { pending: { ...batch, next: !rows.length ? data.meta.next_token : undefined, pages: batch.pages+1, tokens: [...batch.tokens,data.meta.next_token] } } : {}), ...(includes ? { includes } : {}), ...(repeated.length ? { rows: repeated } : {}), images, posts: fresh.map(post => ({ source: "x", poster: u.username, userId: u.id, retrievedAt: options.retrievedAt, post })) } });
    return { imported: true, alreadyImported: false, posts: fresh.length, savedImages: images.filter(i => i.status === "saved").length };
  } finally { await store.close(); }
}

// Receipt errors must never echo untrusted JSON through exception diagnostics.
function parseXReceipt(raw: string): any {
  if (Buffer.byteLength(raw) > X_LIMITS.responseBytes) throw fail();
  try { return JSON.parse(raw); } catch { throw fail(); }
}
function onlyXReceiptFields(value: unknown, keys: string[]): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(k => keys.includes(k));
}

/** Explicit operator reconciliation of a confirmed zero-resource validation
 * rejection. This is not a timeout refund: the raw 400 receipt and unchanged
 * provider balance are retained alongside the original reservation. */
export async function reconcileRejectedXRequest(dataDir: string, input: { reservationId: string; raw: string; balanceBeforeUsd: number; balanceAfterUsd: number; at: number }) {
  const response = parseXReceipt(input.raw);
  if (!response || response.data !== undefined || !Array.isArray(response.errors) || !response.errors.length || !response.errors.every((e: any) => typeof e?.message === "string" && /^At most one of \[(?:start_time, since_id|end_time, until_id)\] can be provided\.$/.test(e.message)) || input.balanceBeforeUsd !== input.balanceAfterUsd || !Number.isFinite(input.balanceBeforeUsd) || input.balanceBeforeUsd < 0) throw fail();
  const sourceSha256 = createHash("sha256").update(input.raw).digest("hex"), store = new XFeedStore(dataDir), signal = new AbortController().signal;
  const deadline = performance.now() + 30000, guard = () => { if (performance.now() >= deadline) throw fail(); };
  try {
    if (!await store.lock(signal)) throw fail(); const state = empty(), records = store.load(guard); for (const r of records) apply(state, r.event as Event, r);
    if (state.reservations.get(input.reservationId)?.primaryAuthorOnly && (!onlyXReceiptFields(response, ["errors"]) || response.errors.some((e: any) => !onlyXReceiptFields(e, ["message"])))) throw fail();
    const prior = records.find(r => (r.event as any).type === "request-reconciled" && (r.event as any).reservationId === input.reservationId);
    if (prior) { if ((prior.event as any).sourceSha256 !== sourceSha256) throw fail(); return { reconciled: false, alreadyReconciled: true }; }
    const event: Event = { type: "request-reconciled", reservationId: input.reservationId, at: input.at, httpStatus: 400, units: 0, sourceSha256, rawResponse: response, balanceBeforeUsd: input.balanceBeforeUsd, balanceAfterUsd: input.balanceAfterUsd };
    const record = store.preview(event); apply(state, event, record); store.append(event, guard);
    return { reconciled: true, alreadyReconciled: false };
  } finally { await store.close(); }
}

/** Installer-only release of a local guard that refused BEFORE provider dispatch.
 * The trusted runner supplies its no-dispatch receipt, not an HTTP error or a
 * fabricated empty post page. Never use this for a timeout or unknown response. */
export async function reconcileUndispatchedXRequest(dataDir: string,input: {reservationId:string;raw:string;at:number;balanceBeforeUsd:number;balanceAfterUsd:number}) {
 const receipt=parseXReceipt(input.raw);
 if (receipt.dispatch !== "not_sent" || receipt.reservationId !== input.reservationId || receipt.reason !== "nightly_hard_budget" || !Number.isSafeInteger(receipt.conservativeUnits) || receipt.conservativeUnits < 0 || input.balanceBeforeUsd !== input.balanceAfterUsd || !Number.isFinite(input.balanceBeforeUsd) || input.balanceBeforeUsd < 0) throw fail();
 const store=new XFeedStore(dataDir),signal=new AbortController().signal,deadline=performance.now()+30000,guard=()=>{if(performance.now()>=deadline)throw fail();};
 try {
  if(!await store.lock(signal))throw fail();const records=store.load(guard),state=empty();for(const r of records)apply(state,r.event as Event,r);
  const reservation=state.reservations.get(input.reservationId),sourceSha256=createHash("sha256").update(input.raw).digest("hex");
  if(reservation?.primaryAuthorOnly && !onlyXReceiptFields(receipt,["dispatch","scopeId","reservationId","reason","conservativeUnits","reservedNextUnits"]))throw fail();
  const prior=records.find(r=>(r.event as any).type==="request-reconciled"&&(r.event as any).reservationId===input.reservationId);
  if(prior){if((prior.event as any).sourceSha256!==sourceSha256)throw fail();return{reconciled:false,alreadyReconciled:true};}
  if(!reservation?.archive || receipt.scopeId!==reservation.archive.id || receipt.reservedNextUnits!==reservation.units || records.some(r=>(r.event as any).type==="media-observed"&&(r.event as any).reservationId===reservation.id))throw fail();
  const event:Event={type:"request-reconciled",reservationId:reservation.id,at:input.at,httpStatus:0,units:0,sourceSha256,rawResponse:receipt,balanceBeforeUsd:input.balanceBeforeUsd,balanceAfterUsd:input.balanceAfterUsd};
  const record=store.preview(event);apply(state,event,record);store.append(event,guard);return{reconciled:true,alreadyReconciled:false};
 }finally{await store.close();}
}

/** Import an audited original-rendition CDN capture without any provider read.
 * The original receipt and smaller bytes remain valid until ordinary expiry. */
export async function importCapturedXOriginal(options:{dataDir:string;sourceSequence:number;sourceDigest:string;mediaKey:string;priorImageId:string;requestedUrl:string;bytes:Uint8Array;now?:number}) {
 const store=new XFeedStore(options.dataDir,true),signal=new AbortController().signal,deadline=performance.now()+5000,guard=()=>{if(performance.now()>deadline)throw fail();};
 try{if(!await store.lock(signal))throw fail();const records=store.load(guard,false),state=empty();for(const r of records)apply(state,r.event as Event,r);
  const kind=imageKind(options.bytes);if(!kind||options.bytes.byteLength>X_MEDIA_LIMITS.fileBytes||!store.requestCapacity())throw fail();
  const bytes=Buffer.from(options.bytes),imageId=createHash("sha256").update(bytes).digest("hex"),at=options.now??Date.now(),image:XImageRef={mediaKey:options.mediaKey,status:"saved",imageId,mimeType:kind.mimeType,file:`x-feed/media/${imageId}.${kind.extension}`,bytes:bytes.length,savedAt:at};
  const event:Event={type:"image-original",sourceSequence:options.sourceSequence,sourceDigest:options.sourceDigest,mediaKey:options.mediaKey,priorImageId:options.priorImageId,requestedUrl:options.requestedUrl,image,at};
  const preview=store.preview(event);apply(state,event,preview);if(!store.putMedia(imageId,kind.extension,bytes,guard))throw fail();const record=store.append(event,guard);return{sequence:record.sequence,digest:record.digest,imageId};
 }finally{await store.close();}
}

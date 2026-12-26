import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config, secret } from "../src/config";
import { collectX, recordXArchiveLaneStop, recordXArchiveRecovery, recordXArchiveRetry, xArchiveAllowanceFromRecords, xBackfillPlanFromRecords, xBackfillPlansFromRecords, xPostsFromRecords, xAuthorPosts, type XArchiveRecovery, type XBackfill, type XFeedOptions } from "../src/data/x-feed";
import { XFeedStore, type XRecord } from "../src/data/x-feed-store";
import { runXArchive } from "./backfill-x";
import { archiveQuery, countArchive, countedDays } from "./archive-x-counts";
import { collectXImages, mediaKeys } from "../src/data/x-feed-media";
import { guardXSpend, xAllowanceApproval, type XAllowanceApproval } from "../src/data/x-budget";
import { seedArchiveStore } from "./archive-x-store";

const DAY = 86400000;
export type ArchiveRead = { handle: string; start: string; end: string; archiveId: string; maxSpendUsd: number; exportFile: string; continueOtherLanes?: boolean; recoverCountRefusals?: boolean; allowanceApproval?: XAllowanceApproval; recoveryWindow?: { start: string; end: string }; originalRecoveryWindow?: { start: string; end: string } };
const instant = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(s) && Number.isFinite(Date.parse(s));
const failedPaidRequest = (result: { status: string; requests: number; stopReason?: string }) => result.requests > 0 &&
  (result.status === "unavailable" || result.status === "partial" && ["provider_request_rejected", "payment_or_credit"].includes(result.stopReason ?? ""));
// A finished assessment with gaps or an expected limit is a successful job.
// Invalid scope/storage or an unconfirmed validation gate still means it could not run safely.
export const archiveExitCode = (result: { status: string }) => ["count_refused", "estimate_unavailable", "complete", "complete_with_gaps", "estimate_exceeds_cap", "count_exceeds_cap", "count_incomplete", "retry_failed", "budget", "bounded", "busy", "cadence", "no_token", "partial"].includes(result.status) ? 0 : 1;

export function archiveWindows(read: ArchiveRead, now = Date.now()): XBackfill[] {
  if (!/^[a-zA-Z0-9_]{1,15}$/.test(read.handle) || !/^[a-zA-Z0-9_-]{1,80}$/.test(read.archiveId)
    || !instant(read.start) || !instant(read.end) || Date.parse(read.start) < Date.parse("2006-03-21T00:00:00Z")
    || Date.parse(read.end) > now - 10000 || Date.parse(read.start) >= Date.parse(read.end)
    || !Number.isFinite(read.maxSpendUsd) || read.maxSpendUsd <= 0 || read.maxSpendUsd > 10
    || !/^\d+(?:\.\d{1,4})?$/.test(String(read.maxSpendUsd))) throw Error("Invalid archive scope or allowance (maximum $10).");
  const windows: XBackfill[] = [];
  for (let start = Date.parse(read.start); start < Date.parse(read.end); start += 60 * DAY) {
    for (const selfRepliesOnly of [false, true]) windows.push({ handles: [read.handle.toLowerCase()], startTime: new Date(start).toISOString(), archive: {
      id: read.archiveId, budgetUsd: read.maxSpendUsd, allowanceApproval:read.allowanceApproval, endTime: new Date(Math.min(start + 60 * DAY, Date.parse(read.end))).toISOString(),
      primaryAuthorOnly: true, originalsOnly: !selfRepliesOnly, selfRepliesOnly, retainImagesForever: true, pacedRequests: true, pagesPerHandle: 20,
    } });
  }
  return windows;
}

// This transient, archive-only configuration never writes private settings or
// enrolls a handle in the live collector. A cached author is mandatory.
export const archiveSettings = (handle: string) => ({ enabled: true, handles: [handle.toLowerCase()], permanentImageRetentionHandles: [handle.toLowerCase()], monthlyBudgetUsd: 10, cadenceMinutes: 8 });

export function checkSavedPricing(snapshot: any) {
  const p = snapshot?.body, rates = p?.eventTypePricing;
  if (snapshot?.status !== 200 || p?.defaultCost !== 0 || rates?.Post !== .005 || rates?.User !== .01
    || p?.requestTypePricing?.CountsAll !== .01 || ["Media", "Poll", "Place"].some(k => rates?.[k] !== .005) || (rates?.Article ?? p?.defaultCost) !== 0)
    throw Error("Saved tariff does not establish the archive resource prices.");
  return { evidenceAt: snapshot.retrievedAt, postUsd: .005, mediaUsd: .005 };
}

export function archivePlan(records: XRecord[], read: ArchiveRead, pricing: any, now = Date.now()) {
  const tariff = checkSavedPricing(pricing), settings = archiveSettings(read.handle);
  const backfills = archiveWindows(read, now), plans = xBackfillPlansFromRecords(records, settings, backfills, now);
  const windows = backfills.map((backfill, index) => {
    const account = plans[index]!.accounts[0]!;
    if (account.lookupRequests) throw Error("Archive requires an already saved author identity; no user lookup is allowed.");
    return { lane: backfill.archive!.selfRepliesOnly ? "self-replies" : "originals", start: backfill.startTime, end: backfill.archive!.endTime, uncoveredIntervals: account.uncoveredIntervals, blocked: account.blocked ?? null };
  });
  const posts = xPostsFromRecords(records), author = read.handle.toLowerCase();
  const userId = posts.find(p => p.poster.toLowerCase() === author)?.userId;
  const authorPosts = xAuthorPosts(posts, author, records);
  const known = new Map(posts.map(p => [p.post.id, p.post]));
  for (const p of posts) for (const q of p.includes?.posts ?? p.includes?.tweets ?? []) known.set(q.id, q);
  const events = records.map(r => r.event as any);
  const totalDays = (Date.parse(read.end) - Date.parse(read.start)) / DAY;
  const countBasis = [false, true].map(self => {
    const query = archiveQuery(author, self);
    const reserves = events.filter(e => e.type === "archive-count-reserve" && e.archive.id === read.archiveId && e.query === query && e.start === read.start && e.end === read.end);
    const response = [...reserves].reverse().map(e => events.find(r => r.type === "archive-count-response" && r.reservationId === e.id)).find(Boolean);
    if (!response) return null;
    const complete = !response.rawResponse.meta.next_token, days = complete ? totalDays : countedDays(response.rawResponse);
    return days > 0 ? { query, count: response.count as number, days, complete, postsPerDay: response.count / days } : null;
  });
  const estimateLane = (self: boolean, basis: (typeof countBasis)[number]) => {
  // Union proved filtered coverage, then count purchased points only outside
  // that union. Individual saved IDs are reused, never treated as whole days.
  const ranges = records.flatMap(r => {
    const e = r.event as any, c = e.timeline?.coverage;
    return e.type === "primary-author-response" && e.timeline.userId === userId && !!e.timeline.selfRepliesOnly === self && c
      ? [[Math.max(Date.parse(read.start), Number(BigInt(c.since) >> 22n) + 1288834974657), Math.min(Date.parse(read.end), Number(BigInt(c.until) >> 22n) + 1288834974657)] as [number, number]] : [];
  }).filter(([a, b]) => a < b).sort((a, b) => a[0] - b[0]);
  const union: [number, number][] = [];
  for (const [a, b] of ranges) { const last = union.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else union.push([a, b]); }
  const cached = new Map(authorPosts.filter(p => self ? selfReply(p.post, userId, known) : original(p.post)).map(p => [p.post.id, p.post]));
  const isolated = [...cached.values()].filter(p => { const t = Date.parse(p.created_at); return t >= Date.parse(read.start) && t < Date.parse(read.end) && !union.some(([a, b]) => t >= a && t < b); }).length;
  const remainingDays = Math.max(0, (Date.parse(read.end) - Date.parse(read.start) - union.reduce((sum, [a, b]) => sum + b - a, 0)) / DAY);
  return { cached: cached.size, estimatedPosts: !basis ? null : windows.filter(w => w.lane === (self ? "self-replies" : "originals")).every(w => !w.uncoveredIntervals) ? 0 : Math.max(0, Math.ceil(remainingDays * basis!.postsPerDay - isolated)) };
  };
  const originals = estimateLane(false, countBasis[0]!), threads = estimateLane(true, countBasis[1]!);
  const spentOrReservedUsd = xArchiveAllowanceFromRecords(records, { id: read.archiveId, budgetUsd: read.maxSpendUsd });
  const estimateAvailable = originals.estimatedPosts !== null && threads.estimatedPosts !== null;
  const estimatedPosts = estimateAvailable ? originals.estimatedPosts! + threads.estimatedPosts! : null;
  const reservedCounts = records.filter(r => { const e = r.event as any; return e.type === "archive-count-reserve" && e.archive.id === read.archiveId && !events.some(r => r.type === "archive-count-refused" && r.reservationId === e.id); }).length;
  const countPurchaseUsd = Math.max(0, 2 - reservedCounts) * .01;
  const estimatedCostUsd = estimatedPosts === null ? null : Math.round((estimatedPosts * (tariff.postUsd + 4 * tariff.mediaUsd) + countPurchaseUsd) * 1000) / 1000;
  return { dryRun: true, paidRequestsMade: 0, endpoint: "/2/tweets/search/all", queries: [archiveQuery(author), archiveQuery(author, true)],
    expansions: "own attachment media only; no article images, polls, referenced posts or users", tariff, windows, estimatedPosts, estimatedCostUsd,
    estimateAvailable, countBasis, countPurchaseUsd,
    estimateBasis: "Saved count results for this handle, query and frozen range; incomplete counts extrapolate their covered days, with historical rate unverified",
    ...(!estimateAvailable ? { estimateUnavailableReason: "No valid saved count basis for both queries of this handle and date range; paid search refused until the explicitly armed count preflight supplies it." } : {}),
    originals, threads,
    spentOrReservedUsd, hardCapUsd: read.maxSpendUsd,
    estimateWithinCap: estimatedCostUsd !== null && spentOrReservedUsd + estimatedCostUsd <= read.maxSpendUsd, exportFile: read.exportFile };
}

const refs = (p: any): any[] => [...(p.referenced_posts ?? []), ...(p.referenced_tweets ?? [])];
const original = (p: any) => p.in_reply_to_user_id === undefined && refs(p).every(r => r.type === "quoted");
const selfReply = (p: any, uid: string | undefined, known?: Map<string, any>) => !!uid
  && (p.in_reply_to_user_id === uid || p.in_reply_to_user_id === undefined && refs(p).some(r => r.type === "replied_to" && known?.get(r.id)?.author_id === uid))
  && refs(p).some(r => r.type === "replied_to") && refs(p).every(r => ["quoted", "replied_to"].includes(r.type));
const fullText = (p: any) => p.note_post?.text ?? p.note_tweet?.text ?? p.article?.plain_text ?? p.text;
function unknownArchiveUsd(records: XRecord[], archiveId: string) {
  const events = records.map(r => r.event as any), settled = new Set(events.filter(e => e.settled || e.type === "request-reconciled").map(e => e.reservationId));
  return events.filter(e => e.type === "reserve" && e.reservation.archive?.id === archiveId && !settled.has(e.reservation.id)).reduce((n, e) => n + e.reservation.units, 0) / 10000;
}

/** Local-only export. Quoted content is a separate field, with explicit missing
 * context when it was never purchased; do not infer it from a URL or position. */
export function exportArchivePosts(records: XRecord[], read: ArchiveRead) {
  const posts = xPostsFromRecords(records), known = new Map<string, any>();
  const authors = new Map(posts.map(p => [p.userId, p.poster]));
  const remember = (p: any) => { const old = known.get(p.id); if (!old || fullText(p).length > fullText(old).length) known.set(p.id, p); };
  for (const row of posts) {
    remember(row.post);
    for (const p of row.includes?.posts ?? row.includes?.tweets ?? []) remember(p);
  }
  for (const r of records) { const e = r.event as any; if (e.type === "reference-response") for (const p of e.rows ?? []) remember(p); }
  const output = new Map<string, any>();
  for (const row of xAuthorPosts(posts, read.handle, records)) {
    const p = row.post;
    const continuation = selfReply(p, row.userId, known);
    if (row.poster.toLowerCase() !== read.handle.toLowerCase() || !(original(p) || continuation) || Date.parse(p.created_at) < Date.parse(read.start)) continue;
    const keys = mediaKeys(p);
    const quoted = [...new Set(refs(p).filter(r => r.type === "quoted").map(r => r.id))].map(id => {
      const quote = known.get(id);
      return { id, author: authors.get(quote?.author_id) ?? null, authorId: quote?.author_id ?? null, text: quote ? fullText(quote) : null, status: quote ? "saved" : "missing", url: `https://x.com/i/status/${id}` };
    });
    const media = keys.map(key => {
      const image = row.images?.find(i => i.mediaKey === key);
      const m = row.includes?.media?.find(m => m.media_key === key) ?? image?.metadata?.raw;
      const saved = image?.status === "saved" && image.file ? image : undefined;
      return { key, type: m?.type ?? "unknown", url: m?.url ?? m?.preview_image_url ?? null, altText: m?.alt_text ?? null,
        file: saved ? join(dirname(read.exportFile), "media", saved.file!.split("/").at(-1)!) : null, storeFile: saved?.file ?? null };
    });
    const articleText = (p.article as { plain_text?: string } | undefined)?.plain_text;
    output.set(p.id, { id: p.id, created_at: p.created_at, text: fullText(p), threadContinuation: continuation, replyToId: continuation ? refs(p).find(r => r.type === "replied_to")?.id ?? null : null,
      // Older primary pages did not request reference IDs. An empty list cannot
      // prove that the post quoted nobody, and must not imply complete context.
      referenceIdsStatus: refs(p).length ? "returned" : "unavailable",
      ...(articleText && !p.note_post && !p.note_tweet && p.text !== fullText(p) ? { articlePostText: p.text } : {}),
      quoted, media, url: `https://x.com/${read.handle}/status/${p.id}` });
  }
  return [...output.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

export async function loadArchiveRecords(dataDir: string, signal = new AbortController().signal) {
  const store = new XFeedStore(dataDir, true);
  try { if (!await store.lock(signal)) throw Error("X store busy."); return store.load(() => signal.throwIfAborted(), false); }
  finally { await store.close(); }
}
export async function saveArchiveExport(records: XRecord[], read: ArchiveRead, dataDir: string, options: Pick<XFeedOptions, "fetch" | "getToken" | "signal" | "httpPolicy"> = {}) {
  const rows = exportArchivePosts(records, read);
  mkdirSync(dirname(read.exportFile), { recursive: true, mode: 0o700 });
  mkdirSync(join(dirname(read.exportFile), "media"), { recursive: true, mode: 0o700 });
  const store = new XFeedStore(dataDir, true);
  try {
    if (!await store.lock(new AbortController().signal)) throw Error("X store busy.");
    store.load(() => {}, false);
    const prior = new Map<string, any>();
    if (existsSync(read.exportFile)) for (const row of readFileSync(read.exportFile, "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s)))
      for (const m of row.media ?? []) prior.set(`${row.id}:${m.key}`, m);
    const work = { downloads: 0, bytes: 0 }, end = performance.now() + 120000;
    const token = (options.getToken ?? (() => secret("X_BEARER_TOKEN")))() ?? crypto.randomUUID();
    const signal = options.signal ?? new AbortController().signal, guard = () => signal.throwIfAborted();
    for (const row of rows) for (const m of row.media) {
      const old = prior.get(`${row.id}:${m.key}`);
      if (!m.storeFile && typeof old?.storeFile === "string" && /^x-feed\/media\/[a-f0-9]{64}\.(jpg|png|webp)$/.test(old.storeFile) && old.url === m.url) {
        m.storeFile = old.storeFile; m.file = join(dirname(read.exportFile), "media", old.storeFile.split("/").at(-1)!);
      }
      if (!m.storeFile && m.url) {
        // Explicit archive image request can recapture an expired live image
        // for the isolated export without reviving the live lifecycle record.
        const [image] = await collectXImages({ media: [{ media_key: m.key, type: m.type, ...(m.type === "photo" ? { url: m.url } : { preview_image_url: m.url }) }] },
          { store, work, fetch: options.fetch ?? fetch, httpPolicy:options.httpPolicy, signal, clock: () => performance.now(), end, guard, token });
        if (image?.status === "saved") { m.storeFile = image.file!; m.file = join(dirname(read.exportFile), "media", image.file!.split("/").at(-1)!); }
      }
      if (!m.file || !m.storeFile) continue;
      const bytes = store.readMedia(m.storeFile.split("/").at(-1)!, () => {});
      if (existsSync(m.file)) { if (!readFileSync(m.file).equals(bytes)) throw Error("Export image differs from saved evidence."); }
      else writeFileSync(m.file, bytes, { mode: 0o600, flag: "wx" });
    }
  } finally { await store.close(); }
  const temp = `${read.exportFile}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, rows.map(r => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), { mode: 0o600, flag: "wx" });
  renameSync(temp, read.exportFile);
  return rows.length;
}

function referenceReceipt(records: XRecord[], archiveId: string) {
  const reservations = new Set(records.flatMap(r => { const e = r.event as any; return e.type === "reserve" && e.reservation.archive?.id === archiveId ? [e.reservation.id] : []; }));
  const fields = (v: any): Record<string, any> => Object.fromEntries((v?.fields ?? []).map((f: any) => [f.name, f.value]));
  const support = records.findLast(record => {
    const e = record.event as any;
    if (e.type !== "archive-http-failure" || !reservations.has(e.reservationId)) return false;
    const shape = fields(e.errorBody?.bodyShape), rows = shape.data?.items ?? [], includes = fields(shape.includes);
    return rows.length > 0 && rows.length === shape.data?.length && Object.keys(includes).every(k => ["media", "polls"].includes(k))
      && rows.some((r: any) => (fields(r).referenced_tweets ?? fields(r).referenced_posts)?.items?.some((ref: any) => {
        const f = fields(ref); return f.id?.kind === "string" && f.id.length > 0 && f.id.length <= 19 && ["quoted", "replied_to"].includes(f.type?.enum);
      }));
  });
  for (const record of records) {
    const e = record.event as any;
    if (e.type !== "primary-author-response" || !reservations.has(e.reservationId) || !e.timeline.posts.length) continue;
    const posts = e.timeline.posts.map((r: any) => r.post), references = posts.reduce((n: number, p: any) => n + refs(p).length, 0);
    if (!references && (!support || record.sequence <= support.sequence)) continue;
    if (e.settled.ids.length !== posts.length || e.settled.units !== (posts.length + ["media", "poll", "place"].reduce((n, kind) => n + (e.settled.expansions?.[kind]?.length ?? 0), 0)) * 50 || posts.some((p: any) => !e.settled.ids.includes(p.id))
      || (e.timeline.includes?.posts ?? e.timeline.includes?.tweets ?? []).length || e.timeline.includes?.users) throw Error("Reference receipt includes extra resources.");
    return { status: "verified", sequence: record.sequence, posts: posts.length, references, referencedPostObjects: 0, userObjects: 0,
      settledPostResources: e.settled.ids.length, settledCostUsd: e.settled.units / 10000, ...(!references && support ? { referenceFieldEvidenceSequence: support.sequence } : {}) };
  }
}

export async function runArchiveRead(read: ArchiveRead, pricing: any, options: Omit<XFeedOptions, "settings" | "backfill">, print: (plan: unknown) => void = console.log) {
  const now = options.wallNow?.() ?? Date.now();
  if (read.recoveryWindow) await recordXArchiveRecovery(options.dataDir, { archiveId: read.archiveId, ...read.recoveryWindow, selfRepliesOnly: true }, now);
  if (read.originalRecoveryWindow) await recordXArchiveRecovery(options.dataDir, { archiveId: read.archiveId, ...read.originalRecoveryWindow, selfRepliesOnly: false }, now);
  let records = await loadArchiveRecords(options.dataDir, options.signal);
  if (read.continueOtherLanes) {
    const reservations = new Set(records.flatMap(r => { const e = r.event as any; return e.type === "reserve" && e.reservation.archive?.id === read.archiveId ? [e.reservation.id] : []; }));
    const settled = new Set(records.flatMap(r => { const e = r.event as any; return e.settled ? [e.reservationId] : []; }));
    const stopped = new Set(records.flatMap(r => { const e = r.event as any; return e.type === "archive-lane-stop" ? [e.reservationId] : []; }));
    let changed = false;
    for (const record of records) {
      const e = record.event as any;
      if (e.type === "archive-http-failure" && e.errorBody?.phase && reservations.has(e.reservationId) && !settled.has(e.reservationId) && !stopped.has(e.reservationId)) {
        await recordXArchiveLaneStop(options.dataDir, read.archiveId, e.reservationId, options.wallNow?.() ?? Date.now()); changed = true;
      }
    }
    if (changed) records = await loadArchiveRecords(options.dataDir, options.signal);
  }
  const stoppedLanes = new Set(records.flatMap(r => { const e = r.event as any; return e.type === "archive-lane-stop" && e.archiveId === read.archiveId ? [e.selfRepliesOnly as boolean] : []; }));
  const stoppedLane = (self: boolean) => stoppedLanes.has(self);
  const recoveries = records.map(r => r.event as any).filter(e => e.type === "archive-recovery" && e.archiveId === read.archiveId).map(e => ({ ...e })) as XArchiveRecovery[];
  for (const recovery of recoveries) for (const r of records) { const e = r.event as any; if (e.type === "archive-retry" && e.reservationId === recovery.reservationId) recovery.retry = e.phase; }
  const recoveredWindow = (start: string, end: string, self: boolean) => recoveries.some(recovery => start === recovery.start && end === recovery.end && self === recovery.selfRepliesOnly);
  // Keep the existing date-overlap safety rule. A healthy opposite lane in a
  // failed date interval waits too; collect it only after both retries succeed.
  const deferredWindow = (start: string, end: string) => recoveries.some(r => Date.parse(start) < Date.parse(r.end) && Date.parse(r.start) < Date.parse(end));
  const plan = archivePlan(records, read, pricing, now);
  print(plan); // Always before the first request, including the public tariff.
  if (plan.windows.some(w => w.blocked && w.uncoveredIntervals && !stoppedLane(w.lane === "self-replies") && !deferredWindow(w.start, w.end))) throw Error("Archive preflight has an unreconciled response.");
  const failed = recoveries.find(r => r.retry === "failed" && !stoppedLane(r.selfRepliesOnly));
  if (failed) return { status: "retry_failed", failedWindow: { start: failed.start, end: failed.end }, completedWindows: 0 };
  if (plan.estimateAvailable && !plan.estimateWithinCap) return { status: "estimate_exceeds_cap", completedWindows: 0, spentUsd: plan.spentOrReservedUsd };
  const admission=await guardXSpend({dataDir:options.dataDir,kind:"one-off",maximumSpendUsd:Math.max(0,read.maxSpendUsd-plan.spentOrReservedUsd),approval:read.allowanceApproval,now,signal:options.signal});
  if(!admission.allowed)return{status:"budget",spendGuard:admission,completedWindows:0};
  const counts = await countArchive(read, options);
  if (!Array.isArray(counts)) return { ...counts, completedWindows: 0, spentUsd: xArchiveAllowanceFromRecords(await loadArchiveRecords(options.dataDir, options.signal), { id: read.archiveId, budgetUsd: read.maxSpendUsd }) };
  if (counts.some(c => !c.complete && !c.coveredDays)) return { status: "count_incomplete", counts, completedWindows: 0, spentUsd: .02 };
  records = await loadArchiveRecords(options.dataDir, options.signal);
  const countedPlan = archivePlan(records, read, pricing, now);
  if (!countedPlan.estimateAvailable) return { status: "estimate_unavailable", reason: countedPlan.estimateUnavailableReason, completedWindows: 0 };
  // The authorization is two count requests, not unlimited pagination. When
  // X returns only buckets for part of the range, extrapolate those observed
  // rates explicitly, then let the hard reservation cap bound the actual read.
  const totalDays = (Date.parse(read.end) - Date.parse(read.start)) / DAY;
  const countEstimate = counts.map(c => ({ ...c, estimatedFullRangePosts: c.complete ? c.count : Math.ceil(c.count * totalDays / c.coveredDays) }));
  const countedCostUsd = Math.round((countedPlan.spentOrReservedUsd + countedPlan.estimatedCostUsd!) * 1000) / 1000;
  print({ counts: countEstimate, countedCostUsd, exactFullRangeCounts: counts.every(c => c.complete), hardCapUsd: read.maxSpendUsd });
  if (countedCostUsd > read.maxSpendUsd + 1e-9) return { status: "count_exceeds_cap", counts, countedCostUsd, completedWindows: 0, spentUsd: .02 };
  let referenceCheck = referenceReceipt(records, read.archiveId);
  if (!referenceCheck && stoppedLanes.size < 2) {
    const probeSelf = !stoppedLane(true);
    const probeMarker = join(options.dataDir, `reference-probe-${read.archiveId}${probeSelf ? "" : "-originals"}.json`);
    // An empty/rejected page or interruption never silently arms another paid
    // compatibility probe on restart. Successful proof comes from the journal.
    if (existsSync(probeMarker)) return { status: "reference_fields_unconfirmed", completedWindows: 0, requests: 0 };
    // A self-reply must carry a parent ID. Probe exactly one page in the latest
    // available self window before allowing any further search page. This also
    // avoids buying originals whose absent reference field proves nothing.
    const probe = [...archiveWindows(read, now)].reverse().find(w => !!w.archive!.selfRepliesOnly === probeSelf && !deferredWindow(w.startTime, w.archive!.endTime)
      && plan.windows.some(p => p.start === w.startTime && p.end === w.archive!.endTime && p.lane === (probeSelf ? "self-replies" : "originals") && p.uncoveredIntervals && !p.blocked));
    if (!probe) return { status: "reference_probe_unavailable", completedWindows: 0 };
    writeFileSync(probeMarker, JSON.stringify({ archiveId: read.archiveId, start: probe.startTime, end: probe.archive!.endTime, beforeSequence: records.length, at: now }), { mode: 0o600, flag: "wx" });
    const result = await collectX({ ...options, settings: archiveSettings(read.handle), backfill: probe, completeCapture: true, requestLimit: 1 });
    const after = await loadArchiveRecords(options.dataDir, options.signal);
    await saveArchiveExport(after, read, options.dataDir, options);
    referenceCheck = referenceReceipt(after, read.archiveId);
    print({ firstPageReferenceCheck: referenceCheck ?? { status: "unconfirmed" }, collectionStatus: result.status, requests: result.requests });
    if (!referenceCheck || !["complete", "bounded"].includes(result.status)) {
      if (read.continueOtherLanes && failedPaidRequest(result)) return runArchiveRead(read, pricing, options, print);
      return { status: "reference_fields_unconfirmed", completedWindows: 0, requests: result.requests, spentUsd: xArchiveAllowanceFromRecords(after, { id: read.archiveId, budgetUsd: read.maxSpendUsd }) };
    }
  } else if (referenceCheck) print({ firstPageReferenceCheck: referenceCheck });
  let completedWindows = 0;
  for (const backfill of archiveWindows(read, now)) {
    if (stoppedLane(!!backfill.archive!.selfRepliesOnly) || deferredWindow(backfill.startTime, backfill.archive!.endTime)) continue;
    options.signal?.throwIfAborted();
    const current = await loadArchiveRecords(options.dataDir, options.signal);
    const account = xBackfillPlanFromRecords(current, archiveSettings(read.handle), backfill, options.wallNow?.() ?? Date.now()).accounts[0]!;
    if (account.blocked && account.uncoveredIntervals || account.lookupRequests) throw Error("Archive cannot safely resume.");
    const window = { lane: backfill.archive!.selfRepliesOnly ? "self-replies" : "originals", start: backfill.startTime, end: backfill.archive!.endTime };
    if (account.uncoveredIntervals) {
      print({ window, status: "started" });
      const result = await runXArchive({ ...options, settings: archiveSettings(read.handle), backfill });
      await saveArchiveExport(await loadArchiveRecords(options.dataDir, options.signal), read, options.dataDir, options);
      print({ window, status: result.status, requests: result.requests, collected: result.collected, spentUsd: (result.archiveUnits ?? 0) / 10000 });
      if (result.status !== "complete") {
        if (read.continueOtherLanes && failedPaidRequest(result)) return runArchiveRead(read, pricing, options, print);
        return { ...result, completedWindows, failedWindow: window };
      }
    }
    completedWindows++;
  }
  for (const recovery of recoveries) {
    if (stoppedLane(recovery.selfRepliesOnly)) continue;
    if (recovery.retry !== "complete") {
      if (!recovery.retry) await recordXArchiveRetry(options.dataDir, recovery.reservationId, "started", options.wallNow?.() ?? Date.now());
      const backfill: XBackfill = { handles: [read.handle], startTime: recovery.start, archive: { id: read.archiveId, budgetUsd: read.maxSpendUsd, allowanceApproval:read.allowanceApproval, endTime: recovery.end,
        primaryAuthorOnly: true, selfRepliesOnly: recovery.selfRepliesOnly, retainImagesForever: true, pacedRequests: true, pagesPerHandle: 20, recoveryRetryId: recovery.reservationId } };
      print({ status: "retry_started", window: { start: recovery.start, end: recovery.end, lane: recovery.selfRepliesOnly ? "self-replies" : "originals" } });
      const result = await runXArchive({ ...options, settings: archiveSettings(read.handle), backfill });
      await saveArchiveExport(await loadArchiveRecords(options.dataDir, options.signal), read, options.dataDir, options);
      await recordXArchiveRetry(options.dataDir, recovery.reservationId, result.status === "complete" ? "complete" : "failed", options.wallNow?.() ?? Date.now());
      if (result.status !== "complete") {
        if (read.continueOtherLanes && failedPaidRequest(result)) return runArchiveRead(read, pricing, options, print);
        return { ...result, status: "retry_failed", completedWindows, failedWindow: { start: recovery.start, end: recovery.end } };
      }
    }
  }
  // The overlap holds are now proved covered. Finish the opposite query lanes
  // deferred above without granting any additional attempt to a failed retry.
  for (const backfill of archiveWindows(read, now).filter(w => !stoppedLane(!!w.archive!.selfRepliesOnly) && deferredWindow(w.startTime, w.archive!.endTime))) {
    const current = await loadArchiveRecords(options.dataDir, options.signal);
    const account = xBackfillPlanFromRecords(current, archiveSettings(read.handle), backfill, options.wallNow?.() ?? Date.now()).accounts[0]!;
    if (account.blocked && account.uncoveredIntervals || account.lookupRequests) throw Error("Archive cannot safely resume.");
    const window = { lane: backfill.archive!.selfRepliesOnly ? "self-replies" : "originals", start: backfill.startTime, end: backfill.archive!.endTime };
    if (account.uncoveredIntervals) {
      if (recoveredWindow(window.start, window.end, !!backfill.archive!.selfRepliesOnly)) throw Error("Completed retry still has an uncovered interval.");
      print({ window, status: "started" });
      const result = await runXArchive({ ...options, settings: archiveSettings(read.handle), backfill });
      await saveArchiveExport(await loadArchiveRecords(options.dataDir, options.signal), read, options.dataDir, options);
      print({ window, status: result.status, requests: result.requests, collected: result.collected, spentUsd: (result.archiveUnits ?? 0) / 10000 });
      if (result.status !== "complete") {
        if (read.continueOtherLanes && failedPaidRequest(result)) return runArchiveRead(read, pricing, options, print);
        return { ...result, completedWindows, failedWindow: window };
      }
    }
    completedWindows++;
  }
  const final = await loadArchiveRecords(options.dataDir, options.signal);
  const exportedPosts = await saveArchiveExport(final, read, options.dataDir, options);
  const rows = readFileSync(read.exportFile, "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s));
  const events = final.map(r => r.event as any);
  const scopeReservations = new Set(events.filter(e => e.type === "reserve" && e.reservation.archive?.id === read.archiveId).map(e => e.reservation.id));
  const purchased = events.filter(e => e.type === "primary-author-response" && scopeReservations.has(e.reservationId));
  const windows = archiveWindows(read, now), plans = xBackfillPlansFromRecords(final, archiveSettings(read.handle), windows, options.wallNow?.() ?? Date.now());
  const gaps = windows.flatMap((w, i) => plans[i]!.accounts[0]!.uncoveredIntervals ? [{ lane: w.archive!.selfRepliesOnly ? "self-replies" : "originals", start: w.startTime, end: w.archive!.endTime }] : []);
  return { status: gaps.length ? "complete_with_gaps" : "complete", completedWindows: windows.length - gaps.length, exportedPosts, counts, countedCostUsd, gaps, stoppedLanes: [...stoppedLanes].map(s => s ? "self-replies" : "originals"),
    purchasedOriginals: purchased.filter(e => !e.timeline.selfRepliesOnly).reduce((n, e) => n + e.timeline.posts.length, 0),
    purchasedThreadContinuations: purchased.filter(e => e.timeline.selfRepliesOnly).reduce((n, e) => n + e.timeline.posts.length, 0),
    spentUsd: xArchiveAllowanceFromRecords(final, { id: read.archiveId, budgetUsd: read.maxSpendUsd }),
    unknownReservedUsd: unknownArchiveUsd(final, read.archiveId),
    images: new Set(rows.flatMap(p => p.media.flatMap((m: any) => m.file ? [m.file] : []))).size };
}

export function parseArchiveReadArgs(args: string[]) {
  const flags = new Map<string, string>(); let execute = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === "--execute" || key === "--dry-run" || key === "--continue-other-lanes" || key === "--recover-count-refusals") { if (flags.has(key)) throw Error("Duplicate archive flag."); flags.set(key, "true"); execute ||= key === "--execute"; continue; }
    if (!["--handle", "--start", "--end", "--archive-id", "--max-spend-usd", "--export", "--pricing", "--store", "--recover-self-window", "--recover-original-window", "--archive-allowance-approved-by", "--archive-allowance-approved-at"].includes(key) || flags.has(key) || !args[i + 1]) throw Error("Invalid archive arguments.");
    flags.set(key, args[++i]!);
  }
  if (flags.has("--execute") && flags.has("--dry-run")) throw Error("Choose execute or dry-run.");
  for (const key of ["--handle", "--start", "--end", "--archive-id", "--max-spend-usd", "--export", "--pricing"]) if (!flags.has(key)) throw Error("Archive scope, allowance, --export and --pricing are required.");
  const read: ArchiveRead = { handle: flags.get("--handle")!, start: flags.get("--start")!, end: flags.get("--end")!, archiveId: flags.get("--archive-id")!,
    maxSpendUsd: Number(flags.get("--max-spend-usd")), allowanceApproval:xAllowanceApproval(flags.get("--archive-allowance-approved-by"),flags.get("--archive-allowance-approved-at")), continueOtherLanes: flags.has("--continue-other-lanes"), recoverCountRefusals: flags.has("--recover-count-refusals"), exportFile: flags.get("--export")! };
  archiveWindows(read);
  for (const [flag, field] of [["--recover-self-window", "recoveryWindow"], ["--recover-original-window", "originalRecoveryWindow"]] as const) if (flags.has(flag)) {
    const [start, end, extra] = flags.get(flag)!.split("/");
    if (!start || !end || extra || !instant(start) || !instant(end)) throw Error("Invalid recovery window.");
    read[field] = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    if (!archiveWindows(read).some(w => w.startTime === read[field]!.start && w.archive!.endTime === read[field]!.end)) throw Error("Recovery must name one frozen window.");
  }
  return { read, execute, pricingFile: flags.get("--pricing")!, storeDir: flags.get("--store") };
}

if (import.meta.main) {
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
  try {
    const { read, execute, pricingFile, storeDir } = parseArchiveReadArgs(process.argv.slice(2)), cfg = config();
    const target = storeDir ?? join(cfg.dataDir, "x-feed/archives", read.archiveId);
    if (execute) await seedArchiveStore(cfg.dataDir, target, read.handle, controller.signal);
    const dataDir = existsSync(join(target, "archive-seed.json")) ? target : cfg.dataDir;
    const pricing = JSON.parse(readFileSync(pricingFile, "utf8"));
    const print = (p: unknown) => console.log(JSON.stringify(p, null, 2));
    if (!execute) print({ ...archivePlan(await loadArchiveRecords(dataDir, controller.signal), read, pricing), archiveStore: target });
    else { const result = await runArchiveRead(read, pricing, { dataDir, signal: controller.signal }, print); if ("spendGuard" in result && result.spendGuard) console.log(result.spendGuard.message); else print(result); process.exitCode = archiveExitCode(result); }
  } catch { console.error("Archive scope, pricing, storage or collection unavailable; no automatic retry of unknown responses."); process.exitCode = 1; }
}

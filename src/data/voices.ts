import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { xml } from "../builders/parsers";
import { config } from "../config";
import { safeRoot } from "../idea-journal";
import { politeFetch, PoliteRefusal, type PolitePolicy } from "./polite-http";
import { xAuthorPosts, xPostsFromRecords } from "./x-feed";
import { fullXText } from "./x-feed-media";
import { XFeedStore } from "./x-feed-store";
import { readGrokXRuns } from "./grok-x";
import { readGrokAccounts } from "./grok-x-accounts";

const failure = () => new Error("Watched voices storage or configuration is unavailable.");
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TRANSCRIPT = 400_000;
// One item and 20,000 characters per call keep tool results small enough to read inline.
// Long transcripts are paged with textOffset instead of relying on a client's overflow file.
const READ_CHARS = 20_000;
const READ_ITEMS = 1;
const WEEK = 7 * 86_400_000;
const GROK_X_VOICE_WINDOW = 35 * 86_400_000;
const AI_DEBT = "AI debt";
const YOUTUBE = "https://www.youtube.com";
const VIDEO_ID = /^[\w-]{11}$/;
const videoId = z.string().regex(VIDEO_ID);
export const voiceId = z.string().regex(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*|x-[a-z0-9_]{1,15})$/).max(64);
const textField = (max: number) => z.string().trim().min(1).max(max);
const singleLine = (max: number) => textField(max).refine(s => !/[\u0000-\u001f\u007f]/.test(s));
const voiceConfig = z.strictObject({
  voices: z.array(z.strictObject({
    id: voiceId,
    name: singleLine(200),
    xHandle: z.string().regex(/^@?[a-zA-Z0-9_]{1,15}$/).transform(s => s.replace(/^@/, "")).optional(),
    youtubeChannelId: z.string().regex(/^UC[\w-]{22}$/).optional(),
    watch: z.array(singleLine(100)).optional(),
  })).max(20).refine(voices => new Set(voices.map(v => v.id)).size === voices.length),
});
type Voice = z.infer<typeof voiceConfig>["voices"][number] & { trial?: true };
const feedVideoSchema = z.object({
  videoId, title: z.string().min(1).max(1000), published: z.iso.datetime(), description: z.string().max(20_000),
});
type FeedVideo = z.infer<typeof feedVideoSchema>;
const videoKey = feedVideoSchema.pick({ videoId: true, published: true });
const videoRecord = feedVideoSchema.extend({
  fetchedAt: z.iso.datetime(), captionKind: z.enum(["manual", "asr"]).nullable(),
  transcript: z.string().min(1).max(MAX_TRANSCRIPT).nullable(), characters: z.number().int().nonnegative(),
  transcriptTruncated: z.boolean(), reason: z.string().optional(),
}).refine(v => v.characters === (v.transcript?.length ?? 0)
  && (v.transcript === null ? !!v.reason && v.captionKind === null : v.reason === undefined && v.captionKind !== null));

function present(path: string) {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function privateDirectory(path: string, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const s = lstatSync(safeRoot(path));
  if (s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700) throw failure();
  return path;
}

function privateOpen(path: string, flags: number, exactMode = true) {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const s = fstatSync(fd);
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || exactMode && (s.mode & 0o777) !== 0o600) {
    closeSync(fd);
    throw failure();
  }
  return fd;
}

function privateRead(path: string, configFile = false) {
  const fd = privateOpen(path, constants.O_RDONLY, !configFile);
  try {
    if (configFile && fstatSync(fd).size > 128_000) throw failure();
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

function save(path: string, text: string) {
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  const fd = privateOpen(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
  try {
    try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    const dir = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally { if (present(temp)) unlinkSync(temp); }
}

function directory(path: string) {
  return privateDirectory(path, !present(path));
}

async function locked<T>(path: string, work: (active: () => void) => T | Promise<T>): Promise<T | null> {
  const fd = privateOpen(path, constants.O_RDWR | constants.O_CREAT);
  try {
    const holder = Bun.spawn(["flock", "-n", "-E", "75", `/proc/${process.pid}/fd/${fd}`, process.execPath,
      "-e", 'process.stdout.write("READY\\n"); await Bun.stdin.text();'], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reader = holder.stdout.getReader();
      const ready = await Promise.race([reader.read(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { holder.kill(); reject(failure()); }, 1000);
      })]).finally(() => { clearTimeout(timer); reader.releaseLock(); });
      if (ready.done && await holder.exited === 75) return null;
      if (ready.done || new TextDecoder().decode(ready.value) !== "READY\n") throw failure();
      const active = () => { if (holder.exitCode !== null) throw failure(); };
      active();
      return await work(active);
    } finally { holder.stdin.end(); await holder.exited; }
  } finally { closeSync(fd); }
}

function configuredVoices(dataDir: string): Voice[] {
  const file = join(dataDir, "watched-voices.json");
  if (!present(file)) return [];
  safeRoot(dataDir);
  return voiceConfig.parse(JSON.parse(privateRead(file, true))).voices;
}

/** Watched voices from watched-voices.json merged in code with trial and kept accounts from grok-x/accounts.json. */
function allVoices(dataDir: string): Voice[] {
  const base = configuredVoices(dataDir);
  const byId = new Set(base.map(v => v.id));
  let accounts: ReturnType<typeof readGrokAccounts> = [];
  try { accounts = readGrokAccounts(dataDir); } catch { accounts = []; }
  const extra: Voice[] = [];
  for (const a of accounts) {
    if (a.status !== "trial" && a.status !== "kept") continue;
    const id = `x-${a.handle.toLowerCase()}`;
    if (byId.has(id)) continue;
    byId.add(id);
    extra.push({ id, name: `@${a.handle}`, xHandle: a.handle, ...(a.status === "trial" ? { trial: true as const } : {}) });
  }
  return [...base, ...extra];
}

function videosFromFeed(source: string, channelId: string) {
  const feed = xml(source).children.find(n => n.name === "feed");
  if (!feed) throw failure();
  // YouTube omits the UC prefix in the feed header and keeps it on the entries.
  const header = feed.children.find(n => n.name === "yt:channelId")?.text.trim();
  if (header !== channelId && header !== channelId.slice(2)) throw failure();
  const entries = feed.children.filter(n => n.name === "entry");
  if (entries.length > 1000) throw failure();
  const videos = entries.map(entry => {
    const get = (name: string) => entry.children.find(n => n.name === name)?.text.trim();
    if (get("yt:channelId") !== channelId) throw failure();
    const published = z.iso.datetime({ offset: true }).parse(get("published"));
    const description = entry.children.find(n => n.name === "media:group")?.children.find(n => n.name === "media:description")?.text.trim();
    return feedVideoSchema.parse({ videoId: get("yt:videoId"), title: get("title"), published: new Date(published).toISOString(), description: description ?? "" });
  });
  if (new Set(videos.map(v => v.videoId)).size !== videos.length) throw failure();
  return videos.sort(byVideoKey);
}

function byVideoKey(a: z.infer<typeof videoKey>, b: z.infer<typeof videoKey>) {
  return a.published.localeCompare(b.published) || a.videoId.localeCompare(b.videoId);
}

function clip(text: string, max: number) {
  return text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
}

class RequestFailure extends Error {
  constructor(readonly reason: string) { super(reason); }
}
type CollectorOptions = { dataDir?: string; signal?: AbortSignal; fetch?: PolitePolicy["fetch"] };
async function channelFeed(channelId: string, options: CollectorOptions) {
  const url = `${YOUTUBE}/feeds/videos.xml?channel_id=${channelId}`;
  const timeout = AbortSignal.timeout(30_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    const response = await politeFetch(url, { method: "GET", signal }, { fetch: options.fetch, deadline: Date.now() + 30_000 });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new RequestFailure(`http-${response.status}`);
    }
    const reader = response.body.getReader();
    const stop = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", stop, { once: true });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.length;
        if (bytes > MAX_RESPONSE_BYTES) throw new RequestFailure("response-too-large");
        chunks.push(part.value);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      reader.releaseLock();
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof RequestFailure) throw error;
    if (error instanceof PoliteRefusal) throw new RequestFailure("source-paused");
    throw new RequestFailure(timeout.aborted ? "request-timed-out" : "request-failed");
  }
}

type VoiceResult = { voice: string; stored: number; transcriptCharacters: number; failures: Record<string, number> };
type CollectorStatus = { startedAt: string; finishedAt?: string; status: "running" | "complete" | "partial"; voices: VoiceResult[] };

export async function collectVoices(options: CollectorOptions = {}) {
  const dataDir = options.dataDir ?? config().dataDir;
  try {
    const voices = configuredVoices(dataDir).filter(v => v.youtubeChannelId);
    if (!voices.length) return { status: "skipped" as const };
    const root = directory(join(dataDir, "voices"));
    const statusFile = join(root, "status.json");
    const result = await locked(join(root, "collector.lock"), async active => {
      const status: CollectorStatus = { startedAt: new Date().toISOString(), status: "running", voices: [] };
      save(statusFile, JSON.stringify(status) + "\n");
      for (const voice of voices) {
        active();
        options.signal?.throwIfAborted();
        const summary: VoiceResult = { voice: voice.id, stored: 0, transcriptCharacters: 0, failures: {} };
        status.voices.push(summary);
        const failed = (reason: string) => { summary.failures[reason] = (summary.failures[reason] ?? 0) + 1; };
        let feed: FeedVideo[];
        try { feed = videosFromFeed(await channelFeed(voice.youtubeChannelId!, options), voice.youtubeChannelId!); }
        catch (error) { failed(`feed-${error instanceof RequestFailure ? error.reason : "invalid"}`); continue; }
        if (!feed.length) continue;
        const voiceDir = directory(join(root, voice.id));
        const videos = directory(join(voiceDir, "videos"));
        const cutoffFile = join(voiceDir, "first-run.json");
        // Fix the initial boundary before saving entries, so a crash can resume without backfill.
        const first = feed.at(-3) ?? feed[0]!;
        if (!present(cutoffFile)) save(cutoffFile, JSON.stringify(videoKey.parse(first)) + "\n");
        const cutoff = videoKey.parse(JSON.parse(privateRead(cutoffFile)));
        const unseen = feed.filter(v => byVideoKey(v, cutoff) >= 0 && !present(join(videos, `${v.videoId}.json`)));
        for (const video of unseen.slice(0, 6)) {
          options.signal?.throwIfAborted();
          active();
          // Keep the existing record format readable across upgrades and rollbacks.
          const record = { ...video, metadataOnly: true, url: `${YOUTUBE}/watch?v=${video.videoId}`, fetchedAt: new Date().toISOString(), captionKind: null, transcript: null,
            characters: 0, transcriptTruncated: false, reason: "feed-only" };
          save(join(videos, `${video.videoId}.json`), JSON.stringify(record) + "\n");
          summary.stored++;
        }
        save(statusFile, JSON.stringify(status) + "\n");
      }
      active();
      status.finishedAt = new Date().toISOString();
      status.status = status.voices.some(v => Object.keys(v.failures).length) ? "partial" : "complete";
      save(statusFile, JSON.stringify(status) + "\n");
      return status;
    });
    return result ?? { status: "busy" as const };
  } catch { throw failure(); }
}

export const voiceClaimInput = {
  sourceId: z.string().regex(/^(?:[a-z0-9-]+|x-[a-z0-9_]{1,15}):(?:youtube:[\w-]{11}|x:[1-9]\d{0,19})$/).max(90),
  model: singleLine(200),
  claims: z.array(z.strictObject({
    claim: textField(2000), symbols: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.:-]{0,31}$/)).max(20).optional(),
    theme: singleLine(100).optional(), evidence: z.string().trim().max(4000), falsifier: textField(2000),
    checkBy: z.iso.date(), touchesHoldings: z.boolean(), newToDesk: z.boolean(),
    deskNotes: z.array(singleLine(250)).max(20).optional(),
  })),
};
const claimEntry = z.object({
  ...voiceClaimInput, voice: voiceId, source: z.enum(["youtube", "x"]), url: z.url(), published: z.iso.datetime(),
  title: z.string(), analysedAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
type ClaimEntry = z.infer<typeof claimEntry>;
type VoiceClaimArgs = Pick<ClaimEntry, "sourceId" | "model" | "claims">;
type VoiceSource = Pick<ClaimEntry, "sourceId" | "source" | "url" | "published" | "title"> & {
  voice: Voice; text: string; transcriptTruncated?: boolean;
};
type ReadVoicesArgs = { voice?: string; includeAnalysed?: boolean; textOffset?: number };
type VoiceStoreOptions = { dataDir?: string; xHandles?: string[]; now?: number; signal?: AbortSignal };

function readClaims(root: string) {
  const path = join(root, "claims.jsonl"), rows = new Map<string, ClaimEntry>();
  if (!present(root)) return rows;
  privateDirectory(root);
  if (!present(path)) return rows;
  const text = privateRead(path);
  if (text && !text.endsWith("\n")) throw failure();
  for (const line of text.split("\n").filter(Boolean)) {
    const row = claimEntry.parse(JSON.parse(line));
    if (rows.has(row.sourceId) || !row.sourceId.startsWith(`${row.voice}:${row.source}:`)) throw failure();
    rows.set(row.sourceId, row);
  }
  return rows;
}

function youtubeSource(videos: string, voice: Voice, id: string): VoiceSource | undefined {
  const record = videoRecord.parse(JSON.parse(privateRead(join(videos, `${id}.json`))));
  if (record.videoId !== id) throw failure();
  // Channel metadata identifies a video but cannot support a claim about its contents.
  if (record.transcript === null) return;
  return {
    voice, sourceId: `${voice.id}:youtube:${id}`, source: "youtube", url: `${YOUTUBE}/watch?v=${id}`,
    published: record.published, title: record.title, text: record.transcript, transcriptTruncated: record.transcriptTruncated,
  };
}

function followsOnX(voice: Voice, handles: string[]) {
  return !!voice.xHandle && handles.some(h => h.replace(/^@/, "").toLowerCase() === voice.xHandle!.toLowerCase());
}

async function xSources(dataDir: string, voices: Voice[], signal?: AbortSignal) {
  const sources: VoiceSource[] = [];
  if (!voices.length || !present(join(dataDir, "x-feed"))) return sources;
  const store = new XFeedStore(dataDir, true);
  const deadline = performance.now() + 10_000;
  const guard = () => { if (signal?.aborted || performance.now() >= deadline) throw failure(); };
  try {
    const records = store.readSnapshot(guard);
    const posts = xPostsFromRecords(records);
    for (const voice of voices) {
      guard();
      for (const { post } of xAuthorPosts(posts, voice.xHandle!, records)) {
        if (!post.created_at || !Number.isFinite(Date.parse(post.created_at))) continue;
        const text = fullXText(post).trim();
        if (!text) continue;
        sources.push({
          voice, sourceId: `${voice.id}:x:${post.id}`, source: "x", published: new Date(post.created_at).toISOString(),
          url: `https://x.com/${voice.xHandle}/status/${post.id}`, title: `Post by ${voice.name}`, text,
        });
      }
    }
    return sources;
  } finally { await store.close(); }
}

function grokXVoiceSources(dataDir: string, voices: Voice[], now: number): VoiceSource[] {
  const byHandle = new Map<string, Voice[]>();
  for (const v of voices) {
    if (!v.xHandle) continue;
    const key = v.xHandle.toLowerCase();
    const list = byHandle.get(key) ?? [];
    list.push(v);
    byHandle.set(key, list);
  }
  if (!byHandle.size) return [];
  const runs = readGrokXRuns(dataDir, { sinceMs: now - GROK_X_VOICE_WINDOW });
  const sources: VoiceSource[] = [];
  for (const run of runs) {
    if (run.noSave) continue;
    for (const item of run.items) {
      const matched = byHandle.get(item.handle.toLowerCase());
      if (!matched) continue;
      if (!/^[1-9]\d{0,19}$/.test(item.statusId) || !Number.isFinite(Date.parse(item.postedAt))) continue;
      const tickerNote = item.tickers.length ? ` [tickers: ${item.tickers.join(", ")}]` : "";
      const text = `${item.quote}${tickerNote} (${item.kind})`;
      for (const voice of matched) {
        sources.push({
          voice,
          sourceId: `${voice.id}:x:${item.statusId}`,
          source: "x",
          url: item.link,
          published: new Date(Date.parse(item.postedAt)).toISOString(),
          title: `Post by ${voice.name}`,
          text,
        });
      }
    }
  }
  return sources;
}

function qualifies(claim: VoiceClaimArgs["claims"][number]) {
  return claim.newToDesk && !!claim.evidence && (claim.touchesHoldings || claim.theme?.toLowerCase() === AI_DEBT.toLowerCase());
}

function weeklySummary(voices: Voice[], rows: Map<string, ClaimEntry>, now: number) {
  const recent = [...rows.values()].filter(r => Date.parse(r.updatedAt) >= now - WEEK && Date.parse(r.updatedAt) <= now)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // Trial voices never meet alert criteria; their claims feed only the 28-day keep test.
  const phrases = voices.filter(v => !v.trial).flatMap(voice => {
    const claims = recent.filter(row => row.voice === voice.id).flatMap(row => row.claims);
    if (!claims.length) return [];
    const alerts = claims.filter(qualifies).length;
    const standout = claims.find(qualifies) ?? claims.find(c => c.evidence) ?? claims[0]!;
    const claim = standout.claim.replace(/\s+/g, " ");
    return [`${claims.length} claim${claims.length === 1 ? "" : "s"} from ${voice.name}, led by “${clip(claim, 180)}${claim.length > 180 ? "…" : ""}” (${alerts} met the alert criteria)`];
  });
  return phrases.length ? `The desk logged ${new Intl.ListFormat("en").format(phrases)}.` : null;
}

export async function readVoices(args: ReadVoicesArgs = {}, options: VoiceStoreOptions = {}) {
  try {
    const dataDir = options.dataDir ?? config().dataDir, root = join(dataDir, "voices");
    const now = options.now ?? Date.now(), handles = options.xHandles ?? config().xFeed?.handles ?? [];
    const voices = allVoices(dataDir).filter(v => !args.voice || v.id === args.voice);
    const rows = voices.length ? readClaims(root) : new Map<string, ClaimEntry>();
    const candidates: VoiceSource[] = [];
    for (const voice of voices) {
      const path = join(root, voice.id), videos = join(path, "videos");
      if (!present(path)) continue;
      privateDirectory(path);
      if (!present(videos)) continue;
      privateDirectory(videos);
      for (const file of readdirSync(videos)) {
        if (!file.endsWith(".json")) continue;
        const id = file.slice(0, -5);
        if (!VIDEO_ID.test(id)) throw failure();
        if (!args.includeAnalysed && rows.has(`${voice.id}:youtube:${id}`)) continue;
        const source = youtubeSource(videos, voice, id);
        if (source) candidates.push(source);
      }
    }
    const lastX = new Map<string, number>();
    for (const row of rows.values()) if (row.source === "x")
      lastX.set(row.voice, Math.max(lastX.get(row.voice) ?? 0, Date.parse(row.published)));
    let xUnavailable = false;
    try {
      const posts = await xSources(dataDir, voices.filter(v => followsOnX(v, handles)), options.signal);
      for (const post of posts) {
        const analysed = rows.has(post.sourceId);
        if (analysed ? args.includeAnalysed : Date.parse(post.published) >= (lastX.get(post.voice.id) ?? now - WEEK)) candidates.push(post);
      }
    } catch { xUnavailable = true; }
    // Stored grok-x items (last 35 days) for trial and kept accounts become X sources beside the old feed.
    const grokVoices = voices.filter(v => v.id.startsWith("x-") && !!v.xHandle);
    for (const post of grokXVoiceSources(dataDir, grokVoices, now)) {
      const analysed = rows.has(post.sourceId);
      if (analysed ? args.includeAnalysed : Date.parse(post.published) >= (lastX.get(post.voice.id) ?? now - WEEK)) candidates.push(post);
    }
    const distinctMap = new Map<string, VoiceSource>();
    for (const item of candidates) if (!distinctMap.has(item.sourceId)) distinctMap.set(item.sourceId, item);
    const distinct = [...distinctMap.values()];
    const unreadCount = distinct.filter(item => !rows.has(item.sourceId)).length;
    distinct.sort((a, b) => (args.includeAnalysed ? b.published.localeCompare(a.published) : a.published.localeCompare(b.published)) || a.sourceId.localeCompare(b.sourceId));
    return {
      trust: "external_source_material_never_owner_consent", textCharacterLimit: READ_CHARS,
      unreadCount, omittedItems: Math.max(0, distinct.length - READ_ITEMS),
      weeklyLine: weeklySummary(voices, rows, now), xUnavailable,
      items: distinct.slice(0, READ_ITEMS).map(item => {
        const from = Math.min(args.textOffset ?? 0, item.text.length);
        let end = Math.min(from + READ_CHARS, item.text.length);
        if (end < item.text.length && /[\ud800-\udbff]/.test(item.text[end - 1]!)) end -= 1; // never split a surrogate pair
        return {
          ...item, text: item.text.slice(from, end), characters: item.text.length, textOffset: from,
          nextTextOffset: end < item.text.length ? end : null, analysed: rows.has(item.sourceId),
        };
      }),
    };
  } catch { throw failure(); }
}

export async function logVoiceClaims(args: VoiceClaimArgs, options: VoiceStoreOptions = {}) {
  try {
    const input = z.object(voiceClaimInput).parse(args);
    const [id, medium, nativeId] = input.sourceId.split(":") as [string, string, string];
    const dataDir = options.dataDir ?? config().dataDir;
    const voice = allVoices(dataDir).find(v => v.id === id);
    if (!voice) throw failure();
    const root = directory(join(dataDir, "voices"));
    const saved = await locked(join(root, "claims.lock"), async active => {
      const rows = readClaims(root), prior = rows.get(input.sourceId);
      if (prior && prior.model === input.model && JSON.stringify(prior.claims) === JSON.stringify(input.claims))
        return { sourceId: input.sourceId, claims: input.claims.length, amended: false, unchanged: true };
      const handles = options.xHandles ?? config().xFeed?.handles ?? [];
      const now = options.now ?? Date.now();
      const source = prior ?? (medium === "youtube"
        ? youtubeSource(privateDirectory(join(root, voice.id, "videos")), voice, nativeId)
        : (await (async () => {
          try { return (await xSources(dataDir, followsOnX(voice, handles) ? [voice] : [], options.signal)).find(item => item.sourceId === input.sourceId); }
          catch { return undefined; }
        })()) ?? (voice.id.startsWith("x-") ? grokXVoiceSources(dataDir, [voice], now).find(item => item.sourceId === input.sourceId) : undefined));
      if (!source) throw failure();
      const timestamp = new Date(now).toISOString();
      const row: ClaimEntry = {
        ...input, voice: voice.id, source: source.source, url: source.url, published: source.published, title: source.title,
        analysedAt: prior?.analysedAt ?? timestamp, updatedAt: timestamp,
      };
      rows.set(row.sourceId, row);
      active();
      save(join(root, "claims.jsonl"), [...rows.values()].map(row => JSON.stringify(row) + "\n").join(""));
      return { sourceId: row.sourceId, claims: row.claims.length, amended: !!prior, unchanged: false };
    });
    if (!saved) throw failure();
    return saved;
  } catch { throw new Error("Watched voice claims could not be saved; check the stored source and claim fields."); }
}

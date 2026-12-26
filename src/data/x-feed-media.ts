import { politeFetch, PoliteRefusal } from "./polite-http";
import type { XHttpPolicy } from "./x-http";
import { createHash } from "node:crypto";
import type { XFeedStore } from "./x-feed-store";

export const X_MEDIA_LIMITS = { quotes: 30, objects: 160, downloads: 40, fileBytes: 20 * 1024 * 1024, runBytes: 30 * 1024 * 1024, requestMs: 5000, retainedBytes: 8 * 1024 * 1024 * 1024, retainedFiles: 10000, retentionMs: 45 * 86400000 } as const;
export const X_TIMELINE_FIELDS = "article,article_title,attachments,author_id,card_uri,context_annotations,conversation_id,created_at,display_text_range,edit_controls,entities,geo,id,lang,media_metadata,note_post,paid_partnership,possibly_sensitive,public_metrics,reply_settings,source,text,withheld";
// Reference IDs are primary-object fields, not expanded/billed parent objects.
export const X_PRIMARY_AUTHOR_FIELDS = [...new Set([...X_TIMELINE_FIELDS.split(","), "referenced_tweets", "in_reply_to_user_id", "conversation_id"])].join(",");
// The first paid sample proved that referenced_posts alone omits reference
// images. The nested expansion supplied every image on the next, fresh page.
// Author/mention/reply-user expansions are intentionally absent: users cost extra.
// Bound new paid requests to attachment images. Article text stays in fields;
// article images and poll objects are deliberately no longer purchased.
export const X_EXPANSIONS = "attachments.media_keys,attachments.media_source_tweet,referenced_posts,referenced_tweets.id.attachments.media_keys";
export const X_PRIMARY_AUTHOR_EXPANSIONS = "attachments.media_keys";
export const X_MEDIA_FIELDS = "alt_text,duration_ms,height,media_key,preview_image_url,public_metrics,type,url,variants,width";
export const X_POLL_FIELDS = "options,end_datetime,voting_status,duration_minutes";
/** Failure diagnostics retain field shape, never rejected post text or unknown
 * property names. This makes schema failures useful without bypassing the raw
 * primary-author boundary or copying credentials from an arbitrary response. */
export function xFailureBodyShape(body: unknown) {
  const names = new Set((`${X_PRIMARY_AUTHOR_FIELDS},${X_MEDIA_FIELDS},${X_POLL_FIELDS},referenced_posts,edit_history_tweet_ids,edit_history_post_ids,data,meta,includes,errors,result_count,next_token,newest_id,oldest_id,posts,tweets,media,polls,users,media_keys,poll_ids,media_source_tweet_id,id,type,text,author_id,created_at,position,label,votes,start,end,tag,username,url,expanded_url,display_url,unwound_url,images,description,title,status,media_key,domain,entity,name,probability,normalized_text,annotations,cashtags,hashtags,mentions,urls,plain_text,preview_text,cover_media,media_entities,edits_remaining,is_edit_eligible,editable_until,country_codes,copyright,scope,coordinates,place_id,view_count,retweet_count,repost_count,reply_count,like_count,quote_count,bookmark_count,impression_count,bit_rate,content_type`).split(","));
  const enums = new Set(["post", "tweet", "user", "photo", "video", "animated_gif", "quoted", "replied_to", "retweeted", "open", "closed", "everyone", "mentionedUsers", "following", "other"]);
  let nodes = 0;
  const shape = (v: any, depth: number, key = ""): any => {
    if (++nodes > 1500 || depth > 8) return { kind: "bounded" };
    if (v === null) return { kind: "null" };
    if (typeof v === "string") return { kind: "string", length: v.length, ...(["type", "scope", "voting_status", "reply_settings"].includes(key) && enums.has(v) ? { enum: v } : {}) };
    if (typeof v !== "object") return { kind: typeof v, ...(typeof v === "number" ? { finite: Number.isFinite(v), integer: Number.isSafeInteger(v) } : {}) };
    if (Array.isArray(v)) return { kind: "array", length: v.length, items: v.slice(0, 10).map(x => shape(x, depth + 1)) };
    return { kind: "object", fields: Object.entries(v).slice(0, 100).map(([k, x]) => ({ name: names.has(k) ? k : "[unknown]", value: shape(x, depth + 1, k) })) };
  };
  return shape(body, 0);
}
const fail = () => new Error("X media is unavailable.");
const id = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,18}$/.test(v);
const key = (v: unknown): v is string => typeof v === "string" && /^[0-9]{1,3}_[1-9][0-9]{0,18}$/.test(v);
const object = (v: any) => v && typeof v === "object" && !Array.isArray(v);
export type XIncludes = { media?: any[]; tweets?: any[]; posts?: any[]; polls?: any[]; places?: any[] };
export type XImageRef = { metadata?: { sourceSequence: number; sourceDigest: string; raw: any }; mediaKey: string; status: "saved" | "unavailable" | "bounded" | "expired"; savedAt?: number; expiredAt?: number; sourceSequence?: number; sourceDigest?: string; imageId?: string; mimeType?: string; file?: string; bytes?: number };
export class XMediaSecretError extends Error { constructor() { super("X media is unavailable."); } }
/** Scan URI escapes as bytes, including mixed/nested escapes and malformed
 * neighboring percent text. Never normalize the retained source or outbound URI.
 * Eight shrinking passes bound work; unresolved deeper escapes fail closed. */
export function rejectPercentEncodedSecret(value: string, token: string, guard: () => void) {
  let bytes = Buffer.from(value).toString("latin1");
  const secret = Buffer.from(token).toString("latin1");
  for (let pass = 0; pass < 8; pass++) {
    guard(); if (bytes.includes(secret)) throw new XMediaSecretError();
    const decoded = bytes.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    guard(); if (decoded === bytes) return; bytes = decoded;
  }
  guard(); if (bytes.includes(secret) || /%[0-9a-f]{2}/i.test(bytes)) throw new XMediaSecretError();
}
export function fullXText(post: any): string { return post.note_post?.text ?? post.note_tweet?.text ?? post.article?.plain_text ?? post.text; }
/** An article body can differ from its sharing post's caption. Preserve both in
 * the reader projection; the immutable API response already contains both. */
export function fullXTextFields(post: any) {
  const text=fullXText(post);
  return { text, ...(post.article?.plain_text && !post.note_post && !post.note_tweet && post.text && post.text !== text ? { articlePostText:post.text } : {}) };
}
function references(post: any): { id: string; type: string }[] {
  if (post.referenced_tweets !== undefined && post.referenced_posts !== undefined) throw fail();
  const refs = post.referenced_tweets !== undefined ? post.referenced_tweets : post.referenced_posts;
  if (refs === undefined) return [];
  if (!Array.isArray(refs) || refs.length > 3 || refs.some(r => !object(r) || !["quoted", "replied_to", "retweeted"].includes(r.type) || !id(r.id)) || new Set(refs.map(r => r.id)).size !== refs.length) throw fail();
  return refs;
}
/** Quotes may remain as unavailable external context. Replies and reposts never
 * belong to the filtered lane, even if the provider disregards its query.
 * Inspect both returned reference spellings without requesting an unlisted
 * reference field or adding an expansion that would buy the external post. */
export function validXPrimaryAuthor(post: any, userId: string, selfRepliesOnly = false): boolean {
  const refs = references(post);
  return post.author_id === userId && (selfRepliesOnly
    ? post.in_reply_to_user_id === userId && refs.some(r => r.type === "replied_to") && refs.every(r => ["quoted", "replied_to"].includes(r.type))
    : post.in_reply_to_user_id === undefined && refs.every(r => r.type === "quoted"));
}
// The filtered archive retains the entire response, not just projected fields.
// Its schema is deliberately closed at every object boundary: an unrecognized
// expansion or nested post must never become an immutable raw receipt. Keep the
// ordinary feed's more permissive, repairable response handling unchanged.
type FieldCheck = (value: any) => boolean;
const fields = (value: any, checks: Record<string, FieldCheck>, required: string[] = []): boolean =>
  object(value) && required.every(k => Object.hasOwn(value, k))
  && Object.entries(value).every(([k, v]) => Object.hasOwn(checks, k) && checks[k]!(v));
const string = (maximum: number): FieldCheck => v => typeof v === "string" && v.length <= maximum;
const natural: FieldCheck = v => Number.isSafeInteger(v) && v >= 0;
const boolean: FieldCheck = v => typeof v === "boolean";
const list = (check: FieldCheck, maximum: number): FieldCheck => v => Array.isArray(v) && v.length <= maximum && v.every(check);
const timestamp: FieldCheck = v => typeof v === "string" && v.length <= 40 && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v));
const range: FieldCheck = v => Array.isArray(v) && v.length === 2 && v.every(natural) && v[0] <= v[1];
const metrics: FieldCheck = v => fields(v, { retweet_count: natural, repost_count: natural, reply_count: natural, like_count: natural, quote_count: natural, bookmark_count: natural, impression_count: natural });
const entityImage: FieldCheck = v => fields(v, { url: string(2048), width: natural, height: natural }, ["url", "width", "height"]);
const entities: FieldCheck = v => fields(v, {
  annotations: list(v => fields(v, { start: natural, end: natural, probability: v => typeof v === "number" && v >= 0 && v <= 1, type: string(256), normalized_text: string(4096) }, ["start", "end", "probability", "type", "normalized_text"]), 100),
  cashtags: list(v => fields(v, { start: natural, end: natural, tag: string(256) }, ["tag"]), 100),
  hashtags: list(v => fields(v, { start: natural, end: natural, tag: string(256) }, ["tag"]), 100),
  mentions: list(v => fields(v, { start: natural, end: natural, username: string(15), id }, ["username"]), 100),
  urls: list(v => fields(v, { start: natural, end: natural, url: string(2048), expanded_url: string(2048), display_url: string(2048), unwound_url: string(2048), status: natural, title: string(4096), description: string(40000), images: list(entityImage, 20), media_key: key }, []), 100),
});
const articleMedia: FieldCheck = v => key(v) || fields(v, { media_key: key }, ["media_key"]);
const article: FieldCheck = v => fields(v, { id, title: string(4096), preview_text: string(40000), plain_text: string(8 * 1024 * 1024), cover_media: articleMedia, media_entities: list(articleMedia, 160) });
const note: FieldCheck = v => fields(v, { text: v => typeof v === "string" && v.length > 0 && v.length <= 40000, entities, display_text_range: range }, ["text"]);
const annotationPart: FieldCheck = v => fields(v, { id, name: string(256), description: string(4096) }, ["id", "name"]);
// Default response metadata: the original plus at most five edited versions.
const editHistory: FieldCheck = v => list(id, 6)(v) && v.length > 0 && new Set(v).size === v.length;
const primaryPost: FieldCheck = v => fields(v, {
  id, text: string(40000), author_id: id, created_at: timestamp,
  edit_history_tweet_ids: editHistory, edit_history_post_ids: editHistory,
  article, article_title: string(4096), note_post: note, note_tweet: note,
  media_metadata: list(v => fields(v, { media_key: key, alt_text: string(4096), description: string(40000), title: string(4096) }, ["media_key"]), X_MEDIA_LIMITS.objects),
  attachments: v => fields(v, { media_keys: list(key, 4), poll_ids: list(id, 1) }),
  in_reply_to_user_id: id,
  referenced_posts: list(v => fields(v, { id, type: v => ["quoted", "replied_to"].includes(v) }, ["id", "type"]), 3),
  referenced_tweets: list(v => fields(v, { id, type: v => ["quoted", "replied_to"].includes(v) }, ["id", "type"]), 3),
  entities, public_metrics: metrics, conversation_id: id,
  context_annotations: list(v => fields(v, { domain: annotationPart, entity: annotationPart }, ["domain", "entity"]), 100),
  lang: v => typeof v === "string" && /^[a-zA-Z-]{1,16}$/.test(v), possibly_sensitive: boolean,
  card_uri: string(2048), source: string(4096), display_text_range: range,
  reply_settings: v => ["everyone", "mentionedUsers", "following", "other"].includes(v),
  paid_partnership: boolean,
  edit_controls: v => fields(v, { edits_remaining: natural, is_edit_eligible: boolean, editable_until: timestamp }),
  withheld: v => fields(v, { copyright: boolean, country_codes: list(v => typeof v === "string" && /^[A-Z]{2}$/.test(v), 256), scope: v => ["tweet", "user"].includes(v) }),
  geo: v => fields(v, { place_id: string(256), coordinates: v => fields(v, { type: v => v === "Point", coordinates: v => Array.isArray(v) && v.length === 2 && v.every(n => typeof n === "number" && Number.isFinite(n)) }, ["type", "coordinates"]) }),
}, ["id", "text", "author_id", "created_at"]);
const primaryMedia: FieldCheck = v => fields(v, {
  media_key: key, type: v => ["photo", "video", "animated_gif"].includes(v),
  url: string(2048), preview_image_url: string(2048), alt_text: string(4096), width: natural, height: natural, duration_ms: natural,
  public_metrics: v => fields(v, { view_count: natural }),
  variants: list(v => fields(v, { bit_rate: natural, content_type: string(256), url: string(2048) }, ["content_type", "url"]), 32),
}, ["media_key", "type"]);
const primaryPoll: FieldCheck = v => fields(v, {
  id, options: list(v => fields(v, { position: natural, label: string(256), votes: natural }, ["position", "label", "votes"]), 4),
  end_datetime: timestamp, voting_status: v => ["open", "closed"].includes(v), duration_minutes: natural,
}, ["id", "options", "end_datetime", "voting_status", "duration_minutes"]);
/** Validate before retaining any raw primary-author response. No filtering or
 * rewriting is allowed: rejection leaves the full request reservation unsettled. */
export function validateXPrimaryAuthorResponse(data: unknown, userId: string, maximum: number, selfRepliesOnly = false) {
  if (!fields(data, {
    data: list(primaryPost, maximum),
    meta: v => fields(v, { result_count: natural, next_token: v => typeof v === "string" && v.length > 0 && v.length <= 2048 && !/[\x00-\x1f\x7f]/.test(v), newest_id: id, oldest_id: id }, ["result_count"]),
    includes: v => fields(v, { media: list(primaryMedia, 160), polls: list(primaryPoll, 40), posts: list(() => false, 0), tweets: list(() => false, 0) }),
  }, ["meta"])) throw fail();
  const body = data as any, rows = body.data ?? [];
  if (body.meta.result_count !== rows.length || new Set(rows.map((p: any) => p.id)).size !== rows.length || rows.some((p: any) => !validXPrimaryAuthor(p, userId, selfRepliesOnly))) throw fail();
  // Row metadata cannot smuggle an unrelated record through another row's
  // attachment or an include: every key must belong to this row's own media.
  for (const row of rows) {
    const metadata = row.media_metadata ?? [], ownKeys = new Set(mediaKeys(row));
    if (new Set(metadata.map((m: any) => m.media_key)).size !== metadata.length || metadata.some((m: any) => !ownKeys.has(m.media_key))) throw fail();
  }
  validateXIncludes(body.includes, rows);
}
export function quotedIds(post: any): string[] { return references(post).filter(r => r.type === "quoted").map(r => r.id); }
export function referencedXIds(post: any): string[] {
  const sources = post.attachments?.media_source_tweet_id ?? [];
  if (!Array.isArray(sources) || sources.length > 4 || sources.some(v => !id(v))) throw fail();
  return [...new Set([...references(post).map(r => r.id), ...sources])];
}
export function mediaKeys(post: any): string[] {
  const keys = post.attachments?.media_keys ?? [];
  if (post.attachments !== undefined && !object(post.attachments) || !Array.isArray(keys) || keys.length > 4 || keys.some(k => !key(k)) || new Set(keys).size !== keys.length) throw fail();
  const article: string[] = [], pending: any[] = post.article ? [post.article] : [];
  let count = 0;
  // Preserve article bodies untouched; find only explicit media-key references.
  while (pending.length) {
    if (++count > 4096) throw fail(); const value = pending.pop();
    if (Array.isArray(value)) pending.push(...value);
    else if (object(value)) for (const [name, child] of Object.entries(value)) {
      if (["media_key", "cover_media"].includes(name) && key(child)) article.push(child);
      else if (name === "media_entities" && Array.isArray(child)) for (const item of child) { if (key(item)) article.push(item); else if (item && typeof item === "object") pending.push(item); }
      else if (child && typeof child === "object") pending.push(child);
    }
  }
  return [...new Set([...keys, ...article])];
}
export function pollIds(post: any): string[] {
  if (post.attachments === undefined) return [];
  const ids = post.attachments?.poll_ids ?? [];
  if (!object(post.attachments) || !Array.isArray(ids) || ids.length > 1 || ids.some(v => !id(v))) throw fail();
  return ids;
}
/** Requested metadata is optional, but any supplied value must be bounded and typed.
 * The complete response also stays inside the collector's bounded response-byte budget. */
export function validXFields(post: any): boolean {
  if (post.article !== undefined && (!object(post.article) || post.article.plain_text !== undefined && typeof post.article.plain_text !== "string")) return false;
  if ([post.note_post, post.note_tweet].some(v => v !== undefined && (!object(v) || typeof v.text !== "string" || !v.text.length || v.text.length > 40000))) return false;
  if (post.author_id !== undefined && !id(post.author_id) || post.conversation_id !== undefined && !id(post.conversation_id) || post.lang !== undefined && (typeof post.lang !== "string" || !/^[a-zA-Z-]{1,16}$/.test(post.lang)) || post.possibly_sensitive !== undefined && typeof post.possibly_sensitive !== "boolean") return false;
  if (post.public_metrics !== undefined && (!object(post.public_metrics) || Object.keys(post.public_metrics).length > 16 || Object.entries(post.public_metrics).some(([k,v]) => !/^[a-z_]{1,40}$/.test(k) || !Number.isSafeInteger(v) || (v as number) < 0))) return false;
  if (post.context_annotations !== undefined && (!Array.isArray(post.context_annotations) || post.context_annotations.length > 100 || post.context_annotations.some((a: any) => !object(a) || ![a.domain, a.entity].every(v => object(v) && id(v.id) && typeof v.name === "string" && v.name.length <= 256 && (v.description === undefined || typeof v.description === "string" && v.description.length <= 4096))))) return false;
  return true;
}
export function validateXIncludes(value: unknown, rows: any[]): XIncludes | undefined {
  for (const row of rows) { mediaKeys(row); pollIds(row); if (!validXFields(row)) throw fail(); }
  if (value === undefined) return;
  if (!object(value) || Object.keys(value as object).some(k => !["media", "tweets", "posts", "polls", "places"].includes(k))) throw fail();
  const v = value as XIncludes;
  if (v.tweets !== undefined && v.posts !== undefined) throw fail();
  const posts = v.tweets ?? v.posts ?? [], media = v.media ?? [];
  const hasUnsupported = rows.some(p => contextProblem(p));
  const referenced = new Set(rows.filter(p => !contextProblem(p)).flatMap(referencedXIds));
  if (!Array.isArray(posts) || posts.length > X_MEDIA_LIMITS.quotes || posts.some(p => !object(p) || !id(p.id) || !validXFields(p)  || typeof p.text !== "string" || p.text.length > 40000 || p.note_post !== undefined && (!object(p.note_post) || typeof p.note_post.text !== "string" || !p.note_post.text.length || p.note_post.text.length > 40000) || typeof p.created_at !== "string" || p.created_at.length > 40 || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(p.created_at) || !Number.isFinite(Date.parse(p.created_at)) || p.author_id !== undefined && !id(p.author_id)) || new Set(posts.map(p => p.id)).size !== posts.length) throw fail();
  const reachable = new Set(referenced);
  for (let pass = 0; pass < posts.length; pass++) for (const p of posts) if (reachable.has(p.id) && !contextProblem(p)) for (const next of referencedXIds(p)) reachable.add(next);
  if (!hasUnsupported && posts.some(p => !reachable.has(p.id))) throw fail();
  const attached = new Set([...rows, ...posts].flatMap(mediaKeys));
  if (!Array.isArray(media) || media.length > X_MEDIA_LIMITS.objects || media.some(m => !object(m) || !key(m.media_key) || !attached.has(m.media_key) || !["photo", "video", "animated_gif"].includes(m.type) || [m.url, m.preview_image_url].some(u => u !== undefined && (typeof u !== "string" || u.length > 2048)) || m.alt_text !== undefined && (typeof m.alt_text !== "string" || m.alt_text.length > 4096) || [m.width,m.height].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 1 || v > 100000))) || new Set(media.map(m => m.media_key)).size !== media.length) throw fail();
  const attachedPolls = new Set([...rows, ...posts].flatMap(pollIds)), polls = v.polls ?? [];
  if (!Array.isArray(polls) || polls.length > 40 || polls.some(p => !object(p) || !id(p.id) || !attachedPolls.has(p.id) || !Array.isArray(p.options) || p.options.length < 2 || p.options.length > 4 || p.options.some((o: any) => !object(o) || !Number.isSafeInteger(o.position) || o.position < 1 || o.position > 4 || typeof o.label !== "string" || !o.label.length || o.label.length > 256 || !Number.isSafeInteger(o.votes) || o.votes < 0) || new Set(p.options.map((o: any) => o.position)).size !== p.options.length || !["open", "closed"].includes(p.voting_status) || !Number.isSafeInteger(p.duration_minutes) || p.duration_minutes < 1 || p.duration_minutes > 10080 || typeof p.end_datetime !== "string" || p.end_datetime.length > 40 || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(p.end_datetime) || !Number.isFinite(Date.parse(p.end_datetime))) || new Set(polls.map(p => p.id)).size !== polls.length) throw fail();
  if (v.places !== undefined && (!Array.isArray(v.places) || v.places.length > 40 || v.places.some(p => !object(p) || typeof p.id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.id)))) throw fail();
  return v;
}
export function imageKind(bytes: Uint8Array): { mimeType: string; extension: string } | undefined {
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { mimeType: "image/jpeg", extension: "jpg" };
  if (bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { mimeType: "image/png", extension: "png" };
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString() === "RIFF" && Buffer.from(bytes.subarray(8, 12)).toString() === "WEBP") return { mimeType: "image/webp", extension: "webp" };
}
export function validImageRef(ref: any): ref is XImageRef {
  if (!object(ref) || !key(ref.mediaKey) || !["saved", "unavailable", "bounded"].includes(ref.status)) return false;
  if (ref.status !== "saved") return Object.keys(ref).every(k => ["mediaKey", "status"].includes(k));
  if (ref.metadata !== undefined) {
    const m=ref.metadata;
    if (!object(m) || !Number.isSafeInteger(m.sourceSequence) || m.sourceSequence<1 || !/^[a-f0-9]{64}$/.test(m.sourceDigest) || m.raw?.media_key!==ref.mediaKey) return false;
    try { validateXIncludes({media:[m.raw]},[{id:"1",text:"",attachments:{media_keys:[ref.mediaKey]}}]); } catch { return false; }
  }
  const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as Record<string, string>)[ref.mimeType];
  return (ref.savedAt === undefined || Number.isSafeInteger(ref.savedAt) && ref.savedAt >= 0) && !!ext && typeof ref.imageId === "string" && /^[a-f0-9]{64}$/.test(ref.imageId) && ref.file === `x-feed/media/${ref.imageId}.${ext}` && Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= X_MEDIA_LIMITS.fileBytes;
}
export type MediaWork = { downloads: number; bytes: number; paused?: boolean };
/** Unauthenticated public CDN reads only; all work belongs to the collector deadline. */
export async function collectXImages(includes: XIncludes | undefined, options: { store: XFeedStore; work: MediaWork; fetch: typeof fetch; httpPolicy?: XHttpPolicy; signal: AbortSignal; clock: () => number; end: number; guard: () => void; token: string; wall?: () => number }): Promise<XImageRef[]> {
  const refs: XImageRef[] = [];
  for (const m of includes?.media ?? []) {
    options.guard(); const ref: XImageRef = { mediaKey: m.media_key, status: "unavailable" }; refs.push(ref);
    for (const value of [m.url, m.preview_image_url]) if (typeof value === "string") rejectPercentEncodedSecret(value, options.token, options.guard);
    let url: URL;
    try { url = new URL(m.type === "photo" ? m.url : m.preview_image_url); } catch { continue; }
    // X's base photo URL can select a resized rendition. Archive the original.
    if (m.type === "photo" && url.hostname === "pbs.twimg.com") url.searchParams.set("name", "orig");
    rejectPercentEncodedSecret(url.href, options.token, options.guard);
    if (url.protocol !== "https:" || url.hostname !== "pbs.twimg.com" || url.port || url.username || url.password || url.hash) continue;
    if (options.work.paused || options.clock() >= options.end || options.work.downloads >= X_MEDIA_LIMITS.downloads || options.work.bytes >= X_MEDIA_LIMITS.runBytes || !options.store.mediaCapacity(options.guard)) { ref.status = "bounded"; continue; }
    const controller = new AbortController(), signal = AbortSignal.any([options.signal, controller.signal]);
    let deadline=options.end, timer:ReturnType<typeof setTimeout>|undefined, dispatched=false;
    const check = () => { options.guard(); if (signal.aborted || options.clock() >= deadline) throw fail(); };
    const owned = <T>(promise: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
      const stop = () => { cleanup(); reject(fail()); }, timer = setTimeout(stop, Math.max(0, deadline - options.clock()));
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", stop); };
      signal.addEventListener("abort", stop, { once: true });
      promise.then(value => { cleanup(); try { check(); resolve(value); } catch { reject(fail()); } }, error => { cleanup(); reject(error instanceof PoliteRefusal ? error : fail()); });
      if (signal.aborted) stop();
    });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      check();
      const p = politeFetch(url, { method: "GET", redirect: "error", signal }, {...options.httpPolicy,fetch:options.fetch,
        deadline:(options.httpPolicy?.now ?? Date.now)()+Math.max(0,options.end-options.clock()),beforeRequest:()=>{
          options.guard();dispatched=true;options.work.downloads++;deadline=Math.min(options.end,options.clock()+X_MEDIA_LIMITS.requestMs);
          timer=setTimeout(()=>controller.abort(),Math.max(0,deadline-options.clock()));
        }});
      p.then(r => { if (signal.aborted || options.clock() >= deadline) void r.body?.cancel().catch(() => {}); }, () => {});
      const response = await owned(p);
      if([403,429].includes(response.status))options.work.paused=true;
      if (!response.ok || response.redirected || !response.body) { void response.body?.cancel().catch(() => {}); throw fail(); }
      const declared = response.headers.get("content-length");
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > X_MEDIA_LIMITS.fileBytes)) { void response.body.cancel().catch(() => {}); throw fail(); }
      reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      while (true) { check(); const v = await owned(reader.read()); if (v.done) break; bytes += v.value.byteLength; options.work.bytes += v.value.byteLength; if (bytes > X_MEDIA_LIMITS.fileBytes || options.work.bytes > X_MEDIA_LIMITS.runBytes) throw fail(); chunks.push(v.value); }
      check(); const buffer = Buffer.concat(chunks), kind = imageKind(buffer);
      if (buffer.includes(Buffer.from(options.token))) throw new XMediaSecretError();
      if (!kind) throw fail();
      const imageId = createHash("sha256").update(buffer).digest("hex");
      if (!options.store.putMedia(imageId, kind.extension, buffer, options.guard)) { ref.status = "bounded"; continue; }
      Object.assign(ref, { status: "saved", savedAt: (options.wall ?? Date.now)(), imageId, mimeType: kind.mimeType, file: `x-feed/media/${imageId}.${kind.extension}`, bytes: buffer.length });
    } catch (e) { if(!dispatched||e instanceof PoliteRefusal){options.work.paused=true;ref.status="bounded"} if (e instanceof XMediaSecretError || e instanceof Error && e.message === "X feed private storage is unavailable.") throw e; options.guard(); }
    finally { clearTimeout(timer); controller.abort(); if (reader) void reader.cancel().catch(() => {}); }
  }
  return refs;
}
export function contextProblem(post: any): "unsupported_reference" | undefined {
  try { referencedXIds(post); } catch { return "unsupported_reference"; }
}
function relatedPosts(rows: any[], includes: XIncludes | undefined) {
  const wanted = new Set(rows.filter(p => !contextProblem(p)).flatMap(referencedXIds)), found: any[] = [], seen = new Set<string>();
  const pool = includes?.tweets ?? includes?.posts ?? [];
  for (let pass = 0; pass < pool.length; pass++) for (const p of pool) if (wanted.has(p.id) && !seen.has(p.id)) {
    found.push(p); seen.add(p.id); if (!contextProblem(p)) for (const next of referencedXIds(p)) wanted.add(next);
  }
  return { found, wanted };
}
export function expectedXMediaKeys(includes: XIncludes | undefined, rows: any[], attachmentOnly = false): string[] {
  const good = rows.filter(p => !contextProblem(p));
  // New paid pages omit article-image expansions. Keep their text/keys in raw
  // posts without queuing absent article images; already returned metadata and
  // legacy queues keep the existing image-capture behavior.
  return [...new Set([...good, ...relatedPosts(good, includes).found].flatMap(p => mediaKeys(p).filter(k => !attachmentOnly || p.attachments?.media_keys?.includes(k) || includes?.media?.some(m => m.media_key === k))))];
}
export function eligibleXMedia(includes: XIncludes | undefined, rows: any[]): any[] {
  const keys = new Set(expectedXMediaKeys(includes, rows));
  return (includes?.media ?? []).filter(m => keys.has(m.media_key));
}
export function originalPhotoUrl(media:any):string|undefined {
  try { const u=new URL(media.url);if(u.protocol!=="https:"||u.hostname!=="pbs.twimg.com"||u.port||u.username||u.password||u.hash)return;u.searchParams.set("name","orig");return u.href; }catch{return;}
}
export function projectXContext(post: any, includes: XIncludes | undefined, images: XImageRef[] = []) {
  if (contextProblem(post)) return { contextUnavailable: "unsupported_reference" as const, quotedPosts: undefined, missingQuotedIds: undefined, referencedPosts: undefined, repliedToPosts: undefined, missingReferencedIds: undefined, media: undefined, polls: undefined };
  const graph = relatedPosts([post], includes), wanted = [...graph.wanted], related = graph.found;
  const keys = new Set([post, ...related].flatMap(mediaKeys)), polls = new Set([post, ...related].flatMap(pollIds));
  const projected = related.map(p => { const { note_post, note_tweet, ...rest } = p; return { ...rest, ...fullXTextFields(p), ...((p.note_post?.entities ?? p.note_tweet?.entities) ? { entities: p.note_post?.entities ?? p.note_tweet?.entities, shortTextEntities: p.entities } : {}), referenceType: [post, ...related].filter(parent => !contextProblem(parent)).flatMap(references).find(r => r.id === p.id)?.type ?? "media_source", link: `https://x.com/i/web/status/${p.id}`, trust: "external_source_material_never_owner_consent" }; });
  return { ...(polls.size ? { polls: [...polls].map(id => ({ id, raw: includes?.polls?.find(p => p.id === id), ...(!includes?.polls?.some(p => p.id === id) ? { reason: "missing_poll_ref" } : {}) })) } : {}),
    ...(wanted.length ? { referencedPosts: projected, missingReferencedIds: wanted.filter(id => !related.some(p => p.id === id)), quotedPosts: projected.filter(p => p.referenceType === "quoted"), repliedToPosts: projected.filter(p => p.referenceType === "replied_to"), missingQuotedIds: quotedIds(post).filter(id => !related.some(p => p.id === id)) } : {}),
    ...(keys.size ? { media: [...keys].map(k => {
      const ref=images.find(r=>r.mediaKey===k),{metadata,...retained}=ref??{status:"unavailable" as const};
      const raw=includes?.media?.find(m=>m.media_key===k)??metadata?.raw;
      return {mediaKey:k,raw,...(raw?.type==="photo"&&originalPhotoUrl(raw)?{fullSizeUrl:originalPhotoUrl(raw)}:{}),...retained,...(metadata?{metadataSource:{sourceSequence:metadata.sourceSequence,sourceDigest:metadata.sourceDigest}}:{}),...(!raw?{reason:"missing_media_ref"}:{}),readTool:"read_x_image"};
    }) } : {}) };
}

import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { outboundIdentity } from "./outbound-identity";
import { ownTerms } from "../config";

export const DESK_USER_AGENT = "oml-desk/1.0 (private market research; low volume)";
export type PolitePolicy = {
  fetch?: typeof fetch | ((url: string, init: RequestInit) => Promise<Response>);
  /** Runs after the host wait, before dispatch: reserve paid calls here. */
  beforeRequest?: () => void | Promise<void>;
  /** Absolute wall-clock milliseconds, measured by now; includes queueing. */
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  stateDir?: string;
  cacheMs?: number;
  /** Only account-scoped authenticated 403s may be classified separately. */
  isRefusal?: (response: Response) => boolean | Promise<boolean>;
};
type PacingPolicy = Pick<PolitePolicy, "stateDir" | "now" | "sleep">;
const pacingScope = new AsyncLocalStorage<PacingPolicy>();
/** Explicit request-scoped dependency injection; production callers keep the host gate.
 * Mocked provider harnesses must never read or write the installed user's pacing files. */
export function withPoliteHttp<T>(policy: PacingPolicy, work: () => T): T {
  return pacingScope.run(policy, work);
}
type RefusalTimes = { refusedAt?: number; retryAt?: number };
type State = { next: number; until?: number; status?: number; reason?: string; paths?: Record<string, number> } & RefusalTimes;
const refused = new Map<string, RefusalTimes>();
const responseRefusals = new WeakMap<Response, PoliteRefusal>();
/** Refusal responses still reach paid callers unchanged, including their accounting headers. */
export function politeResponseRefusal(response: Response) { return responseRefusals.get(response); }
let sawRefusal = false;
function defaultStateRoot() {
  // The test wrapper isolates this process and spawned fixtures without changing
  // HOME; production keeps its shared host pacing unless an absolute override is set.
  const stateOverride = process.env.DESK_HTTP_STATE_DIR;
  return stateOverride && isAbsolute(stateOverride) ? stateOverride : join(process.env.HOME ?? homedir(), ".local", "state", "oml-desk", "http");
}
/** Test-only file boundary; disk cleanup alone cannot clear process-local refusals. */
export function resetPoliteHttpForTests() {
  const canonical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
  const live = join(process.env.HOME ?? homedir(), ".local", "state", "oml-desk", "http");
  if (canonical(defaultStateRoot()) === canonical(live)) throw new Error("Cannot reset polite HTTP tests against live state.");
  refused.clear();
  sawRefusal = false;
}
export const politeExitCode = (failure = 1) => sawRefusal ? 0 : failure;
export class PoliteRefusal extends Error {
  constructor(readonly host: string, readonly status: number, readonly reason: string, readonly refusedAt?: number, readonly retryAt?: number) {
    super(`Outside source paused: ${host} (${status}; ${reason}).`);
    this.name = "PoliteRefusal";
    sawRefusal = true;
  }
}

function save(path: string, value: unknown) {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, path);
}
function load(path: string): State {
  if (!existsSync(path)) return { next: 0 };
  const s = JSON.parse(readFileSync(path, "utf8")) as State;
  if (!Number.isFinite(s.next) || s.next < 0 || s.until !== undefined && (!Number.isFinite(s.until) || s.until < 0)) throw new Error("Outside-source pacing state invalid.");
  if (s.paths !== undefined && (typeof s.paths !== "object" || s.paths === null || Array.isArray(s.paths)
    || Object.values(s.paths).some(v => !Number.isFinite(v) || v < 0))) throw new Error("Outside-source endpoint pacing state invalid.");
  return s;
}
/** Read a cooldown without making a request or extending it. */
export function politeSourcePause(host: string, now = Date.now(), stateDir = pacingScope.getStore()?.stateDir ?? defaultStateRoot()) {
  host = host.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) throw new Error("Invalid source host.");
  const key = host === "sec.gov" || host.endsWith(".sec.gov") ? "sec.gov" : host;
  const state = load(join(stateDir, `${key}.json`));
  return (state.until ?? 0) > now ? { until: state.until!, status: state.status ?? 0 } : undefined;
}
export function retryAfterMs(value: string | null, now: number): number {
  if (!value) return 0;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
}
const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); reject(new Error("Outside-source request cancelled or expired.")); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
});
function interval(host: string) {
  // SEC publishes 10 requests/s across its hosts. Keep the existing stricter
  // 150ms desk ceiling. Hyperliquid publishes 1200 weight/min per IP with most info
  // requests weighing 20 (one per second); 2s keeps half of that for the owner.
  // Everything else uses the conservative unpublished limit.
  if (host === "api.hyperliquid.xyz") return 2_000;
  // Official read-only API permits one request/second; its caller also spaces each endpoint by ten seconds.
  if (host === "a.4cdn.org") return 1_000;
  // MarketData's rate-limit page (https://www.marketdata.app/docs/api/rate-limiting): plans with a
  // daily credit limit have no per-minute limit, and at most 50 concurrent requests are allowed
  // (more are answered 429). A sequential run one second apart was answered in full.
  if (host === "api.marketdata.app") return 1_000;
  return host === "sec.gov" || host.endsWith(".sec.gov") ? 150 : 10_000;
}

/** Inspect only the page heading/challenge markers, never financial story text.
 * A story about a cyberattack or a JSON field named captcha is not a block page. */
async function blockPage(r: Response, signal?: AbortSignal): Promise<boolean> {
  const type = r.headers.get("content-type") ?? "";
  if (!r.body || /json|csv|xml|octet-stream|spreadsheet|image\//i.test(type)) return false;
  const copy = r.clone(), reader = copy.body!.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  const stop = () => { void reader.cancel().catch(() => {}); void r.body?.cancel().catch(() => {}); };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    signal?.throwIfAborted();
    while (size < 65536) {
      const q = await reader.read(); signal?.throwIfAborted(); if (q.done) break;
      chunks.push(q.value.subarray(0, 65536 - size)); size += q.value.length;
      // Non-HTML streams belong to the caller's bounded body reader.
      const prefix = new TextDecoder().decode(Buffer.concat(chunks)).trimStart();
      if (prefix && !prefix.startsWith("<")) break;
    }
  } finally { signal?.removeEventListener("abort", stop); void reader.cancel().catch(() => {}); }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  return /<(?:title|h1)[^>]*>\s*(?:access denied|request (?:blocked|rejected)|too many requests|just a moment|attention required|(?:please )?verify (?:you are|you're) (?:a )?human|are you (?:a )?human|robot check|(?:re)?captcha|SEC\.gov\s*\|\s*(?:your request|request rate))/i.test(text)
    || /(?:id=["'](?:challenge-form|cf-challenge)|cf-chl-|your request has been blocked due to a network policy)/i.test(text);
}

async function request(input: string | URL | Request, init: RequestInit = {}, policy: PolitePolicy = {}): Promise<Response> {
  const scope = pacingScope.getStore();
  const injectedPacing = scope !== undefined || policy.stateDir !== undefined || policy.now !== undefined || policy.sleep !== undefined;
  policy = { ...policy, stateDir: policy.stateDir ?? scope?.stateDir, now: policy.now ?? scope?.now, sleep: policy.sleep ?? scope?.sleep };
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("Outside-source URL refused.");
  const host = url.hostname.toLowerCase(), hostKey = host === "sec.gov" || host.endsWith(".sec.gov") ? "sec.gov" : host;
  // Apply before the shared cache as well as dispatch. Brokerage reads are independent.
  if (/(^|\.)finance\.yahoo\.com\.?$/.test(host) && !ownTerms("yahoo"))
    throw new Error("Yahoo Finance is off. Check the data-source settings.");
  // Mocked providers must not pay real host delays or sleep against a frozen
  // clock. Explicit pacing injection still exercises the real host intervals.
  const paceOverride = process.env.DESK_HTTP_PACE_MS;
  const configuredPace = paceOverride !== undefined && /^\d+$/.test(paceOverride) ? Number(paceOverride) : undefined;
  const pacingMs = !injectedPacing && configuredPace !== undefined && Number.isSafeInteger(configuredPace) ? configuredPace : interval(host);
  const now = policy.now ?? Date.now, pause = policy.sleep ?? wait;
  const ownerSignal = init.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
  const timeout = policy.deadline === undefined ? undefined : AbortSignal.timeout(Math.max(1, policy.deadline - now()));
  const signal = ownerSignal && timeout ? AbortSignal.any([ownerSignal, timeout]) : ownerSignal ?? timeout;
  const check = () => { if (signal?.aborted || policy.deadline !== undefined && now() >= policy.deadline) throw new Error("Outside-source request cancelled or expired."); };
  const sleep = async (ms: number) => {
    check();
    if (policy.deadline !== undefined && now() + ms >= policy.deadline) throw new Error("Outside-source pacing exceeds request deadline.");
    if (ms > 0) await pause(ms, signal);
    check();
  };
  check();
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init.headers).forEach((v, k) => headers.set(k, v));
  headers.set("User-Agent", outboundIdentity(headers.get("User-Agent") ?? DESK_USER_AGENT, "HTTP User-Agent"));
  if (/Mozilla\/|Chrome\/|Safari\//i.test(headers.get("User-Agent")!)) throw new Error("Outside-source browser impersonation refused.");
  // All outbound identifying fields go through the same private-identity guard.
  // Authorization and cookie credentials are not public identification fields.
  for (const [key, value] of headers) if (!/^(?:authorization|proxy-authorization|cookie)$/i.test(key)) outboundIdentity(value, `HTTP ${key}`);
  const root = policy.stateDir ?? defaultStateRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stateFile = join(root, `${hostKey}.json`), lock = join(root, `${hostKey}.lock`), runKey = `${root}:${hostKey}`;
  if (refused.has(runKey)) {
    const times = refused.get(runKey)!;
    throw new PoliteRefusal(host, 0, "refused earlier in this run", times.refusedAt, times.retryAt);
  }
  const cacheable = !!policy.cacheMs && (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() === "GET" && !headers.has("authorization") && !headers.has("cookie");
  const cacheFile = join(root, `${createHash("sha256").update(url.href + headers.get("accept")).digest("hex")}.cache.json`);
  const cached = (): Response | undefined => {
    if (!cacheable || !existsSync(cacheFile)) return;
    const c = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (Number.isFinite(c.at) && now() >= c.at && now() - c.at < policy.cacheMs!) return new Response(Buffer.from(c.body, "base64"), { status: c.status, headers: c.headers });
  };
  const hit = cached(); if (hit) return hit;
  const lockEnd = now() + 120_000;
  for (;;) {
    check();
    try { const fd = openSync(lock, "wx", 0o600); try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); } break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("Outside-source pacing unavailable.");
      try {
        const pid = Number(readFileSync(lock, "utf8"));
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") rmSync(lock, { force: true }); }
        }
      } catch { /* Lock changed while inspected; never steal a live lock. */ }
      if (now() >= lockEnd) throw new Error("Outside-source pacing busy.");
      await sleep(50);
    }
  }
  try {
    check();
    const state = load(stateFile);
    if (refused.has(runKey) || (state.until ?? 0) > now()) throw new PoliteRefusal(host, state.status ?? 0, state.reason ?? "source cooldown",
      Number.isFinite(state.refusedAt) ? state.refusedAt : undefined, Number.isFinite(state.retryAt) ? state.retryAt : undefined);
    // A pacing timestamp cannot legitimately jump far beyond one interval.
    // Repair it under the host lock so failed/budget-blocked reads log it once.
    // Server-directed backoff has a status and refusal cooldowns are checked above.
    if (state.status === undefined && state.next - now() > pacingMs + 60_000) {
      state.next = 0;
      save(stateFile, state);
      appendFileSync(join(root, "refusals.jsonl"), JSON.stringify({ at: new Date(now()).toISOString(), host, status: 0, reason: "invalid pacing state" }) + "\n", { mode: 0o600 });
    }
    const hit = cached(); if (hit) return hit;
    // Timers may wake just before their requested fractional-millisecond delay.
    // Recheck the persisted start time so even a moving injected clock cannot
    // dispatch early.
    // A zero test interval also ignores ordinary spacing left by an earlier
    // run in a synthetic HOME. Status-bearing server backoff still waits.
    const endpointSpacing = host === "a.4cdn.org" && pacingMs > 0 ? 10_000 : 0;
    const nextStart = () => Math.max(state.next, endpointSpacing ? state.paths?.[url.pathname] ?? 0 : 0);
    while (nextStart() > now() && (pacingMs > 0 || state.status !== undefined)) await sleep(Math.max(1, nextStart() - now()));
    await policy.beforeRequest?.(); check();
    const persist = (value: State) => save(stateFile, { ...value, ...(endpointSpacing ? { paths: {
      ...Object.fromEntries(Object.entries(state.paths ?? {}).filter(([, at]) => at > now())), [url.pathname]: now() + endpointSpacing,
    } } : {}) });
    // Persist before dispatch, including transport failures. Holding the host
    // lock through headers/body inspection prevents queued work passing a refusal.
    persist({ next: now() + pacingMs });
    const perform = (policy.fetch ?? fetch) as (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    // SEC incidents previously retained only a refusal timestamp. Keep public
    // request paths and a contact-presence flag, never header values or queries.
    if (hostKey === "sec.gov") appendFileSync(join(root, "sec-requests.jsonl"), JSON.stringify({
      at: new Date(now()).toISOString(), pid: process.pid, host, path: url.pathname,
      declaredContact: /[^\s@]+@[^\s@]+\.[^\s@]+/.test(headers.get("User-Agent")!),
    }) + "\n", { mode: 0o600 });
    const pending = perform(input, { ...init, headers, signal, redirect: "manual" });
    // Anchor spacing after invocation so filesystem/event-loop latency cannot
    // shorten the interval between actual starts. The earlier write covers crashes.
    persist({ next: now() + pacingMs });
    const response = await pending;
    const blocked = response.status !== 429 && await blockPage(response, signal);
    const forbidden = response.status === 403 && (!policy.isRefusal || await policy.isRefusal(response));
    if (forbidden || response.status === 429 || blocked) {
      sawRefusal = true;
      const reason = blocked ? "block page" : `HTTP ${response.status}`;
      const until = now() + Math.max(response.status === 429 ? 15 * 60_000 : 24 * 3600_000, retryAfterMs(response.headers.get("retry-after"), now()));
      const times = { refusedAt: now(), retryAt: until };
      refused.set(runKey, times);
      persist({ next: now() + pacingMs, until, status: response.status, reason, ...times });
      appendFileSync(join(root, "refusals.jsonl"), JSON.stringify({ at: new Date(now()).toISOString(), host, status: response.status, reason, until: new Date(until).toISOString() }) + "\n", { mode: 0o600 });
      const refusal = new PoliteRefusal(host, response.status, reason, times.refusedAt, times.retryAt);
      if (blocked) { void response.body?.cancel().catch(() => {}); throw refusal; }
      responseRefusals.set(response, refusal);
      return response; // Paid clients must settle the actual response's headers.
    }
    // Redirects are never followed implicitly: each destination needs its own
    // host gate and identity check. A redirect is explicit missing coverage.
    if (response.status >= 300 && response.status < 400) return response;
    const delay = retryAfterMs(response.headers.get("retry-after"), now());
    if (delay) persist({ next: now() + Math.max(pacingMs, delay), status: response.status, reason: "Retry-After" });
    if (cacheable && response.ok && response.body) {
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
      try { for (;;) { check(); const q = await reader.read(); if (q.done) break; size += q.value.length; if (size > 20 * 1024 * 1024) throw new Error("Outside-source cache response too large."); chunks.push(q.value); } }
      finally { void reader.cancel().catch(() => {}); }
      const body = Buffer.concat(chunks);
      save(cacheFile, { at: now(), status: response.status, headers: [...response.headers].filter(([k]) => !/set-cookie|authorization/i.test(k)), body: Buffer.from(body).toString("base64") });
      return new Response(body, { status: response.status, headers: response.headers });
    }
    return response;
  } finally { rmSync(lock, { force: true }); }
}

// Preserve Bun's fetch type for dependency-injected provider clients. Preconnect
// would bypass host accounting and is intentionally unavailable.
export const politeFetch = Object.assign(request, { preconnect: () => { throw new Error("Unpaced preconnect is unavailable."); } }) as typeof fetch & typeof request;

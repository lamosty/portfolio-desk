import { politeFetch, PoliteRefusal } from "../src/data/polite-http";
import type { XHttpPolicy } from "../src/data/x-http";
import { guardXSpend } from "../src/data/x-budget";
import { secret } from "../src/config";
import { XFeedStore } from "../src/data/x-feed-store";
import { waitX, xArchiveAllowanceFromRecords } from "../src/data/x-feed";
import { rejectPercentEncodedSecret, xFailureBodyShape } from "../src/data/x-feed-media";
import type { ArchiveRead } from "./archive-x";

export const archiveQuery = (handle: string, self = false) => self ? `from:${handle} to:${handle} -is:retweet` : `from:${handle} -is:retweet -is:reply`;
export function countedDays(raw: any): number {
  const ranges = (raw.data ?? []).map((r: any) => [Date.parse(r.start), Date.parse(r.end)] as [number, number]).sort((a: number[], b: number[]) => a[0]! - b[0]!);
  let end = -Infinity, days = 0;
  for (const [a, b] of ranges) { if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || a < end) throw Error("Count bucket dates overlap or are invalid."); days += (b - a) / 86400000; end = b; }
  return days;
}

/** Exactly two count purchases, cached durably under the same allowance. An
 * interrupted request is never reissued automatically, even after a restart. */
export async function countArchive(read: ArchiveRead, options: { dataDir: string; httpPolicy?: XHttpPolicy; fetch?: typeof fetch; getToken?: () => string | undefined; signal?: AbortSignal; wallNow?: () => number }) {
  const store = new XFeedStore(options.dataDir), signal = options.signal ?? new AbortController().signal;
  let requestTimer:ReturnType<typeof setTimeout>|undefined,requestController:AbortController|undefined;
  try {
    if (!await store.lock(signal)) return { status: "busy" as const };
    const guard = () => signal.throwIfAborted(), records = store.load(guard), results: { query: string; count: number; complete: boolean; coveredDays: number }[] = [];
    const append = (event: unknown) => { records.push(store.append(event, guard)); };
    const now = options.wallNow ?? Date.now;
    let pricingChecked = false;
    for (const self of [false, true]) {
      const query = archiveQuery(read.handle.toLowerCase(), self);
      const events = records.map(r => r.event as any);
      const prior = events.filter(e => e.type === "archive-count-reserve" && e.archive.id === read.archiveId && e.query === query
        && !events.some(c => c.type === "archive-count-recovery" && c.reservationId === e.id));
      if (prior.length) {
        if (prior.length !== 1 || prior[0].start !== read.start || prior[0].end !== read.end) throw Error("Count scope changed.");
        const response = records.map(r => r.event as any).find(e => e.type === "archive-count-response" && e.reservationId === prior[0].id);
        const refusal = events.find(e => e.type === "archive-count-refused" && e.reservationId === prior[0].id);
        if (refusal) {
          if (!read.recoverCountRefusals) return { status: "count_refused" as const, httpStatus: refusal.status, query };
          append({ type: "archive-count-recovery", reservationId: prior[0].id, at: now() });
        } else {
          if (!response) throw Error("Unreconciled count request; no retry.");
          results.push({ query, count: response.count, complete: !response.rawResponse.meta.next_token, coveredDays: countedDays(response.rawResponse) }); continue;
        }
      }
      const used = xArchiveAllowanceFromRecords(records, { id: read.archiveId, budgetUsd: read.maxSpendUsd });
      if (used + .01 > read.maxSpendUsd + 1e-9) return { status: "budget" as const };
      const token = (options.getToken ?? (() => secret("X_BEARER_TOKEN")))();
      if (!token || token.length < 16 || /[\x00-\x20\x7f]/.test(token)) return { status: "no_token" as const };
      const admission=await guardXSpend({dataDir:options.dataDir,kind:"one-off",maximumSpendUsd:Math.max(.01,read.maxSpendUsd-used),approval:read.allowanceApproval,now:now(),signal});
      if(!admission.allowed)return{status:"budget" as const,spendGuard:admission};
      if (!pricingChecked) {
        const response = await politeFetch("https://console.x.com/api/credits/pricing", { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }, {...options.httpPolicy,fetch:options.fetch,deadline:(options.httpPolicy?.now ?? Date.now)()+15000});
        if (!response.ok) return { status: "partial" as const, stopReason: "pricing_unverified" };
        if (response.redirected) throw Error("Current count tariff unavailable.");
        const text = await response.text(); if (text.length > 16384 || text.includes(token)) throw Error("Current tariff invalid.");
        const p = JSON.parse(text);
        if (p.requestTypePricing?.CountsAll !== .01 || p.eventTypePricing?.Post !== .005 || p.defaultCost !== 0
          || ["Media", "Poll", "Place"].some(k => p.eventTypePricing?.[k] !== .005) || (p.eventTypePricing?.Article ?? p.defaultCost) !== 0) throw Error("Current tariff changed.");
        pricingChecked = true;
      }
      const url = new URL("https://api.x.com/2/tweets/counts/all");
      for (const [key, value] of Object.entries({ query, start_time: read.start, end_time: read.end, granularity: "day" })) url.searchParams.set(key, value);
      const id = crypto.randomUUID();
      while (true) {
        guard(); const at = now(), times = records.map(r => r.event as any).flatMap(e => e.type === "reserve" ? [e.reservation.at] : e.type === "archive-count-reserve" ? [e.at] : []).filter(t => t > at - 900000).sort((a, b) => a - b);
        const last = Math.max(0, ...times, ...records.map(r => r.event as any).flatMap(e => e.settled ? [e.settled.at] : e.type === "archive-count-response" ? [e.at] : []));
        const delay = Math.max(0, last + 1050 - at, times.length >= 250 ? times[times.length - 250]! + 900050 - at : 0);
        if (!delay) break; await waitX(Math.min(delay, 1000), signal);
      }
      requestController=new AbortController();const requestSignal=AbortSignal.any([signal,requestController.signal]);
      let spendStop:Awaited<ReturnType<typeof guardXSpend>>|undefined;
      const response = await politeFetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal:requestSignal }, {
        ...options.httpPolicy,fetch:options.fetch,deadline:(options.httpPolicy?.now ?? Date.now)()+120000,
        beforeRequest:async()=>{
          const spendGuard=await guardXSpend({dataDir:options.dataDir,kind:"one-off",requestId:id,reserveUsd:.01,maximumSpendUsd:Math.max(.01,read.maxSpendUsd-used),approval:read.allowanceApproval,now:now(),signal});
          if(!spendGuard.allowed){spendStop=spendGuard;throw Error("X budget stopped count dispatch.")}
          append({ type: "archive-count-reserve", id, archive: { id: read.archiveId, limitUnits: Math.round(read.maxSpendUsd * 10000) }, query, start: read.start, end: read.end, at: now() });
          requestTimer=setTimeout(()=>requestController?.abort(),15000);
        }
      }).catch(error=>{if(spendStop)return spendStop;throw error});
      if(!(response instanceof Response))return{status:"budget" as const,spendGuard:response};
      if (response.redirected || !response.body) throw Error("Count request failed.");
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
      try { while (true) { guard(); const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.length; if (bytes > 1024 * 1024) throw Error("Count response too large."); chunks.push(chunk.value); } }
      finally { void reader.cancel().catch(() => {}); }
      const text = Buffer.concat(chunks).toString("utf8"); rejectPercentEncodedSecret(text, token, guard);
      let raw: any;
      try { raw = JSON.parse(text); }
      catch (error) { if (response.ok) throw error; raw = {}; }
      rejectPercentEncodedSecret(JSON.stringify(raw), token, guard);
      if ([401,403,429].includes(response.status) && !raw?.data) {
        const scrub = (v: unknown) => typeof v === "string" ? v.replace(/(?:Bearer\s+\S+|https?:\/\/\S+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi, "[redacted]").slice(0,2000) : "";
        append({ type: "archive-count-refused", reservationId: id, status: response.status, errorBody: { phase: "provider", title: scrub(raw?.title), detail: scrub(raw?.detail), bodyShape: xFailureBodyShape(raw) }, at: now() });
        return { status: "count_refused" as const, httpStatus: response.status, query };
      }
      if (!response.ok) throw Error("Unknown count refusal; reservation retained.");
      // Only retain a numeric count response, never arbitrary provider strings
      // that might echo credentials, identifying headers or an error body.
      const total = raw.meta?.total_tweet_count ?? raw.meta?.total_post_count;
      const date = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(s) && Number.isFinite(Date.parse(s));
      if (text.includes(token) || Object.keys(raw).some(k => !["data", "meta"].includes(k)) || !Number.isSafeInteger(total) || total < 0
        || Object.keys(raw.meta).some(k => !["total_tweet_count", "total_post_count", "next_token"].includes(k))
        || raw.meta.next_token !== undefined && (typeof raw.meta.next_token !== "string" || !/^[A-Za-z0-9_-]{1,2048}$/.test(raw.meta.next_token))
        || !Array.isArray(raw.data) || raw.data.some((r: any) => Object.keys(r).some(k => !["start", "end", "tweet_count", "post_count"].includes(k))
          || !Number.isSafeInteger(r.tweet_count ?? r.post_count) || (r.tweet_count ?? r.post_count) < 0 || !date(r.start) || !date(r.end))) throw Error("Incomplete count response.");
      if (raw.data.reduce((sum: number, r: any) => sum + (r.tweet_count ?? r.post_count), 0) !== total) throw Error("Count total inconsistent.");
      const coveredDays = countedDays(raw);
      append({ type: "archive-count-response", reservationId: id, rawResponse: raw, count: total, at: now() });
      results.push({ query, count: total, complete: !raw.meta.next_token, coveredDays });
      clearTimeout(requestTimer);requestController.abort();requestController=undefined;
    }
    return results;
  } catch(error){if(error instanceof PoliteRefusal)return{status:"count_refused" as const,httpStatus:error.status};throw error}
  finally { clearTimeout(requestTimer);requestController?.abort();await store.close(); }
}

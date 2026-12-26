import { feedEntries } from "../black-swan/sources";
import { politeFetch, type PolitePolicy } from "./polite-http";
import type { EquityHalt } from "../stress-equity";

export const HALT_FEED = "https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts";
export function parseEquityHalts(xml: string): EquityHalt[] {
  return feedEntries(xml, HALT_FEED).flatMap(entry => {
    const f = entry.fields ?? {}, date = f["ndaq:haltdate"]?.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    const symbol = f["ndaq:issuesymbol"]?.trim(), time = f["ndaq:halttime"]?.trim(), code = f["ndaq:reasoncode"]?.trim();
    if (!date || !symbol || !time || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time) || !code) return [];
    const day = `${date[3]}-${date[1]}-${date[2]}`;
    const dateValue = new Date(`${day}T12:00:00Z`);
    if (!Number.isFinite(dateValue.getTime()) || dateValue.toISOString().slice(0, 10) !== day) return [];
    const resumed = f["ndaq:resumptiontradetime"]?.trim();
    return [{ id: `${symbol}:${day}:${time}:${code}`, symbol, day, time, code,
      resumption: resumed && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(resumed) ? resumed : null,
      market: f["ndaq:market"]?.trim() ?? "unknown" }];
  });
}

export async function fetchEquityHalts(signal: AbortSignal, policy: PolitePolicy = {}): Promise<EquityHalt[]> {
  const response = await politeFetch(HALT_FEED, { redirect: "error", signal, headers: { Accept: "application/rss+xml, text/xml" } }, { cacheMs: 60_000, ...policy });
  if (!response.ok || !response.body) throw new Error("Halt feed unavailable.");
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const r = await reader.read(); if (r.done) break; size += r.value.length; if (size > 8 * 1024 * 1024) throw new Error("Halt feed too large."); chunks.push(r.value); } }
  finally { await reader.cancel().catch(() => {}); }
  signal.throwIfAborted();
  const body = Buffer.concat(chunks), encoding = body[0] === 254 && body[1] === 255 ? "utf-16be" : body[0] === 255 && body[1] === 254 ? "utf-16le" : "utf-8";
  return parseEquityHalts(new TextDecoder(encoding, { fatal: true }).decode(body));
}

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { allSymbols, historyBars } from "./bars";
import { cachedDataOnly } from "./access";
import { settledUSSessionDate } from "./volume";
import { warmQualityEvidence } from "./sec-evidence";

const read = (file: string): any => {
  try { if (statSync(file).size <= 8 * 1024 * 1024) return JSON.parse(readFileSync(file, "utf8")); } catch { /* Explicit selection coverage below. */ }
};
type Candidate = { symbol: string; close?: number; closeDate?: string; currency?: string; form?: string; count?: number; countDate?: string; filed?: string };
/** This is only an overinclusive collection seed. It never substitutes for the
 * screen's verified primary cover, split checks or strict equity-value gate. */
export function qualityWarmSelection(members: Candidate[], through: string) {
  const candidates: string[] = [], missing: { symbol: string; reason: string }[] = [];
  let belowThreshold = 0, foreign = 0;
  for (const m of members) {
    if (m.form && !/^(10-Q|10-K)$/.test(m.form)) { foreign++; continue; }
    if (!m.form || !m.count || m.count <= 0 || !Number.isFinite(m.count) || !m.countDate || m.countDate > through || !m.filed || m.filed > through) {
      missing.push({ symbol: m.symbol, reason: "cached_us_share_count_unavailable" }); continue;
    }
    if (!m.close || !Number.isFinite(m.close) || m.close <= 0 || m.currency !== "USD" || m.closeDate !== through) {
      missing.push({ symbol: m.symbol, reason: "latest_usd_close_unavailable" }); continue;
    }
    if (m.close * m.count > 30e9) candidates.push(m.symbol); else belowThreshold++;
  }
  return { candidates: [...new Set(candidates)].sort(), missing, belowThreshold, foreign, requested: members.length };
}

export function largeUSQualityCandidates() {
  const through = settledUSSessionDate(), dir = join(config().dataDir, "cache");
  const compact = read(join(dir, "whole-field/accounts/index.json"));
  const raw = compact ? undefined : read(join(dir, "sec/company_tickers.json"));
  const companies: { cik: string; ticker: string }[] = compact?.companies ?? Object.values(raw?.text ? JSON.parse(raw.text) : {}).map((c: any) => ({ cik: String(c.cik_str).padStart(10, "0"), ticker: c.ticker }));
  const byTicker = new Map(companies.map(c => [c.ticker, c.cik]));
  const members = allSymbols().map(symbol => {
    const cik = byTicker.get(symbol), bar = historyBars(symbol).at(-1);
    const cached = cik && /^\d{10}$/.test(cik) ? read(join(dir, `whole-field/accounts/${cik}.json`)) : undefined;
    let count = cached?.primary?.count;
    if (!count && cik && /^\d{10}$/.test(cik)) {
      const envelope = read(join(dir, `sec/companyfacts-${cik}.json`));
      const data = envelope?.text ? JSON.parse(envelope.text) : undefined;
      if (Number(data?.cik) === Number(cik)) {
        const fs = data?.facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares ?? data?.facts?.["us-gaap"]?.CommonStockSharesOutstanding?.units?.shares ?? [];
        const end = fs.filter((f: any) => f.end <= through && f.filed <= through).map((f: any) => f.end).sort().at(-1);
        const current = fs.filter((f: any) => f.end === end && f.filed <= through);
        if (new Set(current.map((f: any) => f.val)).size === 1 && current.length) count = { count: current[0].val, date: end, filed: current[0].filed, form: current[0].form };
      }
    }
    return { symbol, close: bar?.close, closeDate: bar?.date, currency: bar?.provenance?.currency, count: count?.count, countDate: count?.date, filed: count?.filed, form: count?.form ?? cached?.primary?.form };
  });
  return { through, ...qualityWarmSelection(members, through) };
}

/** Nightly, serial, finite work. Existing per-issuer limits and host-wide SEC
 * pacing stay intact; a fresh budget prevents earlier issuers starving later ones.
 * It sends the same SEC identity as every other desk read, the configured and guarded
 * SEC_USER_AGENT, and asks the SEC nothing when that holds no usable contact; the
 * shared 150ms pacing keeps all desk SEC traffic under SEC's 10 requests a second. */
export async function warmLargeUSQuality(options: { limit?: number; cacheOnly?: boolean; signal?: AbortSignal } = {}) {
  if (cachedDataOnly()) throw new Error("Quality warm is unavailable in a cache-only screen read.");
  const limit = options.limit ?? 400;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Nightly issuer limit must be 1–500.");
  const selection = largeUSQualityCandidates(), controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), 30 * 60_000);
  const rows: { symbol: string; status: string; reason?: string }[] = [];
  let requests = 0, bytes = 0;
  try {
    for (const symbol of selection.candidates.slice(0, limit)) {
      if (signal.aborted) break;
      try {
        const result = await warmQualityEvidence([symbol], { limit: 1, signal, cacheOnly: options.cacheOnly });
        rows.push(...result.rows); requests += result.requests; bytes += result.bytes;
      } catch { rows.push({ symbol, status: "unavailable", reason: signal.aborted ? "cancelled_or_budget_exhausted" : "bounded_evidence_unavailable" }); }
    }
    return { through: selection.through, selection, rows, unprocessed: selection.candidates.filter(s => !rows.some(r => r.symbol === s)), requests, bytes, paidRequests: 0, brokerRequests: 0, cacheOnly: options.cacheOnly ?? false };
  } finally { clearTimeout(timer); }
}

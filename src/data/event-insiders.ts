import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { filingUrl, parseForm4, purchaseCluster, readInsiderHistory, type FilingRef, type InsiderHistoryFiling } from "./sec";

const validDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
/** Merge verified stored filings and cached recent XML before constructing rolling crossings.
 * Accession identity is issuer-scoped; publications, never transaction dates, start events. */
export function insiderStudyEvents(requested: string[] | undefined, themes: string[], days: number, to?: string) {
  const history = readInsiderHistory(requested);
  const symbols = [...new Set(requested ?? [...themes, ...history.filings.flatMap((f) => f.symbols)])].sort();
  const coverage = { historyMissing: history.missing, quarters: history.quarters, storedFilings: history.filings.length, purchaseRows: history.purchaseRows,
    recentFilingsAdded: 0, duplicateFilingsIgnored: 0, missingSubmissions: 0, missingArchives: 0, uncachedRecentForm4: 0,
    issuerMismatch: 0, issuerUnreported: 0, invalidCaches: 0, amendedPurchasesExcluded: 0, purchasesMissingIdentity: 0 };
  const read = (name: string): string | undefined => {
    const file = join(config().dataDir, "cache/sec", name);
    if (!existsSync(file)) return undefined;
    try { const c = JSON.parse(readFileSync(file, "utf8")); return typeof c.text === "string" ? c.text : undefined; }
    catch { coverage.invalidCaches++; return undefined; }
  };
  let companies: { cik_str: number; ticker: string; title?: string }[] = [];
  try { companies = Object.values(JSON.parse(read("company_tickers.json") ?? "{}")); } catch { coverage.invalidCaches++; }
  const members = new Map<string, Map<string, InsiderHistoryFiling>>();
  for (const f of history.filings) {
    if (to && f.ref.filed > to) continue;
    for (const symbol of f.symbols.filter((s) => symbols.includes(s))) {
      const key = `${symbol}:${Number(f.cik)}`, group = members.get(key) ?? new Map();
      group.set(f.ref.accession, f); members.set(key, group);
    }
  }
  const recentSinceBySymbol: Record<string, string | null> = {};
  for (const symbol of symbols) {
    const co = companies.find((c) => c.ticker.toUpperCase() === symbol), cik = co && String(Number(co.cik_str));
    // A latest stored purchase is not a coverage watermark: older quarters may still be
    // incomplete. Keep all cached filings so later evidence cannot erase earlier events.
    recentSinceBySymbol[symbol] = null;
    const text = co ? read(`submissions-${String(co.cik_str).padStart(10, "0")}.json`) : undefined;
    if (!text) { coverage.missingSubmissions++; continue; }
    try {
      const sub = JSON.parse(text), lists = [sub.filings.recent];
      for (const file of sub.filings.files ?? []) {
        const archived = read(file.name);
        if (!archived) { coverage.missingArchives++; continue; }
        try { lists.push(JSON.parse(archived)); } catch { coverage.invalidCaches++; }
      }
      const seen = new Set<string>(), key = `${symbol}:${cik}`, group = members.get(key) ?? new Map<string, InsiderHistoryFiling>();
      for (const list of lists) for (let i = 0; i < (list.form ?? []).length; i++) {
        if (!["4", "4/A"].includes(list.form[i])) continue;
        const ref: FilingRef = { form: list.form[i], filed: list.filingDate[i], accession: list.accessionNumber[i], doc: list.primaryDocument[i] };
        if (!validDate(ref.filed) || (to && ref.filed > to) || seen.has(ref.accession)) continue;
        seen.add(ref.accession);
        if (group.has(ref.accession)) { coverage.duplicateFilingsIgnored++; continue; }
        const xml = read(`f4-${ref.accession}.json`);
        if (!xml) { coverage.uncachedRecentForm4++; continue; }
        if (!xml.includes("<ownershipDocument")) { coverage.invalidCaches++; continue; }
        const issuer = xml.match(/<issuerCik>\s*(\d+)\s*<\/issuerCik>/)?.[1];
        if (!issuer) { coverage.issuerUnreported++; continue; }
        if (Number(issuer) !== Number(cik)) { coverage.issuerMismatch++; continue; }
        const original = xml.match(/<dateOfOriginalSubmission>\s*(?:<value>)?\s*([^<]*)/)?.[1]?.trim();
        if (original && validDate(original)) ref.originalFiled = original;
        group.set(ref.accession, { ref, data: parseForm4(xml), cik: cik!, symbols: [symbol], company: co!.title ?? symbol,
          source: filingUrl(cik!, ref), planFlagReported: /<aff10b5One>/.test(xml) });
        coverage.recentFilingsAdded++;
      }
      members.set(key, group);
    } catch { coverage.invalidCaches++; }
  }
  const events: { symbol: string; date: string; after: true; evidence: Record<string, unknown> }[] = [];
  for (const [key, byAccession] of members) {
    const symbol = key.slice(0, key.lastIndexOf(":")), parsed = [...byAccession.values()].sort((a, b) => a.ref.filed.localeCompare(b.ref.filed));
    for (const date of [...new Set(parsed.map((f) => f.ref.filed))]) {
      const since = new Date(Date.parse(date) - days * 864e5).toISOString().slice(0, 10), available = parsed.filter((f) => f.ref.filed <= date);
      const now = purchaseCluster(available, since, date), prior = purchaseCluster(available.filter((f) => f.ref.filed < date), since, date);
      if (now.independentPurchaseGroups >= 2 && prior.independentPurchaseGroups < 2) {
        const purchases = now.purchases.map((p) => {
          const f = byAccession.get(p.accession)!;
          return { ...p, source: f.source, planFlagReported: f.planFlagReported, dataset: f.dataset, footnotes: f.footnotes, remarks: f.remarks };
        });
        events.push({ symbol, date, after: true, evidence: { cik: available.at(-1)!.cik, company: available.at(-1)!.company,
          independentPurchaseGroups: now.independentPurchaseGroups, distinctReportingOwners: now.distinctReportingOwners,
          purchaseFrom: since, purchaseThrough: date, filingDates: [...new Set(purchases.map((p) => p.filed))].sort(), purchases } });
      }
    }
    const all = purchaseCluster(parsed, "0000-01-01", to ?? "9999-12-31");
    coverage.amendedPurchasesExcluded += all.excludedAmendedPurchases; coverage.purchasesMissingIdentity += all.purchasesMissingIdentity;
  }
  return { symbols, events, coverage, recentSinceBySymbol };
}

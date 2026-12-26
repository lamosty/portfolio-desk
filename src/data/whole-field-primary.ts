import { secFetch } from "./sec";
import { parseInstance, type EvidenceDocument } from "./sec-evidence-worker";

export type PrimaryShareCount = { date: string; count: number; classes: Record<string, number>; source: string; filed: string; form: string; basis: string };
export type PrimaryShareEvidence = { revision?: 2; count: PrimaryShareCount | null; changePct: number | null; changeBasis: string | null; source: string; filed: string; form: string; ordinaryPerListedUnit: number | null; conversionSource: string | null; conversionPeriodEnd?:string; conversionPublishedOn?:string; reason?: string };
type Ref = { accession: string; doc: string; filed: string; form: string };
type Submission = { filings?: { recent?: Record<string, string[]> } };
const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const date = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s));
const days = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / 864e5;
function civilDate(value:string):string|null {
  const m=/^([A-Za-z]+)\s+(\d{1,2})\s*,\s*(\d{4})$/.exec(value);if(!m)return null;
  const month=["january","february","march","april","may","june","july","august","september","october","november","december"].indexOf(m[1]!.toLowerCase());if(month<0)return null;
  const d=new Date(Date.UTC(Number(m[3]),month,Number(m[2])));return d.getUTCMonth()===month&&d.getUTCDate()===Number(m[2])?d.toISOString().slice(0,10):null;
}
const plain = (s: string) => s.replace(/<\/?(?:tr|td|th|p|div|br|li|h[1-6])\b[^>]*>/gi," ").replace(/<[^>]*>/g, "").replace(/&nbsp;|&#160;|&#xA0;/gi, " ").replace(/&#8203;|&#x200b;/gi,"").replace(/&amp;/g, "&").replace(/[\u200b\u200c\u200d]/g, "").replace(/\s+/g, " ").trim();

/** Sum unique outstanding common classes at one date. Entity-wide totals win
 * over their class components; issued shares, treasury and preferred are absent. */
export function primaryShareCounts(document: EvidenceDocument, source: string, filed: string, form: string): PrimaryShareCount[] {
  const eligible = document.facts.filter(f => /^(dei:EntityCommonStockSharesOutstanding|us-gaap:CommonStockSharesOutstanding)$/.test(f.concept) && !f.nil && valid(f.value)
    && document.units[f.unit ?? ""]?.numerator.length === 1 && document.units[f.unit ?? ""]?.numerator[0]?.name === "shares" && document.units[f.unit??""]?.numerator[0]?.namespace==="http://www.xbrl.org/2003/instance" && !document.units[f.unit ?? ""]?.denominator.length);
  const knownClasses=new Set(eligible.flatMap(f=>Object.entries(document.contexts[f.context]!.dimensions).filter(([axis,member])=>/(?:StatementClassOfStock|ClassesOfShareCapital)Axis$/.test(axis)&&!/preferred|depositary|depository/i.test(member)).map(([,member])=>member)));
  const results: PrimaryShareCount[] = [];
  for (const end of [...new Set(eligible.map(f => document.contexts[f.context]?.end))].filter((s): s is string => !!s && date(s) && s <= filed).sort().reverse()) {
    for (const concept of ["dei:EntityCommonStockSharesOutstanding", "us-gaap:CommonStockSharesOutstanding"]) {
      const fs = eligible.filter(f => f.concept === concept && document.contexts[f.context]?.end === end && !document.contexts[f.context]?.start);
      const total = fs.filter(f => {const dims=Object.entries(document.contexts[f.context]!.dimensions);return !dims.length||dims.every(([axis,member])=>/StatementEquityComponentsAxis$/.test(axis)&&/CommonStock(?:IncludingAdditionalPaidInCapital)?Member$/.test(member));});
      const values = [...new Set(total.map(f => f.value as number))];
      if (values.length === 1 && values[0]! > 0) { results.push({ date: end, count: values[0]!, classes: {}, source, filed, form, basis: "entity-wide outstanding common shares in one primary filing" }); break; }
      // Never resolve conflicting rounded totals by taking the larger number.
      if (values.length > 1) continue;
      const classes: Record<string, number> = {}; let conflict = false;
      for (const f of fs) {
        const dims = Object.entries(document.contexts[f.context]!.dimensions);
        const cls = dims.find(([axis]) => /(?:StatementClassOfStock|ClassesOfShareCapital)Axis$/.test(axis));
        if (!cls || /preferred|depositary|depository/i.test(cls[1]) || dims.some(([axis, member]) => !/(?:StatementClassOfStock|ClassesOfShareCapital|StatementEquityComponents)Axis$/.test(axis) || /preferred|treasury|issuedshares/i.test(member))) continue;
        const old = classes[cls[1]]; if (old !== undefined && old !== f.value) conflict = true; classes[cls[1]] = f.value as number;
      }
      if (!conflict && Object.keys(classes).length && [...knownClasses].every(c=>Object.hasOwn(classes,c)) && Object.values(classes).reduce((a, b) => a + b, 0) > 0) { results.push({ date: end, count: Object.values(classes).reduce((a, b) => a + b, 0), classes, source, filed, form, basis: "sum of all reported outstanding common classes in one primary filing" }); break; }
    }
  }
  return results;
}

/** Same-filing comparative weighted averages are on that statement's common
 * presentation basis, including retrospectively restated split comparatives. */
export function primaryShareChange(document: EvidenceDocument, counts: PrimaryShareCount[]) {
  const fs = document.facts.filter(f => f.concept === "us-gaap:WeightedAverageNumberOfSharesOutstandingBasic" && valid(f.value) && f.value > 0 && !f.nil
    && !Object.keys(document.contexts[f.context]!.dimensions).length && document.contexts[f.context]!.start && days(document.contexts[f.context]!.end, document.contexts[f.context]!.start!) >= 69 && days(document.contexts[f.context]!.end, document.contexts[f.context]!.start!) <= 119);
  const latest = fs.map(f => document.contexts[f.context]!.end).sort().at(-1), now = fs.filter(f => document.contexts[f.context]!.end === latest);
  if (now.length && new Set(now.map(f => f.value)).size === 1) {
    const c = document.contexts[now[0]!.context]!, before = fs.filter(f => days(c.end, document.contexts[f.context]!.end) >= 350 && days(c.end, document.contexts[f.context]!.end) <= 380
      && Math.abs(days(c.end, c.start!) - days(document.contexts[f.context]!.end, document.contexts[f.context]!.start!)) <= 15);
    if (before.length && new Set(before.map(f => f.value)).size === 1) return { value: 100 * ((now[0]!.value as number) / (before[0]!.value as number) - 1), basis: "year-over-year quarterly weighted-average common shares, both in the same primary filing's restated presentation" };
  }
  const current = counts[0], prior = current && counts.find(c => days(current.date, c.date) >= 350 && days(current.date, c.date) <= 380);
  return current && prior ? { value: 100 * (current.count / prior.count - 1), basis: "year-over-year outstanding common class totals in the same primary filing's presentation" } : { value: null, basis: null };
}

const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twenty: 20 };
export function listedUnitRatio(text: string): number | null {
  const body = plain(text);
  const patterns = [/(?:each|one|1)\s+(?:American\s+Depositary\s+(?:Share|Receipt)|ADS|ADR)s?[^.;]{0,100}?(?:represents?|representing|equals?)\s+(\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|twenty)\s+(?:of\s+(?:our|the)\s+)?(?:ordinary|common)\s+shares?/gi,
    /American\s+Depositary\s+(?:Shares|Receipts)[^.;]{0,70}?each\s+representing\s+(\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|twenty)\s+(?:ordinary|common)\s+shares?/gi];
  const ratios = new Set(patterns.flatMap(p => [...body.matchAll(p)].map(m => words[m[1]!.toLowerCase()] ?? Number(m[1]))).filter(n => Number.isFinite(n) && n > 0));
  return ratios.size === 1 ? [...ratios][0]! : null;
}

/** Narrow non-XBRL fallback: the filing must explicitly say shares OUTSTANDING,
 * identify each class and both balance-sheet dates. Issued/treasury never match. */
export function htmlOutstandingClasses(html: string, source: string, filed: string, form: string): PrimaryShareCount | null {
  const text = plain(html), match = /shares\s+outstanding\s*\(([^)]{1,1500})\)/i.exec(text);
  if (!match || !/class\s+A/i.test(match[1]!) || !/class\s+B/i.test(match[1]!)) return null;
  const before = text.slice(0, match.index), title = /balance\s+sheets?[^.]{0,220}?as\s+of\s+([A-Z][a-z]+\s+\d{1,2}\s*,\s*\d{4})\s+and\s+([A-Z][a-z]+\s+\d{1,2}\s*,\s*\d{4})/i.exec(before);
  if (!title) return null;
  const current = civilDate(title[2]!); if (!current||current > filed) return null;
  const classes: Record<string, number> = {};
  for (const m of match[1]!.matchAll(/Class\s+([A-Z])\s*:\s*(nil|\d[\d,]*)(?:\s+and\s+(\d[\d,]*)\s*,?\s*respectively)?/gi)) classes[m[1]!.toUpperCase()] = m[3] ? Number(m[3].replaceAll(",", "")) : /^nil$/i.test(m[2]!) ? 0 : Number(m[2]!.replaceAll(",", ""));
  if (Object.keys(classes).length !== (match[1]!.match(/Class\s+[A-Z]\s*:/gi) ?? []).length || !Object.keys(classes).length || Object.values(classes).some(n => !valid(n))) return null;
  return { date: current, count: Object.values(classes).reduce((a, b) => a + b, 0), classes, source, filed, form, basis: "explicit outstanding class counts in dated issuer balance-sheet HTML; issued and treasury counts excluded" };
}

async function text(url: string, signal: AbortSignal) {
  const response = await secFetch(url, { signal, deadline: Date.now() + 25000, claim() {}, publicIdentityOnly: true });
  if (!response.ok) { void response.body?.cancel(); throw new Error(`sec_http_${response.status}`); }
  const value = await response.text(); if (Buffer.byteLength(value) > 16 * 1024 * 1024) throw new Error("sec_primary_size_limit"); return value;
}
export async function collectPrimaryShares(cik: string, submissions: Submission, signal: AbortSignal): Promise<PrimaryShareEvidence | null> {
  const r = submissions.filings?.recent; if (!r) return null;
  const refs: Ref[] = (r.form ?? []).flatMap((form, i) => /^(10-K|10-Q|20-F|40-F)$/.test(form) ? [{ form, accession: r.accessionNumber![i]!, doc: r.primaryDocument![i]!, filed: r.filingDate![i]! }] : []).sort((a, b) => b.filed.localeCompare(a.filed));
  const ref = refs[0]; if (!ref) return null;
  const base = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${ref.accession.replaceAll("-", "")}/`;
  const index = JSON.parse(await text(base + "index.json", signal));
  const instances = (index.directory?.item ?? []).filter((i: { name: string }) => /(?:_htm|_html)\.xml$/.test(i.name));
  const name = instances.find((i: { name: string }) => i.name === ref.doc.replace(/\.(html?)$/, "_$1.xml"))?.name ?? (instances.length === 1 ? instances[0].name : undefined);
  let result: PrimaryShareEvidence = { revision:2,count: null, changePct: null, changeBasis: null, source: base + ref.doc, filed: ref.filed, form: ref.form, ordinaryPerListedUnit: /^(10-K|10-Q)$/.test(ref.form) ? 1 : null, conversionSource: null };
  let ordinaryCover=false;
  if (name) {
    const source = base + name, doc = parseInstance(await text(source, signal), { acceptFact: (concept, unit) => !!unit && /(?:EntityCommonStockSharesOutstanding|CommonStockSharesOutstanding|WeightedAverageNumberOfSharesOutstandingBasic)$/.test(concept)||concept==="dei:Security12bTitle" });
    ordinaryCover=doc.facts.some(f=>f.concept==="dei:Security12bTitle"&&typeof f.value==="string"&&/\bClass\s+[A-Z]\s+ordinary\s+shares\b/i.test(f.value)&&!/depositary|depository/i.test(f.value));
    if (Object.values(doc.contexts).some(c => Number(c.cik) !== Number(cik))) throw new Error("sec_primary_cik_mismatch");
    const counts = primaryShareCounts(doc, source, ref.filed, ref.form), change = primaryShareChange(doc, counts);
    result = { ...result, count: counts[0] ?? null, changePct: change.value, changeBasis: change.basis, source };
  }
  if (/^(20-F|40-F)$/.test(ref.form)) {
    const body = await text(base + ref.doc, signal), ratio = listedUnitRatio(body);
    result.ordinaryPerListedUnit = ratio; result.conversionSource = ratio ? base + ref.doc : null;
    // A foreign issuer may trade its ordinary class directly. Its cover title
    // and ticker must affirm that, rather than assuming every foreign quote is ADR.
    if (!ratio && ordinaryCover && !/American\s+Depositary|\bADSs?\b|\bADRs?\b/i.test(plain(body).slice(0, 35000))) { result.ordinaryPerListedUnit = 1;result.conversionSource=base+ref.doc; }
    const six = (r.form ?? []).flatMap((form, i) => form === "6-K" && r.filingDate![i]! > ref.filed ? [{ form, accession: r.accessionNumber![i]!, doc: r.primaryDocument![i]!, filed: r.filingDate![i]! }] : []);
    for (const sixRef of six) {
      const b = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${sixRef.accession.replaceAll("-", "")}/`;
      try {
        const ix = JSON.parse(await text(b + "index.json", signal));
        const exhibits = (ix.directory?.item ?? []).filter((i: { name: string }) => /(?:ex99[d._-]?[12]|exhibit99[._-]?[12])\.(?:htm|html)$/i.test(i.name));
        for (const item of exhibits.slice(0, 2)) {
          const source = b + item.name, count = htmlOutstandingClasses(await text(source, signal), source, sixRef.filed, sixRef.form);
          if (count && (!result.count || count.date > result.count.date)) { result.count = count; result.source = source; result.filed = sixRef.filed; result.form = sixRef.form; result.changePct=null;result.changeBasis=null; }
        }
      } catch { /* Annual evidence remains explicitly dated when a 6-K has no usable statement. */ }
      if (result.form === "6-K") break;
    }
  }
  return result;
}

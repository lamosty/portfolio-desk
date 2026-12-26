import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SaxesParser } from "saxes";
import { z } from "zod";
import { secFetch } from "./sec";
import { PoliteRefusal, politeSourcePause } from "./polite-http";
import { BtcSeriesError, isoDay } from "./btc-series";
import type { Companyfacts, XbrlFact } from "./fundamentals";

type Fund = { symbol: string; cik: string; launch: string; sharesTags: string[]; bitcoinTag: string; bitcoinUnit: string; redemptionTag?: string };
export const BTC_FILING_FUNDS: readonly Fund[] = [
  { symbol: "IBIT", cik: "0001980994", launch: "2024-01-11", sharesTags: ["TemporaryEquitySharesOutstanding"], bitcoinTag: "CryptoAssetNumberOfUnits", bitcoinUnit: "pure" },
  { symbol: "FBTC", cik: "0001852317", launch: "2024-01-11", sharesTags: ["CommonStockSharesOutstanding", "SharesOutstanding"], bitcoinTag: "InvestmentOwnedBalanceShares", bitcoinUnit: "shares", redemptionTag: "StockRepurchasedAndRetiredDuringPeriodShares" },
];
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && isoDay(Date.parse(s)) === s;
const date = z.string().refine(validDate), accession = z.string().regex(/^\d{10}-\d{2}-\d{6}$/);
const count = z.number().finite().nonnegative();
const filingSchema = z.object({ form: z.enum(["10-Q", "10-K", "10-Q/A", "10-K/A"]), accession, filed: date, periodEnd: date, doc: z.string().regex(/^[A-Za-z0-9._-]+$/) });
type Filing = z.infer<typeof filingSchema>;
const archiveSchema = z.object({ name: z.string().regex(/^CIK\d{10}-submissions-\d+\.json$/), filingFrom: date, filingTo: date, filingCount: z.number().int().nonnegative() });
const recordSchema = z.object({
  symbol: z.string(), cik: z.string().regex(/^\d{10}$/), form: filingSchema.shape.form, accession, filed: date,
  periodStart: date, periodEnd: date, sharesOutstanding: count.optional(), bitcoinHeld: count.optional(),
  sharesCreated: count.optional(), sharesRedeemed: count.optional(), coverShares: z.object({ shares: count, date }).optional(),
  derived: z.boolean(), missing: z.record(z.string(), z.string()), bitcoinSource: z.enum(["companyfacts", "instance"]).optional(), instanceUrl: z.string().url().optional(),
});
export type BtcFundFiling = z.infer<typeof recordSchema>;
const storeSchema = z.object({ version: z.literal(1), fetchedAt: z.string().datetime(), records: z.array(recordSchema),
  funds: z.record(z.string(), z.object({ filings: z.array(filingSchema), archives: z.array(archiveSchema) })) });
type Store = z.infer<typeof storeSchema>;
const fileAt = (root: string) => join(root, "btc-fund-filings.json");
const utcTime = (at: number) => new Date(at).toISOString().slice(0, 19).replace("T", " ") + " UTC";
type CollectionOutcome = { stored: number; added: number; changed: number; lastDate?: string; missing: number } | { skipped: string };

/** Only messages produced here are safe to print; arbitrary transport/parser
 * exceptions can contain request details and are never forwarded to the job. */
function failureReason(error: unknown): string {
  if (error instanceof BtcSeriesError) return error.message.replace(/^SEC bitcoin fund filings: /, "");
  if (error instanceof z.ZodError) return "SEC data failed validation.";
  return "SEC filing data could not be processed.";
}

export function readBtcFundFilings(root: string): Store | null {
  if (!existsSync(fileAt(root))) return null;
  try {
    const stored = storeSchema.parse(JSON.parse(readFileSync(fileAt(root), "utf8")));
    const keys = stored.records.map(r => `${r.symbol}:${r.periodEnd}`);
    if (new Set(keys).size !== keys.length) throw new Error("Duplicate quarter");
    return stored;
  } catch { throw new BtcSeriesError("Stored SEC bitcoin fund filings cannot be read."); }
}

function save(root: string, value: Store) {
  storeSchema.parse(value);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = fileAt(root), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temp, file); chmodSync(file, 0o600);
}

async function secRead(url: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(30_000);
  try {
    const response = await secFetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, publicIdentityOnly: true });
    if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new BtcSeriesError(`SEC request returned HTTP ${response.status}.`); }
    return await response.text();
  } catch (error) {
    if (error instanceof BtcSeriesError) throw error;
    if (error instanceof PoliteRefusal) {
      const until = error.retryAt;
      throw new BtcSeriesError(`SEC refused automated reading (HTTP ${error.status}); SEC asked us to pause${until === undefined ? "." : ` until ${utcTime(until)}.`}`);
    }
    throw new BtcSeriesError(timeout.aborted || signal?.aborted ? "SEC request timed out or was cancelled." : "SEC request failed in transport.");
  }
}
async function secJson(url: string, signal?: AbortSignal): Promise<any> {
  const text = await secRead(url, signal);
  try { return JSON.parse(text); } catch { throw new BtcSeriesError("SEC bitcoin fund filings: invalid JSON reply."); }
}

function filingList(raw: any, fund: Fund, today: string): Filing[] {
  if (!raw || !["form", "accessionNumber", "filingDate", "reportDate", "primaryDocument"].every(k => Array.isArray(raw[k]) && raw[k].length === raw.form.length))
    throw new BtcSeriesError("SEC bitcoin fund filings: invalid submissions list.");
  return raw.form.flatMap((form: string, i: number) => {
    if (!/^(10-Q|10-K)(\/A)?$/.test(form)) return [];
    const f = filingSchema.parse({ form, accession: raw.accessionNumber[i], filed: raw.filingDate[i], periodEnd: raw.reportDate[i], doc: raw.primaryDocument[i] });
    return f.periodEnd >= fund.launch && f.periodEnd <= today && f.filed <= today ? [f] : [];
  });
}

function factsFor(data: Companyfacts, namespace: string, tag: string, unit: string, filed: string): XbrlFact[] {
  const rows = data.facts?.[namespace]?.[tag]?.units?.[unit] ?? [];
  if (!Array.isArray(rows)) throw new BtcSeriesError("SEC bitcoin fund filings: invalid fact list.");
  return rows.filter(f => validDate(f.end) && validDate(f.filed) && f.filed <= filed && f.end <= filed
    && (!f.start || validDate(f.start) && f.start <= f.end) && accession.safeParse(f.accn).success
    && /^(10-Q|10-K)(\/A)?$/.test(f.form) && typeof f.val === "number" && Number.isFinite(f.val));
}
const uniqueValue = (rows: XbrlFact[]): number | undefined => {
  const values = [...new Set(rows.map(f => f.val))];
  return values.length === 1 ? values[0] : undefined;
};
const own = (rows: XbrlFact[], f: Filing) => rows.filter(r => r.accn === f.accession && r.filed === f.filed && r.form === f.form);

/** These trusts use calendar fiscal years. Q4 is the annual duration less the first nine months.
 * Never substitute a preceding year's total or a later filing's comparative for the target filing. */
function quarterValue(data: Companyfacts, tag: string, f: Filing, start: string, filings: Filing[]): { value?: number; derived: boolean } {
  const all = factsFor(data, "us-gaap", tag, "shares", f.filed);
  const current = own(all, f).filter(r => r.end === f.periodEnd);
  const direct = current.filter(r => r.start === start);
  if (direct.length) return { value: uniqueValue(direct), derived: false };
  const yearStart = `${f.periodEnd.slice(0, 4)}-01-01`;
  const cumulative = uniqueValue(current.filter(r => r.start === yearStart));
  if (cumulative === undefined || start === yearStart) return { derived: false };
  const previousEnd = isoDay(Date.parse(start) - 86_400_000);
  const previousFiling = filings.filter(p => p.periodEnd === previousEnd && p.filed <= f.filed)
    .sort((a, b) => b.filed.localeCompare(a.filed) || b.accession.localeCompare(a.accession))[0];
  if (!previousFiling) return { derived: true };
  const previous = uniqueValue(own(all, previousFiling).filter(r => r.start === yearStart && r.end === previousEnd));
  return { ...(previous === undefined ? {} : { value: cumulative - previous }), derived: true };
}

export function filingRecord(fund: Fund, f: Filing, data: Companyfacts, filings: Filing[]): BtcFundFiling {
  const month = Number(f.periodEnd.slice(5, 7)), year = f.periodEnd.slice(0, 4);
  if (!["03-31", "06-30", "09-30", "12-31"].includes(f.periodEnd.slice(5))) throw new BtcSeriesError("SEC bitcoin fund filings: unsupported fiscal period.");
  const periodStart = `${year}-${String(Math.floor((month - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
  const instant = (namespace: string, tag: string, unit: string) => uniqueValue(own(factsFor(data, namespace, tag, unit, f.filed), f).filter(r => !r.start && r.end === f.periodEnd));
  const shares = fund.sharesTags.map(t => instant("us-gaap", t, "shares")).filter((v): v is number => v !== undefined);
  const sharesOutstanding = shares.length && new Set(shares).size === 1 && shares[0]! >= 0 ? shares[0] : undefined;
  const bitcoin = instant("us-gaap", fund.bitcoinTag, fund.bitcoinUnit);
  const bitcoinHeld = bitcoin !== undefined && bitcoin >= 0 ? bitcoin : undefined;
  const created = quarterValue(data, "StockIssuedDuringPeriodSharesNewIssues", f, periodStart, filings);
  const net = quarterValue(data, "StockIssuedDuringPeriodSharesPeriodIncreaseDecrease", f, periodStart, filings);
  const redeemed = fund.redemptionTag ? quarterValue(data, fund.redemptionTag, f, periodStart, filings) : { derived: false, value: undefined };
  let sharesCreated = created.value !== undefined && created.value >= 0 ? created.value : undefined;
  let sharesRedeemed = redeemed.value, derived = created.derived || redeemed.derived;
  if (sharesRedeemed === undefined && sharesCreated !== undefined && net.value !== undefined) { sharesRedeemed = sharesCreated - net.value; derived = true; }
  if (sharesRedeemed !== undefined && sharesRedeemed < 0) sharesRedeemed = undefined;
  // An issuer can mistakenly tag dollar proceeds as a share count. Do not infer a
  // bitcoin flow when the independently reported net share count contradicts it.
  const conflictingFlows = sharesCreated !== undefined && sharesRedeemed !== undefined && net.value !== undefined
    && sharesCreated - sharesRedeemed !== net.value;
  if (conflictingFlows) { sharesCreated = undefined; sharesRedeemed = undefined; }
  const covers = own(factsFor(data, "dei", "EntityCommonStockSharesOutstanding", "shares", f.filed), f)
    .filter(r => !r.start && r.end >= f.periodEnd && r.val >= 0).sort((a, b) => b.end.localeCompare(a.end));
  const coverDate = covers[0]?.end, coverValue = uniqueValue(covers.filter(r => r.end === coverDate));
  const coverShares = coverDate && coverValue !== undefined ? { shares: coverValue, date: coverDate } : undefined;
  const missing: Record<string, string> = {};
  if (sharesOutstanding === undefined) missing.sharesOutstanding = "Period-end share count absent or conflicting in this filing's companyfacts.";
  if (bitcoinHeld === undefined) missing.bitcoinHeld = "Period-end bitcoin quantity absent or conflicting in this filing's companyfacts.";
  if (sharesCreated === undefined) missing.sharesCreated = "Quarterly creations or a matching same-year cumulative baseline unavailable.";
  if (sharesRedeemed === undefined) missing.sharesRedeemed = "Quarterly redemptions or their matching inputs unavailable.";
  if (conflictingFlows) missing.sharesCreated = missing.sharesRedeemed = "Reported creations and redemptions conflict with the reported net share change.";
  if (!coverShares) missing.coverShares = "Dated cover share count unavailable for this filing.";
  return { symbol: fund.symbol, cik: fund.cik, form: f.form, accession: f.accession, filed: f.filed, periodStart, periodEnd: f.periodEnd,
    sharesOutstanding, bitcoinHeld, sharesCreated, sharesRedeemed, coverShares, derived, missing, ...(bitcoinHeld === undefined ? {} : { bitcoinSource: "companyfacts" }) };
}

/** Complete XML instance, not inline HTML. Resolve namespaces and the bitcoin investment context;
 * the FBTC typed member's child text must reach its parent (a tag-name-only search loses it). */
export function extractBitcoinHeld(xml: string, cik: string, end: string): number | undefined {
  if (Buffer.byteLength(xml) > 8 * 1024 * 1024) throw new Error("Instance too large");
  const parser = new SaxesParser({ xmlns: true }), XBRLI = "http://www.xbrl.org/2003/instance";
  const contexts = new Map<string, { cik: string; end: string; start: boolean; bitcoin: boolean; otherDimension: boolean }>();
  const units = new Map<string, string>(), facts: { context: string; unit: string; tag: string; value: number }[] = [];
  const stack: { local: string; uri: string; attrs: Record<string, string>; text: string }[] = [];
  let context: { id: string; cik: string; end: string; start: boolean; bitcoin: boolean; otherDimension: boolean } | undefined;
  let unit: { id: string; measures: string[]; divided: boolean } | undefined, nodes = 0;
  parser.on("doctype", () => { throw new Error("DTD refused"); });
  parser.on("opentag", tag => {
    if (++nodes > 100_000 || stack.length > 80) throw new Error("Instance limit");
    if (!stack.length && (tag.uri !== XBRLI || tag.local !== "xbrl")) throw new Error("Complete instance required");
    const attrs = Object.fromEntries(Object.values(tag.attributes).map(a => [a.name, a.value]));
    stack.push({ local: tag.local, uri: tag.uri, attrs, text: "" });
    if (tag.uri === XBRLI && tag.local === "context") {
      if (!attrs.id || context || contexts.has(attrs.id)) throw new Error("Invalid context");
      context = { id: attrs.id, cik: "", end: "", start: false, bitcoin: false, otherDimension: false };
    }
    if (tag.uri === XBRLI && tag.local === "unit") {
      if (!attrs.id || unit || units.has(attrs.id)) throw new Error("Invalid unit");
      unit = { id: attrs.id, measures: [], divided: false };
    }
    if (unit && tag.uri === XBRLI && tag.local === "divide") unit.divided = true;
  });
  const text = (value: string) => { if (stack.length) stack.at(-1)!.text += value; };
  parser.on("text", text); parser.on("cdata", text);
  parser.on("closetag", () => {
    const node = stack.pop()!, t = node.text.trim();
    if (stack.length) stack.at(-1)!.text += node.text;
    if (context) {
      if (node.uri === XBRLI && node.local === "identifier" && /^https?:\/\/www\.sec\.gov\/CIK$/.test(node.attrs.scheme ?? "")) context.cik = t;
      if (node.uri === XBRLI && node.local === "instant") context.end = t;
      if (node.uri === XBRLI && node.local === "startDate") context.start = true;
      if (node.uri === "http://xbrl.org/2006/xbrldi" && /^(typedMember|explicitMember)$/.test(node.local)) {
        const [prefix, local] = (node.attrs.dimension ?? "").split(":");
        const investment = local === "InvestmentIdentifierAxis" && /^https?:\/\/fasb\.org\/us-gaap\/\d{4}/.test(parser.resolve(prefix ?? "") ?? "");
        if (investment && /^(?:Investment in bitcoin(?:, Global Bitcoin)?|(?:[\w.-]+:)?BitcoinMember)$/i.test(t)) context.bitcoin = true;
        else context.otherDimension = true;
      }
      if (node.uri === XBRLI && node.local === "context") { contexts.set(context.id, context); context = undefined; }
    }
    if (unit && node.uri === XBRLI && node.local === "measure") {
      // An unprefixed measure ("shares") is a QName in the default namespace; Fidelity's
      // instances declare xbrli as the default, so splitting on ":" alone dropped their units.
      const [prefix, local] = t.includes(":") ? t.split(":") : ["", t];
      unit.measures.push(parser.resolve(prefix ?? "") === XBRLI && ["shares", "pure"].includes(local ?? "") ? local! : "other");
    }
    if (unit && node.uri === XBRLI && node.local === "unit") { units.set(unit.id, !unit.divided && unit.measures.length === 1 ? unit.measures[0]! : "other"); unit = undefined; }
    // iShares' filings before 2026 give the coin count only as their own BitcoinBalance tag
    // (unit pure, no dimension); it is read like the standard CryptoAssetNumberOfUnits.
    const ownCount = /^https?:\/\/www\.ishares\.com\//.test(node.uri) && node.local === "BitcoinBalance";
    if ((ownCount || /^https?:\/\/fasb\.org\/us-gaap\/\d{4}/.test(node.uri) && ["InvestmentOwnedBalanceShares", "CryptoAssetNumberOfUnits"].includes(node.local))
      && node.attrs.contextRef && node.attrs.unitRef && !Object.keys(node.attrs).some(k => k === "nil" || k.endsWith(":nil"))) {
      const value = /^[+]?\d+(?:\.\d+)?$/.test(t) ? Number(t) : NaN;
      if (Number.isFinite(value)) facts.push({ context: node.attrs.contextRef, unit: node.attrs.unitRef, tag: ownCount ? "CryptoAssetNumberOfUnits" : node.local, value });
    }
  });
  parser.write(xml).close();
  const values = facts.filter(f => {
    const c = contexts.get(f.context), unit = units.get(f.unit);
    return c && Number(c.cik) === Number(cik) && c.end === end && !c.start && !c.otherDimension
      && (c.bitcoin || f.tag === "CryptoAssetNumberOfUnits") && unit === (f.tag === "CryptoAssetNumberOfUnits" ? "pure" : "shares");
  }).map(f => f.value);
  return values.length && new Set(values).size === 1 ? values[0] : undefined;
}

async function fillBitcoin(record: BtcFundFiling, f: Filing, signal?: AbortSignal) {
  const base = `https://www.sec.gov/Archives/edgar/data/${Number(record.cik)}/${f.accession.replaceAll("-", "")}/`;
  try {
    const index = await secJson(base + "index.json", signal);
    const items = index.directory?.item;
    if (!Array.isArray(items)) throw new Error("Invalid index");
    const names: string[] = items.map((i: any) => i.name).filter((n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9._-]+\.xml$/.test(n));
    // Modern inline filings expose their complete extracted instance as *_htm.xml.
    // Older non-inline filings can have a plain issuer-date.xml instance instead.
    const extracted = names.filter(n => /_(?:htm|html)\.xml$/.test(n));
    const ordinary = names.filter(n => !/_(?:cal|def|lab|pre)\.xml$|^FilingSummary\.xml$|^R\d+\.xml$/i.test(n));
    const candidates = extracted.length ? extracted : ordinary;
    if (candidates.length !== 1) { record.missing.bitcoinHeld = "No unique complete XBRL instance in this filing's archive index."; return; }
    record.instanceUrl = base + candidates[0];
    const value = extractBitcoinHeld(await secRead(record.instanceUrl, signal), record.cik, record.periodEnd);
    if (value === undefined) { record.missing.bitcoinHeld = "No unambiguous period-end bitcoin quantity in this filing's XBRL instance."; return; }
    record.bitcoinHeld = value; record.bitcoinSource = "instance"; delete record.missing.bitcoinHeld;
  } catch (error) {
    // Missing facts are recorded above. A failed request or malformed document
    // is a collection failure, including when it is this run's last request.
    throw error instanceof BtcSeriesError ? error : new BtcSeriesError("SEC filing's XBRL instance could not be read or parsed.");
  }
}

/** Submissions are checked each run. Facts and archive documents are read only for
 * new/changed filing identities; an unchanged stored gap remains an explicit gap. */
export async function collectBtcFundFilings(o: { root: string; now: number; signal?: AbortSignal }): Promise<CollectionOutcome> {
  // Check once before asking SEC. A refusal raised after this point must remain
  // a failure; it must never be reclassified as a pre-existing, successful skip.
  const pause = politeSourcePause("sec.gov");
  if (pause) return { skipped: `SEC fund filings skipped: SEC asked us to pause until ${utcTime(pause.until)}; saved records kept` };
  const before = readBtcFundFilings(o.root), today = isoDay(o.now);
  const next: Store = before ? structuredClone(before) : { version: 1, fetchedAt: new Date(o.now).toISOString(), records: [], funds: {} };
  const failures: { symbol: string; reason: string }[] = [];
  for (const fund of BTC_FILING_FUNDS) {
    try {
      const sub = await secJson(`https://data.sec.gov/submissions/CIK${fund.cik}.json`, o.signal);
      if (Number(sub.cik) !== Number(fund.cik)) throw new BtcSeriesError("SEC submissions identify a different fund.");
      const previous = next.funds[fund.symbol], known = new Map((previous?.filings ?? []).map(f => [f.accession, f]));
      const filings = filingList(sub.filings?.recent, fund, today);
      const archives = z.array(archiveSchema).parse(sub.filings?.files ?? []).filter(a => a.filingTo >= fund.launch);
      for (const archive of archives) {
        if (previous?.archives.some(a => JSON.stringify(a) === JSON.stringify(archive))) continue;
        filings.push(...filingList(await secJson(`https://data.sec.gov/submissions/${archive.name}`, o.signal), fund, today));
      }
      const changed = filings.some(f => JSON.stringify(known.get(f.accession)) !== JSON.stringify(f));
      for (const f of filings) known.set(f.accession, f);
      const all = [...known.values()].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd) || a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession));
      if (changed) {
        const data = await secJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${fund.cik}.json`, o.signal) as Companyfacts;
        if (Number(data.cik) !== Number(fund.cik) || !data.facts || typeof data.facts !== "object") throw new BtcSeriesError("SEC companyfacts are invalid or identify a different fund.");
        const latest = new Map(all.map(f => [f.periodEnd, f]));
        const records: BtcFundFiling[] = [];
        for (const f of latest.values()) {
          const record = filingRecord(fund, f, data, all);
          const old = next.records.find(r => r.symbol === fund.symbol && r.periodEnd === f.periodEnd && r.accession === f.accession && r.filed === f.filed);
          if (record.bitcoinHeld === undefined) {
            if (old) { record.bitcoinHeld = old.bitcoinHeld; record.bitcoinSource = old.bitcoinSource; record.instanceUrl = old.instanceUrl;
              if (old.bitcoinHeld !== undefined) delete record.missing.bitcoinHeld;
              else record.missing.bitcoinHeld = old.missing.bitcoinHeld ?? record.missing.bitcoinHeld!;
            } else await fillBitcoin(record, f, o.signal);
          }
          records.push(record);
        }
        next.records = [...next.records.filter(r => r.symbol !== fund.symbol), ...records];
      }
      next.funds[fund.symbol] = { filings: all, archives };
    } catch (error) { failures.push({ symbol: fund.symbol, reason: failureReason(error) }); }
  }
  next.records.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.periodEnd.localeCompare(b.periodEnd));
  const previousRows = new Map((before?.records ?? []).map(r => [`${r.symbol}:${r.periodEnd}`, JSON.stringify(r)]));
  const added = next.records.filter(r => !previousRows.has(`${r.symbol}:${r.periodEnd}`)).length;
  const changed = next.records.filter(r => previousRows.has(`${r.symbol}:${r.periodEnd}`) && previousRows.get(`${r.symbol}:${r.periodEnd}`) !== JSON.stringify(r)).length;
  if (JSON.stringify(before?.funds ?? {}) !== JSON.stringify(next.funds) || added || changed) { next.fetchedAt = new Date(o.now).toISOString(); save(o.root, next); }
  if (failures.length) throw new BtcSeriesError(`SEC bitcoin fund filings: unable to refresh ${failures.map(f => f.symbol).join(" and ")}. ${failures.map(f => `${f.symbol}: ${f.reason}`).join(" ")}`);
  return { stored: next.records.length, added, changed, lastDate: next.records.map(r => r.periodEnd).sort().at(-1), missing: next.records.filter(r => Object.keys(r.missing).length).length };
}

const number = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
const sharesText = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)} million` : number(n);
export function btcFundFilingLine(root: string): string {
  let stored: Store | null;
  try { stored = readBtcFundFilings(root); } catch { return "US spot bitcoin funds, from their SEC filings (quarterly): the stored filings cannot be read."; }
  if (!stored?.records.length) return "US spot bitcoin funds, from their SEC filings (quarterly): not collected yet.";
  const parts = BTC_FILING_FUNDS.map(fund => {
    const r = stored!.records.filter(r => r.symbol === fund.symbol).sort((a, b) => b.periodEnd.localeCompare(a.periodEnd))[0];
    if (!r) return `${fund.symbol}: no quarterly filing stored`;
    const quarter = `Q${Math.ceil(Number(r.periodEnd.slice(5, 7)) / 3)} ${r.periodEnd.slice(0, 4)} (${r.periodStart} to ${r.periodEnd}), filed ${r.filed}`;
    const created = r.sharesCreated === undefined ? "creations unavailable" : `created ${sharesText(r.sharesCreated)} shares`;
    const redeemed = r.sharesRedeemed === undefined ? "redemptions unavailable" : `redeemed ${sharesText(r.sharesRedeemed)}`;
    const estimate = r.bitcoinHeld !== undefined && r.sharesOutstanding !== undefined && r.sharesOutstanding > 0 && r.sharesCreated !== undefined && r.sharesRedeemed !== undefined
      ? (() => { const net = (r.sharesCreated - r.sharesRedeemed) * r.bitcoinHeld / r.sharesOutstanding!; return `about ${number(Math.abs(net))} bitcoin net ${net < 0 ? "out" : "in"}, estimated at the quarter-end bitcoin per share`; })()
      : "net bitcoin estimate unavailable";
    const held = r.bitcoinHeld === undefined ? "bitcoin holding unavailable" : `holding ${number(r.bitcoinHeld)} bitcoin on ${r.periodEnd}`;
    return `${fund.symbol}, ${quarter}: ${created} and ${redeemed}, ${estimate}, ${held}`;
  });
  return `US spot bitcoin funds, from their SEC filings (quarterly): ${parts.join("; ")}.`;
}

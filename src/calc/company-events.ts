// Company-made forced flow: new or freed shares that a holding's own deals put in the market (a merger paid partly in
// new shares, share sales and at-the-market programs, convertible notes, a bridge loan to be repaid with share sales,
// spin-offs and big sales by existing holders). It exists because the calendar knew only index changes, fast entries
// and lock-ups, and missed a holding's merger closing two days ahead although the company had filed the date.
// Plain rules only: the SEC form, its 8-K item codes, and word and date patterns in the filing or a release headline.
// No model reads anything here. src/data/company-events.ts fetches the filings and keeps the store.
import { addCalendarDays, proseDate, prospectusText, type CompanyKind, type FlowEvent } from "./forced-flow";

export type CompanyFiling = { form: string; filed: string; accession: string; items?: string[]; url: string };
export type Classified = { kind: CompanyKind; date?: string; amount?: string; counterparty?: string; shelf?: boolean };

// 424B7 is not in the first list we were given, but it is the prospectus form for resales by existing holders, which
// is the "large secondary sale" kind; leaving it out would miss exactly those.
export const CANDIDATE_FORMS = ["8-K", "8-K/A", "S-3", "S-3/A", "S-3ASR", "S-4", "S-4/A", "424B1", "424B2", "424B3", "424B4", "424B5", "424B7",
  "425", "DEFM14A", "10-12B", "10-12B/A"];
export const CANDIDATE_ITEMS = ["1.01", "2.01", "2.03", "3.02", "8.01"];
/** Forms that register a merger's new shares: a holding that filed one recently pays a pending merger partly in stock. */
export const MERGER_REGISTRATION_FORMS = ["S-4", "S-4/A"];
const base = (form: string) => form.replace(/\/A$/, "");

export function isCandidate(f: Pick<CompanyFiling, "form" | "items">) {
  if (base(f.form) === "8-K") return (f.items ?? []).some(i => CANDIDATE_ITEMS.includes(i));
  return CANDIDATE_FORMS.includes(f.form);
}

/** The kind the form alone settles, so the document is never fetched; undefined means the text decides. */
export function formKind(form: string): CompanyKind | undefined {
  const b = base(form);
  return b === "S-4" ? "merger_shares" : b === "10-12B" ? "spin_off" : b === "424B7" ? "holder_sale" : undefined;
}

/** The part of a filing the rules read: an 8-K's items without the cover page, the forward-looking boilerplate and the
 * signatures; only the cover of a prospectus or shelf, where its risk factors (which name old notes and offerings)
 * have not started. */
export function filingBody(html: string, form: string) {
  const text = prospectusText(html), b = base(form);
  if (/^(?:424B\d|S-3|S-3ASR)$/.test(b)) return text.slice(0, 12_000);
  const start = b === "8-K" ? Math.max(0, text.search(/\bItem [1-9]\.\d{2}\b/)) : 0;
  const rest = text.slice(start, start + 30_000);
  const end = rest.slice(200).search(/\b(?:Cautionary (?:Note|Statement)s?[^.]{0,40}Forward[- ]Looking|Forward[- ]Looking Statements|SIGNATURES?)\b/);
  return end < 0 ? rest : rest.slice(0, end + 200);
}

const DATE_PATTERNS = [
  /\b(?:expected|anticipated|scheduled) to (?:close|be completed|be consummated|complete|settle|occur|be effective|be made|be distributed)[^.]{0,60}?\b(?:on or about|on)\s+([A-Z][a-z]+ \d{1,2}, \d{4})/,
  /\b(?:closing|settlement|completion|distribution date)\b[^.]{0,60}?\b(?:on or about|is expected (?:to occur )?on)\s+([A-Z][a-z]+ \d{1,2}, \d{4})/i,
];
/** The close, settlement or distribution date a filing states, kept only between its filing day and 400 days on. */
export function statedDate(body: string, filed: string): string | undefined {
  for (const re of DATE_PATTERNS) for (const m of body.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))) {
    const d = proseDate(m[1]!);
    if (d && d >= filed && d <= addCalendarDays(filed, 400)) return d;
  }
  return undefined;
}

/** The amount near the words that set the kind: a share count first, else dollars, as the filing writes it. */
function amountNear(body: string, at: number) {
  const near = body.slice(Math.max(0, at - 300), at + 500);
  const shares = near.match(/\b(\d{1,3}(?:,\d{3}){2,}|\d+(?:\.\d+)? million) (?:shares|ordinary shares|American depositary shares)\b/i);
  if (shares) return `${shares[1]} shares`;
  const money = near.match(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?(million|billion)\b/i);
  return money ? `$${money[1]} ${money[2]!.toLowerCase()}` : undefined;
}

const TARGET = /(?:merge with and into the Company[^.]{0,120}surviving|the Company (?:will|would|is to) (?:be acquired|become an? (?:direct |indirect )?wholly[- ]owned subsidiary)|to be acquired by)/i;
const DEAL = /\b(?:acquire|acquisition of|merger|business combination)\b/i;
const STOCK_PAID = /\b(?:stock consideration|exchange ratio|all-stock|cash-and-stock|cash and stock consideration|shares of [^.]{0,60}common stock[^.]{0,80}(?:issuable|to be issued|as consideration|in exchange))\b/i;
const RULES: [CompanyKind, RegExp][] = [
  ["spin_off", /\bspin-?off\b|\bspin off\b|\bseparation and distribution\b|\bdistribution of (?:all|100%) of the (?:outstanding )?(?:shares|common stock)/i],
  ["holder_sale", /\bselling (?:stock|share|security ?)holders?\b|\bsecondary (?:public )?offering\b|\bregistered secondary\b/i],
  ["convertible", /\b(?:offering|issu(?:e|ed|ance|ing)|sale|sell|pricing|priced)\b(?:[^.]|\.(?=\d)){0,120}\bconvertible (?:senior |subordinated |unsecured )*(?:notes|debentures|bonds|preferred)\b/i],
  ["share_sale", /\bat[- ]the[- ]market\b|\bat market issuance\b|\bopen market sale agreement\b|\bequity distribution agreement\b|\b(?:underwritten|registered direct|public) offering of [^.]{0,80}?\b(?:shares|common stock|ordinary shares|depositary shares)\b|\bprivate placement\b|\bpre-funded warrants\b/i],
];
const BRIDGE = /\bbridge (?:term |senior |secured |senior secured )*(?:loan|facility|financing|commitment|debt)/i;
const EQUITY_REPAY = /\b(?:equity|common stock|shares?)\b[^.]{0,60}\b(?:offerings?|issuances?|sales?|financings?|proceeds)\b|\bat[- ]the[- ]market\b|\bequity distribution\b/i;
const BRIDGE_ENDED = /\bbridge\b[^.]{0,200}?\b(?:was|has been|have been|were)\b[^.]{0,40}\bterminated\b/i;
const COUNTERPARTY = /\b(?:will acquire|to acquire|acquisition of|merger with|combination with) ([A-Z][A-Za-z0-9&'-]*(?: (?:[A-Z][A-Za-z0-9&'.-]*|of|and))*)/;

/** Kinds a filing's text shows. An 8-K or a merger communication can carry several; a prospectus or shelf cover is
 * one offering, so it gets its first kind in the order below. `mergerRegistered` says the company filed a merger
 * registration (S-4) in the last 400 days, which marks a deal its later filings only call "the Transaction" as paid
 * partly in new shares. */
export function classifyFiling(f: Pick<CompanyFiling, "form" | "filed" | "items">, body: string, mergerRegistered = false): Classified[] {
  const out: Classified[] = [], b = base(f.form), single = /^(?:424B\d|S-3|S-3ASR)$/.test(b);
  const date = statedDate(body, f.filed);
  const settled = formKind(f.form);
  if (settled) return [{ kind: settled, ...(date ? { date } : {}), ...(settled === "merger_shares" ? counterparty(body) : {}) }];
  const deal = body.match(DEAL);
  if (deal && !TARGET.test(body) && (STOCK_PAID.test(body) || mergerRegistered)) {
    out.push({ kind: "merger_shares", ...(date ? { date } : {}), ...counterparty(body), ...amountFor(body, /\bissu\w*\b[^.]{0,40}\bshares\b/i) });
  }
  for (const [kind, re] of RULES) {
    if (single && out.length) break;
    const m = body.match(re);
    if (!m) continue;
    const amount = amountNear(body, m.index!);
    out.push({ kind, ...(out.length ? {} : date ? { date } : {}), ...(amount ? { amount } : {}) });
  }
  const bridge = body.match(BRIDGE);
  if (!single && bridge && !BRIDGE_ENDED.test(body) && EQUITY_REPAY.test(body.slice(Math.max(0, bridge.index! - 1000), bridge.index! + 1000))) {
    const amount = amountNear(body, bridge.index!);
    out.push({ kind: "share_refinance", ...(amount ? { amount } : {}) });
  }
  // A shelf with no offering on its cover registers shares the company may sell at any time from now on.
  if (/^S-3/.test(b) && !out.length) out.push({ kind: "share_sale", shelf: true });
  if (b === "8-K" && !out.length && (f.items ?? []).includes("3.02")) out.push({ kind: "share_sale", ...(date ? { date } : {}) });
  return out;
}
function counterparty(body: string) {
  const name = body.match(COUNTERPARTY)?.[1]?.replace(/,? (?:Inc|Corp|Corporation|Ltd|LLC|plc|N\.V|S\.A|Holdings?)\.?$/, "").trim();
  return name && name.length <= 60 ? { counterparty: name } : {};
}
function amountFor(body: string, re: RegExp) {
  const m = body.match(re);
  const amount = m ? amountNear(body, m.index!) : undefined;
  return amount ? { amount } : {};
}

const HEADLINE: [CompanyKind, RegExp][] = [
  ["merger_shares", /\b(?:all-stock|cash-and-stock|cash and stock|stock-for-stock)\b/i],
  ["spin_off", /\bspin-?off\b|\b(?:completes|planned|proposed) separation\b/i],
  ["holder_sale", /\bsecondary offering\b|\bselling (?:stock|share)holders?\b/i],
  ["convertible", /\bconvertible\b/i],
  ["share_sale", /\bat-the-market\b|\bregistered direct offering\b|\bprivate placement\b|\b(?:proposed |underwritten )?public offering of (?:common stock|shares|ordinary shares|American depositary shares)\b|\bpric(?:es|ing of)\b[^.]{0,60}\b(?:common stock|shares)\b/i],
];
/** The kind a company's own release title names, by plain words only; debt-only offerings are not share supply. */
export function headlineKind(title: string): CompanyKind | undefined {
  for (const [kind, re] of HEADLINE) if (re.test(title)) return kind;
  return undefined;
}

const LABEL: Record<CompanyKind, string> = {
  merger_shares: "Merger closing with new shares paid to the target's holders",
  share_sale: "Share sale by the company",
  convertible: "Convertible notes",
  share_refinance: "Bridge loan to be repaid partly with share sales",
  spin_off: "Spin-off",
  holder_sale: "Share sale by existing holders",
};
const WHO: Record<CompanyKind, string> = {
  merger_shares: "The target's holders receive new shares at closing; some sell them, and funds that held the target but cannot hold the buyer sell too.",
  share_sale: "The company sells new shares into the market, adding supply.",
  convertible: "Buyers of convertible notes usually sell the shares short to hedge, and the notes can turn into new shares later.",
  share_refinance: "The company said it would repay the loan partly by selling new shares.",
  spin_off: "Holders receive shares of the spun-off company; funds that cannot hold it sell them in the first days.",
  holder_sale: "Existing holders sell their shares into the market, adding supply.",
};
export const COMPANY_DIRECTION = "likely selling pressure";

export function companyEvent(symbol: string, company: string, c: Classified, source: { filed: string; url: string; status: "filing" | "issuer feed"; title?: string }): FlowEvent {
  const label = c.kind === "merger_shares" && c.counterparty ? `Merger closing with new shares paid to ${c.counterparty}'s holders`
    : c.shelf ? "Shelf registration: the company may sell shares from now on" : LABEL[c.kind];
  return { id: `${c.kind}:${symbol}`, kind: c.kind, symbol, company, date: c.date ?? source.filed, dateStated: !!c.date, filed: source.filed,
    status: source.status, label, who: WHO[c.kind], direction: COMPANY_DIRECTION, source: source.url,
    ...(c.amount ? { amount: c.amount } : {}), ...(source.title ? { note: `Release title: ${source.title}` } : {}) };
}

/** One event per company and kind. The newest filing wins, except that a filing with no date never replaces an older
 * stated date still at or after it (the closing 8-K after "expected to close on or about" keeps the stated day). */
export function mergeCompanyEvents(events: FlowEvent[]) {
  const byId = new Map<string, FlowEvent>();
  for (const e of events) {
    const seen = byId.get(e.id);
    byId.set(e.id, seen ? pick(e, seen) : e);
  }
  return [...byId.values()];
}
function pick(a: FlowEvent, b: FlowEvent) {
  const [newer, older] = (a.filed ?? "") > (b.filed ?? "") || ((a.filed ?? "") === (b.filed ?? "") && !!a.dateStated) ? [a, b] : [b, a];
  return !newer.dateStated && older.dateStated && older.date >= (newer.filed ?? "") ? older : newer;
}

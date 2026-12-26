import { politeFetch } from "./polite-http";
import { ownTerms } from "../config";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";

export const GLOBAL_X_OFF = "Global X holdings are off. List global-x in ownTermsSources only if your terms permit this use.";
export type Fund = { issuer: "globalx" | "spdr" | "roundhill" | "invesco" | "rex"; name: string; url: string; optional?: boolean };
export type PublicThemeMember = { symbol: string; name: string; reason: string; sourceUrl: string };
export type ThemeETFConfig = {
  funds: Record<string, Fund>;
  themes: Record<string, { label: string; funds: string[]; scopeNote?: string; membershipType?: "fixed" | "desk-curated"; members?: PublicThemeMember[]; runtime?: "favorites" }>;
  unsupportedThemes: Record<string, string>;
};
export type Holdings = { asOf: string; fundName: string; symbols: string[]; excluded: Record<string, number>; rawAsOf?: string; sourceRows?: number; identityPolicy?: string; dateSourceUrl?: string };
export type HoldingSource = Holdings & { etf: string; issuer: string; sourceUrl: string; retrievedAt: string; sha256: string; rawFile: string; dateEvidenceFiles?: string[] };
export type IssuerUniverse = {
  builtAt: string;
  universes: Record<string, string[]>;
  universeMeta: Record<string, { label: string; etfProxy: string; scopeNote?: string; sources: Omit<HoldingSource, "symbols" | "rawFile" | "fundName">[] }>;
  sources: HoldingSource[];
  unsupportedThemes: Record<string, string>;
  membershipMethod: string;
  refreshErrors?: Record<string, string>;
};

/** Quoted commas, escaped quotes and embedded newlines are data, not delimiters. */
function csv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else if (quoted || cell === "") quoted = !quoted;
      else throw new Error("Unexpected CSV quote");
    } else if (!quoted && (c === "," || c === "\n" || c === "\r")) {
      row.push(cell); cell = "";
      if (c !== ",") { rows.push(row); row = []; if (c === "\r" && text[i + 1] === "\n") i++; }
    } else cell += c;
  }
  if (quoted) throw new Error("Unterminated CSV field");
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function isoDate(y: number, m: number, d: number): string {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) throw new Error("Invalid holdings date");
  return date.toISOString().slice(0, 10);
}

function equities(rows: string[][], nameIndex: number, tickerIndex: number): Pick<Holdings, "symbols" | "excluded"> {
  const symbols = new Set<string>(), excluded: Record<string, number> = {};
  const skip = (reason: string) => { excluded[reason] = (excluded[reason] ?? 0) + 1; };
  for (const row of rows) {
    const name = (row[nameIndex] ?? "").trim(), ticker = (row[tickerIndex] ?? "").trim().toUpperCase();
    if (!name && !ticker) continue;
    // Never infer a US equivalent for an overseas listing, or treat a written option as stock.
    const cash = /^(CASH|CASH & CASH EQUIVALENTS|CASH AND CASH EQUIVALENTS|CASH COLLATERAL|OTHER PAYABLE & RECEIVABLES|(?:US|U\.S\.|CANADIAN|AUSTRALIAN|HONG KONG|NEW TAIWAN) DOLLARS?|KOREAN WON|JAPANESE YEN|EURO|POUND STERLING)$/i.test(name)
      || /^(USD|EUR|GBP|JPY|CAD|AUD|CHF|KRW|HKD|TWD|SEK|NOK|DKK)$/.test(ticker);
    const derivative = /\b(?:PUT|CALL)\b.*\d|\b(?:FUTURES?|OPTIONS?)\b.*\d|\d{1,2}\/\d{1,2}\/\d{2,4}.*[CP]\s?\d/i.test(name);
    if (!ticker || cash || derivative) { skip("cash, derivative or untickered row"); continue; }
    if (!/^[A-Z]{1,5}(?:[./][A-Z])?$/.test(ticker)) { skip("overseas or non-stock ticker format"); continue; }
    symbols.add(ticker.replace("/", "."));
  }
  if (!symbols.size) throw new Error("No US-style equity tickers in holdings file");
  return { symbols: [...symbols].sort(), excluded };
}

export function parseGlobalXHoldings(text: string): Holdings {
  const rows = csv(text.replace(/^\uFEFF/, ""));
  const dated = rows.find((r) => /^Fund Holdings Data as of /i.test(r[0] ?? ""))?.[0]?.match(/as of (\d{2})\/(\d{2})\/(\d{4})$/i);
  if (!dated) throw new Error("Global X holdings date missing (or response is not a CSV holdings file)");
  const header = rows.findIndex((r) => r.includes("Ticker") && r.includes("Name") && r.includes("% of Net Assets"));
  if (header < 0) throw new Error("Global X holdings header missing");
  return { asOf: isoDate(Number(dated[3]), Number(dated[1]), Number(dated[2])), fundName: rows[0]?.[0] ?? "", ...equities(rows.slice(header + 1), rows[header]!.indexOf("Name"), rows[header]!.indexOf("Ticker")) };
}

type GlobalXMember = { ticker: string; name: string; sedol: string; securityType: string };
export type GlobalXDownload = { ticker: string; asOf: string; fileName: string; actionId: string; holdings: GlobalXMember[] };

/** The public site serves React Flight records. Text frames have UTF-8 byte
 * lengths, not line boundaries (the downloaded CSV itself contains newlines).
 * Decode data only; never evaluate page scripts or import its client modules. */
function globalXFlight(bytes: Uint8Array): Map<string, unknown> {
  if (bytes.length > 20_000_000) throw new Error("Global X public payload exceeds 20 MB");
  const b = Buffer.from(bytes), records = new Map<string, unknown>(), decoder = new TextDecoder("utf-8", { fatal: true });
  let pos = 0, frames = 0;
  while (pos < b.length) {
    if (b[pos] === 10 || b[pos] === 13) { pos++; continue; }
    if (++frames > 4096) throw new Error("Global X public payload has too many records");
    const colon = b.indexOf(58, pos), id = b.subarray(pos, colon).toString();
    if (colon === pos && b.subarray(colon + 1, colon + 4).toString() === "HL[") {
      const end = b.indexOf(10, colon); pos = end < 0 ? b.length : end; continue;
    }
    if (colon < pos || !/^[a-f0-9]+$/.test(id)) throw new Error("Global X public record framing is invalid");
    pos = colon + 1;
    let value: unknown;
    if (b[pos] === 84) {
      const comma = b.indexOf(44, pos), lengthText = b.subarray(pos + 1, comma).toString();
      if (comma < pos || !/^[a-f0-9]+$/.test(lengthText)) throw new Error("Global X public text length is invalid");
      const length = parseInt(lengthText, 16), end = comma + 1 + length;
      if (!Number.isSafeInteger(length) || end > b.length) throw new Error("Global X public text frame is truncated");
      value = decoder.decode(b.subarray(comma + 1, end)); pos = end;
    } else {
      const newline = b.indexOf(10, pos), end = newline < 0 ? b.length : newline;
      const text = decoder.decode(b.subarray(pos, end)); pos = end;
      // Module imports and resource hints are not holdings data. Their opaque
      // deployment identifiers are never persisted in source metadata or logs.
      if (/^[\[{"\d-]|^(?:null|true|false)$/.test(text)) {
        try { value = JSON.parse(text); } catch { throw new Error("Global X public data record is invalid"); }
      }
    }
    // Streaming control/import frames have no data value. The site can also
    // repeat an identical scalar frame; conflicting definitions stay invalid.
    if (value === undefined) continue;
    if (records.has(id) && JSON.stringify(records.get(id)) !== JSON.stringify(value)) throw new Error("Global X public records conflict");
    records.set(id, value);
  }
  return records;
}
const globalXDate = (text: string) => {
  const m = text.match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/);
  if (!m) throw new Error("Global X public holdings date is missing");
  return isoDate(Number(m[3]), ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(m[1]!) + 1, Number(m[2]));
};

/** Discover exactly the public Download Full CSV control and complete holdings
 * dialog for this fund. The ordinary server action receives only its ticker;
 * its deployment-specific reference comes from this page, never a guessed API. */
export function discoverGlobalXDownload(page: string, ticker: string): GlobalXDownload {
  const chunks = [...page.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)].map(m => JSON.parse(m[1]!));
  if (!chunks.length) throw new Error("Global X public holdings download control is unavailable");
  const records = globalXFlight(Buffer.from(chunks.join(""))), buttons: Record<string, any>[] = [], dialogs: Record<string, any>[] = [];
  const visit = (v: any) => {
    if (!v || typeof v !== "object") return;
    if (!Array.isArray(v)) {
      if (v.ticker === ticker && typeof v.getCsv === "string" && v["data-document-type"] === "Holdings CSV") buttons.push(v);
      if (v.ticker === ticker && v.title === "All Holdings" && v.downloadFullHoldingsLabel === "Download All Holdings List" && Array.isArray(v.holdings) && typeof v.fileName === "string") dialogs.push(v);
    }
    for (const child of Object.values(v)) visit(child);
  };
  for (const value of records.values()) visit(value);
  if (buttons.length !== 1 || dialogs.length !== 1) throw new Error("Global X full holdings identity or download control is ambiguous");
  const button = buttons[0]!, dialog = dialogs[0]!, ref = button.getCsv.match(/^\$h([a-f0-9]+)$/)?.[1];
  const action = (ref ? records.get(ref) : undefined) as { id?: string; bound?: unknown } | undefined;
  if (!action || typeof action.id !== "string" || !/^[a-f0-9]{40,64}$/.test(action.id) || action.bound !== null) throw new Error("Global X public download action is unsupported");
  if (typeof dialog.asOfDate !== "string") throw new Error("Global X public holdings date is missing");
  const asOf = globalXDate(dialog.asOfDate), fileName = `${ticker}-holdings-${dialog.asOfDate.replace(",", "").replaceAll(" ", "-")}.csv`;
  if (button.fileName !== fileName || dialog.fileName !== fileName || !dialog.holdings.length || dialog.holdings.length > 5000
    || dialog.holdings.some((r: any) => !r || ["ticker", "name", "sedol", "securityType"].some(k => typeof r[k] !== "string")))
    throw new Error("Global X full holdings count, date or identity is invalid");
  return { ticker, asOf, fileName, actionId: action.id, holdings: dialog.holdings.map((r: GlobalXMember) => ({ ticker: r.ticker, name: r.name, sedol: r.sedol, securityType: r.securityType })) };
}

/** Resolve the action's returned value, not an arbitrary text frame or partial
 * table from the page. Deployment/error records cannot become CSV by accident. */
export function decodeGlobalXDownload(bytes: Uint8Array): string {
  const records = globalXFlight(bytes), root = records.get("0") as { a?: unknown } | undefined;
  let result: unknown = root?.a;
  for (let depth = 0; depth < 5 && typeof result === "string" && /^\$(?:@)?[a-f0-9]+$/.test(result); depth++) result = records.get(result.replace(/^\$@?/, ""));
  if (typeof result !== "string" || !result.startsWith("Net Assets (%),Ticker,Name,SEDOL,")) throw new Error("Global X public action did not return its full holdings CSV");
  return result;
}

export function parseGlobalXPublicHoldings(text: string, download: GlobalXDownload): Holdings {
  const rows = csv(text.replace(/^\uFEFF/, "")), header = rows.shift() ?? [];
  const columns = ["Net Assets (%)", "Ticker", "Name", "SEDOL", "Market Price ($)", "Shares Held", "Market Value ($)"];
  if (header.length !== columns.length || header.some((c, i) => c !== columns[i])) throw new Error("Global X full CSV header is invalid");
  const data = rows.filter(r => r.some(c => c.trim())), identity = (ticker: string, name: string, sedol: string) => JSON.stringify([ticker.trim(), name.trim(), sedol.trim()]);
  // The ordinary download appends this one-cell issuer notice after all rows.
  // Retain it in the original CSV; no other malformed/footer row is discarded.
  if (data.at(-1)?.length === 1 && data.at(-1)![0] === "The information contained herein may not be reproduced, redistributed or used to create any derivative works.") data.pop();
  if (data.length !== download.holdings.length || data.some(r => r.length !== header.length)) throw new Error("Global X full CSV count disagrees with its public holdings dialog");
  const remaining = [...download.holdings], stocks: string[][] = [], excluded: Record<string, number> = {};
  for (const r of data) {
    const at = remaining.findIndex(h => identity(h.ticker, h.name, h.sedol) === identity(r[1]!, r[2]!, r[3]!));
    if (at < 0) throw new Error("Global X CSV identities disagree with the requested fund");
    const member = remaining.splice(at, 1)[0]!;
    // 'Stock - Foreign' describes issuer classification, including US ADRs;
    // it is not evidence of the listing venue. Preserve literal ticker spelling
    // and the existing US-style subset policy, without overseas substitutions.
    if (/^Stock - (Common|Foreign|Preferred)$/.test(member.securityType)) stocks.push(r);
    else excluded["cash, derivative or non-equity security type"] = (excluded["cash, derivative or non-equity security type"] ?? 0) + 1;
  }
  const parsed = equities(stocks, 2, 1);
  return { asOf: download.asOf, fundName: `Global X ${download.ticker}`, symbols: parsed.symbols, sourceRows: data.length, excluded: { ...excluded, ...parsed.excluded },
    identityPolicy: "Complete public issuer CSV checked against every identity and date in the fund's full holdings dialog. Literal US-style equity tickers only; foreign ticker formats, cash, derivatives and non-equities excluded. No overseas-to-US substitutions; listing venue still requires verified daily history." };
}

const xmlText = (s: string) => s.replace(/<[^>]*>/g, "").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, key: string) => key[0] === "#" ? String.fromCodePoint(key[1]?.toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1))) : ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[key.toLowerCase()] ?? ""));

/** Read only the two standard XLSX parts needed here, without a spreadsheet dependency. */
function zipParts(bytes: Uint8Array): Map<string, string> {
  const b = Buffer.from(bytes); let end = b.length - 22;
  while (end >= Math.max(0, b.length - 65557) && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || end < b.length - 65557) throw new Error("Not a standard XLSX ZIP file");
  const n = b.readUInt16LE(end + 10); let pos = b.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    if (b.readUInt32LE(pos) !== 0x02014b50) throw new Error("Invalid XLSX directory");
    const method = b.readUInt16LE(pos + 10), size = b.readUInt32LE(pos + 20), expanded = b.readUInt32LE(pos + 24);
    const nameSize = b.readUInt16LE(pos + 28), extra = b.readUInt16LE(pos + 30), comment = b.readUInt16LE(pos + 32), local = b.readUInt32LE(pos + 42);
    const name = b.subarray(pos + 46, pos + 46 + nameSize).toString();
    if (["xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"].includes(name)) {
      if (expanded > 20_000_000 || b.readUInt32LE(local) !== 0x04034b50) throw new Error("Invalid or oversized XLSX part");
      const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
      const compressed = b.subarray(start, start + size);
      const content = method === 0 ? compressed : method === 8 ? inflateRawSync(compressed, { maxOutputLength: 20_000_000 }) : undefined;
      if (!content || content.length !== expanded) throw new Error("Unsupported XLSX compression or truncated file");
      out.set(name, content.toString());
    }
    pos += 46 + nameSize + extra + comment;
  }
  return out;
}

function spdrRows(bytes: Uint8Array): string[][] {
  const parts = zipParts(bytes), sheet = parts.get("xl/worksheets/sheet1.xml");
  if (!sheet) throw new Error("SPDR holdings worksheet missing");
  const strings = [...(parts.get("xl/sharedStrings.xml") ?? "").matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map((m) => xmlText(m[1]!));
  const rows = [...sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((m) => {
    const row: string[] = [];
    for (const c of m[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const address = c[1]!.match(/\br="([A-Z]+)\d+"/)?.[1];
      if (!address) throw new Error("XLSX cell address missing");
      let column = 0; for (const letter of address) column = column * 26 + letter.charCodeAt(0) - 64;
      const v = c[2]!.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1] ?? "";
      row[column - 1] = /\bt="s"/.test(c[1]!) ? strings[Number(v)] ?? "" : /\bt="inlineStr"/.test(c[1]!) ? xmlText(c[2]!) : xmlText(v);
    }
    return row;
  });
  return rows;
}

export function parseSPDRHoldings(bytes: Uint8Array, expectedTicker: string): Holdings {
  const rows = spdrRows(bytes);
  const ticker = rows.find((r) => r[0] === "Ticker Symbol:")?.[1];
  if (ticker !== expectedTicker) throw new Error(`SPDR fund ticker mismatch: expected ${expectedTicker}`);
  const date = rows.find((r) => r[0] === "Holdings:")?.[1]?.match(/^As of (\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!date) throw new Error("SPDR holdings date missing");
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(date[2]!) + 1;
  const header = rows.findIndex((r) => r.includes("Ticker") && r.includes("Name") && r.includes("Weight"));
  if (header < 0) throw new Error("SPDR holdings header missing");
  return { asOf: isoDate(Number(date[3]), month, Number(date[1])), fundName: rows.find((r) => r[0] === "Fund Name:")?.[1] ?? "", ...equities(rows.slice(header + 1), rows[header]!.indexOf("Name"), rows[header]!.indexOf("Ticker")) };
}

/** Weights from files already validated and stored by the issuer collector; no download. */
export function storedHoldingWeights(bytes: Uint8Array, issuer: "spdr" | "globalx") {
  const rows = issuer === "spdr" ? spdrRows(bytes) : csv(new TextDecoder().decode(bytes).replace(/^\uFEFF/, ""));
  const header = rows.findIndex(r => r.includes("Ticker") && r.includes("Name") && (r.includes("Weight") || r.includes("Net Assets (%)") || r.includes("% of Net Assets")));
  if (header < 0) throw new Error("Stored holdings weight header missing.");
  const h = rows[header]!, t = h.indexOf("Ticker"), n = h.indexOf("Name"), w = h.findIndex(c => ["Weight", "Net Assets (%)", "% of Net Assets"].includes(c));
  return rows.slice(header + 1).flatMap(r => {
    const symbol = (r[t] ?? "").trim().replace("/", "."), raw = (r[w] ?? "").trim().replace(/%$/, "");
    const weightPct = raw ? Number(raw) : NaN;
    return /^[A-Z]{1,5}(?:[.][A-Z])?$/.test(symbol) && Number.isFinite(weightPct) && weightPct > 0 && weightPct <= 100
      ? [{ symbol, name: r[n] ?? symbol, weightPct }] : [];
  }).sort((a, b) => b.weightPct - a.weightPct || a.symbol.localeCompare(b.symbol));
}

const realDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const previousDay = (s: string) => new Date(Date.parse(`${s}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
const mmddyyyy = (s: string) => {
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) throw new Error("Issuer holdings date missing");
  return isoDate(Number(m[3]), Number(m[1]), Number(m[2]));
};
const IDENTITY_POLICY = "Conservative US-style equity subset: literal ticker plus nine-character North American identifier starting with three digits; overseas, ambiguous identities and non-equities excluded. No ADR or ticker substitutions. Invesco also requires local trading currency US Dollar.";

/** These downloads contain foreign ordinary shares whose tickers can collide with US
 * symbols. A US-shaped ticker alone is insufficient; uncertain routes stay excluded.
 * The original file retains every issuer identity. This is a subset, never the full fund. */
function publicEquities(rows: { ticker: string; name: string; identifier: string; nonEquity?: boolean; foreign?: boolean }[]): Pick<Holdings, "symbols" | "excluded" | "sourceRows" | "identityPolicy"> {
  const symbols = new Set<string>(), excluded: Record<string, number> = {};
  for (const r of rows) {
    const ticker = r.ticker.trim().toUpperCase();
    const reason = r.nonEquity || /\b(?:SWAP|TREASURY|MONEY MARKET|GOVERNMENT OBLI|FUTURES?|OPTIONS?|WARRANTS?)\b|^\s*(?:CASH|CURRENCY)\b/i.test(r.name) || /^(?:USD|EUR|GBP|JPY|CAD|AUD|CHF|KRW|HKD|TWD|SEK|NOK|DKK)$/.test(ticker)
      ? "cash, derivative or non-equity row"
      : r.foreign || !/^[A-Z]{1,5}(?:[./][A-Z])?$/.test(ticker) ? "overseas or unsupported listing"
      : !/^\d{3}[A-Z0-9]{5}\d$/.test(r.identifier.trim()) ? "ambiguous listing identity" : null;
    if (reason) excluded[reason] = (excluded[reason] ?? 0) + 1;
    else if (symbols.has(ticker.replace("/", "."))) throw new Error("Duplicate issuer equity identity");
    else symbols.add(ticker.replace("/", "."));
  }
  if (!symbols.size) throw new Error("No conservatively routed equities in issuer holdings");
  return { symbols: [...symbols].sort(), excluded, sourceRows: rows.length, identityPolicy: IDENTITY_POLICY };
}

export function parseRoundhillHoldings(text: string, etf = "OZEM", expectedAsOf?: string): Holdings {
  if (/^\s*</.test(text)) throw new Error("Roundhill returned HTML instead of holdings CSV");
  const rows = csv(text.replace(/^\uFEFF/, "")), header = rows.shift() ?? [];
  const fields = ["Date", "Account", "StockTicker", "CUSIP", "SecurityName", "MoneyMarketFlag"];
  if (fields.some(f => !header.includes(f))) throw new Error("Roundhill holdings header missing");
  const at = (r: string[], k: string) => (r[header.indexOf(k)] ?? "").trim();
  const selected = rows.filter(r => at(r, "Account") === etf);
  if (!selected.length || selected.some(r => r.length !== header.length)) throw new Error("Roundhill fund rows missing or malformed");
  const dates = [...new Set(selected.map(r => mmddyyyy(at(r, "Date"))))];
  if (dates.length !== 1) throw new Error("Roundhill mixed holdings dates");
  const rawAsOf = dates[0]!, asOf = previousDay(rawAsOf);
  // Roundhill's published download subtracts one calendar day from its row Date.
  // Retain both dates, and bind that published date to the dated download filename.
  if (expectedAsOf && asOf !== expectedAsOf) throw new Error("Roundhill filename and published holdings date disagree");
  return { asOf, rawAsOf, fundName: `Roundhill ${etf}`, ...publicEquities(selected.map(r => ({ ticker: at(r, "StockTicker"), name: at(r, "SecurityName"), identifier: at(r, "CUSIP"), nonEquity: at(r, "MoneyMarketFlag") === "Y" }))) };
}

export function parseInvescoHoldings(text: string, expectedCusip = "46138G706"): Holdings {
  let raw: any;
  try { raw = JSON.parse(text); } catch { throw new Error("Invesco returned invalid holdings JSON"); }
  if (raw.cusip !== expectedCusip || !realDate(raw.effectiveDate) || !realDate(raw.effectiveBusinessDate) || raw.effectiveDate !== raw.effectiveBusinessDate
    || !Array.isArray(raw.holdings) || !raw.holdings.length || raw.holdings.length !== raw.totalNumberOfHoldings)
    throw new Error("Invesco fund identity, source date or full holdings count unavailable");
  if (raw.holdings.some((r: any) => !r || r.ticker !== null && typeof r.ticker !== "string" || typeof r.issuerName !== "string" || typeof r.securityTypeName !== "string" || typeof r.securityTypeCode !== "string" || r.localCurrencyName !== null && typeof r.localCurrencyName !== "string" || r.cusip !== null && typeof r.cusip !== "string"))
    throw new Error("Invesco holdings row malformed");
  return { asOf: raw.effectiveBusinessDate, fundName: "Invesco Solar ETF", ...publicEquities(raw.holdings.map((r: any) => ({ ticker: r.ticker ?? "", name: r.issuerName, identifier: r.cusip ?? "", nonEquity: !["COM", "ADR"].includes(r.securityTypeCode), foreign: r.localCurrencyName !== "US Dollar" }))) };
}

/** REX's downloaded CSV has no date. Its own adjacent page date must bracket
 * the download without changing; the caller fetches the page before and after. */
export function rexHoldingsDate(page: string): string {
  // NAV, performance and holdings have different dates on this page. Only the
  // native holdings section's adjacent as_of_date labels this download.
  const matches = [...page.matchAll(/\bid=["']top-ten-holdings["'][^>]*>\s*<div\b[^>]*class=["']as_of_date["'][^>]*>\s*As of (\d{1,2}\/\d{1,2}\/\d{4})\s*<\/div>/g)].map(m => mmddyyyy(m[1]!));
  if (new Set(matches).size !== 1) throw new Error("REX adjacent published holdings date unavailable or ambiguous");
  return matches[0]!;
}
export function parseRexHoldings(text: string, asOf: string): Holdings {
  if (!realDate(asOf)) throw new Error("REX holdings date unavailable");
  const rows = csv(text.replace(/^\uFEFF/, "")), header = rows.shift() ?? [];
  if (["Symbol", "Name", "Security Identifier", "Weighting", "Net Value", "Shares Held"].some(f => !header.includes(f))) throw new Error("REX holdings CSV header missing");
  const selected = rows.filter(r => r.some(c => c.trim()));
  if (!selected.length || selected.some(r => r.length !== header.length)) throw new Error("REX holdings rows missing or malformed");
  const at = (r: string[], k: string) => (r[header.indexOf(k)] ?? "").trim();
  return { asOf, fundName: "REX Drone ETF", ...publicEquities(selected.map(r => ({ ticker: at(r, "Symbol"), name: at(r, "Name"), identifier: at(r, "Security Identifier") }))) };
}

export function assembleThemes(mapping: ThemeETFConfig, sources: HoldingSource[], builtAt: string, unavailable: Record<string, string> = {}): IssuerUniverse {
  const universes: IssuerUniverse["universes"] = {}, universeMeta: IssuerUniverse["universeMeta"] = {};
  const unsupportedThemes = { ...mapping.unsupportedThemes };
  for (const [key, theme] of Object.entries(mapping.themes)) {
    // Fixed/curated public lists and private runtime Favorites are assembled by the
    // new view. They must never be written as issuer-defined fund memberships.
    if (theme.runtime || theme.members) continue;
    const failed = theme.funds.filter(etf => unavailable[etf]);
    if (failed.length) { unsupportedThemes[key] = failed.map(etf => `${etf}: ${unavailable[etf]}`).join("; "); continue; }
    const selected = theme.funds.map((etf) => {
      const source = sources.find((s) => s.etf === etf);
      if (!source) throw new Error(`Holdings missing for ${etf}`);
      return source;
    });
    if (!selected.length) throw new Error(`Theme ${key} has no funds`);
    universes[key] = [...new Set(selected.flatMap((s) => s.symbols))].sort();
    universeMeta[key] = { label: theme.label, etfProxy: theme.funds[0]!, ...(theme.scopeNote ? { scopeNote: theme.scopeNote } : {}), sources: selected.map(({ symbols, rawFile, fundName, ...provenance }) => provenance) };
  }
  return { builtAt, universes, universeMeta, sources, unsupportedThemes,
    membershipMethod: "Union of issuer ETF equity holdings; US-style tickers only, no overseas-to-US substitutions. Cash, derivatives and untickered rows excluded with counts. ETF proxies may differ from a private taxonomy; scope notes and unsupported themes are explicit. Raw issuer files retained locally." };
}

export async function refreshThemes(mapping: ThemeETFConfig, dataDir: string, download: (url: string, init?: RequestInit) => Promise<Response> = fetch, pause: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms), options: { allowUnavailable?: boolean } = {}): Promise<IssuerUniverse> {
  const sources: HoldingSource[] = [], cache = join(dataDir, "cache", "etf-holdings"), errors: Record<string, string> = {}, unavailable: Record<string, string> = {};
  const file = join(dataDir, "sources", "issuer-universes.json");
  let previous: IssuerUniverse | undefined;
  if (existsSync(file)) { try { previous = JSON.parse(readFileSync(file, "utf8")); } catch { /* A malformed prior file cannot certify a retained basket. */ } }
  mkdirSync(cache, { recursive: true });
  const get = async (url: string, init: RequestInit = {}, contentType?: string) => {
    // Issuer public downloads only: no credentials, cookies, browser impersonation or block bypass.
    const response = await politeFetch(url, { ...init, signal: AbortSignal.timeout(30_000) }, { fetch: download });
    if (!response.ok) throw new Error(`Holdings download HTTP ${response.status}: ${url}`);
    if (contentType && response.headers.get("content-type")?.split(";")[0]?.trim() !== contentType) throw new Error("Issuer public download response has an unexpected content type");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > 20_000_000) throw new Error("Holdings response exceeds 20 MB");
    await pause(1000);
    return bytes;
  };
  for (const etf of [...new Set(Object.values(mapping.themes).flatMap((t) => t.funds))]) {
    const fund = mapping.funds[etf]; if (!fund) throw new Error(`ETF mapping missing: ${etf}`);
    // The terms review in docs/research-tools.md excludes these issuers. Do not fetch or retain
    // their earlier cached source: a download button is not permission to automate a stored feed.
    if (["roundhill", "invesco", "rex"].includes(fund.issuer) || (fund.issuer === "globalx" && !ownTerms("global-x"))) {
      const reason = fund.issuer === "globalx" ? GLOBAL_X_OFF : `${fund.issuer} automated holdings collection disabled by the terms review`;
      errors[etf] = reason; unavailable[etf] = reason;
      continue;
    }
    try {
      let url = fund.url;
      let bytes: Uint8Array, parsed: Holdings, extension: string, datePages: string[] = [];
      // Constrain configured URLs to the reviewed issuers and formats.
      if (fund.issuer === "globalx") {
        if (url !== `https://www.globalxetfs.com/funds/${etf.toLowerCase()}/`) throw new Error("Unexpected Global X source URL");
        const page = new TextDecoder().decode(await get(url));
        const matches = [...page.matchAll(new RegExp(`https://assets\\.globalxetfs\\.com/funds/holdings/${etf.toLowerCase()}_full-holdings_\\d{8}\\.csv`, "g"))].map((m) => m[0]);
        const legacyUrl = [...new Set(matches)].sort().at(-1);
        if (legacyUrl) {
          url = legacyUrl; bytes = await get(url); parsed = parseGlobalXHoldings(new TextDecoder().decode(bytes));
        } else {
          const control = discoverGlobalXDownload(page, etf);
          url = fund.url.replace(/\/$/, "");
          // This is exactly the public Download Full CSV button's request: its
          // dynamically published action reference and one ticker argument.
          // No cookies, credentials, guessed API or pinned deployment ID.
          const payload = await get(url, { method: "POST", redirect: "error", headers: { Accept: "text/x-component", "Content-Type": "text/plain;charset=UTF-8", "Next-Action": control.actionId }, body: JSON.stringify([etf]) }, "text/x-component");
          const text = decodeGlobalXDownload(payload);
          parsed = { ...parseGlobalXPublicHoldings(text, control), fundName: fund.name, dateSourceUrl: url };
          const after = new TextDecoder().decode(await get(fund.url)), afterControl = discoverGlobalXDownload(after, etf);
          if (afterControl.asOf !== control.asOf) throw new Error("Global X holdings date changed during download");
          const confirmed = parseGlobalXPublicHoldings(text, afterControl);
          if (confirmed.symbols.join("\0") !== parsed.symbols.join("\0")) throw new Error("Global X equity membership changed during download");
          bytes = Buffer.from(text); datePages = [page, after];
        }
        extension = "csv";
      } else if (fund.issuer === "spdr") {
        if (url !== `https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-${etf.toLowerCase()}.xlsx`) throw new Error("Unexpected SPDR source URL");
        bytes = await get(url); parsed = parseSPDRHoldings(bytes, etf); extension = "xlsx";
      } else {
        throw new Error("Issuer is not enabled for automated holdings collection");
      }
      if (parsed.asOf > new Date().toISOString().slice(0, 10)) throw new Error("Issuer holdings date is in the future");
      const retrievedAt = new Date().toISOString();
      const sha256 = createHash("sha256").update(bytes).digest("hex"), rawFile = join(cache, `${etf}-${parsed.asOf}-${sha256.slice(0, 12)}.${extension}`);
      writeFileSync(rawFile, bytes);
      const dateEvidenceFiles = datePages.map((page, i) => {
        const f = join(cache, `${etf}-${parsed.asOf}-${randomUUID()}-${i ? "after" : "before"}.html`);
        writeFileSync(f, page); return f;
      });
      sources.push({ ...parsed, etf, issuer: fund.issuer, sourceUrl: url, retrievedAt, sha256, rawFile, ...(dateEvidenceFiles.length ? { dateEvidenceFiles } : {}) });
    } catch (e) {
      if (!fund.optional && !options.allowUnavailable) throw e;
      const reason = e instanceof Error ? e.message : "Issuer download unavailable";
      errors[etf] = reason;
      // Keep a complete prior source only for the same reviewed issuer/route. A
      // failed optional refresh can never shrink a previously valid basket.
      const old = (Array.isArray(previous?.sources) ? previous.sources : []).find(s => s && s.etf === etf && s.issuer === fund.issuer && realDate(s.asOf) && Array.isArray(s.symbols) && s.symbols.length && s.symbols.every(t => typeof t === "string" && /^[A-Z]{1,5}(?:[./][A-Z])?$/.test(t))
        && (fund.issuer === "roundhill" ? /^https:\/\/www\.roundhillinvestments\.com\/assets\/data\/FilepointRoundhill\.40RU\.RU_Holdings_\d{8}\.csv$/.test(s.sourceUrl)
          : fund.issuer === "globalx" ? s.sourceUrl === fund.url.replace(/\/$/, "") || new RegExp(`^https://assets\\.globalxetfs\\.com/funds/holdings/${etf.toLowerCase()}_full-holdings_\\d{8}\\.csv$`).test(s.sourceUrl) : s.sourceUrl === fund.url));
      if (old) sources.push(old);
      else unavailable[etf] = reason;
    }
  }
  const result = assembleThemes(mapping, sources, new Date().toISOString(), unavailable), dir = join(dataDir, "sources");
  if (Object.keys(errors).length) result.refreshErrors = errors;
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(result, null, 2) + "\n");
  renameSync(temp, file);
  return result;
}

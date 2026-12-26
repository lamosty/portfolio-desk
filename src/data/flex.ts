import { politeFetch, DESK_USER_AGENT } from "./polite-http";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SaxesParser } from "saxes";
import { config, secret } from "../config";
import { requireProviderAccess } from "./access";
import { outboundIdentity } from "./outbound-identity";
import { flexPredecessors, publicFlexPath, type FlexPredecessor } from "./flex-accounts";
import { establishedAccount, readingFillInstant, statementDate } from "./account-readings";
import { sessionClock } from "./volume";
import type { OriginalReport } from "../calc/standing-plan-evidence";
import { reportObservationAt } from "../calc/standing-plan-evidence";

// Desk-owned statements first; legacy OML files remain a per-file fallback.
type FlexKind = "account" | "trades";
const statementName = (kind: FlexKind) => kind === "account" ? "latest.xml" : "trades-latest.xml";
const statementFile = (name: string) => {
  const own = join(config().dataDir, "flex", name);
  return existsSync(own) ? own : join(config().omlDir, "data", name);
};

/** Reporting days only: a fetch timestamp cannot establish coverage. */
function reportingDate(value: string | undefined): string | undefined {
  if (!value || !/^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(value)) return undefined;
  const day = statementDate(value);
  try { return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day ? day : undefined; }
  catch { return undefined; }
}

/** Report omitted native sections; their absence is not a zero flow or reconstructed NAV. */
export function flexMissingSections(xml: string): string[] {
  return [
    ...(!/<CashTransactions\b/.test(xml) ? ["Cash Transactions"] : []),
    ...(!/<ChangeInNAV\b/.test(xml) ? ["Change in NAV"] : []),
  ];
}

// Validate the whole document before touching last-good files. Empty positions/trades and
// omitted optional sections are valid; an empty/misnested statement envelope is not.
export function validFlexStatement(xml: string): boolean {
  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  let containers = 0, statements = 0, count: string | undefined;
  parser.on("doctype", () => { throw new Error("Flex statements do not use DTDs."); });
  parser.on("opentag", (tag) => {
    const depth = stack.length;
    if ((depth === 0 && tag.name !== "FlexQueryResponse")
      || (depth === 1 && tag.name !== "FlexStatements")
      || (depth === 2 && tag.name !== "FlexStatement")
      || (depth >= 3 && ["FlexQueryResponse", "FlexStatements", "FlexStatement"].includes(tag.name)))
      throw new Error("Invalid Flex statement envelope.");
    if (depth === 1) { containers++; count = tag.attributes.count; }
    if (depth === 2) statements++;
    stack.push(tag.name);
  });
  parser.on("closetag", () => { stack.pop(); });
  const envelopeText = (text: string) => {
    if (stack.length <= 2 && text.trim()) throw new Error("Unexpected envelope text.");
  };
  parser.on("text", envelopeText);
  parser.on("cdata", envelopeText);
  try {
    parser.write(xml).close(); // Default parser error handler throws on malformed XML.
    return containers === 1 && statements > 0
      && (count === undefined || (/^\d+$/.test(count) && Number(count) === statements));
  } catch { return false; } // Never include parser messages/provider content in errors.
}

export type FlexResponse = { kind: FlexKind; step: string; attempt: number; at: string; status: string; code?: string };
type FlexWorker = { pollPending: true; onResponse?: (response: FlexResponse) => void;
  /** Private saved reference for collection only; never returned in status or tool output. */
  reference?: string; onReference?: (reference: string) => void };
/** One generation request. Only the detached worker polls 1019 using the same reference. */
export async function fetchFlex(kind: FlexKind = "account", signal?: AbortSignal, worker?: FlexWorker) {
  requireProviderAccess("IBKR");
  const token = secret("FLEX_TOKEN"), query = secret(kind === "account" ? "FLEX_QUERY_ID" : "FLEX_TRADES_QUERY_ID");
  if (!token || !query) throw new Error(`Flex ${kind}: configure FLEX_TOKEN and ${kind === "account" ? "FLEX_QUERY_ID" : "FLEX_TRADES_QUERY_ID"}.`);
  const base = "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/";
  let retrievalDeadline: number | undefined, retrievalAttempt = 0;
  const request = async (step: string, q: string) => {
    const attempt = step === "GetStatement" ? ++retrievalAttempt : 1;
    const record = (status: string, code?: string) => worker?.onResponse?.({ kind, step, attempt, at: new Date().toISOString(), status, ...(code ? { code } : {}) });
    const url = new URL(step, base); url.search = new URLSearchParams({ t: token, q, v: "3" }).toString();
    // Tokens travel only to the fixed IBKR origin. Never echo a provider body, URL or exception.
    try {
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(30_000, retrievalDeadline === undefined ? 30_000 : retrievalDeadline - Date.now())));
      const res = await politeFetch(url, { headers: { "User-Agent": outboundIdentity(DESK_USER_AGENT, "Flex User-Agent"), Accept: "application/xml" }, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!res.ok) { record("http_error", String(res.status)); throw new Error("HTTP failure"); }
      const xml = await res.text(), code = errorCode(xml);
      record(code || /<Status>\s*Fail\s*<\/Status>/i.test(xml) ? "failed" : step === "SendRequest" ? "success" : "received", code);
      return xml;
    } catch { throw new Error(`Flex ${kind} ${step}: request failed; existing statements retained.`); }
  };
  const errorCode = (xml: string) => xml.match(/<ErrorCode>\s*(\d{4})\s*<\/ErrorCode>/)?.[1];
  const check = (xml: string, step: string) => {
    const code = errorCode(xml);
    if (code || /<Status>\s*Fail\s*<\/Status>/i.test(xml))
      throw new Error(`Flex ${kind} ${step}: IBKR error ${code ?? "unknown"}${code === "1019" ? " (statement generation in progress; try a later explicit fetch)" : ""}; existing statements retained.`);
  };
  const generate = async () => {
    const sent = await request("SendRequest", query); check(sent, "SendRequest");
    const reference = sent.match(/<ReferenceCode>\s*(\d+)\s*<\/ReferenceCode>/)?.[1];
    if (!/<Status>\s*Success\s*<\/Status>/i.test(sent) || !reference) throw new Error(`Flex ${kind}: missing successful reference; existing statements retained.`);
    worker?.onReference?.(reference);
    return reference;
  };
  if (worker?.reference !== undefined && (kind !== "trades" || !/^\d{1,100}$/.test(worker.reference)))
    throw new Error("Flex trades: invalid private collection reference; existing statements retained.");
  let reference = worker?.reference ?? await generate();
  // Fixed IBKR origin, never the response URL. Keep the existing cold-generation waits.
  // One later retrieval after a pending 1019, 30s later. The morning never regenerates;
  // collection may replace one explicitly invalid reference, within the same deadline.
  // https://www.interactivebrokers.com/docs/web-api/flex-web-service/error-codes
  // https://www.interactivebrokers.com/docs/web-api/flex-web-service/using-flex-web-service/retrieve-the-report
  if (worker) retrievalDeadline = Date.now() + 600_000;
  const wait = (ms: number) => new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); reject(new Error(`Flex ${kind}: refresh deadline exceeded; existing statements retained.`)); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
  if (!worker?.reference) await wait(kind === "trades" ? 120_000 : 15_000);
  let xml: string;
  let regenerated = false, referenceAttempts = 0;
  const stillGenerating = () => new Error(`Flex ${kind}: statement still being generated after one later check (IBKR 1019); existing ${kind === "trades" ? "trade record" : "statement"} retained.${worker?.onReference ? " Saved request can be collected later." : " No automatic retry today."}`);
  while (true) {
    if (retrievalDeadline !== undefined && Date.now() >= retrievalDeadline) throw stillGenerating();
    xml = await request("GetStatement", reference);
    referenceAttempts++;
    // 1017 is IBKR's invalid/expired-reference response. Pending, pacing, auth and
    // transport errors never authorize another generation request.
    if (worker?.reference && errorCode(xml) === "1017" && !regenerated) {
      regenerated = true; reference = await generate(); referenceAttempts = 0;
      await wait(120_000); continue;
    }
    if (!worker || errorCode(xml) !== "1019") { check(xml, "GetStatement"); break; }
    if (referenceAttempts >= 2) throw stillGenerating();
    await wait(Math.min(30_000, Math.max(0, retrievalDeadline! - Date.now())));
  }
  if (!validFlexStatement(xml))
    throw new Error(`Flex ${kind}: response is not a complete XML statement; existing statements retained.`);
  const incoming = parseFlexPositions(xml), portfolio = flexPositions();
  const tradeFile = statementFile(statementName("trades"));
  const tradeReport = existsSync(tradeFile) ? parseFlexPositions(readFileSync(tradeFile, "utf8")) : undefined;
  const retained = kind === "account" ? portfolio : tradeReport;
  // A retained trade-only store already establishes scope. Neither query may replace a
  // conflicting book and then use that replacement to authorize the other query.
  const retainedAccounts = new Set([portfolio?.account, tradeReport?.account].filter((id): id is string => !!id));
  if (retainedAccounts.size > 1)
    throw new Error(`Flex ${kind}: retained report account identities conflict; existing statements retained.`);
  const expected = establishedAccount([...retainedAccounts][0]);
  // Inspect actual attributes, never comment/CDATA text, including position/trade row identities.
  const identities = new Set<string>(), currencies = new Set<string>(), evidence = new SaxesParser({ xmlns: false });
  evidence.on("opentag", tag => {
    if (tag.attributes.accountId) identities.add(tag.attributes.accountId);
    if (["FlexStatement", "AccountInformation"].includes(tag.name) && tag.attributes.currency) currencies.add(tag.attributes.currency);
  });
  evidence.write(xml).close(); // The complete document already passed validation above.
  if (!incoming.account || identities.size !== 1 || !identities.has(incoming.account))
    throw new Error(`Flex ${kind}: report account identity is missing or ambiguous; existing statements retained.`);
  if (expected && incoming.account !== expected)
    throw new Error(`Flex ${kind}: account identity does not match established account; existing statements retained.`);
  if (currencies.size > 1)
    throw new Error(`Flex ${kind}: report base currency is inconsistent; existing statements retained.`);
  // A same-account trade report can establish base currency before the first portfolio.
  const prior = [portfolio, retained, tradeReport].find(r => r && r.account === incoming.account && r.baseCurrency);
  if (prior?.baseCurrency && incoming.baseCurrency && prior.baseCurrency !== incoming.baseCurrency)
    throw new Error(`Flex ${kind}: base currency conflicts with retained account evidence; existing statements retained.`);
  const returnedThrough = reportingDate(incoming.asOf), retainedThrough = reportingDate(retained?.asOf);
  if (kind === "trades" && !returnedThrough)
    throw new Error("Flex trades: reporting end date is missing or invalid; trade coverage is unknown; existing statements retained.");
  if (returnedThrough && retainedThrough && returnedThrough < retainedThrough)
    throw new Error(`Flex ${kind}: returned report did not advance coverage: ${returnedThrough} is older than retained ${retainedThrough}; existing statements retained.`);
  const fetchedAt = new Date().toISOString(), missingSections = flexMissingSections(xml);
  const dir = join(config().dataDir, "flex"), name = statementName(kind);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name), temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, xml, { mode: 0o600 }); renameSync(temp, file);
  writeFileSync(`${file}.meta.json`, JSON.stringify({ fetchedAt, missingSections }), { mode: 0o600 });
  if (kind === "account") archiveDailyStatement(dir, xml);
  return { kind, fetchedAt, missingSections };
}

/** A one-day account statement is the only record of that day's ending value, and the next
 *  refresh replaces latest.xml: keep a dated copy beside the history files, never replacing one. */
export function archiveDailyStatement(flexDir: string, xml: string) {
  const period = attrs(xml.match(/<FlexStatement\b[^>]*>/)?.[0] ?? "");
  if (!/^\d{8}$/.test(period.fromDate ?? "") || period.fromDate !== period.toDate) return undefined;
  const history = join(flexDir, "history"), file = join(history, `account-${period.fromDate}-${period.toDate}.xml`);
  if (existsSync(file)) return undefined;
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, xml, { mode: 0o600 }); renameSync(temp, file);
  return file;
}

const attrs = (tag: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]!] = m[2]!;
  return out;
};

const num = (s: string | undefined) => (s === undefined || s === "" || !Number.isFinite(Number(s)) ? undefined : Number(s));

export type FlexPosition = {
  symbol: string;
  conId?: number;
  multiplier?: number;
  description: string;
  assetClass: string;
  currency: string;
  fxRateToBase?: number;
  quantity: number;
  markPrice?: number;
  pricingDate?: string;
  weightPct?: number;
  valueBase?: number;
  avgCost?: number;
  unrealizedPct?: number;
  option?: { underlying: string; right: string; strike: number; expiry: string; multiplier: number };
};

export type FlexPositions = { account?: string; asOf: string; generatedAt: string; baseCurrency?: string; positions: FlexPosition[]; cashBase?: number; navBase?: number };

export function flexPositions(dataDir?: string): FlexPositions | undefined {
  const file = dataDir ? join(dataDir, "flex", "latest.xml") : statementFile("latest.xml");
  if (!existsSync(file)) return undefined;
  return parseFlexPositions(readFileSync(file, "utf8"));
}

export function parseFlexPositions(xml: string): FlexPositions {
  const stmt = attrs(xml.match(/<FlexStatement [^>]*>/)?.[0] ?? "");
  const info = attrs(xml.match(/<AccountInformation\b[^>]*>/)?.[0] ?? "");
  const statements = [...xml.matchAll(/<FlexStatement\b[^>]*>/g)];
  const identities = new Set([...xml.matchAll(/<(?:FlexStatement|AccountInformation)\b[^>]*>/g)]
    .map(m => attrs(m[0]).accountId).filter((id): id is string => !!id));
  // Do not certify a mixed/multi-statement book as belonging to its first account.
  const account = statements.length === 1 && identities.size === 1 ? [...identities][0] : undefined;
  const asOf = reportingDate(stmt.toDate);
  const positions = parsePositionRows([...xml.matchAll(/<OpenPosition [^>]*\/>/g)].map((m) => attrs(m[0])), asOf);
  const cashTag = [...xml.matchAll(/<CashReportCurrency [^>]*\/>/g)].map((m) => attrs(m[0])).find((r) => r.currency === "BASE_SUMMARY");
  const cashBase = num(cashTag?.endingCash);
  const navBase = positions.every((p) => p.valueBase !== undefined && p.pricingDate === asOf) && cashBase !== undefined
    ? positions.reduce((a, p) => a + p.valueBase!, 0) + cashBase
    : undefined;
  // Weights come from values, not IBKR's percentOfNAV, which reads 100 for option positions.
  for (const p of positions) p.weightPct = navBase && p.valueBase !== undefined ? Math.round((p.valueBase / navBase) * 10_000) / 100 : undefined;
  return { account, asOf: stmt.toDate ?? "", generatedAt: stmt.whenGenerated ?? "", baseCurrency: info.currency || stmt.currency || undefined, positions, cashBase, navBase };
}

function parsePositionRows(rows: Record<string, string>[], asOf?: string): FlexPosition[] {
  const summary = rows.some((r) => r.levelOfDetail === "SUMMARY") ? rows.filter((r) => r.levelOfDetail === "SUMMARY") : rows;
  return summary.map((r) => {
    const qty = num(r.position) ?? 0;
    const cost = num(r.costBasisMoney);
    const pnl = num(r.fifoPnlUnrealized);
    // Missing row dates inherit the report day, as in flexClosingPositions. Explicit
    // dates must be valid and cannot put a mark beyond the statement's coverage.
    const rowDate = r.reportDate ? reportingDate(r.reportDate) : asOf;
    const pricingDate = rowDate && asOf && rowDate <= asOf ? rowDate : undefined;
    return {
      symbol: r.symbol ?? "",
      ...(num(r.conid) !== undefined ? { conId: num(r.conid) } : {}),
      ...(num(r.multiplier) !== undefined ? { multiplier: num(r.multiplier) } : {}),
      description: r.description ?? "",
      assetClass: r.assetCategory ?? "",
      currency: r.currency ?? "",
      fxRateToBase: r.fxRateToBase?.trim() ? num(r.fxRateToBase) : undefined,
      quantity: qty,
      pricingDate,
      markPrice: pricingDate && r.markPrice?.trim() ? num(r.markPrice) : undefined,
      valueBase: pricingDate && num(r.positionValue) !== undefined && (num(r.fxRateToBase) ?? 0) > 0 ? num(r.positionValue)! * num(r.fxRateToBase)! : undefined,
      avgCost: num(r.costBasisPrice),
      unrealizedPct: cost && pnl !== undefined ? Math.round((pnl / Math.abs(cost)) * 1000) / 10 : undefined,
      ...(r.assetCategory === "OPT"
        ? { option: { underlying: r.underlyingSymbol ?? "", right: r.putCall ?? "", strike: num(r.strike) ?? 0, expiry: r.expiry ?? "", multiplier: num(r.multiplier) ?? 100 } }
        : {}),
    };
  });
}

export type FlexTrade = {
  /** Native transaction identity; closed-lot IDs identify openings and are not deduplicated. */
  transactionID?: string;
  /** Signed broker commission. Older statements omit its separate currency field. */
  fees?: number;
  commissionCurrency?: string;
  assignmentCash?: number;
  /** Missing or invalid original fields that disqualify a row from session P&L. */
  executionIssues?: string[];
  /** Verified account and report date for this row's close and conversion rate. */
  pricingDate?: string;
  fxBaseCurrency?: string;
  modelScoped?: true;
  time?: string;
  closePrice?: number;
  multiplier?: number;
  putCall?: "C" | "P";
  strike?: number;
  expiry?: string;
  action?: "trade" | "bust" | "correction";
  cancelsExecId?: string;
  assignmentLeg?: boolean;
  account?: string;
  /** Safe provenance for public record consumers; account itself stays private. */
  accountLabel?: string;
  conId?: number;
  /** Broker execution-day conversion into the statement account base currency. */
  fxRateToBase?: number;
  /** Native IB execution ID, shared with live execution reads (not an order/trade ID). */
  execId?: string;
  date: string;
  symbol: string;
  /** Underlying for options, else the symbol itself. */
  underlying: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  currency: string;
  assetClass: string;
  description: string;
  /** Realized P&L of this execution in base currency (FIFO), 0 for opening trades. */
  realizedBase: number;
  realizedAvailable?: boolean;
  openClose?: string;
  lotDetailAvailable?: boolean;
};

/** A broker-matched closed FIFO lot, not an inferred buy/sell pair. */
export type ClosedLot = {
  account?: string;
  accountLabel?: string;
  conId?: number;
  currency?: string;
  date: string;
  opened?: string;
  symbol: string;
  assetClass: string;
  side: "BUY" | "SELL";
  realizedBase?: number;
  returnPct?: number;
  quantity?: number;
  costBase?: number;
};

const tradeDay = (s: string | undefined) => (s ?? "").replace(/^(\d{4})(\d{2})(\d{2}).*$/, "$1-$2-$3").slice(0, 10);
const finite = (s: string | undefined) => { const n = num(s); return n !== undefined && Number.isFinite(n) ? n : undefined; };

function flexExecutionTime(value?: string) {
  if (!value) return undefined;
  const explicit = readingFillInstant({ time: value });
  if (explicit) return explicit;
  // The desk's Activity reports use IBKR's Eastern trade clock and default compact date/time.
  const local = value.match(/^(\d{4})-?(\d{2})-?(\d{2})[;, ]?(\d{2}):?(\d{2}):?(\d{2})$/);
  if (!local) return undefined;
  const [, y, m, d, h, min, s] = local;
  return readingFillInstant({ time: `${y}${m}${d} ${h}:${min}:${s} America/New_York` }) ?? undefined;
}

const accountRow = (r: Record<string, string>, account?: string) => !r.model && (!r.accountId || r.accountId === account);
const externalCashType = /^(deposits[ /&]+withdrawals|deposits|withdrawals|deposit|withdrawal|transfers?|internal transfers?|external transfers?)$/i;
const incomeOrFees = /(dividend|interest|fee|tax|commission|payment in lieu)/i;

type CashActivity = {
  from: string; through: string; complete: boolean;
  rows: { day?: string; at?: string; positionTransfer?: true }[];
};

function parseCashActivity(xml: string, account: string): CashActivity | undefined {
  const stmt = attrs(xml.match(/<FlexStatement\b[^>]*>/)?.[0] ?? "");
  const from = reportingDate(stmt.fromDate), through = reportingDate(stmt.toDate);
  if (!from || !through || from > through) return undefined;
  let complete = /<CashTransactions\b/.test(xml);
  const rows: CashActivity["rows"] = [];
  for (const m of xml.matchAll(/<(CashTransaction|Transfer)\b[^>]*>/g)) {
    const r = attrs(m[0]), transfer = m[1] === "Transfer";
    if (!accountRow(r, account)) continue;
    const kind = r.type?.trim() ?? "";
    if (!transfer && (r.levelOfDetail === "SUMMARY" || !externalCashType.test(kind) && !incomeOrFees.test(kind))) complete = false;
    if (!transfer && !externalCashType.test(kind)) continue;
    const at = r.levelOfDetail !== "SUMMARY" ? flexExecutionTime(r.dateTime) : undefined;
    const day = at ? sessionClock(at).date : reportingDate(tradeDay(r.dateTime || r.date || r.reportDate));
    rows.push({ ...(day && day >= from && day <= through ? { day, at } : {}), ...(transfer && r.symbol ? { positionTransfer: true } : {}) });
  }
  return { from, through, complete, rows };
}

type FlexCashEvent = {
  account?: string; date: string; kind: "financing" | "assignment"; amount: number; currency: string;
  source: "cash_transaction" | "assignment_proceeds"; symbol?: string;
};

function parseFlexCashEvents(xml: string, account?: string): FlexCashEvent[] {
  const out: FlexCashEvent[] = [];
  for (const m of xml.matchAll(/<(CashTransaction|OptionEAE)\b[^>]*\/>/g)) {
    const r = attrs(m[0]);
    if (r.levelOfDetail === "SUMMARY" || r.model) continue;
    const assignmentProceeds = m[1] === "OptionEAE";
    const type = r.type ?? "";
    const kind = assignmentProceeds ? r.transactionType === "Assignment" ? "assignment" : undefined
      : /^(?:option )?assignments?$/i.test(type) ? "assignment"
      : /^(?:broker interest(?: paid| received| paid and received)?|(?:margin|debit|credit|short stock|stock loan) interest(?: paid| received)?|(?:stock borrow|financing) fees?)$/i.test(type) ? "financing" : undefined;
    const amount = finite(assignmentProceeds ? r.proceeds : r.amount);
    const date = reportingDate(tradeDay(r.dateTime || r.date || r.reportDate));
    if (kind && date && amount !== undefined && r.currency) out.push({ account: r.accountId || account, date, kind, amount, currency: r.currency,
      source: assignmentProceeds ? "assignment_proceeds" : "cash_transaction", ...(r.symbol ? { symbol: r.symbol } : {}) });
  }
  return out;
}

const pnlBase = (r: Record<string, string>) => {
  const pnl = finite(r.fifoPnlRealized), fx = finite(r.fxRateToBase);
  return pnl !== undefined && fx !== undefined && fx > 0 ? pnl * fx : undefined;
};

export type FlexTransfer = {
  account: string; date: string; direction: "IN" | "OUT" | "UNKNOWN"; type: string; transactionID?: string;
  counterpartAccount?: string; counterpartLast3?: string; symbol: string; quantity?: number;
  conId?: number; currency: string; assetClass: string;
};

/** Native transfers remain private. A suffix alone never identifies a destination account. */
export function parseFlexTransfers(xml: string): FlexTransfer[] {
  const statement = attrs(xml.match(/<FlexStatement [^>]*>/)?.[0] ?? "");
  return [...xml.matchAll(/<Transfer\b[^>]*\/>/g)].map(m => {
    const r = attrs(m[0]), direction = (r.direction ?? r.inOut ?? "").toUpperCase();
    const counterpart = r.account || r.counterpartyAccount || r.counterpartyAccountId || r.counterpartAccount || r.transferAccount || undefined;
    return { account: r.accountId || statement.accountId || "", date: tradeDay(r.date || r.reportDate || r.dateTime),
      direction: /^(IN|INBOUND|RECEIVE|RECEIVED)$/.test(direction) ? "IN" as const : /^(OUT|OUTBOUND|DELIVER|DELIVERED)$/.test(direction) ? "OUT" as const : "UNKNOWN" as const,
      type: r.type ?? "", ...(r.transactionID ? { transactionID: r.transactionID } : {}), counterpartAccount: counterpart, counterpartLast3: counterpart?.slice(-3),
      symbol: r.symbol ?? "", quantity: finite(r.quantity) === undefined ? undefined : Math.abs(finite(r.quantity)!),
      conId: finite(r.conid), currency: r.currency ?? "", assetClass: r.assetCategory ?? "" };
  });
}

export type FlexNavRow = { account: string; date: string; reportingDay: string; value: number; currency: string; source: string };
export type FlexCorporateAction = { account: string; date: string; reportingDay: string; symbol: string; conId?: number; currency: string; assetClass: string; ratio?: number; actionID?: string };

/** Only dated native NAV endpoints and explicit share splits enter the descriptive pack. */
export function parseFlexPackEvidence(xml: string): { navRows?: FlexNavRow[]; corporateActions?: FlexCorporateAction[] } {
  const stmt = attrs(xml.match(/<FlexStatement [^>]*>/)?.[0] ?? ""), info = attrs(xml.match(/<AccountInformation\b[^>]*>/)?.[0] ?? "");
  const currency = info.currency || stmt.currency, navRows: FlexNavRow[] = [], corporateActions: FlexCorporateAction[] = [];
  for (const m of xml.matchAll(/<ChangeInNAV\b[^>]*>/g)) {
    const r = attrs(m[0]), through = reportingDate(tradeDay(r.reportDate || r.date || r.toDate || stmt.toDate)), from = reportingDate(tradeDay(r.fromDate || r.reportDate || r.date || stmt.fromDate));
    if (!currency || !through || !from || from > through || !accountRow(r, stmt.accountId) || r.currency && ![currency, "BASE_SUMMARY"].includes(r.currency)) continue;
    for (const [date, value, endpoint] of [[nextDay(from, -1), finite(r.startingValue), "starting value"], [through, finite(r.endingValue), "ending value"]] as const) {
      if (value !== undefined && value > 0) navRows.push({ account: r.accountId || stmt.accountId || "", date, reportingDay: endpoint === "starting value" ? from : through, value, currency, source: `Native Flex Change in NAV ${endpoint}` });
    }
  }
  const seen = new Set<string>();
  for (const m of xml.matchAll(/<CorporateAction\b[^>]*\/>/g)) {
    const r = attrs(m[0]);
    // IBKR's TIPS principalAdjustFactor is not a share split ratio.
    // https://www.ibkrguides.com/reportingreference/reportguide/corporate%20actionsfq.htm
    if (!["FS", "RS", "FI", "SPLIT"].includes((r.type ?? "").toUpperCase()) || r.levelOfDetail === "SUMMARY") continue;
    const date = reportingDate(tradeDay(r.dateTime || r.date || r.reportDate)), reportingDay = reportingDate(tradeDay(r.reportDate || r.date || r.dateTime));
    if (!date || !reportingDay) continue;
    const text = (r.actionDescription || r.description || "").match(/SPLIT\s*\(?\s*([\d,.]+)\s+FOR\s+([\d,.]+)/i);
    const a = text ? Number(text[1]!.replaceAll(",", "")) : undefined, b = text ? Number(text[2]!.replaceAll(",", "")) : undefined;
    const ratio = a && b && a > 0 && b > 0 ? a / b : finite(r.splitRatio);
    const identity = JSON.stringify([r.accountId || stmt.accountId, date, r.conid || r.symbol, r.actionID || "", ratio]);
    if (seen.has(identity)) continue; seen.add(identity);
    corporateActions.push({ account: r.accountId || stmt.accountId || "", date, reportingDay, symbol: r.symbol || "", conId: finite(r.conid), currency: r.currency || "", assetClass: r.assetCategory || "",
      ...(ratio && ratio > 0 ? { ratio } : {}), ...(r.actionID ? { actionID: r.actionID } : {}) });
  }
  return { ...(navRows.length ? { navRows } : {}), ...(corporateActions.length ? { corporateActions } : {}) };
}

/** Preserve native closed-lot outcomes separately: executions and lots must never be added together. */
function parseTradeRows(xml: string) {
  const stmt = attrs(xml.match(/<FlexStatement [^>]*>/)?.[0] ?? "");
  const info = attrs(xml.match(/<AccountInformation\b[^>]*>/)?.[0] ?? "");
  const from = reportingDate(stmt.fromDate), through = reportingDate(stmt.toDate);
  const baseCurrency = info.currency || stmt.currency;
  const rows = [...xml.matchAll(/<(?:Lot|Trade) [^>]*\/>/g)].map((m) => attrs(m[0]));
  const executions = rows.filter((r) => r.levelOfDetail === "EXECUTION" || !r.levelOfDetail);
  const executionRows = new Set(executions);
  // Closed-lot transaction IDs refer to the opening trade, not the sale. Validate the native
  // detail block by account, instrument, closing timestamp, side, quantity and reported P&L.
  const detail = new Map<Record<string, string>, Record<string, string>[]>();
  let parent: Record<string, string> | undefined;
  for (const r of rows) {
    if (executionRows.has(r)) { parent = r; detail.set(r, []); }
    else if (parent && r.levelOfDetail === "CLOSED_LOT" && ["accountId", "symbol", "tradeDate", "dateTime", "buySell", "currency"].every((k) => r[k] === parent![k])) detail.get(parent)!.push(r);
  }
  const lotDetailAvailable = (r: Record<string, string>) => {
    const ls = detail.get(r) ?? [], qty = finite(r.quantity), pnl = finite(r.fifoPnlRealized);
    return ls.length > 0 && qty !== undefined && pnl !== undefined && ls.every((l) => finite(l.quantity) !== undefined && finite(l.fifoPnlRealized) !== undefined)
      && Math.abs(Math.abs(qty) - ls.reduce((a, l) => a + Math.abs(finite(l.quantity)!), 0)) < 1e-6
      && Math.abs(pnl - ls.reduce((a, l) => a + finite(l.fifoPnlRealized)!, 0)) < 0.01;
  };
  const executionIssues = (r: Record<string, string>) => {
    const price = finite(r.tradePrice), quantity = finite(r.quantity);
    const missing = [r.buySell !== "BUY" && r.buySell !== "SELL" ? "side" : undefined,
      !r.tradePrice?.trim() || price === undefined || price < 0 || (price === 0 && r.assetCategory !== "OPT") ? "price" : undefined,
      !r.quantity?.trim() || !quantity ? "quantity" : undefined,
      !r.symbol?.trim() ? "symbol" : undefined,
      !/^[A-Z]{3}$/.test(r.currency ?? "") ? "currency" : undefined,
      !r.assetCategory?.trim() ? "asset class" : undefined].filter((field): field is string => field !== undefined);
    return missing.length ? missing : undefined;
  };
  const trades: FlexTrade[] = executions.map((r): FlexTrade => {
    const time = flexExecutionTime(r.dateTime), day = reportingDate(r.tradeDate);
    const pricingDate = day && from && through && from <= day && day <= through && accountRow(r, stmt.accountId)
      && (!r.reportDate || reportingDate(r.reportDate) === day)
      && (!r.dateTime || time && sessionClock(time).date === day) ? day : undefined;
    const codes = (r.notes || r.code || "").split(/[;,\s]+/).filter(Boolean);
    const isBust = Boolean((r.transactionType && /cancel|bust/i.test(r.transactionType))
      || codes.some(c => c === "Ca" || /^cancel$|^bust$/i.test(c)));
    const isCorr = !isBust && Boolean((r.transactionType && /correct/i.test(r.transactionType))
      || codes.some(c => c === "Co" || /^correction$/i.test(c)));
    const action: FlexTrade["action"] = isBust ? "bust" : isCorr ? "correction" : undefined;
    const cancelsExecId = r.origExecID || r.cancelsExecId || r.origTransactionID || r.relatedTransactionID || undefined;
    const putCall = r.putCall === "C" || r.putCall === "P" ? r.putCall : undefined;
    const strike = finite(r.strike);
    const expiry = normDate(r.expiry) ?? undefined;
    const assignmentLeg = codes.includes("A") || undefined;
    return {
      ...(r.transactionID ? { transactionID: r.transactionID } : {}),
      ...(r.ibExecID ? { execId: r.ibExecID } : {}),
      account: r.accountId || stmt.accountId, conId: finite(r.conid), fxRateToBase: finite(r.fxRateToBase),
      ...(pricingDate ? { pricingDate, fxBaseCurrency: baseCurrency } : {}),
      ...(r.model ? { modelScoped: true } : {}),
      date: tradeDay(r.tradeDate), symbol: r.symbol ?? "", underlying: r.underlyingSymbol || r.symbol || "",
      side: r.buySell === "SELL" ? "SELL" : "BUY", quantity: Math.abs(finite(r.quantity) ?? 0),
      price: finite(r.tradePrice) ?? 0, currency: r.currency ?? "", assetClass: r.assetCategory ?? "",
      description: r.description ?? "", realizedBase: pnlBase(r) ?? 0,
      executionIssues: executionIssues(r),
      ...(r.ibCommission?.trim() && finite(r.ibCommission) !== undefined ? { fees: finite(r.ibCommission) } : {}),
      ...(r.ibCommissionCurrency ? { commissionCurrency: r.ibCommissionCurrency } : {}),
      ...(time ? { time } : {}),
      ...(r.closePrice?.trim() && finite(r.closePrice) !== undefined ? { closePrice: finite(r.closePrice) } : {}),
      ...(finite(r.multiplier) !== undefined ? { multiplier: finite(r.multiplier) } : {}),
      ...(putCall ? { putCall } : {}),
      ...(strike !== undefined ? { strike } : {}),
      ...(expiry ? { expiry } : {}),
      ...(action ? { action } : {}),
      ...(cancelsExecId ? { cancelsExecId } : {}),
      ...(assignmentLeg ? { assignmentLeg: true, assignmentCash: finite(r.netCash) ?? finite(r.proceeds) } : {}),
      realizedAvailable: pnlBase(r) !== undefined, openClose: r.openCloseIndicator,
      lotDetailAvailable: r.openCloseIndicator === "C" ? lotDetailAvailable(r) : undefined,
    };
  }).sort((a, b) => b.date.localeCompare(a.date));
  const closedLots: ClosedLot[] = rows.filter((r) => r.levelOfDetail === "CLOSED_LOT" && r.openCloseIndicator === "C")
    .map((r) => {
      const cost = finite(r.cost), pnl = finite(r.fifoPnlRealized);
      return { account: r.accountId || stmt.accountId, conId: finite(r.conid), currency: r.currency, date: tradeDay(r.tradeDate), opened: tradeDay(r.openDateTime) || undefined,
        symbol: r.symbol ?? "", assetClass: r.assetCategory ?? "", side: r.buySell === "SELL" ? "SELL" : "BUY",
        realizedBase: pnlBase(r), returnPct: cost && pnl !== undefined ? pnl / Math.abs(cost) * 100 : undefined,
        ...(finite(r.quantity) !== undefined ? { quantity: Math.abs(finite(r.quantity)!) } : {}),
        ...(cost && finite(r.fxRateToBase) !== undefined ? { costBase: Math.abs(cost * finite(r.fxRateToBase)!) } : {}) };
    });
  const transfers = parseFlexTransfers(xml);
  const cashEvents = parseFlexCashEvents(xml, stmt.accountId);
  return { account: stmt.accountId, coveredFrom: tradeDay(stmt.fromDate), coveredUntil: reportingDate(stmt.toDate) ?? "",
    firstTradeDate: trades.at(-1)?.date, trades, closedLots,
    ...(transfers.length ? { transfers } : {}), ...(cashEvents.length ? { cashEvents } : {}), ...parseFlexPackEvidence(xml) };
}

export type FlexTradeSource = { path: string; xml: string };
export type FlexCoverageGap = { from: string; to: string };
type TradeRows = ReturnType<typeof parseTradeRows>;
type TradeFile = { path: string; parsed: TradeRows; valid: boolean; account?: string; currency?: string; generatedAt: string; cashActivity?: CashActivity };
type TradeMerge = TradeRows & { firstCoveredDate?: string; accountCoverage?: { account: string; from: string; to: string; gaps: FlexCoverageGap[]; currency?: string }[]; coverageGaps?: FlexCoverageGap[]; ignoredFiles?: { path: string; reason: string }[]; mergeError?: string };

function tradeFile(path: string, xml: string): TradeFile {
  const parsed = parseTradeRows(xml), valid = validFlexStatement(xml);
  let account: string | undefined, currency: string | undefined, generatedAt = "";
  if (valid) {
    const parser = new SaxesParser({ xmlns: false }), identities = new Set<string>();
    let statements = 0;
    parser.on("opentag", tag => {
      if (tag.name === "FlexStatement") { statements++; account = tag.attributes.accountId; generatedAt = tag.attributes.whenGenerated ?? ""; currency = tag.attributes.currency; }
      if (tag.name === "AccountInformation" && tag.attributes.currency) currency = tag.attributes.currency;
      if (tag.attributes.accountId) identities.add(tag.attributes.accountId);
    });
    parser.write(xml).close();
    if (statements !== 1 || identities.size !== 1 || !account || !identities.has(account)) account = undefined;
  }
  return { path, parsed, valid, account, currency, generatedAt, ...(account ? { cashActivity: parseCashActivity(xml, account) } : {}) };
}

const nextDay = (day: string, offset = 1) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * 864e5).toISOString().slice(0, 10);

function repeatedExecutionId(trades: FlexTrade[]): boolean {
  const ids = new Set<string>();
  return trades.some(t => {
    if (!t.transactionID) return false;
    if (ids.has(t.transactionID)) return true;
    ids.add(t.transactionID); return false;
  });
}

function mergeSingleAccount(latest: TradeFile, history: TradeFile[]): TradeMerge {
  const ignoredFiles: NonNullable<TradeMerge["ignoredFiles"]> = [];
  // A broker duplicate in the rolling source is reported, never silently rewritten.
  const rollingError = repeatedExecutionId(latest.parsed.trades)
    ? "Rolling statement contains repeated execution transactionID; source rows retained unchanged." : undefined;
  const rolling = (): TradeMerge => ({ ...latest.parsed, ...(ignoredFiles.length ? { ignoredFiles } : {}), ...(rollingError ? { mergeError: rollingError } : {}) });
  const invalidAnchor = !latest.valid ? "Rolling statement is invalid; history not merged."
    : !latest.account ? "Rolling statement has no unambiguous account; history not merged."
    : !reportingDate(latest.parsed.coveredFrom) || !latest.parsed.coveredUntil || latest.parsed.coveredFrom > latest.parsed.coveredUntil
      ? "Rolling statement has no valid coverage range; history not merged." : undefined;
  if (invalidAnchor) {
    ignoredFiles.push({ path: latest.path, reason: invalidAnchor }, ...history.map(f => ({ path: f.path, reason: invalidAnchor })));
    return rolling();
  }
  const files = [latest];
  for (const file of history) {
    const p = file.parsed;
    const reason = !file.valid ? "Invalid Flex statement." : file.account !== latest.account ? "Account is not the current account or a listed predecessor, or is ambiguous."
      : !reportingDate(p.coveredFrom) || !p.coveredUntil || p.coveredFrom > p.coveredUntil ? "Invalid coverage range." : undefined;
    if (reason) ignoredFiles.push({ path: file.path, reason });
    else files.push(file);
  }
  if (rollingError) {
    ignoredFiles.push(...files.slice(1).map(f => ({ path: f.path, reason: rollingError })));
    return rolling();
  }
  if (files.length === 1) return rolling();
  // Assign whole reporting days, including empty ones: a newer empty report must replace
  // stale trades/lots just as a nonempty one does. Rolling coverage always takes precedence.
  const owners = new Map<string, TradeFile>(), through = latest.parsed.coveredUntil;
  const ranked = files.slice(1).sort((a, b) => a.parsed.coveredUntil.localeCompare(b.parsed.coveredUntil)
    || a.generatedAt.localeCompare(b.generatedAt) || a.path.localeCompare(b.path));
  for (const file of [...ranked, latest]) {
    const end = file.parsed.coveredUntil < through ? file.parsed.coveredUntil : through;
    for (let day = file.parsed.coveredFrom; day <= end; day = nextDay(day)) owners.set(day, file);
  }
  const days = [...owners.keys()].sort(), coverageGaps: FlexCoverageGap[] = [];
  for (let i = 1; i < days.length; i++) {
    const from = nextDay(days[i - 1]!);
    if (from < days[i]!) coverageGaps.push({ from, to: nextDay(days[i]!, -1) });
  }
  const trades = files.flatMap(f => f.parsed.trades.filter(t => owners.get(t.date) === f)).sort((a, b) => b.date.localeCompare(a.date));
  if (repeatedExecutionId(trades)) {
    const mergeError = "Repeated execution transactionID; using rolling statement only.";
    ignoredFiles.push(...files.slice(1).map(f => ({ path: f.path, reason: mergeError })));
    return { ...rolling(), mergeError };
  }
  return { ...latest.parsed, coveredFrom: coverageGaps.length ? nextDay(coverageGaps.at(-1)!.to) : days[0]!,
    firstTradeDate: trades.at(-1)?.date, trades,
    closedLots: files.flatMap(f => f.parsed.closedLots.filter(t => owners.get(t.date) === f)),
    transfers: files.flatMap(f => (f.parsed.transfers ?? []).filter(t => owners.get(t.date) === f)),
    cashEvents: files.flatMap(f => (f.parsed.cashEvents ?? []).filter(t => owners.get(t.date) === f)),
    navRows: files.flatMap(f => (f.parsed.navRows ?? []).filter(t => owners.get(t.reportingDay) === f)),
    corporateActions: files.flatMap(f => (f.parsed.corporateActions ?? []).filter(t => owners.get(t.reportingDay) === f)),
    ...(coverageGaps.length ? { firstCoveredDate: days[0], coverageGaps } : {}), ...(ignoredFiles.length ? { ignoredFiles } : {}) };
}

/** Keep reporting-day ownership and transaction identities local to each allowed account. */
function mergeTradeFiles(latest: TradeFile, history: TradeFile[], predecessors: FlexPredecessor[] = []): TradeMerge {
  if (!predecessors.length) {
    const result = mergeSingleAccount(latest, history);
    if (result.ignoredFiles) result.ignoredFiles = result.ignoredFiles.map(f => ({ ...f, path: publicFlexPath(f.path, [latest.account ?? "", ...history.map(h => h.account ?? "")]) }));
    return result;
  }
  const allowed = new Map(predecessors.filter(p => p.account !== latest.account).map(p => [p.account, p.label]));
  const current = mergeSingleAccount(latest, history.filter(f => !f.account || !allowed.has(f.account)));
  if (!latest.valid || !latest.account || !reportingDate(latest.parsed.coveredFrom) || !latest.parsed.coveredUntil || latest.parsed.coveredFrom > latest.parsed.coveredUntil) return current;
  const records = [current];
  for (const [account, label] of allowed) {
    const files = history.filter(f => f.account === account).sort((a, b) => a.parsed.coveredUntil.localeCompare(b.parsed.coveredUntil)
      || a.generatedAt.localeCompare(b.generatedAt) || a.path.localeCompare(b.path));
    if (!files.length) continue;
    const anchor = files.at(-1)!;
    const record = mergeSingleAccount(anchor, files.slice(0, -1));
    record.trades = record.trades.map(t => ({ ...t, accountLabel: label }));
    record.closedLots = record.closedLots.map(t => ({ ...t, accountLabel: label }));
    records.push(record);
  }
  const ignoredFiles = records.flatMap(r => r.ignoredFiles ?? []).map(f => ({ ...f, path: publicFlexPath(f.path, [latest.account!, ...history.map(h => h.account ?? ""), ...allowed.keys()]) }));
  return { ...current, firstTradeDate: records.flatMap(r => r.trades).map(t => t.date).sort()[0],
    trades: records.flatMap(r => r.trades).sort((a, b) => b.date.localeCompare(a.date)),
    closedLots: records.flatMap(r => r.closedLots), transfers: records.flatMap(r => r.transfers ?? []),
    navRows: records.flatMap(r => r.navRows ?? []), corporateActions: records.flatMap(r => r.corporateActions ?? []),
    ...(records.length > 1 ? { accountCoverage: records.map(r => ({ account: r.account!, from: r.coveredFrom, to: r.coveredUntil, gaps: r.coverageGaps ?? [], currency: [latest, ...history].find(f => f.account === r.account && f.currency)?.currency })) } : {}),
    ...(ignoredFiles.length ? { ignoredFiles } : {}),
    ...(records.some(r => r.mergeError) ? { mergeError: "An account has repeated execution identities; its fallback rows were retained." } : {}) };
}

/** The one-XML form remains a pure legacy parser; optional sources use file-level validation. */
export function parseFlexTrades(xml: string, history?: FlexTradeSource[], predecessors: FlexPredecessor[] = []): TradeMerge {
  if (history === undefined) return parseTradeRows(xml);
  return mergeTradeFiles(tradeFile("trades-latest.xml", xml), history.map(f => tradeFile(f.path, f.xml)), predecessors);
}

// Cache parsed rows, never megabytes of raw XML. A replacement or size change invalidates
// independently of the other files; daily rolling refresh does not reparse older years.
const tradeFileCache = new Map<string, { mtimeMs: number; size: number; file: TradeFile }>();
function cachedTradeFile(path: string, label: string): TradeFile {
  const { mtimeMs, size } = statSync(path), cached = tradeFileCache.get(path);
  if (cached?.mtimeMs === mtimeMs && cached.size === size) return cached.file;
  const file = tradeFile(label, readFileSync(path, "utf8"));
  tradeFileCache.set(path, { mtimeMs, size, file });
  return file;
}

// Every site visit asks for wealth and execution evidence, and each ask parsed the saved
// statements' XML again, which takes longer with every statement kept. Results are kept
// per file and question, checked against size and change time like cachedTradeFile, and each caller still gets its own copy, as before.
const parsedStatements = new Map<string, { mtimeMs: number; size: number; value: unknown }>();
function parsedStatement<T>(path: string, question: string, parse: (xml: string) => T): T {
  const { mtimeMs, size } = statSync(path), key = `${question}\0${path}`, kept = parsedStatements.get(key);
  if (kept && kept.mtimeMs === mtimeMs && kept.size === size) return structuredClone(kept.value as T);
  const value = parse(readFileSync(path, "utf8"));
  parsedStatements.set(key, { mtimeMs, size, value });
  return structuredClone(value);
}

/**
 * Executions since a date from the trade-history statement. `coveredUntil` is the statement's last
 * day, so callers can tell "no trade" from "not in the file yet".
 */
export function flexTrades(sinceDate: string, includeExecutionsAfter?: string, dataDir?: string) {
  const file = dataDir ? join(dataDir, "flex", "trades-latest.xml") : statementFile("trades-latest.xml");
  if (!existsSync(file)) return undefined;
  const latest = cachedTradeFile(file, "trades-latest.xml");
  if (includeExecutionsAfter && (!latest.account || !latest.valid || !reportingDate(latest.parsed.coveredFrom)
    || !latest.parsed.coveredUntil || latest.parsed.coveredFrom > latest.parsed.coveredUntil)) return undefined;
  const historyDir = join(dataDir ?? config().dataDir, "flex", "history");
  const history = existsSync(historyDir) ? readdirSync(historyDir).filter(name => /^trades-.*\.xml$/.test(name)).sort()
    .map(name => cachedTradeFile(join(historyDir, name), `history/${name}`)) : [];
  const parsed = mergeTradeFiles(latest, history, flexPredecessors(dataDir));
  // File receipt time remains separate from unknown coverage in older undated reports.
  const asOf = new Date(statSync(file).mtimeMs).toISOString();
  const cashActivity = includeExecutionsAfter ? [latest, ...history].flatMap(f => f.account === latest.account && f.cashActivity
    && f.cashActivity.from <= sinceDate && sinceDate <= f.cashActivity.through ? [f.cashActivity] : []) : undefined;
  return { ...parsed, asOf,
    ...(cashActivity ? { cashActivity } : {}),
    trades: parsed.trades.filter(t => (!includeExecutionsAfter || !t.modelScoped)
      && (t.date >= sinceDate || includeExecutionsAfter && t.time && t.time > includeExecutionsAfter)),
    closedLots: parsed.closedLots.filter(t => t.date >= sinceDate) };
}

/** Scoreboard denominators belong to the current account until predecessor NAV is reconstructed. */
export function currentFlexRecord<T extends TradeMerge>(record: T): T {
  const trades = record.trades.filter(t => t.account === record.account && !t.accountLabel);
  const closedLots = record.closedLots.filter(l => l.account === record.account && !l.accountLabel);
  return { ...record, trades, closedLots, firstTradeDate: trades.map(t => t.date).sort()[0] };
}

function dailyAccountFiles(from: string, through = from) {
  const latest = statementFile("latest.xml");
  const history = join(config().dataDir, "flex", "history");
  if (from === through) {
    const day = from.replaceAll("-", "");
    return [latest, join(history, `account-${day}-${day}.xml`)];
  }
  return [latest, ...(existsSync(history) ? readdirSync(history).sort().flatMap(name => {
    const day = name.match(/^account-(\d{8})-\1\.xml$/)?.[1];
    return day && from <= statementDate(day) && statementDate(day) <= through ? [join(history, name)] : [];
  }) : [])];
}

/** Flex defines Open Positions' mark as the closing price on the reporting date. */
export function flexClosingPositions(account: string | undefined, date: string) {
  if (!account) return undefined;
  const books = [];
  const cashActivity: CashActivity[] = [];
  for (const file of dailyAccountFiles(date)) {
    if (!existsSync(file)) continue;
    const xml = readFileSync(file, "utf8");
    const document = xml.trim();
    // Older retained files may hold just the statement element.
    if (!validFlexStatement(document.startsWith("<FlexStatement ")
      ? `<FlexQueryResponse><FlexStatements count="1">${document}</FlexStatements></FlexQueryResponse>` : document)) continue;
    const book = parseFlexPositions(xml);
    if (book.account !== account) continue;
    const cash = parseCashActivity(xml, account);
    if (cash && cash.from <= date && date <= cash.through) cashActivity.push(cash);
    if (reportingDate(book.asOf) !== date) continue;
    const wealth = parseFlexWealth(xml, account);
    const rows = [...xml.matchAll(/<OpenPosition\b[^>]*>/g)].map(m => attrs(m[0]));
    const verified = rows.filter(r => accountRow(r, account)
      && (!r.reportDate || reportingDate(r.reportDate) === date) && r.position?.trim() && finite(r.position) !== undefined
      && r.symbol?.trim() && r.assetCategory?.trim() && /^[A-Z]{3}$/.test(r.currency ?? ""));
    const positionsReported = /<OpenPositions\b/.test(xml) && rows.length === verified.length;
    const positions = parsePositionRows(verified, date);
    books.push({ positions, baseCurrency: book.baseCurrency, positionsReported, wealth, corporateActions: parseFlexPackEvidence(xml).corporateActions ?? [] });
  }
  const book = books.find(b => b.positionsReported) ?? books[0];
  if (book || cashActivity.length) return { ...book, positions: book?.positions ?? [], cashActivity,
    navs: books.flatMap(b => b.wealth?.nav !== undefined ? [{ currency: b.wealth.currency, value: b.wealth.nav }] : []),
    corporateActions: books.flatMap(b => b.corporateActions) };
}

/** Cash sections may be configured on either query. Repeated witnesses from those
 * queries confirm the same posting, including when no transaction ID was exported. */
export function flexAccountCosts(account: string | undefined, since: string, through: string, trades?: TradeMerge) {
  if (!account) return [];
  const sources = [trades?.cashEvents ?? []];
  for (const file of dailyAccountFiles(since, through)) {
    if (!existsSync(file)) continue;
    const parsed = cachedTradeFile(file, "account statement").parsed;
    if (parsed.account === account) sources.push(parsed.cashEvents ?? []);
  }
  const merged = new Map<string, Omit<FlexCashEvent, "account">>();
  for (const rows of sources) {
    const counts = new Map<string, number>();
    for (const { account: owner, ...row } of rows) {
      if (owner !== account || row.date < since || row.date > through) continue;
      const key = JSON.stringify(row), count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      merged.set(`${key}:${count}`, row);
    }
  }
  return [...merged.values()].sort((a, b) => b.date.localeCompare(a.date));
}

/** Original side/date witnesses for strict consumers; legacy trade normalization is unchanged. */
export function parseFlexExecutionEvidence(xml: string): OriginalReport {
  const empty: OriginalReport = { account: null, from: null, through: null, baseCurrency: null, generatedAt: null, observationAt: null, valid: false, executions: [] };
  if (!validFlexStatement(xml)) return empty;
  const parser = new SaxesParser({ xmlns: false }), stack: string[] = [];
  let statements = 0, tradesSections = 0, closedLotRows = 0, scopeMismatch = false, unsupportedExecutionShape = false;
  parser.on("opentag", tag => {
    const a = tag.attributes, parent = stack.at(-1);
    if (tag.name === "FlexStatement") {
      statements++; empty.account = a.accountId ?? null;
      empty.from = reportingDate(a.fromDate) ?? null; empty.through = reportingDate(a.toDate) ?? null;
      empty.baseCurrency = /^[A-Z]{3}$/.test(a.currency ?? "") ? a.currency! : null;
      empty.generatedAt = typeof a.whenGenerated === "string" ? a.whenGenerated : null;
      empty.observationAt = reportObservationAt(empty.generatedAt);
    }
    if (tag.name === "AccountInformation" && parent === "FlexStatement") {
      if (a.accountId && a.accountId !== empty.account) scopeMismatch = true;
      if (/^[A-Z]{3}$/.test(a.currency ?? "")) empty.baseCurrency = a.currency!;
    }
    if (tag.name === "Trades" && parent === "FlexStatement") tradesSections++;
    if (parent === "Trades" && !["Trade", "Lot"].includes(tag.name)) unsupportedExecutionShape = true;
    if (stack.includes("Trades") && ["Trade", "Lot"].includes(tag.name) && a.levelOfDetail === "CLOSED_LOT") closedLotRows++;
    if (stack.includes("Trades") && (tag.name === "Trade" || tag.name === "Lot")
      && (!a.levelOfDetail || a.levelOfDetail === "EXECUTION") && (tag.name !== "Trade" || parent !== "Trades")) unsupportedExecutionShape = true;
    if (tag.name === "Trade" && parent === "Trades" && a.levelOfDetail && !["EXECUTION", "CLOSED_LOT"].includes(a.levelOfDetail)) unsupportedExecutionShape = true;
    if (tag.name === "Trade" && parent === "Trades" && (!a.levelOfDetail || a.levelOfDetail === "EXECUTION")) {
      const quantity = finite(a.quantity), conId = finite(a.conid);
      empty.executions.push({ account: a.accountId ?? empty.account, symbol: a.symbol ?? "", currency: a.currency ?? "",
        assetClass: a.assetCategory ?? "", conId: conId !== undefined && Number.isSafeInteger(conId) && conId > 0 ? conId : null,
        execId: a.ibExecID || null, date: reportingDate(tradeDay(a.tradeDate)) ?? null,
        side: a.buySell === "BUY" ? "BUY" : a.buySell === "SELL" ? "SELL" : null,
        quantity: quantity === undefined ? null : Math.abs(quantity), price: finite(a.tradePrice) ?? null, fxRateToBase: finite(a.fxRateToBase) ?? null });
    }
    stack.push(tag.name);
  });
  parser.on("closetag", () => { stack.pop(); });
  try { parser.write(xml).close(); } catch { return { ...empty, valid: false, executions: [] }; }
  empty.valid = statements === 1 && tradesSections === 1 && !scopeMismatch && !unsupportedExecutionShape && !(closedLotRows > 0 && empty.executions.length === 0)
    && !!empty.account && !!empty.from && !!empty.through && empty.from <= empty.through
    && empty.executions.every(e => e.account === empty.account && (!e.date || e.date >= empty.from! && e.date <= empty.through!));
  return empty.valid ? empty : { ...empty, valid: false, executions: [] };
}

/** Same selected statement as legacy readers; no refresh, fallback repair or date filtering. */
export function savedFlexExecutionEvidence(dataDir?: string): OriginalReport | undefined {
  const file = dataDir ? join(dataDir, "flex", "trades-latest.xml") : statementFile("trades-latest.xml");
  if (!existsSync(file)) return;
  try { return parsedStatement(file, "execution-evidence", parseFlexExecutionEvidence); }
  catch { return { account: null, from: null, through: null, baseCurrency: null, valid: false, executions: [] }; }
}

export type LotAge = { quantity: number; over1yPct: number; nextCrossing?: string };

/**
 * Holding-period view per symbol from the Flex LOT rows: share of the position held over one year
 * and the next date a younger lot crosses one year (a holding-period statistic, not a tax eligibility verdict).
 */
export function flexLotAges(now = new Date()): Map<string, LotAge> {
  const file = statementFile("latest.xml");
  const out = new Map<string, LotAge>();
  if (!existsSync(file)) return out;
  const xml = readFileSync(file, "utf8");
  const acc = new Map<string, { qty: number; over: number; next?: string }>();
  for (const m of xml.matchAll(/<OpenPosition [^>]*levelOfDetail="LOT"[^>]*\/>/g)) {
    const r = attrs(m[0]);
    const d = (r.holdingPeriodDateTime || r.openDateTime || "").match(/^(\d{4})(\d{2})(\d{2})/);
    if (!r.symbol || !d) continue;
    const opened = new Date(`${d[1]}-${d[2]}-${d[3]}T00:00:00Z`);
    const crosses = new Date(opened);
    crosses.setUTCFullYear(crosses.getUTCFullYear() + 1);
    const qty = Math.abs(num(r.position) ?? 0);
    const a = acc.get(r.symbol) ?? { qty: 0, over: 0 };
    a.qty += qty;
    if (crosses <= now) a.over += qty;
    else {
      const c = crosses.toISOString().slice(0, 10);
      if (!a.next || c < a.next) a.next = c;
    }
    acc.set(r.symbol, a);
  }
  for (const [s, a] of acc) out.set(s, { quantity: a.qty, over1yPct: a.qty ? Math.round((a.over / a.qty) * 100) : 0, ...(a.next ? { nextCrossing: a.next } : {}) });
  return out;
}

export type WealthFlows = {
  from: string; through: string; currency: string; available: boolean; reason?: string;
  rows: { date: string; amount: number }[];
  /** Verified by the detail-aware parser; older frozen evidence cannot prove omitted flows. */
  transactionDetail?: true;
};
export type FlexWealth = {
  account: string; currency: string; date: string; nav?: number; flows: WealthFlows;
  reportedReturn?: { from: string; through: string; twrPct: number };
  dailyReturn?: { from: string; through: string; twrPct: number; startingNav: number; endingNav: number };
  dailyNav?: { date: string; nav: number; fx: Record<string, number> }[];
  marks: { symbol: string; currency: string; price: number }[]; fx: Record<string, number>;
};

/** Only native reported NAV; never substitute the reconstructed positions-plus-cash estimate. */
export function parseFlexWealth(xml: string, account?: string): FlexWealth | undefined {
  const statements = [...xml.matchAll(/<FlexStatement\b([^>]*)>([\s\S]*?)<\/FlexStatement>/g)];
  const chosen = statements.find((m) => !account || attrs(m[1]!).accountId === account);
  if (!chosen) return undefined;
  const stmt = attrs(chosen[1]!), body = chosen[2]!;
  const info = attrs(body.match(/<AccountInformation\b[^>]*>/)?.[0] ?? "");
  const currency = info.currency || stmt.currency || "unknown", date = tradeDay(stmt.toDate);
  const equities = [...body.matchAll(/<EquitySummaryByReportDateInBase\b[^>]*\/>/g)].map((m) => attrs(m[0]))
    .filter(r => accountRow(r, stmt.accountId) && reportingDate(r.reportDate) && (!r.currency || [currency, "BASE_SUMMARY"].includes(r.currency)));
  const equity = equities.filter(r => reportingDate(r.reportDate) === date).map(r => num(r.total));
  const conversions = [...body.matchAll(/<ConversionRate\b[^>]*\/>/g)].map(m => attrs(m[0]));
  const ratesByDay = (day: string) => {
    const rates: Record<string, number> = { [currency]: 1 };
    const conflicting = new Set<string>();
    for (const r of conversions) {
      const rate = num(r.rate), from = r.fromCurrency;
      if (!from || !/^[A-Z]{3}$/.test(from) || from === currency || !accountRow(r, stmt.accountId)
        || reportingDate(r.reportDate) !== day || r.toCurrency !== currency || rate === undefined || rate <= 0) continue;
      if (rates[from] !== undefined && rates[from] !== rate) conflicting.add(from);
      rates[from] = rate;
    }
    for (const from of conflicting) delete rates[from];
    return rates;
  };
  const fx = ratesByDay(date);
  const marks = [...body.matchAll(/<OpenPosition\b[^>]*\/>/g)].map((m) => attrs(m[0]))
    .filter((r) => r.assetCategory === "STK" && r.levelOfDetail !== "LOT" && (num(r.markPrice) ?? 0) > 0)
    .map((r) => ({ symbol: r.symbol!, currency: r.currency!, price: num(r.markPrice)! }));
  const flows: WealthFlows = { from: tradeDay(stmt.fromDate), through: date, currency,
    available: /<CashTransactions\b/.test(body), rows: [] };
  if (!flows.available) flows.reason = "Flex CashTransactions section absent; external flows unknown.";
  const seen = new Set<string>();
  for (const m of body.matchAll(/<CashTransaction\b[^>]*\/>/g)) {
    const r = attrs(m[0]);
    if (r.levelOfDetail === "SUMMARY") {
      flows.available = false;
      flows.reason = "Summary-level cash transactions do not establish transaction-detail flow coverage.";
      continue;
    }
    const kind = r.type ?? "";
    if (externalCashType.test(kind)) {
      // IBKR can reuse one ID for paired interest-paid/received rows. Only external
      // flows enter this inventory; duplicate deposits/transfers still fail closed.
      if (r.transactionID && seen.has(r.transactionID)) { flows.available = false; flows.reason = "Duplicate cash transaction IDs; flow coverage unknown."; continue; }
      if (r.transactionID) seen.add(r.transactionID);
      const d = tradeDay(r.dateTime), amount = num(r.amount), rate = r.currency === currency ? 1 : num(r.fxRateToBase);
      if (!reportingDate(d) || d < flows.from || d > flows.through || amount === undefined || rate === undefined || rate <= 0) { flows.available = false; flows.reason = "External cash flow date, amount or FX missing or outside the statement period."; }
      else flows.rows.push({ date: d, amount: amount * rate });
    } else if (!incomeOrFees.test(kind)) {
      flows.available = false; flows.reason = "Cash transaction type outside deposits/withdrawals and income/fees; external-flow coverage unknown.";
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(flows.from) || !/^\d{4}-\d{2}-\d{2}$/.test(flows.through) || flows.from > flows.through || currency === "unknown") { flows.available = false; flows.reason = "Cash flow period or base currency missing."; }
  if (flows.available) flows.transactionDetail = true;
  const dailyNav = equities.flatMap(r => {
    const day = tradeDay(r.reportDate), nav = num(r.total);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || nav === undefined) return [];
    return [{ date: day, nav, fx: ratesByDay(day) }];
  });
  // IBKR reports TWR in percent, independently of deposits and withdrawals. Keep its
  // exact native period; a split annual statement must never acquire a partial-year TWR.
  // https://www.ibkrguides.com/reportingreference/reportguide/changeinnav_fq.htm
  const returns = [...body.matchAll(/<ChangeInNAV\b[^>]*>/g)].flatMap(m => {
    const r = attrs(m[0]), from = reportingDate(r.fromDate ?? stmt.fromDate), through = reportingDate(r.toDate ?? stmt.toDate), twrPct = num(r.twr);
    return from === reportingDate(stmt.fromDate) && through === reportingDate(stmt.toDate) && from && through && from <= through
      && /^[A-Z]{3}$/.test(currency) && twrPct !== undefined && twrPct >= -100 && !r.model && (!r.accountId || r.accountId === stmt.accountId)
      && (!r.currency || [currency, "BASE_SUMMARY"].includes(r.currency)) ? [{ from, through, twrPct }] : [];
  });
  const reportedReturn = returns.length && returns.every(r => r.twrPct === returns[0]!.twrPct) ? returns[0] : undefined;
  // The configured queries carry no daily value section, but each statement's own period
  // summary reports the account's ending value on its last date: a daily statement is one day.
  // IBKR moves the summary's start to the first business day, so only the end must match.
  const endings = [...body.matchAll(/<ChangeInNAV\b[^>]*>/g)].map(m => attrs(m[0])).filter(r =>
    reportingDate(r.toDate ?? stmt.toDate) === reportingDate(stmt.toDate)
    && !r.model && (!r.accountId || r.accountId === stmt.accountId) && (!r.currency || [currency, "BASE_SUMMARY"].includes(r.currency))).map(r => num(r.endingValue));
  const ending = endings.length && endings.every(v => v !== undefined && v === endings[0]) ? endings[0] : undefined;
  // A daily query can start on Saturday while its native return starts on Monday.
  // Keep the actual native period and both NAV boundaries; do not invent weekend flows.
  const dailyReturns = [...body.matchAll(/<ChangeInNAV\b[^>]*>/g)].flatMap(m => {
    const r = attrs(m[0]), from = reportingDate(r.fromDate ?? stmt.fromDate), through = reportingDate(r.toDate ?? stmt.toDate);
    const twrPct = num(r.twr), startingNav = num(r.startingValue), endingNav = num(r.endingValue);
    if (r.model || r.accountId && r.accountId !== stmt.accountId || r.currency && ![currency, "BASE_SUMMARY"].includes(r.currency)) return [];
    return from && through === date && from >= flows.from && from <= through
      && Date.parse(date) - Date.parse(flows.from) <= 4 * 864e5
      && twrPct !== undefined && twrPct >= -100 && startingNav !== undefined && startingNav > 0 && endingNav !== undefined
      ? [{ from, through, twrPct, startingNav, endingNav }] : [undefined];
  });
  const dailyReturn = dailyReturns.length && dailyReturns.every(r => r && JSON.stringify(r) === JSON.stringify(dailyReturns[0])) ? dailyReturns[0] : undefined;
  const nav = equity.length && equity.every(value => value === equity[0]) ? equity[0] : undefined;
  return { account: stmt.accountId ?? "", currency, date, nav: nav ?? ending, flows, marks, fx, ...(dailyNav.length ? { dailyNav } : {}), ...(reportedReturn ? { reportedReturn } : {}), ...(dailyReturn ? { dailyReturn } : {}) };
}

export function flexWealth(account?: string): FlexWealth[] {
  const rolling = ["latest.xml", "trades-latest.xml"].flatMap((name) => {
    const file = statementFile(name);
    if (!existsSync(file)) return [];
    const parsed = parsedStatement(file, `wealth:${account ?? ""}`, xml => parseFlexWealth(xml, account));
    return parsed ? [parsed] : [];
  });
  const selected = account ?? establishedAccount(rolling[0]?.account);
  const dir = join(config().dataDir, "flex/history");
  if (!selected || !existsSync(dir)) return rolling;
  const history = readdirSync(dir).filter(n => /^account-.*\.xml$/.test(n)).sort().flatMap(name => {
    const parsed = parsedStatement(join(dir, name), `history-wealth:${selected}`, xml => {
      // Historical account reports supply cash/NAV evidence only. They never enter the
      // execution merger, and unrelated or mixed-account responses cannot supply flows.
      const file = tradeFile(`history/${name}`, xml);
      return file.valid && file.account === selected ? parseFlexWealth(xml, selected) : undefined;
    });
    return parsed ? [parsed] : [];
  });
  return [...rolling, ...history];
}

/** Join adjacent cash witnesses without double counting overlaps or assuming gaps are zero. */
export function wealthFlowCoverage(evidence: WealthFlows[], from: string, through: string, currency: string) {
  const rows: WealthFlows["rows"] = [], nonzeroFlowDates: string[] = [];
  if (!reportingDate(from) || !reportingDate(through) || from > through) return undefined;
  for (let day = from; day <= through; day = nextDay(day)) {
    const candidates = evidence.filter(f => f.available && f.transactionDetail && f.currency === currency && f.from <= day && f.through >= day);
    const sums = candidates.map(f => f.rows.filter(r => r.date === day).reduce((n, r) => n + r.amount, 0));
    if (!sums.length || !sums.every(n => Number.isFinite(n) && Math.abs(n - sums[0]!) < 1e-8)) return undefined;
    // Offsetting deposits and withdrawals have zero net cash but unknown timing.
    // Union their presence across witnesses; deduplicate only the net amount below.
    if (candidates.some(f => f.rows.some(r => r.date === day && r.amount !== 0))) nonzeroFlowDates.push(day);
    if (sums[0] !== 0) rows.push({ date: day, amount: sums[0]! });
  }
  return { rows, nonzeroFlowDates };
}

export type FlexBookAssignment = {
  id: string;
  date: string;
  effectiveAt?: string;
  underlying: string;
  contract: string;
  putCall?: "C" | "P";
  strike?: number;
  expiry?: string;
  contracts?: number;
  sharesDelta: number;
  currency?: string;
  fxToBase?: number | null;
  cashDeltaNative?: number;
  cashDeltaBase?: number;
  markPrice?: number;
  linkedExecId?: string;
  conId?: string;
  sourceKind?: "eae" | "opt-code-a" | "stk-code-a" | "merged";
  brokerId?: string;
  proven: boolean;
};

export type FlexBookDetails = {
  valid: boolean;
  account?: string;
  asOf: string;
  generatedAt: string;
  baseCurrency: string;
  navBase: number | null;
  cashByCurrency: Array<{ currency: string; endingCash: number; settledCash: number | null; fxToBase: number | null; fxDate: string }>;
  positions: Array<{ symbol: string; assetCategory: "STK" | "ETF" | "OPT" | "FOP" | "CASH" | "OTHER"; subCategory?: string; currency: string; qty: number; markPrice: number | null; valueBase: number | null; fxToBase: number | null }>;
  lots: Array<{ symbol: string; qty: number; openDate: string | null; holdingPeriodDate?: string | null; costBasisBase: number | null; unrealizedPnlBase: number | null; proven: boolean }>;
  options: Array<{ symbol: string; contract: string; putCall: "C" | "P"; strike: number; expiry: string; qty: number; multiplier: number; currency: string; fxToBase: number | null; valueBase: number | null; underlyingPrice?: number }>;
  splits: Array<{ symbol: string; date: string; ratio: number }>;
  assignments: FlexBookAssignment[];
  warnings: string[];
};

const normDate = (raw?: string): string | null => {
  if (!raw) return null;
  const m = raw.trim().match(/^(\d{4})-?(\d{2})-?(\d{2})(?:$|[T;\s,])/);
  if (!m) return null;
  const s = `${m[1]}-${m[2]}-${m[3]}`;
  try { return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s ? s : null; } catch { return null; }
};

/** Parses and normalizes option assignment / exercise legs from either account or trades Flex XML.
 * Distinguishes OPT vs STK code="A" rows, never substitutes commissionsAndTax for strike cash,
 * and merges duplicate OptionEAE + OPT/STK code="A" representations into single typed records. */
export function parseFlexAssignments(
  xml: string,
  fallbackAsOf: string,
  baseCcy: string,
  fxByCcy: Map<string, number> = new Map([[baseCcy, 1]]),
  markBySymbol?: Map<string, number>,
): FlexBookAssignment[] {
  const optLegs: FlexBookAssignment[] = [];
  let idx = 0;

  const computeSignedShares = (putCall: "C" | "P", contracts: number, mult: number, isExercise: boolean): number => {
    // Assignment of short put -> BUY shares (+); assignment of short call -> SELL shares (-).
    // Exercise of long call -> BUY shares (+); exercise of long put -> SELL shares (-).
    if (isExercise) return putCall === "C" ? contracts * mult : -contracts * mult;
    return putCall === "P" ? contracts * mult : -contracts * mult;
  };

  // 1. Parse <OptionEAE> rows (skipping expirations which have no share delivery).
  //    Each <OptionEAE> row is kept distinct with sourceKind:"eae" and its broker transactionID.
  const eaeCountStart = optLegs.length;
  for (const m of xml.matchAll(/<OptionEAE\b[^>]*\/>/g)) {
    const r = attrs(m[0]);
    if (r.transactionType && /expir/i.test(r.transactionType)) continue;
    const date = normDate(r.date) ?? fallbackAsOf;
    const effectiveAt = flexExecutionTime(r.dateTime);
    const underlying = r.underlyingSymbol || r.symbol?.split(/\s+/)[0] || "";
    const contract = r.symbol || "";
    const putCall = r.putCall === "C" || r.putCall === "P" ? r.putCall : undefined;
    const mult = num(r.multiplier) ?? 100;
    const rawQty = num(r.quantity);
    const contracts = rawQty !== undefined && rawQty !== 0 ? Math.abs(rawQty) : undefined;
    const ccy = r.currency || baseCcy;
    const fx = ccy === baseCcy ? 1 : (num(r.fxRateToBase) ?? fxByCcy.get(ccy) ?? null);
    const strike = num(r.strike);
    const expiry = normDate(r.expiry) ?? undefined;
    const isExercise = Boolean(r.transactionType && /exercis/i.test(r.transactionType));
    const explicitShares = num(r.shares);
    const sharesDelta = explicitShares !== undefined && explicitShares !== 0
      ? explicitShares
      : (contracts !== undefined && putCall ? computeSignedShares(putCall, contracts, mult, isExercise) : 0);
    const rawProceeds = num(r.proceeds);
    const cashDeltaNative = (rawProceeds !== undefined && rawProceeds !== 0)
      ? rawProceeds
      : (strike !== undefined && strike > 0 && sharesDelta !== 0 ? -sharesDelta * strike : undefined);
    const markPrice = markBySymbol?.get(underlying);
    const proven = Boolean(underlying && contract && putCall && contracts && sharesDelta !== 0 && cashDeltaNative !== undefined);
    optLegs.push({
      id: r.transactionID || `eae-${++idx}`,
      ...(r.transactionID ? { brokerId: r.transactionID } : {}),
      sourceKind: "eae",
      date,
      ...(effectiveAt ? { effectiveAt } : {}),
      underlying,
      contract,
      ...(putCall ? { putCall } : {}),
      ...(strike !== undefined ? { strike } : {}),
      ...(expiry ? { expiry } : {}),
      ...(contracts !== undefined ? { contracts } : {}),
      sharesDelta,
      currency: ccy,
      fxToBase: fx,
      ...(cashDeltaNative !== undefined ? { cashDeltaNative } : {}),
      ...(cashDeltaNative !== undefined && fx !== null ? { cashDeltaBase: cashDeltaNative * fx } : {}),
      ...(markPrice !== undefined ? { markPrice } : {}),
      ...(r.conid ? { conId: r.conid } : {}),
      proven,
    });
  }
  const eaeCountEnd = optLegs.length;

  // 2. Partition code="A" <Trade> rows into OPT/FOP option legs vs STK share legs.
  //    Pair EAE <-> OPT code="A" <-> STK code="A" deterministically 1-to-1 per bucket;
  //    NEVER merge two same-source rows and NEVER guess across mismatched counts!
  const optCodeALegs: FlexBookAssignment[] = [];
  const stkLegs: Array<{
    id: string; brokerId?: string; date: string; effectiveAt?: string; underlying: string; signedShares: number;
    price?: number; currency: string; fx: number | null; cashNative?: number; linkedExecId?: string;
  }> = [];

  for (const m of xml.matchAll(/<Trade\b[^>]*\/>/g)) {
    const r = attrs(m[0]);
    if (r.levelOfDetail === "CLOSED_LOT") continue;
    const codes = (r.notes || r.code || "").split(/[;,\s]+/).filter(Boolean);
    if (!codes.includes("A")) continue;
    const date = normDate(r.tradeDate) ?? normDate(r.dateTime) ?? fallbackAsOf;
    const effectiveAt = flexExecutionTime(r.dateTime);
    const qty = num(r.quantity);
    if (!r.symbol || qty === undefined || qty === 0) continue;
    const ccy = r.currency || baseCcy;
    const fx = ccy === baseCcy ? 1 : (num(r.fxRateToBase) ?? fxByCcy.get(ccy) ?? null);
    const cat = r.assetCategory || "STK";

    if (cat === "OPT" || cat === "FOP") {
      const underlying = r.underlyingSymbol || r.symbol.split(/\s+/)[0] || "";
      const contract = r.symbol;
      const putCall = r.putCall === "C" || r.putCall === "P" ? r.putCall : undefined;
      const strike = num(r.strike);
      const expiry = normDate(r.expiry) ?? undefined;
      const mult = num(r.multiplier) ?? 100;
      const contracts = Math.abs(qty);
      const isExercise = r.buySell === "SELL";
      const sharesDelta = putCall ? computeSignedShares(putCall, contracts, mult, isExercise) : 0;
      const cashDeltaNative = strike !== undefined && strike > 0 && sharesDelta !== 0 ? -sharesDelta * strike : undefined;
      const markPrice = markBySymbol?.get(underlying);
      const optBrokerId = r.ibExecID || r.transactionID;
      optCodeALegs.push({
        id: optBrokerId || `optA-${++idx}`,
        ...(optBrokerId ? { brokerId: optBrokerId } : {}),
        sourceKind: "opt-code-a",
        date,
        ...(effectiveAt ? { effectiveAt } : {}),
        underlying,
        contract,
        ...(putCall ? { putCall } : {}),
        ...(strike !== undefined ? { strike } : {}),
        ...(expiry ? { expiry } : {}),
        contracts,
        sharesDelta,
        currency: ccy,
        fxToBase: fx,
        ...(cashDeltaNative !== undefined ? { cashDeltaNative } : {}),
        ...(cashDeltaNative !== undefined && fx !== null ? { cashDeltaBase: cashDeltaNative * fx } : {}),
        ...(markPrice !== undefined ? { markPrice } : {}),
        ...(r.conid ? { conId: r.conid } : {}),
        proven: Boolean(underlying && contract && putCall && contracts > 0 && sharesDelta !== 0 && cashDeltaNative !== undefined),
      });
    } else {
      const price = num(r.tradePrice);
      const signedShares = r.buySell === "SELL" ? -Math.abs(qty) : Math.abs(qty);
      const rawProceeds = num(r.proceeds);
      const cashNative = (rawProceeds !== undefined && rawProceeds !== 0)
        ? rawProceeds
        : (price !== undefined ? -signedShares * price : undefined);
      const stkBrokerId = r.ibExecID || r.transactionID;
      stkLegs.push({
        id: stkBrokerId || `stkA-${++idx}`,
        ...(stkBrokerId ? { brokerId: stkBrokerId } : {}),
        date,
        ...(effectiveAt ? { effectiveAt } : {}),
        underlying: r.underlyingSymbol || r.symbol,
        signedShares,
        ...(price !== undefined ? { price } : {}),
        currency: ccy,
        fx,
        ...(cashNative !== undefined ? { cashNative } : {}),
        linkedExecId: stkBrokerId || undefined,
      });
    }
  }

  // Deterministic sort helper so XML arrival order never changes pairing.
  const sortOrderKey = (x: { effectiveAt?: string; brokerId?: string; id: string }) =>
    `${x.effectiveAt ?? "~"}|${x.brokerId ?? "~"}|${x.id}`;

  // 2b. Pair EAE rows with OPT code="A" rows per (date, underlying, contract, contracts) bucket.
  const eaeBuckets = new Map<string, number[]>();
  for (let i = eaeCountStart; i < eaeCountEnd; i++) {
    const a = optLegs[i]!;
    const bk = `${a.date}|${a.underlying}|${a.contract}|${a.contracts ?? 0}`;
    const list = eaeBuckets.get(bk) ?? [];
    list.push(i);
    eaeBuckets.set(bk, list);
  }
  const optABuckets = new Map<string, FlexBookAssignment[]>();
  for (const o of optCodeALegs) {
    const bk = `${o.date}|${o.underlying}|${o.contract}|${o.contracts ?? 0}`;
    const list = optABuckets.get(bk) ?? [];
    list.push(o);
    optABuckets.set(bk, list);
  }
  const mergeEaeAndOptA = (existing: FlexBookAssignment, optA: FlexBookAssignment) => {
    if (!existing.effectiveAt && optA.effectiveAt) existing.effectiveAt = optA.effectiveAt;
    if (!existing.conId && optA.conId) existing.conId = optA.conId;
    if (!existing.expiry && optA.expiry) existing.expiry = optA.expiry;
    if (existing.strike === undefined && optA.strike !== undefined) existing.strike = optA.strike;
    if (existing.fxToBase === null && optA.fxToBase !== null && optA.fxToBase !== undefined) {
      existing.fxToBase = optA.fxToBase;
      if (existing.cashDeltaNative !== undefined) existing.cashDeltaBase = existing.cashDeltaNative * optA.fxToBase;
    }
  };
  for (const [bk, oList] of optABuckets) {
    const eIdxList = [...(eaeBuckets.get(bk) ?? [])];
    if (eIdxList.length === 0) {
      optLegs.push(...oList);
      continue;
    }
    const usedE = new Set<number>();
    const usedO = new Set<number>();
    // Exact effectiveAt unique matches first
    for (let oi = 0; oi < oList.length; oi++) {
      const o = oList[oi]!;
      if (!o.effectiveAt) continue;
      const exactE = eIdxList.filter(ei => !usedE.has(ei) && optLegs[ei]!.effectiveAt === o.effectiveAt);
      const exactO = oList.filter((x, xi) => !usedO.has(xi) && x.effectiveAt === o.effectiveAt);
      if (exactE.length === 1 && exactO.length === 1) {
        usedE.add(exactE[0]!);
        usedO.add(oi);
        mergeEaeAndOptA(optLegs[exactE[0]!]!, o);
      }
    }
    const remE = eIdxList.filter(ei => !usedE.has(ei)).sort((a, b) => sortOrderKey(optLegs[a]!).localeCompare(sortOrderKey(optLegs[b]!)));
    const remO = oList.filter((_, oi) => !usedO.has(oi)).sort((a, b) => sortOrderKey(a).localeCompare(sortOrderKey(b)));
    // As for the share legs below: pair the rest by sorted index only when every leftover OPT row would give any
    // leftover EAE row the same fields; an EAE row never takes another assignment's time.
    const eaeBorrowsTime = remE.some(ei => !optLegs[ei]!.effectiveAt);
    const optShape = (o: FlexBookAssignment) => JSON.stringify([o.conId ?? null, o.expiry ?? null, o.strike ?? null, o.fxToBase ?? null, eaeBorrowsTime ? o.effectiveAt ?? null : null]);
    if (remE.length === remO.length && remO.every(o => optShape(o) === optShape(remO[0]!))) {
      for (let k = 0; k < remE.length; k++) mergeEaeAndOptA(optLegs[remE[k]!]!, remO[k]!);
    } else if (remE.length > 0 && remO.length > 0) {
      // Mismatched unlinked EAE vs OPT code="A" counts, or OPT rows that cannot be told apart: mark all remaining rows unproven!
      for (const ei of remE) optLegs[ei]!.proven = false;
      for (const o of remO) optLegs.push({ ...o, proven: false });
    } else {
      optLegs.push(...remO);
    }
  }

  // 3. Pair STK code="A" legs with option legs deterministically 1-to-1 per (date, underlying, sharesDelta, currency) bucket;
  //    mismatched counts without exact timestamp links stay explicitly unproven (never guessing or fabricating contract=stock!).
  const out: FlexBookAssignment[] = [...optLegs];
  const optStkBuckets = new Map<string, number[]>();
  for (let i = 0; i < out.length; i++) {
    const a = out[i]!;
    if (a.linkedExecId) continue;
    const bk = `${a.date}|${a.underlying}|${a.sharesDelta}|${a.currency}`;
    const list = optStkBuckets.get(bk) ?? [];
    list.push(i);
    optStkBuckets.set(bk, list);
  }
  const stkBuckets = new Map<string, typeof stkLegs>();
  for (const stk of stkLegs) {
    const bk = `${stk.date}|${stk.underlying}|${stk.signedShares}|${stk.currency}`;
    const list = stkBuckets.get(bk) ?? [];
    list.push(stk);
    stkBuckets.set(bk, list);
  }
  const mergeOptAndStk = (matched: FlexBookAssignment, stk: (typeof stkLegs)[number]) => {
    if (stk.linkedExecId) matched.linkedExecId = stk.linkedExecId;
    matched.sourceKind = "merged";
    if (!matched.effectiveAt && stk.effectiveAt) matched.effectiveAt = stk.effectiveAt;
    if (stk.cashNative !== undefined) {
      matched.cashDeltaNative = stk.cashNative;
      const fx = matched.fxToBase ?? stk.fx;
      if (fx !== null) { matched.fxToBase = fx; matched.cashDeltaBase = stk.cashNative * fx; }
    }
    if (matched.strike === undefined && stk.price !== undefined) matched.strike = stk.price;
    if (matched.proven !== false && matched.underlying && matched.contract && matched.sharesDelta !== 0 && matched.cashDeltaNative !== undefined) {
      matched.proven = true;
    }
  };
  const emitUnmatchedStk = (stk: (typeof stkLegs)[number]) => {
    const markPrice = markBySymbol?.get(stk.underlying);
    out.push({
      id: stk.id,
      ...(stk.brokerId ? { brokerId: stk.brokerId } : {}),
      sourceKind: "stk-code-a",
      date: stk.date,
      ...(stk.effectiveAt ? { effectiveAt: stk.effectiveAt } : {}),
      underlying: stk.underlying,
      contract: "",
      sharesDelta: stk.signedShares,
      ...(stk.price !== undefined ? { strike: stk.price } : {}),
      currency: stk.currency,
      fxToBase: stk.fx,
      ...(stk.cashNative !== undefined ? { cashDeltaNative: stk.cashNative } : {}),
      ...(stk.cashNative !== undefined && stk.fx !== null ? { cashDeltaBase: stk.cashNative * stk.fx } : {}),
      ...(markPrice !== undefined ? { markPrice } : {}),
      ...(stk.linkedExecId ? { linkedExecId: stk.linkedExecId } : {}),
      proven: false,
    });
  };
  const strikeCompatible = (a: FlexBookAssignment, stk: (typeof stkLegs)[number]) =>
    a.strike === undefined || stk.price === undefined || Math.abs(a.strike - stk.price) < 1e-4;

  for (const [bk, sList] of stkBuckets) {
    const oIdxList = [...(optStkBuckets.get(bk) ?? [])];
    if (oIdxList.length === 0) {
      for (const stk of sList) emitUnmatchedStk(stk);
      continue;
    }
    const usedO = new Set<number>();
    const usedS = new Set<number>();
    // Unique exact effectiveAt + strike-compatible matches first
    for (let si = 0; si < sList.length; si++) {
      const stk = sList[si]!;
      if (!stk.effectiveAt) continue;
      const exactO = oIdxList.filter(oi => !usedO.has(oi) && out[oi]!.effectiveAt === stk.effectiveAt && strikeCompatible(out[oi]!, stk));
      const exactS = sList.filter((x, xi) => !usedS.has(xi) && x.effectiveAt === stk.effectiveAt);
      if (exactO.length === 1 && exactS.length === 1) {
        usedO.add(exactO[0]!);
        usedS.add(si);
        mergeOptAndStk(out[exactO[0]!]!, stk);
      }
    }
    const remO = oIdxList.filter(oi => !usedO.has(oi)).sort((a, b) => sortOrderKey(out[a]!).localeCompare(sortOrderKey(out[b]!)));
    const remS = sList.filter((_, si) => !usedS.has(si)).sort((a, b) => sortOrderKey(a).localeCompare(sortOrderKey(b)));
    // Pairing the rest by sorted index is only safe when it cannot matter: every leftover share leg would give
    // any leftover option row the same fields (price, cash, FX, and its time when an option row has none).
    // Otherwise an option row would take another assignment's time, so the group stays unproven.
    const borrowsTime = remO.some(oi => !out[oi]!.effectiveAt);
    const legShape = (s: (typeof stkLegs)[number]) => JSON.stringify([s.price ?? null, s.cashNative ?? null, s.fx, borrowsTime ? s.effectiveAt ?? null : null]);
    const interchangeable = remS.every(s => legShape(s) === legShape(remS[0]!))
      && remO.every(oi => remS.every(s => strikeCompatible(out[oi]!, s)));
    if (remO.length === remS.length && interchangeable) {
      for (let k = 0; k < remO.length; k++) mergeOptAndStk(out[remO[k]!]!, remS[k]!);
    } else if (remO.length > 0 && remS.length > 0) {
      // Mismatched counts (e.g. 2 EAE + 1 STK) or legs that cannot be told apart: no leg lends its time or cash to
      // an option row; mark ALL remaining rows unproven.
      for (const oi of remO) out[oi]!.proven = false;
      for (const stk of remS) emitUnmatchedStk(stk);
    } else {
      for (const stk of remS) emitUnmatchedStk(stk);
    }
  }
  return out;
}

/** Parses Flex account statement into complete Layer 1 reconciliation details without inventing FX, settled cash, marks, or lot dates/basis. */
export function parseFlexBookDetails(xml: string): FlexBookDetails {
  const warnings: string[] = [];
  const fail = (reason: string): FlexBookDetails => ({
    valid: false, asOf: "", generatedAt: "", baseCurrency: "EUR", navBase: null,
    cashByCurrency: [], positions: [], lots: [], options: [], splits: [], assignments: [],
    warnings: [reason],
  });
  if (!validFlexStatement(xml)) return fail("Flex account XML failed completeness validation.");
  const base = parseFlexPositions(xml);
  const asOf = normDate(base.asOf);
  if (!base.account) return fail("Flex account XML lacks a single unambiguous account identity.");
  if (!asOf) return fail("Flex account XML lacks a valid statement reporting date.");
  if (!base.baseCurrency || !/^[A-Z]{3}$/.test(base.baseCurrency)) return fail("Flex account XML lacks a valid base currency.");

  const baseCcy = base.baseCurrency;
  const openRows = [...xml.matchAll(/<OpenPosition\b[^>]*\/>/g)].map(m => attrs(m[0]));
  const summaryRows = openRows.some(r => r.levelOfDetail === "SUMMARY")
    ? openRows.filter(r => r.levelOfDetail === "SUMMARY")
    : openRows.filter(r => r.levelOfDetail !== "LOT");
  const lotRows = openRows.filter(r => r.levelOfDetail === "LOT");

  const fxByCcy = new Map<string, number>([[baseCcy, 1]]);
  for (const r of [...summaryRows, ...lotRows]) {
    const ccy = r.currency, rate = num(r.fxRateToBase);
    if (ccy && ccy !== baseCcy && rate !== undefined && rate > 0 && !fxByCcy.has(ccy)) fxByCcy.set(ccy, rate);
  }

  const cashByCurrency: FlexBookDetails["cashByCurrency"] = [];
  for (const m of xml.matchAll(/<CashReportCurrency\b[^>]*\/>/g)) {
    const r = attrs(m[0]);
    if (!r.currency || r.currency === "BASE_SUMMARY") continue;
    const endingCash = num(r.endingCash);
    if (endingCash === undefined) { warnings.push(`Flex cash row missing endingCash for ${r.currency}.`); continue; }
    // Never invent fx=1 for a foreign currency or settledCash=endingCash when absent!
    const fxToBase = r.currency === baseCcy ? 1 : (num(r.fxRateToBase) ?? fxByCcy.get(r.currency) ?? null);
    if (fxToBase !== null && fxToBase > 0 && !fxByCcy.has(r.currency)) fxByCcy.set(r.currency, fxToBase);
    const settledCash = num(r.endingSettledCash) ?? null;
    cashByCurrency.push({ currency: r.currency, endingCash, settledCash, fxToBase, fxDate: normDate(r.toDate) ?? asOf });
  }

  const positions: FlexBookDetails["positions"] = [];
  const options: FlexBookDetails["options"] = [];
  const markBySymbol = new Map<string, number>();
  for (const r of summaryRows) {
    const qty = num(r.position);
    if (!r.symbol || qty === undefined) continue;
    const ccy = r.currency || baseCcy;
    const fx = ccy === baseCcy ? 1 : (num(r.fxRateToBase) ?? fxByCcy.get(ccy) ?? null);
    // Never default missing markPrice or missing foreign FX valuation to 0!
    const markPrice = num(r.markPrice) ?? null;
    const rawVal = num(r.positionValue);
    const valueBase = num(r.positionValueInBase) ?? (rawVal !== undefined && fx !== null ? rawVal * fx : null);
    const cat = r.assetCategory === "OPT" || r.assetCategory === "FOP" ? r.assetCategory
      : r.assetCategory === "STK" ? (r.subCategory === "ETF" ? "ETF" : "STK")
      : r.assetCategory === "CASH" ? "CASH" : "OTHER";
    if (cat === "OPT" || cat === "FOP") {
      const strike = num(r.strike), expiry = normDate(r.expiry), putCall = r.putCall === "C" || r.putCall === "P" ? r.putCall : undefined;
      if (strike !== undefined && expiry && putCall) {
        const up = num(r.underlyingPrice);
        const und = r.underlyingSymbol || r.symbol.split(/\s+/)[0] || r.symbol;
        if (up !== undefined && up > 0 && !markBySymbol.has(und)) markBySymbol.set(und, up);
        options.push({
          symbol: und,
          contract: r.symbol,
          putCall,
          strike,
          expiry,
          qty,
          multiplier: num(r.multiplier) ?? 100,
          currency: ccy,
          fxToBase: fx,
          valueBase,
          ...(up !== undefined ? { underlyingPrice: up } : {}),
        });
      }
    } else {
      if (markPrice !== null && markPrice > 0) markBySymbol.set(r.symbol, markPrice);
      if (qty !== 0 && (markPrice === null || valueBase === null)) {
        warnings.push(`Flex position ${r.symbol} (${ccy}) missing ${valueBase === null ? "FX/base valuation" : "mark price"}; valuation unavailable.`);
      }
      positions.push({
        symbol: r.symbol,
        assetCategory: cat,
        ...(r.subCategory ? { subCategory: r.subCategory } : {}),
        currency: ccy,
        qty,
        markPrice,
        valueBase,
        fxToBase: fx,
      });
    }
  }

  const lots: FlexBookDetails["lots"] = [];
  for (const r of lotRows) {
    const qty = num(r.position);
    if (!r.symbol || qty === undefined || qty === 0) continue;
    const ccy = r.currency || baseCcy;
    const fx = ccy === baseCcy ? 1 : (num(r.fxRateToBase) ?? fxByCcy.get(ccy) ?? null);
    // Never default missing lot openDate to statement asOf or missing basis/P&L to 0!
    const openDate = normDate(r.openDateTime) ?? normDate(r.openDate);
    const holdingPeriodDate = normDate(r.holdingPeriodDateTime) ?? openDate;
    const costRaw = num(r.costBasisMoney);
    const pnlRaw = num(r.fifoPnlUnrealized);
    const costBasisBase = num(r.costBasisMoneyInBase) ?? (costRaw !== undefined && fx !== null ? costRaw * fx : null);
    const unrealizedPnlBase = num(r.fifoPnlUnrealizedInBase) ?? (pnlRaw !== undefined && fx !== null ? pnlRaw * fx : null);
    const proven = openDate !== null && costBasisBase !== null && unrealizedPnlBase !== null;
    lots.push({ symbol: r.symbol, qty, openDate, holdingPeriodDate, costBasisBase, unrealizedPnlBase, proven });
  }

  const packEv = parseFlexPackEvidence(xml);
  const splits: FlexBookDetails["splits"] = (packEv.corporateActions ?? [])
    .filter(ca => ca.symbol && ca.date && ca.ratio !== undefined && ca.ratio > 0)
    .map(ca => ({ symbol: ca.symbol, date: ca.date, ratio: ca.ratio! }));

  const assignments = parseFlexAssignments(xml, asOf, baseCcy, fxByCcy, markBySymbol);
  const nativeWealth = parseFlexWealth(xml, base.account);
  const navBase = nativeWealth?.nav ?? base.navBase ?? null;

  return {
    valid: true,
    account: base.account,
    asOf,
    generatedAt: base.generatedAt,
    baseCurrency: baseCcy,
    navBase,
    cashByCurrency,
    positions,
    lots,
    options,
    splits,
    assignments,
    warnings,
  };
}

export function flexBookDetails(dataDir?: string): FlexBookDetails | undefined {
  const file = dataDir ? join(dataDir, "flex", "latest.xml") : statementFile("latest.xml");
  if (!existsSync(file)) return undefined;
  return parseFlexBookDetails(readFileSync(file, "utf8"));
}

/** Reads normalized assignment records from trades-latest.xml (and history) for inter-snapshot replay. */
export function flexTradeAssignments(
  dataDir: string | undefined,
  baseCcy: string,
  fxByCcy?: Map<string, number>,
  markBySymbol?: Map<string, number>,
): FlexBookAssignment[] {
  const file = dataDir ? join(dataDir, "flex", "trades-latest.xml") : statementFile("trades-latest.xml");
  if (!existsSync(file)) return [];
  try {
    const xml = readFileSync(file, "utf8");
    if (!validFlexStatement(xml)) return [];
    const stmt = attrs(xml.match(/<FlexStatement\b[^>]*>/)?.[0] ?? "");
    const fallbackAsOf = normDate(stmt.toDate) ?? normDate(stmt.fromDate) ?? "";
    if (!fallbackAsOf) return [];
    return parseFlexAssignments(xml, fallbackAsOf, baseCcy, fxByCcy, markBySymbol);
  } catch {
    return [];
  }
}

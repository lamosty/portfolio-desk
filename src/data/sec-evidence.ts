import { constants, createReadStream, existsSync, mkdirSync, openSync, closeSync, fstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { config } from "../config";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { secFetch } from "./sec";
import type { Companyfacts } from "./fundamentals";
import type { EvidenceDocument } from "./sec-evidence-worker";

export const SEC_EVIDENCE_LIMITS = { documentBytes: 8 * 1024 * 1024, totalBytes: 32 * 1024 * 1024, wallMs: 120_000, requestMs: 20_000, issuers: 3, maxIssuers: 10, issuerRequests: 5 } as const;
export class EvidenceBudget {
  readonly controller = new AbortController(); readonly signal = this.controller.signal;
  readonly deadline: number; bytes = 0; requests = 0; readonly perIssuer = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout>; private external?: AbortSignal;
  private externalAbort = () => this.controller.abort();
  constructor(readonly now = Date.now, opts: { signal?: AbortSignal; wallMs?: number } = {}) {
    this.deadline = now() + Math.min(SEC_EVIDENCE_LIMITS.wallMs, opts.wallMs ?? SEC_EVIDENCE_LIMITS.wallMs);
    this.timer = setTimeout(() => this.controller.abort(), Math.max(0, this.deadline - now()));
    this.external = opts.signal; opts.signal?.addEventListener("abort", this.externalAbort, { once: true });
    if (opts.signal?.aborted) this.controller.abort();
  }
  check() { if (this.signal.aborted || this.now() >= this.deadline) { this.controller.abort(); throw new Error("SEC evidence cancelled or expired"); } }
  charge(bytes: number) { this.check(); this.bytes += bytes; if (this.bytes > SEC_EVIDENCE_LIMITS.totalBytes) { this.controller.abort(); throw new Error("SEC evidence byte budget exceeded"); } }
  claim(issuer: string) {
    this.check(); const limit = issuer === "mapping" ? 1 : SEC_EVIDENCE_LIMITS.issuerRequests;
    if ((this.perIssuer.get(issuer) ?? 0) >= limit || this.requests >= 51) throw new Error("SEC evidence request budget exceeded");
    this.requests++; this.perIssuer.set(issuer, (this.perIssuer.get(issuer) ?? 0) + 1);
  }
  close() { clearTimeout(this.timer); this.external?.removeEventListener("abort", this.externalAbort); }
}
export async function abortable<T>(promise: Promise<T>, signal: AbortSignal, cancel: () => void = () => {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cancel(); cleanup(); reject(new Error("SEC evidence cancelled or expired")); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise.then(x => { cleanup(); signal.aborted ? reject(new Error("SEC evidence cancelled or expired")) : resolve(x); }, e => { cleanup(); reject(e); });
  });
}
export async function parseEvidence(text: string, kind: "json" | "xml", budget: EvidenceBudget, workerUrl = new URL("./sec-evidence-worker.ts", import.meta.url)): Promise<any> {
  budget.check(); if (Buffer.byteLength(text) > SEC_EVIDENCE_LIMITS.documentBytes) throw new Error("SEC evidence document limit");
  const worker = new Worker(workerUrl.href);
  try {
    const response = await abortable(new Promise<any>((resolve, reject) => {
      worker.onmessage = event => event.data.ok ? resolve(event.data.value) : reject(new Error("SEC evidence parse unavailable"));
      worker.onerror = () => reject(new Error("SEC evidence parse unavailable"));
      worker.postMessage({ text, kind });
    }), budget.signal, () => worker.terminate());
    budget.check(); return response;
  } finally { worker.terminate(); }
}
function admit(url: string, issuer: string) {
  const u = new URL(url);
  const map = issuer === "mapping" && u.hostname === "www.sec.gov" && u.pathname === "/files/company_tickers.json";
  const api = /^\d{10}$/.test(issuer) && u.hostname === "data.sec.gov" && (u.pathname === `/submissions/CIK${issuer}.json` || u.pathname === `/api/xbrl/companyfacts/CIK${issuer}.json`);
  const archive = /^\d{10}$/.test(issuer) && u.hostname === "www.sec.gov" && new RegExp(`^/Archives/edgar/data/${Number(issuer)}/[0-9]{18}/[A-Za-z0-9._-]+$`).test(u.pathname);
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.search || u.hash || !(map || api || archive)) throw new Error("SEC evidence URL refused");
}
export async function boundedSecText(url: string, issuer: string, budget: EvidenceBudget): Promise<string> {
  admit(url, issuer); budget.check();
  const request = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const signal = AbortSignal.any([request.signal, budget.signal]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await secFetch(url, { signal, deadline: budget.deadline, now: budget.now, claim: () => {
      budget.claim(issuer);
      timer = setTimeout(() => request.abort(), Math.max(0, Math.min(SEC_EVIDENCE_LIMITS.requestMs, budget.deadline - budget.now())));
    } });
    budget.check();
    if (!response.ok || response.status >= 300 && response.status < 400 || !response.body) { void response.body?.cancel().catch(() => {}); throw new Error("SEC evidence response unavailable"); }
    reader = response.body.getReader();
    let size = 0, text = ""; const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      budget.check();
      const chunk = await abortable(reader.read(), signal, () => { void reader!.cancel().catch(() => {}); });
      budget.check(); if (chunk.done) break;
      size += chunk.value.byteLength; budget.charge(chunk.value.byteLength);
      if (size > SEC_EVIDENCE_LIMITS.documentBytes) { request.abort(); throw new Error("SEC evidence document limit"); }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode(); budget.check(); return text;
  } finally { clearTimeout(timer); if (reader) { void reader.cancel().catch(() => {}); } }
}
export async function boundedFileText(file: string, budget: EvidenceBudget): Promise<string> {
  budget.check();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const st = fstatSync(fd);
  if (!st.isFile() || st.size > SEC_EVIDENCE_LIMITS.documentBytes) { closeSync(fd); throw new Error("SEC evidence cache limit"); }
  const stream = createReadStream(file, { fd, autoClose: true, highWaterMark: 65536 });
  const decoder = new TextDecoder("utf-8", { fatal: true }); let text = "", size = 0;
  const abort = () => stream.destroy(new Error("SEC evidence cancelled or expired"));
  budget.signal.addEventListener("abort", abort, { once: true });
  try {
    for await (const chunk of stream) {
      budget.check(); const bytes = chunk as Buffer; size += bytes.length; budget.charge(bytes.length);
      if (size > SEC_EVIDENCE_LIMITS.documentBytes) throw new Error("SEC evidence cache limit");
      text += decoder.decode(bytes, { stream: true });
    }
    text += decoder.decode(); budget.check(); return text;
  } finally { budget.signal.removeEventListener("abort", abort); stream.destroy(); }
}
export async function cachedSecEnvelope(name: string, budget: EvidenceBudget) {
  if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) throw new Error("SEC cache name refused");
  const file = join(config().dataDir, "cache", "sec", name);
  const envelope = await parseEvidence(await boundedFileText(file, budget), "json", budget);
  if (!Number.isFinite(envelope.at) || typeof envelope.text !== "string" || envelope.at > budget.now()) throw new Error("Invalid SEC cache envelope");
  const n = Buffer.byteLength(envelope.text); budget.charge(n);
  if (n > SEC_EVIDENCE_LIMITS.documentBytes) throw new Error("SEC evidence document limit");
  return { text: envelope.text as string, fetchedAt: new Date(envelope.at).toISOString(), stale: budget.now() - envelope.at > 12 * 3600_000 };
}
export type FilingEvidence = { version: 1; symbol: string; cik: string; accession: string; form: string; filed: string; source: string; fetchedAt: string; hash: string; document: EvidenceDocument; companyfacts?: import("./fundamentals").Companyfacts; factsFetchedAt?: string };
const evidenceFile = (symbol: string) => join(config().dataDir, "cache", "quality-evidence", `${symbol}.json`);
export async function readFilingEvidence(symbol: string, budget: EvidenceBudget): Promise<FilingEvidence> {
  const value = await parseEvidence(await boundedFileText(evidenceFile(symbol), budget), "json", budget);
  if (value.version !== 1 || value.symbol !== symbol || !/^\d{10}$/.test(value.cik) || !/^\d{10}-\d{2}-\d{6}$/.test(value.accession) || !/^(10-K|10-Q)(\/A)?$/.test(value.form) || !value.document?.facts || !value.document.contexts || !value.document.units || !/^\d{4}-\d{2}-\d{2}$/.test(value.filed) || !Number.isFinite(Date.parse(value.fetchedAt)) || Date.parse(value.fetchedAt) > budget.now() || !/^[a-f0-9]{64}$/.test(value.hash)) throw new Error("SEC filing evidence invalid");
  admit(value.source, value.cik);
  if (!value.source.includes(`/Archives/edgar/data/${Number(value.cik)}/${value.accession.replaceAll("-", "")}/`)) throw new Error("SEC evidence accession mismatch");
  return value;
}
function saveEvidence(value: FilingEvidence, budget: EvidenceBudget) {
  budget.check(); const file = evidenceFile(value.symbol), dir = join(config().dataDir, "cache", "quality-evidence");
  mkdirSync(dir, { recursive: true, mode: 0o700 }); const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const text = JSON.stringify(value); if (Buffer.byteLength(text) > SEC_EVIDENCE_LIMITS.documentBytes) throw new Error("SEC evidence output limit");
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, text); budget.check(); renameSync(temp, file); }
  finally { closeSync(fd); rmSync(temp, { force: true }); }
}

/** Keep four years of the screen's standard facts; the original Companyfacts
 * response still warms the same SEC envelope that the symbol tool reads. */
export function qualityFacts(data: Companyfacts, asOf: string): Companyfacts {
  const since = new Date(Date.parse(asOf) - 4 * 366 * 864e5).toISOString().slice(0, 10);
  const tags = new Set(["RevenuesNetOfInterestExpense", "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax",
    "OperatingIncomeLoss", "NetIncomeLossAvailableToCommonStockholdersBasic", "NetIncomeLoss", "GrossProfit", "CostOfRevenue", "CostOfGoodsAndServicesSold",
    "NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations", "PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToDevelopSoftware"]);
  const gaap = Object.fromEntries(Object.entries(data.facts["us-gaap"] ?? {}).filter(([tag]) => tags.has(tag)).map(([tag, c]) => [tag, { units: Object.fromEntries(Object.entries(c.units).map(([unit, fs]) => [unit,
    fs.filter(f => f.end >= since && f.end <= asOf && f.filed <= asOf && /^(10-Q|10-K)(\/A)?$/.test(f.form))])) }]));
  return { cik: data.cik, entityName: data.entityName, facts: { "us-gaap": gaap } };
}
export function qualityDocument(document: EvidenceDocument): EvidenceDocument {
  const facts = document.facts.filter(f => f.concept.startsWith("dei:") || f.concept === "us-gaap:WeightedAverageNumberOfSharesOutstandingBasic"
    || typeof f.value === "string" && (/split/i.test(f.value) || /^us-gaap:EarningsPerShare.*TextBlock$/.test(f.concept)));
  const contexts = new Set(facts.map(f => f.context)), units = new Set(facts.map(f => f.unit));
  return { facts, contexts: Object.fromEntries(Object.entries(document.contexts).filter(([id]) => contexts.has(id))), units: Object.fromEntries(Object.entries(document.units).filter(([id]) => units.has(id))) };
}

/** Explicit finite warm only; this function is never reachable from quality_screen. */
export async function warmQualityEvidence(symbols: string[], options: { limit?: number; signal?: AbortSignal; budget?: EvidenceBudget; cacheOnly?: boolean } = {}) {
  requireProviderAccess("SEC"); if (cachedDataOnly()) throw new Error("SEC warm unavailable in cached-only mode");
  const unique = [...new Set(symbols.map(s => s.trim().toUpperCase()))];
  if (!unique.length || unique.length > 100 || unique.some(s => !/^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(s))) throw new Error("SEC warm requires bounded explicit symbols");
  const limit = options.limit ?? SEC_EVIDENCE_LIMITS.issuers;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("SEC warm issuer limit must be 1–10");
  const budget = options.budget ?? new EvidenceBudget(Date.now, { signal: options.signal });
  const rows: { symbol: string; status: string; reason?: string }[] = [];
  const read = async (url: string, issuer: string, name: string, kind: "json" | "xml" | "text" = "json") => {
    let envelope;
    try { envelope = await cachedSecEnvelope(name, budget); } catch { budget.check(); }
    if (!options.cacheOnly && envelope?.stale && /^(?:company_tickers|companyfacts-|submissions-)/.test(name)) envelope = undefined;
    if (!envelope && options.cacheOnly) {
      const source = name === "company_tickers.json" ? "ticker_mapping" : name.startsWith("companyfacts-") ? "companyfacts" : name.startsWith("submissions-") ? "submissions"
        : url.endsWith("/index.json") ? "filing_index" : kind === "xml" ? "instance" : "primary_document";
      throw new Error(`cached_${source}_unavailable`);
    }
    const text = envelope?.text ?? await boundedSecText(url, issuer, budget);
    const fetchedAt = envelope?.fetchedAt ?? new Date(budget.now()).toISOString();
    const value = kind === "text" ? text : await parseEvidence(text, kind, budget);
    if (name.startsWith("companyfacts-") && (Number(value?.cik) !== Number(issuer) || !value?.facts)) throw new Error("Companyfacts CIK mismatch");
    // Reuse the symbol tool's cache rather than create another facts store. Never
    // archive filing documents here; only mutable SEC API envelopes are shared.
    if (!envelope && /^(?:company_tickers|companyfacts-|submissions-)/.test(name)) {
      const dir = join(config().dataDir, "cache", "sec"); mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, name), temp = `${file}.${crypto.randomUUID()}.tmp`;
      try { writeFileSync(temp, JSON.stringify({ at: Date.parse(fetchedAt), text }), { mode: 0o600 }); budget.check(); renameSync(temp, file); }
      finally { rmSync(temp, { force: true }); }
    }
    return { value, text, fetchedAt };
  };
  try {
    const mapping = (await read("https://www.sec.gov/files/company_tickers.json", "mapping", "company_tickers.json")).value;
    for (const symbol of unique.slice(0, limit)) {
      try {
        budget.check();
        const hits = Object.values(mapping as Record<string, any>).filter((c: any) => c.ticker === symbol);
        if (hits.length !== 1) throw new Error("Ticker mapping unavailable");
        const cik = String((hits[0] as any).cik_str).padStart(10, "0"); if (!/^\d{10}$/.test(cik)) throw new Error("CIK invalid");
        const submissions = (await read(`https://data.sec.gov/submissions/CIK${cik}.json`, cik, `submissions-${cik}.json`)).value;
        const recent = submissions.filings?.recent;
        const indices = (recent?.form ?? []).flatMap((form: string, i: number) => /^(10-Q|10-K)(\/A)?$/.test(form) ? [i] : []);
        indices.sort((a: number, b: number) => String(recent.filingDate[b]).localeCompare(String(recent.filingDate[a])) || b - a);
        const i = indices[0]; if (i === undefined) throw new Error("Recent primary filing unavailable");
        const accession = recent.accessionNumber[i], doc = recent.primaryDocument[i], filed = recent.filingDate[i], form = recent.form[i];
        if (/\/A$/.test(form) || indices.some((j: number) => /\/A$/.test(recent.form[j]) && recent.filingDate[j] === filed)) throw new Error("Current amendment evidence unsupported");
        if (!/^\d{10}-\d{2}-\d{6}$/.test(accession) || !/^[A-Za-z0-9._-]+$/.test(doc) || !/^\d{4}-\d{2}-\d{2}$/.test(filed)) throw new Error("Filing identity invalid");
        const base = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}/`;
        const accounting = await read(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, cik, `companyfacts-${cik}.json`);
        if (Number(accounting.value.cik) !== Number(cik) || !accounting.value.facts) throw new Error("Companyfacts CIK mismatch");
        await read(base + doc, cik, `document-${createHash("sha256").update(base + doc).digest("hex")}.json`, "text");
        const index = (await read(base + "index.json", cik, `document-${createHash("sha256").update(base + "index.json").digest("hex")}.json`)).value;
        const instances = (index.directory?.item ?? []).filter((x: any) => typeof x.name === "string" && /(?:_htm|_html)\.xml$/.test(x.name));
        if (instances.length !== 1) throw new Error("Complete extracted instance unavailable");
        const source = base + instances[0].name;
        const parsed = await read(source, cik, `document-${createHash("sha256").update(source).digest("hex")}.json`, "xml");
        if (Object.values((parsed.value as EvidenceDocument).contexts).some(c => Number(c.cik) !== Number(cik))) throw new Error("Instance CIK mismatch");
        const value: FilingEvidence = { version: 1, symbol, cik, accession, form, filed, source, fetchedAt: parsed.fetchedAt, hash: createHash("sha256").update(parsed.text).digest("hex"), document: qualityDocument(parsed.value), companyfacts: qualityFacts(accounting.value, new Date(budget.now()).toISOString().slice(0, 10)), factsFetchedAt: accounting.fetchedAt };
        saveEvidence(value, budget); rows.push({ symbol, status: "warmed" });
      } catch (e) {
        const reason = e instanceof Error && /^cached_(?:ticker_mapping|companyfacts|submissions|filing_index|instance|primary_document)_unavailable$/.test(e.message) ? e.message : "bounded_evidence_unavailable";
        rows.push({ symbol, status: "unavailable", reason: budget.signal.aborted ? "cancelled_or_budget_exhausted" : reason }); if (budget.signal.aborted) break;
      }
    }
    return { rows, unprocessed: unique.filter(s => !rows.some(r => r.symbol === s)), requests: budget.requests, bytes: budget.bytes, paidRequests: 0 };
  } finally { if (!options.budget) budget.close(); }
}

import { companyFilings, companyFor, filingUrl, secDocument } from "./sec";
import { cachedDataOnly } from "./access";

const LIMITS = { documents: 6, totalTextCharacters: 100_000, outputBytes: 200_000, companyCharacters: 200, descriptionCharacters: 500, typeCharacters: 40 };
// Avoid ending a returned prefix with half of a supplementary Unicode character.
const prefix = (text: string, length: number) => text.slice(0, length).replace(/[\ud800-\udbff]$/, "");

// EDGAR HTML is not necessarily XML. Bun's HTML parser handles malformed HTML and
// inline XBRL; do not strip tags with a regexp (it joins table cells and leaks hidden facts).
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", hellip: "…", copy: "©", reg: "®", trade: "™", minus: "−" };
function decode(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (!name.startsWith("#")) return entities[name.toLowerCase()] ?? whole;
    const n = name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : whole;
  });
}

async function readable(html: string): Promise<string> {
  // Some archive responses include the submission's SGML header before the HTML.
  const body = (html.match(/<html\b[\s\S]*<\/html\s*>/i)?.[0] ?? html).replace(/<!doctype[^>]*>/gi, "");
  let cellDepth = 0;
  const rewriter = new HTMLRewriter()
    .on("script, style, head, noscript, ix\\:hidden, ix\\:header, [hidden]", { element(e) { e.remove(); } })
    .on("*", { element(e) {
      if (/(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(e.getAttribute("style") ?? "")) e.remove();
    } })
    .on("td, th", {
      element(e) { cellDepth++; e.before(" | "); e.onEndTag(() => { cellDepth--; }); },
    })
    .on("tr", { text(t) { t.replace(t.text.replace(/[ \t\r\n\f]+/g, " "), { html: true }); } })
    .on("p, div, section, h1, h2, h3, h4, h5, h6, tr, table, ul, ol, li, pre", { element(e) { const separator = cellDepth && !["tr", "table"].includes(e.tagName) ? " " : "\n"; e.before(separator); e.after(separator); } })
    .on("br, hr", { element(e) { e.before(cellDepth ? " " : "\n"); } })
    .on("*", { element(e) { e.removeAndKeepContent(); } })
    .onDocument({ comments(c) { c.remove(); } });
  return decode(await rewriter.transform(new Response(body)).text()).replace(/\u00a0/g, " ")
    .replace(/[ \t\r\f]+/g, " ").replace(/ *\n */g, "\n").replace(/^\| /gm, "").replace(/^[| ]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n").trim();
}

type IndexEntry = { description: string; type: string; href: string };
async function documentIndex(html: string): Promise<IndexEntry[]> {
  const entries: IndexEntry[] = [];
  let cells: { text: string; href: string }[] = [];
  const rewriter = new HTMLRewriter()
    .on("table tr", {
      element(e) { cells = []; e.onEndTag(() => {
        if (cells.length >= 4 && cells[2]?.href) entries.push({ description: decode(cells[1]!.text).trim(), type: decode(cells[3]!.text).trim(), href: decode(cells[2]!.href) });
      }); },
      text(t) { const cell = cells.at(-1); if (cell) cell.text += t.text; },
    })
    .on("table tr td", { element() { cells.push({ text: "", href: "" }); } })
    .on("table tr td a[href]", { element(e) { const cell = cells.at(-1); if (cell && !cell.href) cell.href = e.getAttribute("href") ?? ""; } });
  await rewriter.transform(new Response(html)).text();
  return entries;
}

/** Only direct documents within this accession. SEC's /ix?doc= viewer links are wrappers. */
function documentUrl(href: string, directory: string): string {
  let url = new URL(href, directory);
  if (url.pathname === "/ix" || url.pathname === "/ixviewer/doc/action") {
    const doc = url.searchParams.get("doc");
    if (!doc) throw new Error("SEC document viewer link has no document path");
    url = new URL(doc, directory);
  }
  const base = new URL(directory);
  const path = decodeURIComponent(url.pathname);
  if (url.origin !== base.origin || !path.startsWith(base.pathname) || path.slice(base.pathname.length).includes("/") || !/\.(?:html?|txt)$/i.test(path) || url.search || url.hash)
    throw new Error("SEC index document is outside this filing or is not a text document");
  if (url.href.length > 2048) throw new Error("SEC document link exceeds 2048 characters");
  return url.href;
}

export async function filingText(symbol: string, accession: string, maxChars = 12_000) {
  if (!/^[A-Z0-9.^-]{1,12}$/i.test(symbol)) throw new Error("A single company symbol is required");
  if (!/^\d{10}-\d{2}-\d{6}$/.test(accession)) throw new Error("A hyphenated SEC accession number is required");
  if (!Number.isInteger(maxChars) || maxChars < 500 || maxChars > 50_000) throw new Error("maxChars must be an integer from 500 to 50000 (per document)");
  symbol = symbol.toUpperCase();
  const company = await companyFor(symbol);
  if (!company) throw new Error(`No SEC company registration found for ${symbol}`);
  if (!/^\d{10}$/.test(company.cik) || Number(company.cik) <= 0) throw new Error("SEC company CIK is invalid");
  const year = Number(accession.slice(11, 13));
  const since = `${year >= 90 ? 1900 + year : 2000 + year}-01-01`;
  const forms = ["8-K", "8-K/A", "6-K", "6-K/A"];
  let ref = (await companyFilings(company.cik, since, forms)).find(f => f.accession === accession);
  // News Atom can publish an accession before the 12h submissions cache expires.
  // One explicit refresh on a missing identity; no retries after an HTTP refusal.
  if (!ref && !cachedDataOnly()) ref = (await companyFilings(company.cik, since, forms, true)).find(f => f.accession === accession);
  if (!ref) throw new Error(`No Form 8-K or 6-K with accession ${accession} found for ${symbol}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ref.filed)) throw new Error("SEC filing date is invalid");
  if (!ref.doc) throw new Error("SEC submissions metadata has no primary document for this filing");
  const directory = `https://www.sec.gov/Archives/edgar/data/${Number(company.cik)}/${accession.replace(/-/g, "")}/`;
  const indexSource = `${directory}${accession}-index.html`;
  const index = await secDocument(indexSource);
  const entries = await documentIndex(index.text);
  if (!entries.length) throw new Error("SEC document index could not be read; exhibit coverage is unknown");
  const mainSource = documentUrl(filingUrl(company.cik, ref), directory);
  if (!entries.some(e => e.type === ref.form && documentUrl(e.href, directory) === mainSource))
    throw new Error("SEC document index does not identify the requested primary filing");
  // All textual EX-99 exhibits are returned, not guessed from a filename. A 6-K often
  // puts its actual news in an exhibit described merely as 'Exhibit 99.1'. Type/description
  // remain explicit; an investor presentation must not be labeled a press release.
  const selected: { source: string; role: "main" | "exhibit"; type: string; description: string }[] = [{ source: mainSource, role: "main", type: ref.form, description: "Primary filing" }];
  const isRelease = (e: IndexEntry) => /(?:press|news|earnings)\s*release/i.test(e.description);
  for (const entry of entries.filter(e => /^EX-99(?:\.|$)/i.test(e.type) || isRelease(e)).sort((a, b) => Number(isRelease(b)) - Number(isRelease(a)))) {
    const source = documentUrl(entry.href, directory);
    if (!selected.some(d => d.source === source)) selected.push({ source, role: "exhibit", type: entry.type, description: entry.description });
  }
  type Document = typeof selected[number] & { fetchedAt: string; text: string; characters: number; returnedCharacters: number; truncated: boolean; metadataTruncated: boolean; note?: string; truncationReason?: string };
  const documents: Document[] = [];
  const companyName = prefix(company.name, LIMITS.companyCharacters);
  const coverage = { eligibleDocuments: selected.length, returnedDocuments: 0, omittedDocuments: selected.length, truncatedDocuments: 0, returnedTextCharacters: 0, metadataTruncated: companyName !== company.name, complete: false };
  const result = { symbol, company: companyName, cik: company.cik, form: ref.form, filed: ref.filed, accession, source: mainSource, indexSource, sourceName: "SEC EDGAR", maxCharsPerDocument: maxChars, limits: { ...LIMITS }, creditsUsed: 0, coverage, documents,
    note: "Plain text of the primary document and textual EX-99 or release exhibits listed in the SEC document index; named releases precede other exhibits. Table rows use lines and cells use |. Other exhibit types are not included; document type and description do not establish that an exhibit is a press release. Per-document and total limits apply. coverage.complete is false if text or metadata was cut or eligible documents were omitted; use the SEC index/source links for the remainder. Filed is the SEC filing date, not the event date." };
  const updateCoverage = () => {
    coverage.returnedDocuments = documents.length;
    coverage.omittedDocuments = selected.length - documents.length;
    coverage.truncatedDocuments = documents.filter(d => d.truncated).length;
    coverage.returnedTextCharacters = documents.reduce((n, d) => n + d.returnedCharacters, 0);
    coverage.metadataTruncated = companyName !== company.name || documents.some(d => d.metadataTruncated);
    coverage.complete = !coverage.omittedDocuments && !coverage.truncatedDocuments && !coverage.metadataTruncated;
  };
  for (const document of selected) {
    if (documents.length >= LIMITS.documents || coverage.returnedTextCharacters >= LIMITS.totalTextCharacters) break;
    const raw = await secDocument(document.source);
    const text = await readable(raw.text);
    if (!text) throw new Error(`SEC ${prefix(document.type, LIMITS.typeCharacters)} document has no readable text: ${document.source}`);
    const type = prefix(document.type, LIMITS.typeCharacters), description = prefix(document.description, LIMITS.descriptionCharacters);
    const returned: Document = { ...document, type, description, fetchedAt: raw.fetchedAt, text: "", characters: text.length, returnedCharacters: 0, truncated: false, metadataTruncated: type !== document.type || description !== document.description };
    const available = Math.min(maxChars, LIMITS.totalTextCharacters - coverage.returnedTextCharacters, text.length);
    documents.push(returned);
    const setText = (length: number) => {
      returned.text = prefix(text, length);
      returned.returnedCharacters = returned.text.length;
      returned.truncated = returned.returnedCharacters < text.length;
      if (returned.truncated) {
        returned.note = `Cut to ${returned.returnedCharacters} of ${text.length} characters; read the source for the remaining text.`;
        returned.truncationReason = length < available ? "output_byte_limit" : available < Math.min(maxChars, text.length) ? "total_text_limit" : "per_document_limit";
      } else { delete returned.note; delete returned.truncationReason; }
      updateCoverage();
    };
    setText(available);
    // Measure the actual serialized data, including UTF-8, JSON escaping and bounded
    // metadata. Count limits alone do not bound Unicode or control-character output.
    if (Buffer.byteLength(JSON.stringify(result)) > LIMITS.outputBytes) {
      let low = 0, high = available - 1;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2); setText(mid);
        if (Buffer.byteLength(JSON.stringify(result)) <= LIMITS.outputBytes) low = mid;
        else high = mid - 1;
      }
      setText(low);
      if (!returned.returnedCharacters || Buffer.byteLength(JSON.stringify(result)) > LIMITS.outputBytes) { documents.pop(); updateCoverage(); }
      break;
    }
  }
  updateCoverage();
  return result;
}

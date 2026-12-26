import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { filingText } from "../../src/data/filing-text";
import { companyEvents, companyFor } from "../../src/data/sec";
import { newsFeed } from "../../src/data/news";
import { withCachedData } from "../../src/data/access";
const role = process.argv[2], calls: string[] = [];
if (role?.startsWith("unset")) delete process.env.SEC_USER_AGENT;
const fixture = (name: string) => readFileSync(new URL(`sec-filing-text/${name}`, import.meta.url), "utf8");
const accession = "0900000001-26-000001";
const date = new Date().toISOString().slice(0, 10);
let submissionsReads = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input); calls.push(url);
  if (new URL(url).hostname.endsWith("sec.gov") && !new Headers(init?.headers).get("User-Agent")) throw new Error("Fixture identification missing");
  // A request that leaves without a contact is refused, which would also record a pause.
  if (role?.startsWith("unset") && new URL(url).hostname.endsWith("sec.gov")) return new Response("Synthetic refusal", {status:403});
  if (url.endsWith("company_tickers.json")) return Response.json({ 0: { cik_str: 900000001, ticker: "SYNTH", title: "Synthetic Company" } });
  if (url.includes("/submissions/")) {
    submissionsReads++;
    if (role === "stale-submissions" && submissionsReads === 1) return Response.json({filings:{recent:{form:[]}}});
    return Response.json({ filings: { recent: { form: ["6-K"], filingDate: [date], accessionNumber: [accession], primaryDocument: ["main.htm"] } } });
  }
  if (url.includes("browse-edgar")) return new Response("<feed></feed>");
  if (!new URL(url).hostname.endsWith("sec.gov")) return new Response("<rss><channel></channel></rss>");
  if (role === "denied" || role === "rate-limited") return new Response("Synthetic refusal", { status: role === "rate-limited" ? 429 : 403 });
  if (url.endsWith("-index.html")) {
    let html = fixture("index.html");
    if (role === "bad-index") html = "<html><body>Temporarily unavailable</body></html>";
    if (role === "outside") html = html.replace('href="release.htm"', 'href="https://example.org/release.htm"');
    if (role === "missing-main") html = html.replace("<td>6-K</td>", "<td>EX-10.2</td>");
    return new Response(html);
  }
  if (url.endsWith("main.htm")) return new Response(role === "empty-document" ? "<html><body><ix:hidden>Hidden fact</ix:hidden></body></html>" : fixture("main.htm"));
  if (role === "exhibit-denied" && url.endsWith("release.htm")) return new Response("Synthetic refusal", {status:429});
  if (url.endsWith("release.htm")) return new Response(role === "truncated" ? `<html><body><p>${"X".repeat(520)}</p></body></html>` : fixture("release.htm"));
  if (url.endsWith("slides.htm")) return new Response(fixture("slides.htm"));
  throw new Error(`Unexpected fixture request: ${url}`);
}) as typeof fetch;
try {
  if (role === "unset") {
    const errors = [];
    for (const task of [() => companyFor("SYNTH"), () => filingText("SYNTH", accession), () => companyEvents(["SYNTH"])]) {
      try { await task(); } catch (e) { errors.push((e as Error).message); }
    }
    const news = await newsFeed(["SYNTH"], `${date}T00:00:00Z`);
    console.log(JSON.stringify({ errors, secCalls: calls.filter(url => new URL(url).hostname.endsWith("sec.gov")), paused: existsSync(join(process.env.DESK_HTTP_STATE_DIR!, "sec.gov.json")), secCoverage: news.coverage.filter(c => c.source === "SEC EDGAR") }));
  } else if (role === "cached-missing") {
    await companyFor("SYNTH");
    await companyEvents(["SYNTH"]);
    await withCachedData(() => filingText("SYNTH", "0900000001-26-000002"));
  } else if (role === "invalid") {
    const errors = [];
    for (const task of [() => filingText("SYNTH", "bad"), () => filingText("SYNTH", accession, 499), () => filingText("SYNTH", accession, 50001), () => filingText("../path", accession), () => filingText("SYNTH", "0900000001-26-000002")]) {
      try { await task(); } catch (e) { errors.push((e as Error).message); }
    }
    console.log(JSON.stringify({ errors, calls }));
  } else {
    const first = await filingText("synth", accession, role === "truncated" ? 500 : undefined);
    const count = calls.length;
    const cached = await withCachedData(() => filingText("SYNTH", accession, role === "truncated" ? 500 : undefined));
    console.log(JSON.stringify({ first, cached, count, calls }));
  }
} catch (e) { console.log(JSON.stringify({ error: (e as Error).message, calls })); }

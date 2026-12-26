import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { filingText } from "../../src/data/filing-text";
import { withCachedData } from "../../src/data/access";
const role = process.argv[2]!, location = process.argv[3] ?? "main";
if (role.endsWith("unset")) delete process.env.SEC_USER_AGENT;
const accession = "0900000001-26-000001", base = `https://www.sec.gov/Archives/edgar/data/900000001/${accession.replace(/-/g, "")}/`;
const calls: string[] = [];
const main = "<html><body><h1>Synthetic filing</h1></body></html>";
const block = '<html><head><title>SEC.gov | Request Rate Threshold Exceeded</title></head><body><h1>Request Rate Threshold Exceeded</h1><p>Your request originates from an undeclared automated tool. Please update your user agent.</p></body></html>';
const target = `${base}${location === "index" ? accession + "-index.html" : location === "exhibit" ? "release.htm" : "main.htm"}`;
const cacheFile = join(process.env.DESK_DATA_DIR!, "cache", "sec", `document-${createHash("sha256").update(target).digest("hex")}.json`);
const row = (name: string, type: string, description: string) => `<tr><td>1</td><td>${description}</td><td><a href="${name}">${name}</a></td><td>${type}</td></tr>`;
let refusing = role.startsWith("block");
let index = `<html><body><table>${row("main.htm", "6-K", "Primary filing")}`;
if (role.startsWith("many")) {
  for (let i = 1; i <= 60; i++) index += row(`ex${i}.htm`, "EX-99." + i, i === 60 ? "Press release" : "Presentation");
} else index += row("release.htm", role === "metadata" ? "EX-99." + "1".repeat(100000) : "EX-99.1", role === "metadata" ? "Press release " + "D".repeat(100000) : "Press release");
index += "</table></body></html>";
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input); calls.push(url);
  if (url.endsWith("company_tickers.json")) return Response.json({ 0: { ticker: "SYNTH", title: role === "metadata" ? "A".repeat(100000) : "Synthetic Company", cik_str: 900000001 } });
  if (url.includes("/submissions/")) return Response.json({ filings: { recent: { form: ["6-K"], filingDate: ["2026-10-07"], accessionNumber: [accession], primaryDocument: ["main.htm"] } } });
  if (url === target && refusing) return new Response(block);
  if (url.endsWith("-index.html")) return new Response(index);
  if (url.endsWith("main.htm")) return new Response(role === "control" ? '<html><head><title>Synthetic Company 6-K</title></head><body><h1>Synthetic filing</h1><p>The incident report quoted "Request Rate Threshold Exceeded" and "Your request originates from an undeclared automated tool".</p></body></html>' : main);
  if (url.endsWith("release.htm")) return new Response("<html><body><p>Synthetic release.</p></body></html>");
  if (/\/ex\d+\.htm$/.test(url)) return new Response(`<html><body>${(role === "many-unicode" ? "界" : role === "many-escaped" ? "\u0001" : "X").repeat(50000)}</body></html>`);
  throw new Error("Unexpected fixture request");
}) as typeof fetch;
const attempt = async (cachedOnly = false) => {
  try {
    const result = await (cachedOnly ? withCachedData(() => filingText("SYNTH", accession)) : filingText("SYNTH", accession));
    return { success: true, complete: result.coverage.complete };
  } catch (e) { return { success: false, error: (e as Error).message }; }
};
if (role.startsWith("block")) {
  const first = await attempt(), cachedAfterFailure = existsSync(cacheFile);
  const callsAfterFailure = calls.length;
  refusing = false;
  const paused = await attempt();
  const state = join(process.env.DESK_HTTP_STATE_DIR!, "sec.gov.json");
  const cooldown = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : null;
  console.log(JSON.stringify({ first, cachedAfterFailure, paused, cachedAfterPause: existsSync(cacheFile), callsAfterFailure, cooldown, calls }));
} else if (role === "poison") {
  await attempt();
  writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), text: block }));
  const cachedOnly = await attempt(true), preservedForCachedOnly = JSON.parse(readFileSync(cacheFile, "utf8")).text === block;
  const first = await attempt(), cachedAfterFailure = existsSync(cacheFile), count = calls.length;
  const recovered = await attempt();
  console.log(JSON.stringify({ cachedOnly, preservedForCachedOnly, first, cachedAfterFailure, count, recovered, calls }));
} else {
  const result = await filingText("SYNTH", accession, role === "many-documents" ? 500 : 50000);
  console.log(JSON.stringify({ result, bytes: Buffer.byteLength(JSON.stringify(result)), calls }));
}

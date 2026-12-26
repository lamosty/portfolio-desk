import { politeFetch, politeExitCode, DESK_USER_AGENT } from "../src/data/polite-http";
// Run under the same lock as daily refresh; historical files never replace rolling evidence.
// flock -n ~/.oml-desk/flex/refresh.lock bun scripts/flex-history.ts trades --previous-year
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";
import { deskTimeZone, config, secret } from "../src/config";
import { parseFlexTransfers, validFlexStatement } from "../src/data/flex";
import { outboundIdentity } from "../src/data/outbound-identity";
import { flexPredecessors } from "../src/data/flex-accounts";
import { splitFlexHistory } from "../src/data/flex-history-data";

const usage = "usage: bun scripts/flex-history.ts <trades|account> <from yyyymmdd> <to yyyymmdd> | <trades|account> --previous-year | trades --since-2020";
const validDay = (s: string) => {
  if (!/^\d{8}$/.test(s)) return false;
  const iso = s.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
  try { return new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) === iso; } catch { return false; }
};

/** Identity comes from actual XML attributes, including rows, never comments or CDATA. */
function summary(xml: string) {
  if (!validFlexStatement(xml)) throw new Error("Invalid Flex statement; retained files unchanged.");
  const parser = new SaxesParser({ xmlns: false }), accounts = new Set<string>(), dates: string[] = [];
  let statements = 0, account: string | undefined, executions = 0, tradeRows = 0, lotRows = 0, positionRows = 0;
  let from = "", to = "";
  parser.on("opentag", ({ name, attributes: a }) => {
    if (a.accountId) accounts.add(a.accountId);
    if (name === "FlexStatement") { statements++; account = a.accountId; from = a.fromDate ?? ""; to = a.toDate ?? ""; }
    if (name === "OpenPosition") positionRows++;
    if (name === "Lot") lotRows++;
    if (name === "Trade") {
      tradeRows++;
      if (!a.levelOfDetail || a.levelOfDetail === "EXECUTION") { executions++; if (a.tradeDate) dates.push(a.tradeDate); }
    }
  });
  parser.write(xml).close();
  if (statements !== 1 || !account || accounts.size !== 1 || !accounts.has(account))
    throw new Error("Missing or ambiguous account identity; retained files unchanged.");
  if (!validDay(from) || !validDay(to) || from > to) throw new Error("Invalid statement dates; retained files unchanged.");
  dates.sort();
  return { account, from, to, tradeRows, executions, lotRows, positionRows, firstTrade: dates[0] ?? null, lastTrade: dates.at(-1) ?? null };
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  return (await run(args)).code;
}

type RunResult = { code: number; saved: boolean };
const outcome = (code: number, saved = false): RunResult => ({ code, saved });

async function run(args: string[]): Promise<RunResult> {
  const [kind, ...windowArgs] = args;
  if (kind !== "trades" && kind !== "account") throw new Error(usage);
  if (kind === "trades" && windowArgs.length === 1 && windowArgs[0] === "--since-2020") {
    if (!secret("FLEX_HISTORY_QUERY_ID")) { console.log(JSON.stringify({ status: "missing-history-query" })); return outcome(1); }
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).replaceAll("-", "");
    const currentYear = Number(today.slice(0, 4));
    for (let year = 2020; year <= currentYear; year++) {
      const result = await run([kind, `${year}0101`, year === currentYear ? today : `${year}1231`]);
      if (!result.saved) return result;
    }
    return outcome(0);
  }
  let [from, to] = windowArgs;
  if (windowArgs.length === 1 && from === "--previous-year") {
    const year = Number(new Intl.DateTimeFormat("en", { timeZone: deskTimeZone(), year: "numeric" }).format(new Date())) - 1;
    from = `${year}0101`; to = `${year}1231`;
  } else if (windowArgs.length !== 2) throw new Error(usage);
  if (!from || !to || !validDay(from) || !validDay(to) || from > to) throw new Error(usage);
  const window = `${kind} ${from}-${to}`;
  const report = (status: string, extra = {}) => console.log(JSON.stringify({ window, status, ...extra }));
  const historyQuery = secret("FLEX_HISTORY_QUERY_ID");
  const token = secret("FLEX_TOKEN"), query = historyQuery || secret(kind === "trades" ? "FLEX_TRADES_QUERY_ID" : "FLEX_QUERY_ID");
  if (!token || !query) { report("missing-credentials"); return outcome(1); }
  const cfg = config(), flexDir = join(cfg.dataDir, "flex"), history = join(flexDir, "history");
  // Both query kinds establish the account. Fail closed on conflicting/invalid retained evidence.
  const retained = ["latest.xml", "trades-latest.xml"].map(name => {
    const own = join(flexDir, name); return existsSync(own) ? own : join(cfg.omlDir, "data", name);
  }).filter(existsSync);
  const rollingCount = retained.length, predecessors = flexPredecessors();
  if (existsSync(history)) retained.push(...readdirSync(history).filter(n => /^(?:trades|account)-.*\.xml$/.test(n)).map(n => join(history, n)));
  const summaries = retained.map(path => {
    const xml = readFileSync(path, "utf8"); // Read failures still mean the job could not run.
    try { return summary(xml); } catch { return undefined; }
  });
  if (summaries.some(s => !s)) { report("retained-data-invalid"); return outcome(1); }
  const rollingAccounts = new Set(summaries.slice(0, rollingCount).map(s => s!.account));
  if (rollingAccounts.size > 1) { report("retained-account-conflict"); return outcome(1); }
  const currentAccount = [...rollingAccounts][0];
  if (summaries.some((s, i) => s!.account !== currentAccount && !predecessors.some(p => p.account === s!.account)
    && !/^(?:trades|account)-unlisted-[a-f0-9]{12}-\d{8}-\d{8}\.xml$/.test(basename(retained[i]!)))) { report("retained-account-conflict"); return outcome(1); }
  const call = async (step: "SendRequest" | "GetStatement", params: Record<string, string>) => {
    const url = new URL(step, "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/");
    url.search = new URLSearchParams({ t: token, v: "3", ...params }).toString();
    try {
      const response = await politeFetch(url, { headers: { "User-Agent": outboundIdentity(DESK_USER_AGENT, "Flex history User-Agent"), Accept: "application/xml" }, redirect: "error", signal: AbortSignal.timeout(60_000) });
      if (!response.ok) return { xml: "", http: response.status };
      return { xml: await response.text() };
    } catch { return { xml: "", http: 0 }; } // Never echo exceptions containing request URLs.
  };
  const code = (xml: string) => xml.match(/<ErrorCode>\s*(\d+)\s*<\/ErrorCode>/)?.[1];
  const error = (xml: string) => {
    let message = xml.match(/<ErrorMessage>([^<]{0,200})<\/ErrorMessage>/)?.[1]?.trim();
    // Provider messages are untrusted. Allow plain wording only, and scrub credentials even
    // when they contain no digits. URLs, account numbers, amounts and query IDs cannot pass.
    for (const value of [token, query]) message = message?.split(value).join("[redacted]");
    if (message && !/^[A-Za-z .,;'()\[\]-]+$/.test(message)) message = "Provider message omitted.";
    return { code: code(xml), ...(message ? { message } : {}) };
  };
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  // One SendRequest per invocation. Waiting on entry also spaces consecutive lock holders.
  await wait(6_000);
  const sent = await call("SendRequest", { q: query, fd: from, td: to });
  const reference = sent.xml.match(/<ReferenceCode>\s*(\d+)\s*<\/ReferenceCode>/)?.[1];
  if (code(sent.xml) || !/<Status>\s*Success\s*<\/Status>/i.test(sent.xml) || !reference) {
    report("send-failed", error(sent.xml));
    // A provider refusal, pending/auth/rate condition or unavailable request is an
    // observed condition, not a crashed scheduled job. Malformed success is unexpected.
    return outcome(code(sent.xml) || /<Status>\s*Fail\s*<\/Status>/i.test(sent.xml) || sent.http !== undefined ? 0 : 1);
  }
  await wait(kind === "trades" ? 60_000 : 15_000);
  const deadline = Date.now() + 15 * 60_000;
  let received = await call("GetStatement", { q: reference });
  while (code(received.xml) === "1019" && Date.now() < deadline) {
    await wait(30_000); received = await call("GetStatement", { q: reference });
  }
  if (code(received.xml) || !validFlexStatement(received.xml)) {
    report("get-failed", error(received.xml));
    return outcome(code(received.xml) || /<Status>\s*Fail\s*<\/Status>/i.test(received.xml) || received.http !== undefined ? 0 : 1);
  }
  const parts = splitFlexHistory(received.xml);
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const atomic = (file: string, contents: string) => {
    const temp = `${file}.${process.pid}.tmp`;
    try { writeFileSync(temp, contents, { mode: 0o600, flag: "wx" }); renameSync(temp, file); }
    finally { rmSync(temp, { force: true }); }
  };
  const coverageFile = join(flexDir, "history-coverage.json");
  // Read/validate before any replacement, so a damaged coverage file is never discarded.
  const coverage = existsSync(coverageFile) ? JSON.parse(readFileSync(coverageFile, "utf8")) : { version: 1, files: {} };
  if (coverage.version !== 1 || !coverage.files || typeof coverage.files !== "object" || Array.isArray(coverage.files)) throw new Error("Invalid private history coverage.");
  atomic(join(history, `raw-${kind}-${from}-${to}.xml`), received.xml);
  for (const part of parts) {
    const predecessor = predecessors.find(p => p.account === part.account);
    const slot = part.account === currentAccount || !currentAccount && !historyQuery
      ? "current" : predecessor ? encodeURIComponent(predecessor.label) : `unlisted-${createHash("sha256").update(part.account).digest("hex").slice(0, 12)}`;
    // Preserve legacy single-account filenames and bytes for existing one-year requests.
    const legacy = parts.length === 1 && slot === "current";
    const name = legacy ? `${kind}-${from}-${to}.xml` : `${kind}-${slot}-${part.from}-${part.to}.xml`;
    atomic(join(history, name), legacy ? received.xml : part.xml);
    coverage.files[name] = { account: part.account, label: slot === "current" ? "current" : predecessor?.label ?? "unlisted account",
      from: part.from, to: part.to, dates: part.dates, transfers: part.transfers };
  }
  atomic(coverageFile, JSON.stringify(coverage, null, 2) + "\n");
  const incoming = parts.map(p => summary(p.xml)).reduce((a, p) => ({ ...a, from: a.from < p.from ? a.from : p.from, to: a.to > p.to ? a.to : p.to,
    tradeRows: a.tradeRows + p.tradeRows, executions: a.executions + p.executions, lotRows: a.lotRows + p.lotRows, positionRows: a.positionRows + p.positionRows,
    firstTrade: [a.firstTrade, p.firstTrade].filter((d): d is string => !!d).sort()[0] ?? null,
    lastTrade: [a.lastTrade, p.lastTrade].filter((d): d is string => !!d).sort().at(-1) ?? null }),
    { from: "99999999", to: "", tradeRows: 0, executions: 0, lotRows: 0, positionRows: 0, firstTrade: null as string | null, lastTrade: null as string | null });
  const unlistedAccounts = new Set(parts.filter(p => p.account !== currentAccount && !predecessors.some(a => a.account === p.account)).map(p => p.account)).size;
  const identifiedPredecessorTransfers = parts.flatMap(p => parseFlexTransfers(p.xml)).filter(t =>
    t.direction === "IN" && t.account === currentAccount && predecessors.some(p => p.account === t.counterpartAccount)
    || t.direction === "OUT" && t.counterpartAccount === currentAccount && predecessors.some(p => p.account === t.account)).length;
  report(unlistedAccounts ? "saved-unlisted-accounts-excluded" : "saved", { ...incoming, unlistedAccounts, identifiedPredecessorTransfers });
  return outcome(0, true);
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (e) { console.error(e instanceof Error && e.message === usage ? usage : "History fetch failed; retained files unchanged."); process.exitCode = politeExitCode(); }
}

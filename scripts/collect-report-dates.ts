import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { config, ROOT } from "../src/config";
import { reportDates } from "../src/calc/report-moves";
import { reportSymbols, readReportDates, saveReportDates } from "../src/data/report-dates";
import { historyBars } from "../src/data/bars";
import { politeSourcePause } from "../src/data/polite-http";

type Page = { at: number; body: Record<string, any>; signature?: string };
export type CollectorArgs = { symbols?: string[]; since?: string; reuseSec?: string; offline?: boolean; now?: number };

/** Daily mutable indexes; old pages are reused only while SEC's descriptor is
 * unchanged. All network traffic is delegated to the installation's SEC helper. */
export async function collectReportDates(args: CollectorArgs = {}) {
  const now = args.now ?? Date.now(), cfg = config(), dir = join(cfg.dataDir, "report-dates", "sec");
  mkdirSync(dir, { recursive: true });
  let fetched = 0, reused = 0, blocked = false;
  let stopReason: string | undefined;
  const read = (file: string): Page | undefined => {
    if (!existsSync(file)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (raw.body && typeof raw.at === "number") return raw;
      if (typeof raw.text === "string" && typeof raw.at === "number") return { at: raw.at, body: JSON.parse(raw.text) };
      return { at: statSync(file).mtimeMs, body: raw };
    } catch { return undefined; }
  };
  const page = async (name: string, url: string, aliases: string[], signature?: string): Promise<Page> => {
    const local = read(join(dir, name));
    const valid = (body: any) => body && typeof body === "object" && !Array.isArray(body) && (name === "company_tickers.json"
      ? Object.values(body).length > 0 && Object.values(body).every((r: any) => typeof r?.ticker === "string" && /^\d+$/.test(String(r.cik_str)) && Number(r.cik_str) > 0)
      : Array.isArray(name.includes("-submissions-") ? body.form : body.filings?.recent?.form));
    const candidates = [local, ...aliases.map(read)].filter((p): p is Page => !!p && Number.isFinite(p.at) && p.at <= now + 60_000 && valid(p.body));
    let cached = candidates.find(p => signature ? p.signature === signature : now - p.at < 864e5);
    // An existing historical file may be imported once; remember its descriptor.
    if (!cached && signature && !local) cached = candidates[0];
    if (cached) {
      reused++;
      if (cached !== local) writeFileSync(join(dir, name), JSON.stringify({ ...cached, signature }));
      return cached;
    }
    if (!args.offline && !blocked) {
      const pause = politeSourcePause("sec.gov");
      if (pause) { blocked = true; stopReason = `SEC source paused until ${new Date(pause.until).toISOString()}.`; }
    }
    if (args.offline || blocked) {
      if (args.offline && candidates[0]) return candidates[0];
      throw new Error(stopReason ?? "SEC page unavailable in cache; collection incomplete.");
    }
    const temp = mkdtempSync(join(tmpdir(), "desk-sec-report-"));
    try {
      const out = join(temp, "page.json");
      const child = Bun.spawn(["bun", join(ROOT, "scripts", "sec-get.ts"), url, out], { cwd: ROOT, stdout: "pipe", stderr: "ignore" });
      const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      if (exit !== 0 || !existsSync(out)) {
        const status = output.match(/^Status: (\d{3}); bytes: \d+$/m)?.[1];
        // Polite refusals deliberately exit zero without a page. They stop this
        // collection too; a missing historical document (404) is issuer-specific.
        if (status !== "404") { blocked = true; stopReason = status ? `SEC helper returned HTTP ${status}; collection stopped.` : "SEC helper produced no page; collection stopped."; }
        throw new Error(stopReason ?? "SEC document unavailable (HTTP 404).");
      }
      const body = JSON.parse(readFileSync(out, "utf8"));
      if (!valid(body)) throw new Error("Invalid SEC JSON.");
      const result = { at: now, body, signature }, target = join(dir, name), pending = `${target}.${process.pid}.tmp`;
      writeFileSync(pending, JSON.stringify(result)); renameSync(pending, target); fetched++;
      return result;
    } finally { rmSync(temp, { recursive: true }); } // Only the folder this invocation made.
  };
  const aliases = (name: string, legacy = name) => [join(cfg.dataDir, "cache", "sec", legacy), ...(args.reuseSec ? [join(resolve(args.reuseSec), name)] : [])];
  const mapUrl = "https://www.sec.gov/files/company_tickers.json";
  const tickerMap = await page("company_tickers.json", mapUrl, aliases("company_tickers.json"));
  const tickers = new Map(Object.values(tickerMap.body).map((r: any) => [String(r.ticker).toUpperCase().replace(/-/g, "."), String(r.cik_str).padStart(10, "0")]));
  const symbols = args.symbols ?? reportSymbols(), issuers = new Map<string, Promise<{ pages: Record<string, any>[]; sources: { url: string; fetchedAt: string }[]; warnings: string[] }>>();
  let saved = 0, unmapped = 0, failed = 0; const errors: { symbol: string; reason: string }[] = [];
  // One issuer can have several classes. Load it once, using the earliest required date.
  const since = args.since ?? symbols.map(s => historyBars(s)[0]?.date).filter((d): d is string => !!d).sort()[0] ?? new Date(now - 6 * 366 * 864e5).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || new Date(since).toISOString().slice(0, 10) !== since) throw new Error("since must be YYYY-MM-DD.");
  for (const symbol of symbols) {
    const cik = tickers.get(symbol.replace(/-/g, "."));
    if (!cik) { unmapped++; errors.push({ symbol, reason: "No SEC ticker mapping (funds and foreign issuers may be outside 8-K coverage)." }); continue; }
    try {
      if (!issuers.has(cik)) issuers.set(cik, (async () => {
        const url = `https://data.sec.gov/submissions/CIK${cik}.json`;
        const recent = await page(`CIK${cik}.json`, url, aliases(`CIK${cik}.json`, `submissions-${cik}.json`));
        if (!Array.isArray(recent.body.filings?.recent?.form)) throw new Error("SEC submissions rows unavailable.");
        const pages = [recent.body], sources = [{ url: mapUrl, fetchedAt: new Date(tickerMap.at).toISOString() }, { url, fetchedAt: new Date(recent.at).toISOString() }], warnings: string[] = [];
        if (now - recent.at >= 864e5) warnings.push("Submissions index is stale; refresh unavailable.");
        if (now - tickerMap.at >= 864e5) warnings.push("SEC ticker map is stale; refresh unavailable.");
        for (const file of recent.body.filings.files ?? []) {
          if (file.filingTo < since || !/^CIK\d{10}-submissions-\d+\.json$/.test(file.name)) continue;
          const oldUrl = `https://data.sec.gov/submissions/${file.name}`;
          try {
            const old = await page(file.name, oldUrl, aliases(file.name), JSON.stringify(file));
            if (!Array.isArray(old.body.form)) throw new Error("Invalid older SEC submissions rows.");
            if (old.signature && old.signature !== JSON.stringify(file)) warnings.push(`Older submissions page ${file.name} descriptor changed; cached history may be incomplete.`);
            pages.push(old.body); sources.push({ url: oldUrl, fetchedAt: new Date(old.at).toISOString() });
          } catch { warnings.push(`Older submissions page ${file.name} unavailable; history incomplete.`); }
        }
        return { pages, sources, warnings };
      })());
      const result = await issuers.get(cik)!;
      const prior = readReportDates(symbol), reports = [...(prior?.cik === cik ? prior.reports : []), ...reportDates(result.pages)]
        .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
      const days = new Map<string, typeof reports[number]>();
      for (const r of reports) if (!days.has(r.date)) days.set(r.date, r);
      saveReportDates({ symbol, cik, since: prior?.cik === cik && prior.since < since ? prior.since : since, collectedAt: new Date(Math.min(now, ...result.sources.slice(0, 2).map(s => Date.parse(s.fetchedAt)))).toISOString(), sources: result.sources,
        reports: [...days.values()].filter(r => r.date >= since || !!prior?.reports.some(p => p.date === r.date)), warnings: result.warnings }); saved++;
    } catch { failed++; errors.push({ symbol, reason: stopReason ?? "SEC submissions unavailable or invalid; existing report store retained." }); }
  }
  const result = { at: new Date(now).toISOString(), symbols: symbols.length, issuers: issuers.size, saved, unmapped, failed, complete: failed === 0 && !blocked, fetched, reused, networkStopped: blocked, ...(stopReason ? { stopReason } : {}), errors };
  const logs = join(cfg.dataDir, "report-dates", "collections"); mkdirSync(logs, { recursive: true, mode: 0o700 });
  writeFileSync(join(logs, `${result.at.replace(/[:.]/g, "-")}.json`), JSON.stringify(result), { mode: 0o600 });
  return result;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), value = (key: string) => { const i = args.indexOf(key); return i >= 0 ? args[i + 1] : undefined; };
    const result = await collectReportDates({ symbols: value("--symbols")?.split(",").map(s => s.trim().toUpperCase()), since: value("--since"), reuseSec: value("--reuse-sec"), offline: args.includes("--offline") });
    console.log(JSON.stringify({ ...result, errors: result.errors.length, detail: "Private report-dates/collections log contains every unavailable symbol and reason." }));
    if (!result.complete) process.exitCode = 1;
  } catch { console.error("Report-date collection failed; verify arguments and cached SEC coverage."); process.exitCode = 1; }
}

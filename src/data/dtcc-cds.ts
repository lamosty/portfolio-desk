import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { csv } from "../builders/parsers";
import { cdsDays, cdsReadings, cdsView, newYorkDay, type CdsName, type CdsRow, type CdsView, type CdsWatch } from "../calc/cds";
import { config } from "../config";
import { requireProviderAccess } from "./access";
import { politeFetch } from "./polite-http";
import { zipMember } from "./sec";

export const CDS_OFF = "No credit-swap names are configured (desk.config.json creditSwaps.names), so the credit-swap watch is off.";
/** The issuers to watch come only from the installation's config; the repository names none. */
export function cdsWatch(settings = config().creditSwaps): CdsWatch {
  if (settings?.names !== undefined && !Array.isArray(settings.names))
    throw new Error("Invalid desk.config.json creditSwaps.names. Supply an array of issuers.");
  const names = (settings?.names ?? []).map(n => {
    if (!n || typeof n.key !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(n.key) || typeof n.name !== "string" || !n.name.trim() || typeof n.match !== "string" || !n.match.trim())
      throw new Error("Invalid desk.config.json creditSwaps.names: each entry needs a lower-case key, a name and a match pattern.");
    return { key: n.key, name: n.name, match: new RegExp(n.match, "i") };
  });
  if (new Set(names.map(n => n.key)).size !== names.length)
    throw new Error("Invalid desk.config.json creditSwaps.names. Issuer keys must be unique.");
  const alert = settings?.alertAboveBp ?? 400;
  if (!Number.isFinite(alert) || alert <= 20) throw new Error("Invalid desk.config.json creditSwaps.alertAboveBp: expected basis points above 20.");
  return { names, alertAboveBp: alert, label: settings?.label || "Credit-swap watch", about: settings?.about || "the credit of the watched issuers" };
}
const HEADERS = ["Dissemination Identifier", "Original Dissemination Identifier", "Action type", "Execution Timestamp", "Expiration Date", "UPI FISN",
  "UPI Underlier Name", "Underlying Asset Name", "Notional amount-Leg 1", "Fixed rate-Leg 1", "Other payment type", "Other payment amount"];
export function parseCdsCsv(text: string, names: CdsName[]): CdsRow[] {
  const table = csv(text), header = table.shift()?.map(c => c.trim().replace(/^\uFEFF/, ""));
  if (!header || HEADERS.some(h => !header.includes(h))) throw new Error("DTCC credit file is missing a required column");
  const out: CdsRow[] = [];
  for (const cells of table) {
    const get = (h: string) => cells[header.indexOf(h)]?.trim() ?? "";
    const name = names.find(n => n.match.test(get("UPI Underlier Name")) || n.match.test(get("Underlying Asset Name")));
    if (!name) continue;
    out.push({ key: name.key, id: get("Dissemination Identifier"), originalId: get("Original Dissemination Identifier"), action: get("Action type"),
      executedAt: get("Execution Timestamp"), maturity: get("Expiration Date"), fisn: get("UPI FISN"), notional: get("Notional amount-Leg 1"),
      coupon: get("Fixed rate-Leg 1"), upfrontType: get("Other payment type"), upfrontAmount: get("Other payment amount") });
  }
  return out;
}
type CdsFile = { missing: true } | { rows: CdsRow[] };
const folder = (root: string) => join(root, "cache", "dtcc-cds");
export function cachedCdsRows(root: string): { rows: CdsRow[]; updatedAt: string } {
  const dir = folder(root);
  if (!existsSync(dir)) throw new Error("No saved DTCC credit files");
  const files = readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  if (!files.length) throw new Error("No saved DTCC credit files");
  const rows: CdsRow[] = [];
  for (const file of files) {
    const data: CdsFile = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (data && "missing" in data && data.missing === true) continue;
    if (!data || !("rows" in data) || !Array.isArray(data.rows) || data.rows.some(r => !r || ["key", "id", "originalId", "action", "executedAt", "maturity", "fisn", "notional", "coupon", "upfrontType", "upfrontAmount"].some(k => typeof (r as any)[k] !== "string")))
      throw new Error("A saved DTCC credit file is unreadable");
    rows.push(...data.rows);
  }
  return { rows, updatedAt: files.at(-1)!.slice(0, 10) };
}
export function readCdsView(root: string, asOf: string, watch?: CdsWatch): CdsView {
  let w: CdsWatch;
  try { w = watch ?? cdsWatch(); } catch (e) { return { unavailable: (e as Error).message }; }
  if (!w.names.length) return { unavailable: CDS_OFF };
  try {
    const cache = cachedCdsRows(root);
    return cdsView(cdsReadings(cache.rows), w.names, asOf, cache.updatedAt, w.about);
  } catch { return { unavailable: "Saved DTCC credit data is missing or unreadable." }; }
}
async function boundedZip(response: Response, signal: AbortSignal) {
  const max = 5_000_000;
  if (Number(response.headers.get("content-length")) > max) { await response.body?.cancel(); throw new Error("DTCC ZIP exceeds size limit"); }
  if (!response.body) throw new Error("DTCC ZIP has no body");
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read(); signal.throwIfAborted(); if (next.done) break;
      size += next.value.length;
      if (size > max) { await reader.cancel(); throw new Error("DTCC ZIP exceeds size limit"); }
      chunks.push(next.value);
    }
    return Buffer.concat(chunks);
  } finally { signal.removeEventListener("abort", stop); reader.releaseLock(); }
}
export async function refreshCds(root: string, now: string, signal: AbortSignal, watch: CdsWatch = cdsWatch()): Promise<CdsView> {
  // With no names there is nothing to read, so the watch makes no DTCC request at all.
  if (!watch.names.length) return { unavailable: CDS_OFF };
  const names = watch.names;
  requireProviderAccess("DTCC");
  const today = newYorkDay(now), dir = folder(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let ago = 40; ago >= 1; ago--) {
    const date = new Date(Date.parse(`${today}T00:00:00Z`) - ago * 86_400_000), fileDate = date.toISOString().slice(0, 10);
    if ([0, 6].includes(date.getUTCDay())) continue;
    const path = join(dir, `${fileDate}.json`);
    if (existsSync(path)) continue;
    const stamp = fileDate.replaceAll("-", "_"), base = `SEC_CUMULATIVE_CREDITS_${stamp}`;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    const response = await politeFetch(`https://pddata.dtcc.com/ppd/api/report/cumulative/sec/${base}.zip`, { signal: timeout });
    let data: CdsFile;
    if (response.status === 404) {
      await response.body?.cancel();
      if (cdsDays(fileDate, today) < 3) continue;
      data = { missing: true };
    } else {
      if (!response.ok) { await response.body?.cancel(); throw new Error(`DTCC credit file answered ${response.status}`); }
      const bytes = await boundedZip(response, timeout);
      data = { rows: parseCdsCsv(zipMember(bytes, `${base}.csv`, 50_000_000, "DTCC credit"), names) };
    }
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 }); renameSync(temp, path);
  }
  return readCdsView(root, today, watch);
}

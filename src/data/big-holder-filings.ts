import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { secFetch } from "./sec";
import { writeHolderJson } from "../big-holders";

// SpaceX is an EDGAR registrant. Keep this table as the single line needed for a new issuer.
export const BITCOIN_COMPANIES = [
  { holder: "Tesla", symbol: "TSLA", cik: "0001318605" },
  { holder: "SpaceX", symbol: "SPCX", cik: "0001181412" },
  { holder: "Strategy", symbol: "MSTR", cik: "0001050446" },
];
const holdingSchema = z.object({ holder: z.string(), form: z.string(), period: z.string(), filed: z.string(), accession: z.string(),
  btc: z.number().nonnegative().nullable(), fairValue: z.number().nonnegative().nullable(), cost: z.number().nonnegative().nullable(),
  source: z.string().url(), missing: z.array(z.string()) });
export type FiledHolding = z.infer<typeof holdingSchema>;
export const filingStateSchema = z.object({ version: z.literal(1), attemptedAt: z.number().nonnegative(),
  holdings: z.array(holdingSchema), seen: z.array(z.string()).max(5_000), pending: z.array(z.string()).max(100), errors: z.array(z.string()) });
export type HolderFilings = z.infer<typeof filingStateSchema>;
export function readHolderFilings(root: string): HolderFilings {
  const path = join(root, "big-holder-filings.json");
  return existsSync(path) ? filingStateSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : { version: 1, attemptedAt: 0, holdings: [], seen: [], pending: [], errors: [] };
}
type Filing = { form: string; period: string; filed: string; accession: string; doc: string };
const contextTag = (s: string, tag: string) => s.match(new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([^<]*)<\\/(?:[\\w-]+:)?${tag}>`, "i"))?.[1]?.trim();

/** Read current-period inline XBRL facts. Nested nonFraction tags explicitly apply
 * the same printed number to multiple contexts; retain each context independently. */
export async function parseBitcoinHolding(html: string, holder: string, ref: Filing, source: string): Promise<FiledHolding> {
  const contexts = new Map<string, { date?: string; bitcoin: boolean; dimensional: boolean }>();
  for (const m of html.matchAll(/<(?:[\w-]+:)?context\b[^>]*\bid=["']([^"']+)["'][^>]*>([\s\S]*?)<\/(?:[\w-]+:)?context>/gi)) {
    const members = [...m[2]!.matchAll(/<(?:[\w-]+:)?explicitMember\b[^>]*>([^<]+)<\//gi)].map(x => x[1]!);
    contexts.set(m[1]!, { date: contextTag(m[2]!, "instant"), bitcoin: members.length > 0 && members.every(x => /BitcoinMember$/i.test(x)), dimensional: members.length > 0 || /typedMember/i.test(m[2]!) });
  }
  const facts: { name: string; context: string; value: number; bitcoin: boolean }[] = [];
  const stack: { attributes: string; start: number }[] = [];
  for (const m of html.matchAll(/<ix:nonFraction\b([^>]*)>|<\/ix:nonFraction>/gi)) {
    if (m[1] !== undefined) { if (!/\/\s*$/.test(m[1])) stack.push({ attributes: m[1], start: m.index! + m[0].length }); continue; }
    const open = stack.pop(); if (!open) throw new Error("Unbalanced inline XBRL fact");
    const attr = (name: string) => open.attributes.match(new RegExp(`\\b${name}=["']([^"']*)["']`, "i"))?.[1];
    const name = attr("name")?.split(":").at(-1) ?? "", context = attr("contextRef") ?? "", c = contexts.get(context);
    if (!c || c.date !== ref.period || c.dimensional && !c.bitcoin || !/(?:CryptoAsset|DigitalAsset|Bitcoin)/i.test(name) || /(?:Gain|Loss|Change|Purchase|Sale|Proceeds)/i.test(name)) continue;
    const text = html.slice(open.start, m.index).replace(/<[^>]*>/g, "").replace(/&(?:nbsp|#160);/g, " ").trim().replace(/,/g, "");
    if (!/^\d+(?:\.\d+)?$/.test(text) || attr("sign") === "-") continue;
    const scale = Number(attr("scale") ?? 0), value = Number(text) * 10 ** scale;
    const suffix = html.slice(m.index! + m[0].length, m.index! + m[0].length + 250).replace(/<[^>]*>/g, "");
    const bitcoin = c.bitcoin || /bitcoin/i.test(attr("unitRef") ?? "") || /^\s*(?:units? of |number of )?bitcoins?\b/i.test(suffix);
    if (Number.isFinite(value) && value >= 0) facts.push({ name, context, value, bitcoin });
  }
  if (stack.length) throw new Error("Unbalanced inline XBRL fact");
  const choose = (match: RegExp, units = false) => {
    const found = facts.filter(f => match.test(f.name) && (!units || f.bitcoin || /bitcoin/i.test(f.name)));
    const explicit = found.filter(f => f.bitcoin), selected = explicit.length ? explicit : found;
    const values = [...new Set(selected.map(f => f.value))]; return values.length === 1 ? values[0]! : null;
  };
  let btc = choose(/(?:CryptoAssetNumberOfUnits|Bitcoin(?:s)?(?:Held|Holdings|NumberOfUnits|Units)?)$/i, true);
  // Undimensioned generic units are bitcoin only when the disclosure expressly says
  // the digital assets consist solely of bitcoin; generic crypto totals stay unavailable.
  const plain = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  if (btc === null && /(?:digital|crypto) assets? (?:consist(?:s|ed)? (?:solely |exclusively )?of|(?:is|are) comprised (?:solely )?of) bitcoin/i.test(plain)) btc = choose(/CryptoAssetNumberOfUnits$/i);
  const fairValue = choose(/(?:CryptoAssetFairValue(?:Current|Noncurrent)?|DigitalAssetsFairValue|BitcoinFairValue)$/i), cost = choose(/(?:CryptoAssetCost|DigitalAssetsCostBasis|BitcoinCostBasis)$/i);
  return holdingSchema.parse({ holder, ...ref, btc, fairValue, cost, source,
    missing: [btc === null ? "Bitcoin units not stated unambiguously for this period" : "", fairValue === null ? "Fair value unavailable or ambiguous" : "", cost === null ? "Cost unavailable or ambiguous" : ""].filter(Boolean) });
}

export async function refreshHolderFilings(o: { root: string; now: number; signal: AbortSignal; dryRun?: boolean; fresh?: boolean; request?: typeof secFetch }): Promise<HolderFilings> {
  const state = readHolderFilings(o.root);
  if (!o.fresh && o.now - state.attemptedAt < 5 * 60_000) return state;
  state.attemptedAt = o.now; state.errors = [];
  const save = () => {
    // Each incremental save must itself remain readable after a crash.
    const initialized = state.seen.filter(a => a.endsWith(":initialized"));
    state.seen = [...new Set(state.seen.filter(a => !a.endsWith(":initialized")))].slice(-(5_000 - initialized.length)).concat(initialized);
    state.pending = [...new Set(state.pending)].slice(-100);
    if (!o.dryRun) writeHolderJson(o.root, "big-holder-filings.json", state);
  };
  // Persist the attempt before requests, including failures and refusal pauses.
  save();
  const get = async (url: string) => { const r = await (o.request ?? secFetch)(url, { signal: o.signal, deadline: o.now + 90_000 });
    if (!r.ok) { void r.body?.cancel(); throw new Error("SEC request failed"); } return r; };
  const filingText = async (url: string) => {
    const text = await (await get(url)).text();
    if (/Your Request Originates from an Undeclared Automated Tool|Request Rate Threshold Exceeded|Access Denied/i.test(text.slice(0, 10_000))) throw new Error("SEC refused filing access");
    return text;
  };
  const history: { co: typeof BITCOIN_COMPANIES[number]; refs: Filing[] }[] = [];
  const readPeriodic = async (co: typeof BITCOIN_COMPANIES[number], f: Filing) => {
    const url = `https://www.sec.gov/Archives/edgar/data/${Number(co.cik)}/${f.accession.replace(/-/g, "")}/${f.doc}`;
    const holding = await parseBitcoinHolding(await filingText(url), co.holder, f, url);
    state.holdings = [...state.holdings.filter(h => h.accession !== f.accession), holding];
    state.seen.push(f.accession); save();
  };
  for (const co of BITCOIN_COMPANIES) {
    try {
      const s = await (await get(`https://data.sec.gov/submissions/CIK${co.cik}.json`)).json() as any;
      if (Number(s.cik) !== Number(co.cik)) throw new Error("SEC issuer mismatch");
      const r = s.filings?.recent;
      if (!r || !["form", "filingDate", "accessionNumber", "primaryDocument", "reportDate"].every(k => Array.isArray(r[k]) && r[k].length === r.form.length)) throw new Error("Invalid SEC submissions");
      const refs: Filing[] = r.form.flatMap((form: string, i: number) => /^(?:10-Q|10-K|8-K)(?:\/A)?$/.test(form) ? [{ form, filed: r.filingDate[i], accession: r.accessionNumber[i], doc: r.primaryDocument[i], period: r.reportDate[i] }] : [])
        .sort((a: Filing, b: Filing) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession));
      for (const f of refs) if (!/^\d{10}-\d{2}-\d{6}$/.test(f.accession) || !/^[\w.-]+\.(?:htm|html|txt)$/i.test(f.doc) || !/^\d{4}-\d{2}-\d{2}$/.test(f.filed)) throw new Error("Invalid SEC filing reference");
      const initialized = state.seen.some(a => a.startsWith(`${co.cik}:`));
      if (!initialized) {
        // Seed historical current reports together, before slow periodic backfill.
        state.seen.push(...refs.filter(f => /^8-K/.test(f.form)).map(f => f.accession), `${co.cik}:initialized`); save();
      }
      const periodic = refs.filter(f => /^10-/.test(f.form) && !state.seen.includes(f.accession)).reverse();
      // Current holdings and new 8-Ks for every company precede historical work.
      const latest = periodic.shift(); if (latest) await readPeriodic(co, latest);
      history.push({ co, refs: periodic });
      for (const f of refs.filter(f => /^8-K/.test(f.form) && !state.seen.includes(f.accession))) {
        const url = `https://www.sec.gov/Archives/edgar/data/${Number(co.cik)}/${f.accession.replace(/-/g, "")}/${f.doc}`;
          // Read the complete submission, including exhibits, because a primary 8-K often only incorporates them.
          const full = `https://www.sec.gov/Archives/edgar/data/${Number(co.cik)}/${f.accession.replace(/-/g, "")}/${f.accession}.txt`;
          const text = await filingText(full);
          if (/bitcoin|digital[\s\u00a0-]*assets?/i.test(text.replace(/<[^>]*>/g, " "))) state.pending.push(`${co.holder} ${f.form}, filed ${f.filed}, mentions bitcoin or digital assets: ${url}`);
        state.seen.push(f.accession); save();
      }
      state.seen = state.seen.slice(-5_000); state.pending = [...new Set(state.pending)].slice(-100); save();
    } catch { state.errors.push(`${co.holder}: SEC scan incomplete; retained last filed evidence.`); save(); }
  }
  // Bounded backfill resumes at the next run. It cannot starve the latest filing or
  // the block reader, even when EDGAR's recent index contains years of history.
  let remaining = 12;
  for (const { co, refs } of history) {
    try { for (const f of refs) { if (remaining <= 0 || o.signal.aborted) break; remaining--; await readPeriodic(co, f); } }
    catch { state.errors.push(`${co.holder}: older periodic backfill incomplete; current evidence retained.`); save(); }
    if (remaining <= 0) break;
  }
  return state;
}

export function formatHolderFilings(state: HolderFilings): string[] {
  return BITCOIN_COMPANIES.map(co => { const h = state.holdings.filter(h => h.holder === co.holder).sort((a, b) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession)).at(-1);
    return h ? `${co.holder}: last filed ${h.btc === null ? "bitcoin units unavailable" : `${h.btc.toLocaleString("en-US")} BTC`}; fair value ${h.fairValue === null ? "unavailable" : `$${h.fairValue.toLocaleString("en-US")}`}; cost ${h.cost === null ? "unavailable" : `$${h.cost.toLocaleString("en-US")}`}; ${h.form}, period ${h.period}, filed ${h.filed}.`
      : `${co.holder}: last filed holding unavailable.`;
  }).concat(state.errors);
}

import { addressScript, bigHolderBookSchema, HOLDER_ADDRESS_CAP, EXCHANGE_ADDRESS_CAP, writeHolderJson, type BigHolderBook } from "../big-holders";
import { politeFetch } from "./polite-http";
import { readHolderFilings, BITCOIN_COMPANIES, type HolderFilings } from "./big-holder-filings";
import { BITCOIN_FUNDS } from "./bitcoin-funds";

// Only reviewed official artifacts. Never import labels from a restricted analytics service,
// including articles quoting that service. Addresses themselves remain in the private data dir.
export const COURT_WALLETS = "https://cdn.ca9.uscourts.gov/datastore/memoranda/2023/08/18/22-16085.pdf";
export const EXCHANGE_WALLETS = "https://raw.githubusercontent.com/okx/proof-of-reserves/main/example/okx_por_example.csv";
export const EXCHANGE_LICENSE = "Copyright (c) 2023 OKX.com. MIT License: https://github.com/okx/proof-of-reserves/blob/main/LICENSE";

export function extractCourtWallets(text: string) {
  // The opinion explicitly identifies this seizure-source address, rather than a heuristic cluster.
  return [...text.matchAll(/seized\s+from\s+Bitcoin\s+address\s+([13][a-km-zA-HJ-NP-Z1-9]{25,34})/g)].map(m => m[1]!);
}
export function extractExchangeWallets(csv: string) {
  return csv.split(/\r?\n/).flatMap(line => { const row = line.split(",");
    // The sample also contains invented demonstration rows: only signed, mainnet-era BTC entries.
    if (row[0] !== "BTC" || row[2] !== "BTC" || !/^\d+$/.test(row[3] ?? "") || Number(row[3]) < 800_000 || row[6] !== "I am an OKX address" || !row[7]) return [];
    try { addressScript(row[4]!); return [row[4]!]; } catch { return []; }
  });
}
export async function refreshHolderBook(o: { root: string; now: number; signal: AbortSignal; request?: (url: string, init?: RequestInit) => Promise<Response>;
  pdfText?: (body: Uint8Array) => Promise<string>; dryRun?: boolean; filings?: HolderFilings }): Promise<BigHolderBook> {
  const at = new Date(o.now).toISOString(), filings = o.filings ?? readHolderFilings(o.root);
  const holders: BigHolderBook["holders"] = BITCOIN_COMPANIES.map(co => {
    const h = filings.holdings.filter(h => h.holder === co.holder).sort((a, b) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession)).at(-1);
    return { holder: co.holder, group: "company", reportedBtc: h?.btc ?? null, reportedAt: h?.period ?? null, source: h?.source ?? null,
      note: co.holder === "Strategy" ? "No issuer-published address list found; no address ownership guessed." : "No usable unrestricted address source found. No analytics-service labels imported." };
  });
  holders.push({ holder: "US government", group: "government", reportedBtc: null, reportedAt: null, source: COURT_WALLETS,
    note: "Historical Silk Road seizure-source address only. The case seized 69370.22491543 BTC; this is not today's total US holding or a current downstream custody label." });
  for (const f of BITCOIN_FUNDS) holders.push({ holder: f.symbol, group: "fund", reportedBtc: null, reportedAt: null, source: f.url, note: `Not covered: ${f.reason}.` });
  const book: BigHolderBook = { version: 1, refreshedAt: at, holders, addresses: [], exchanges: [], notes: [
    `At most ${HOLDER_ADDRESS_CAP} holder addresses and ${EXCHANGE_ADDRESS_CAP} exchange labels. The holder bootstrap uses at most eight address reads, plus at most one fallback each, at shared ten-second host pacing.`,
    "Unknown destinations are an inference of likely custody change, never proof of sale. Descendant attribution becomes uncertain when inputs mix. Follow exposure for 30 days, up to three spending transactions.", EXCHANGE_LICENSE,
  ] };
  const get = async (url: string) => { const r = await (o.request ?? politeFetch)(url, { signal: o.signal, redirect: "error" });
    if (!r.ok) { void r.body?.cancel(); throw new Error("Reviewed wallet source unavailable; retained address book"); } return r; };
  const pdf = new Uint8Array(await (await get(COURT_WALLETS)).arrayBuffer());
  const text = await (o.pdfText ?? (async bytes => {
    const p = Bun.spawn(["pdftotext", "-layout", "-", "-"], { stdin: bytes, stdout: "pipe", stderr: "ignore" });
    const out = await new Response(p.stdout).text(); if (await p.exited !== 0) throw new Error("Court PDF could not be read"); return out;
  }))(pdf);
  const court = [...new Set(extractCourtWallets(text))];
  if (!court.length || court.length > HOLDER_ADDRESS_CAP) throw new Error("Court wallet list missing or over cap; retained address book");
  book.addresses = court.map(address => ({ address, script: addressScript(address), holder: "US government", group: "government", source: COURT_WALLETS, readAt: at }));
  const exchange = [...new Set(extractExchangeWallets(await (await get(EXCHANGE_WALLETS)).text()))];
  if (!exchange.length || exchange.length > EXCHANGE_ADDRESS_CAP) throw new Error("Exchange wallet list missing or over cap; retained address book");
  book.exchanges = exchange.map(address => ({ address, script: addressScript(address), holder: "OKX", group: "exchange", source: EXCHANGE_WALLETS, readAt: at }));
  book.notes.push(`Exchange coverage is ${exchange.length} addresses from OKX's historical example artifact, not its current complete reserve list. All other exchanges and fresh customer deposit addresses are unlabelled.`);
  const checked = bigHolderBookSchema.parse(book);
  if (!o.dryRun) writeHolderJson(o.root, "big-holders.json", checked);
  return checked;
}

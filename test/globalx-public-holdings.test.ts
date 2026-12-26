import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeGlobalXDownload, discoverGlobalXDownload, parseGlobalXPublicHoldings, refreshThemes, type ThemeETFConfig } from "../src/data/etf-holdings";

const header = "Net Assets (%),Ticker,Name,SEDOL,Market Price ($),Shares Held,Market Value ($)";
const notice = "The information contained herein may not be reproduced, redistributed or used to create any derivative works.";
const members = [
  { ticker: "AAA", name: "Synthetic common", sedol: "1234567", securityType: "Stock - Common" },
  { ticker: "ADRX", name: "Synthetic US ADR", sedol: "2345678", securityType: "Stock - Foreign" },
  { ticker: "1234 HK", name: "Synthetic foreign ordinary", sedol: "3456789", securityType: "Stock - Foreign" },
  { ticker: "NQ", name: "Synthetic index contract", sedol: "4567890", securityType: "Future (New)" },
  { ticker: "CASH", name: "Cash", sedol: "", securityType: "Cash" },
];
const table = (rows = members) => header + "\n" + rows.map(r => `1,${r.ticker},"${r.name.replaceAll('"', '""')}",${r.sedol},10,20,200`).join("\n") + `\n"${notice}"`;
function page(args: { ticker?: string; asOfDate?: string; actionId?: string; holdings?: typeof members; bound?: unknown; filename?: string; duplicateDialog?: boolean; fullDialog?: boolean } = {}) {
  const { ticker = "SYN", asOfDate = "Oct 15, 2026", actionId = "a".repeat(42), holdings = members, bound = null } = args;
  const fileName = args.filename ?? `${ticker}-holdings-${asOfDate.replace(",", "").replaceAll(" ", "-")}.csv`;
  const button = ["$", "$L3", null, { ticker, fileName, getCsv: "$h4", "data-document-type": "Holdings CSV" }];
  const dialog = ["$", "$L5", null, { ticker, fileName, asOfDate, holdings, title: args.fullDialog === false ? "Top ten holdings" : "All Holdings", downloadFullHoldingsLabel: "Download All Holdings List" }];
  // The ordinary page also has unrelated NAV dates, streaming controls,
  // imports, identical scalar updates, and UTF-8 text frames with newlines.
  const text = "Unrelated čž\nmultiline public text", bytes = Buffer.byteLength(text);
  const flight = `:HL["/style.css","style"]\n1:I[1,[],"module"]\n2:X\n2:C\n6:300\n6:300\n7:T${bytes.toString(16)},${text}\n4:${JSON.stringify({ id: actionId, bound })}\n8:${JSON.stringify({ navDate: "Oct 16, 2026", children: [button, dialog, ...(args.duplicateDialog ? [dialog] : [])] })}\n`;
  const mid = Math.floor(flight.length / 2);
  return [flight.slice(0, mid), flight.slice(mid)].map(s => `<script>self.__next_f.push([1,${JSON.stringify(s)}])</script>`).join("");
}
function response(text = table()) {
  return Buffer.from(`0:{"a":"$@1","f":""}\n2:T${Buffer.byteLength(text).toString(16)},${text}1:"$2"\n`);
}
const content = (text = table()) => new Response(response(text), { headers: { "Content-Type": "text/x-component; charset=utf-8" } });
const mapping: ThemeETFConfig = { funds: { SYN: { issuer: "globalx", name: "Global X Synthetic ETF", url: "https://www.globalxetfs.com/funds/syn/" } }, themes: { test: { label: "Synthetic equity proxy", funds: ["SYN"] } }, unsupportedThemes: {} };
const temporary = () => mkdtempSync(join(tmpdir(), "globalx-public-"));

test("discovers the current public control, full count and holdings date without confusing NAV or partial tables", () => {
  const d = discoverGlobalXDownload(page(), "SYN");
  expect(d.ticker).toBe("SYN"); expect(d.asOf).toBe("2026-10-15"); expect(d.holdings).toHaveLength(5); expect(d.fileName).toBe("SYN-holdings-Oct-15-2026.csv");
  expect(() => discoverGlobalXDownload(page({ ticker: "OTHER" }), "SYN")).toThrow("identity");
  expect(() => discoverGlobalXDownload(page({ filename: "OTHER-holdings-Oct-15-2026.csv" }), "SYN")).toThrow("identity");
  expect(() => discoverGlobalXDownload(page({ asOfDate: "Feb 30, 2026" }), "SYN")).toThrow("Invalid holdings date");
  expect(() => discoverGlobalXDownload(page({ duplicateDialog: true }), "SYN")).toThrow("ambiguous");
  expect(() => discoverGlobalXDownload(page({ holdings: [] }), "SYN")).toThrow("count");
  expect(() => discoverGlobalXDownload(page({ fullDialog: false }), "SYN")).toThrow("identity");
  expect(() => discoverGlobalXDownload("<html>Top ten holdings only</html>", "SYN")).toThrow("control is unavailable");
});
test("download action must be published, unbound and header-safe; conflicting data is rejected", () => {
  expect(() => discoverGlobalXDownload(page({ bound: ["unreviewed opaque data"] }), "SYN")).toThrow("unsupported");
  expect(() => discoverGlobalXDownload(page({ actionId: "invalid\r\nheader" }), "SYN")).toThrow("unsupported");
  const conflict = '<script>self.__next_f.push([1,"6:301\\n"])</script>';
  expect(() => discoverGlobalXDownload(page() + conflict, "SYN")).toThrow("conflict");
});
test("decodes the action return by UTF-8 byte lengths, including quoted multiline unicode names", () => {
  const rows = [{ ticker: "AAA", name: 'Synthetic čž, "quoted"\nname', sedol: "1234567", securityType: "Stock - Common" }];
  const text = table(rows), d = discoverGlobalXDownload(page({ holdings: rows }), "SYN");
  expect(decodeGlobalXDownload(response(text))).toBe(text);
  expect(parseGlobalXPublicHoldings(text, d).symbols).toEqual(["AAA"]);
  expect(() => decodeGlobalXDownload(response(text).subarray(0, 50))).toThrow("truncated");
  expect(() => decodeGlobalXDownload(Buffer.from('0:{"a":"$@1"}\n1:E{"message":"Failed"}\n'))).toThrow("did not return");
  expect(() => decodeGlobalXDownload(Buffer.from('0:{"a":"$@3"}\n1:"Net Assets (%),Ticker,Name,SEDOL,decoy"\n3:"wrong"\n'))).toThrow("did not return");
  expect(() => decodeGlobalXDownload(Buffer.from("<html>Denied</html>"))).toThrow();
});
test("full CSV must match every requested fund identity and count, while stock types preserve literal ADRs", () => {
  const d = discoverGlobalXDownload(page(), "SYN"), p = parseGlobalXPublicHoldings(table(), d);
  expect(p).toMatchObject({ asOf: "2026-10-15", sourceRows: 5, symbols: ["AAA", "ADRX"], excluded: { "cash, derivative or non-equity security type": 2, "overseas or non-stock ticker format": 1 } });
  expect(() => parseGlobalXPublicHoldings(table(members.slice(0, 3)), d)).toThrow("count");
  expect(() => parseGlobalXPublicHoldings(table().replace("ADRX", "WRONG"), d)).toThrow("requested fund");
  expect(() => parseGlobalXPublicHoldings(table().replace("Synthetic US ADR", "Another fund company"), d)).toThrow("requested fund");
  expect(() => parseGlobalXPublicHoldings(table().replace("2345678", "9999999"), d)).toThrow("requested fund");
  expect(() => parseGlobalXPublicHoldings(table().replace(notice, "Unexpected malformed footer"), d)).toThrow("count");
  expect(() => parseGlobalXPublicHoldings(table().replace("Shares Held", "Wrong Header"), d)).toThrow("header");
});
test("ordinary public refresh sends only the published action and ticker, retaining the actual CSV and both date pages", async () => {
  const dir = temporary(), calls: { url: string; init?: RequestInit }[] = [];
  try {
    const r = await refreshThemes(mapping, dir, async (url, init) => { calls.push({ url, init }); return init?.method === "POST" ? content() : new Response(page()); }, async () => {});
    expect(calls.map(c => c.url)).toEqual([mapping.funds.SYN!.url, "https://www.globalxetfs.com/funds/syn", mapping.funds.SYN!.url]);
    const post = calls[1]!.init!;
    expect(post.method).toBe("POST"); expect(post.redirect).toBe("manual"); expect(post.body).toBe('["SYN"]');
    expect(new Headers(post.headers).get("Next-Action")).toBe("a".repeat(42));
    expect(new Headers(post.headers).get("User-Agent")).toBe("oml-desk/1.0 (private market research; low volume)");
    for (const field of ["Cookie", "Authorization"]) expect(new Headers(post.headers).has(field)).toBe(false);
    expect(r.universes.test).toEqual(["AAA", "ADRX"]); expect(r.sources[0]!.sourceUrl).toBe("https://www.globalxetfs.com/funds/syn");
    expect(r.sources[0]!.sourceRows).toBe(5); expect(readFileSync(r.sources[0]!.rawFile, "utf8")).toBe(table());
    expect(r.sources[0]!.dateEvidenceFiles!.map(f => readFileSync(f, "utf8"))).toEqual([page(), page()]);
    const metadata = JSON.stringify({ ...r.sources[0], dateEvidenceFiles: undefined });
    expect(metadata).not.toContain("a".repeat(42));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("each refresh discovers its current deployment reference; failed or HTML downloads retain only complete dated sources", async () => {
  const dir = temporary();
  try {
    const first = await refreshThemes(mapping, dir, async (_, init) => init?.method === "POST" ? content() : new Response(page()), async () => {});
    let used = "";
    const second = await refreshThemes(mapping, dir, async (_, init) => {
      if (init?.method !== "POST") return new Response(page({ actionId: "b".repeat(42) }));
      used = new Headers(init.headers).get("Next-Action")!;
      return new Response("<html>Denied</html>");
    }, async () => {}, { allowUnavailable: true });
    expect(used).toBe("b".repeat(42)); expect(second.sources).toEqual(first.sources); expect(second.refreshErrors!.SYN).toContain("content type");
    const third = await refreshThemes(mapping, dir, async (_, init) => init?.method === "POST" ? content(table().replace("ADRX", "WRONG")) : new Response(page()), async () => {}, { allowUnavailable: true });
    expect(third.sources).toEqual(first.sources); expect(third.refreshErrors!.SYN).toContain("requested fund");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("changing published dates during a download cannot publish a falsely dated membership", async () => {
  const dir = temporary(); let gets = 0;
  try {
    const r = await refreshThemes(mapping, dir, async (_, init) => init?.method === "POST" ? content() : new Response(page({ asOfDate: ++gets === 1 ? "Oct 15, 2026" : "Oct 16, 2026" })), async () => {}, { allowUnavailable: true });
    expect(r.universes.test).toBeUndefined(); expect(r.unsupportedThemes.test).toContain("date changed during download"); expect(r.sources).toHaveLength(0);
    gets = 0;
    const changed = members.map((m, i) => i === 0 ? { ...m, securityType: "Mutual Fund" } : m);
    const changedType = await refreshThemes(mapping, dir, async (_, init) => init?.method === "POST" ? content() : new Response(page({ holdings: ++gets === 1 ? members : changed })), async () => {}, { allowUnavailable: true });
    expect(changedType.universes.test).toBeUndefined(); expect(changedType.unsupportedThemes.test).toContain("equity membership changed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

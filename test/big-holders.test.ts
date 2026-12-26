import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addressScript, applyHolderBlock, bigHolderBookSchema, holderCoverage, initializeHolderState, readHolderBook, rewindHolders, writeHolderJson, type BigHolderBook, type HolderBlock, type HolderState } from "../src/big-holders";
import { emptyOldCoinState, parseOldCoinBlock, parseOldCoinState, runOldCoinWatch, type OldCoinOptions, type OldCoinState } from "../src/old-coin-watch";
import { extractCourtWallets, extractExchangeWallets, refreshHolderBook } from "../src/data/big-holder-book";
import { readBigHolderSnapshot } from "../src/data/big-holder-snapshot";
import { mergeHolderCheck, prepareHolderCheck } from "../src/data/big-holder-refresh";

const SAT = 1e8, NOW = Date.parse("2026-12-03T12:00:00Z"), signal = () => new AbortController().signal;
const key = (n: number) => n.toString(16).padStart(64, "0");
// Generated fixtures, never addresses or ownership claims copied from a live source.
function address(n: number, version = 0) {
  const b = Buffer.concat([Buffer.from([version]), Buffer.alloc(20, n)]), sha = (v: Buffer) => createHash("sha256").update(v).digest();
  const all = Buffer.concat([b, sha(sha(b)).subarray(0, 4)]); let value = BigInt(`0x${all.toString("hex")}`), out = "";
  while (value) { out = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[Number(value % 58n)] + out; value /= 58n; }
  return "1".repeat(all.findIndex(x => x !== 0)) + out;
}
const addr = address(1), script = addressScript(addr), unknown = addressScript(address(2)), exchange = addressScript(address(3, 5));
function book(group: "company" | "government" | "fund" = "company"): BigHolderBook {
  const label = { address: addr, script, holder: "Fictional holder", group, source: "https://issuer.example/wallets", readAt: new Date(NOW).toISOString() };
  return bigHolderBookSchema.parse({ version: 1, refreshedAt: new Date(NOW).toISOString(), holders: [{ holder: label.holder, group, reportedBtc: 10, reportedAt: "2026-09-30", source: label.source, note: "Fixture" }], addresses: [label], exchanges: [{ ...label, address: address(3, 5), script: exchange, holder: "Fictional exchange", group: "exchange" }], notes: [] });
}
const init = (b = book()) => initializeHolderState(b, 100, key(100), NOW, async () => [{ txid: key(10), vout: 0, value: 5 * SAT, height: 90 }]);
function block(n: number, txs: HolderBlock["txs"], days = 0): HolderBlock { return { hash: key(n), previousHash: key(n - 1), time: Math.floor(NOW / 1000) + days * 86400, txs }; }
const tx = (n: number, previous: number, outputs: { script: string; value: number }[]) => ({ txid: key(n), inputs: [{ prevTxid: key(previous), index: 0 }], outputs });
const scratch = join(tmpdir(), "desk-big-holders/tests"); mkdirSync(scratch, { recursive: true });
const root = () => mkdtempSync(join(scratch, "run-"));
// The lines name the desk's own clock, so the tests set one instead of taking the computer's.
const zoned = mkdtempSync(join(scratch, "zone-")), dataDirBefore = process.env.DESK_DATA_DIR;
beforeAll(() => { writeFileSync(join(zoned, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin" })); process.env.DESK_DATA_DIR = zoned; });
afterAll(() => { if (dataDirBefore === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = dataDirBefore; rmSync(zoned, { recursive: true }); });

test("private atomic book validates checksums, conflicting labels and caps", () => {
  const b = book(), dir = root(); writeHolderJson(dir, "big-holders.json", b);
  expect(statSync(join(dir, "big-holders.json")).mode & 0o777).toBe(0o600); expect(readHolderBook(dir)).toEqual(b);
  expect(addressScript(address(4, 5))).toMatch(/^a914/);
  expect(() => addressScript(`${addr.slice(0, -1)}0`)).toThrow();
  expect(() => bigHolderBookSchema.parse({ ...b, exchanges: [...b.exchanges, b.exchanges[0]] })).toThrow();
  expect(() => bigHolderBookSchema.parse({ ...b, holders: [{ ...b.holders[0], holder: "__proto__" }] })).toThrow();
});

test("raw-script spends classify self, unknown and exchange; rollback and replay do not duplicate", async () => {
  const b = book(), s = await init(b), original = structuredClone(s);
  const first = block(101, [tx(11, 10, [{ script: unknown, value: 3 * SAT }, { script, value: 2 * SAT }])]);
  const wake = applyHolderBlock(s, b, 101, first);
  expect(wake).toHaveLength(1); expect(wake[0]).toContain("5 BTC spent"); expect(wake[0]).toContain("internal move"); expect(wake[0]).toContain("likely a custody change, not a sale"); expect(wake[0]).toContain("CET");
  expect(holderCoverage(b, s)[0]?.labelledBtc).toBe(2); expect(applyHolderBlock(s, b, 101, first)).toEqual([]);
  const follow = applyHolderBlock(s, b, 102, block(102, [tx(12, 11, [{ script: exchange, value: 3 * SAT }])], 2));
  expect(follow[0]).toContain("2 days after leaving"); expect(follow[0]).toContain("Fictional exchange");
  rewindHolders(s, 102); expect(s.height).toBe(101);
  rewindHolders(s, 101); expect(s.ledger).toEqual(original.ledger);
  expect(() => rewindHolders(s, 100)).toThrow("bootstrap anchor");
  expect(() => applyHolderBlock(s, b, 102, first)).toThrow("gap or reorg"); expect(s.ledger).toEqual(original.ledger);
});

test("follow ends at three spends or 30 days, while funds record net BTC without wakes", async () => {
  const b = book(), s = await init(b);
  for (let n = 101; n <= 103; n++) expect(applyHolderBlock(s, b, n, block(n, [tx(n - 90, n - 91, [{ script: unknown, value: 5 * SAT }])]))).toHaveLength(n === 101 ? 1 : 0);
  expect(applyHolderBlock(s, b, 104, block(104, [tx(14, 13, [{ script: exchange, value: 5 * SAT }])]))).toEqual([]);
  const expired = await init(b); applyHolderBlock(expired, b, 101, block(101, [tx(11, 10, [{ script: unknown, value: 5 * SAT }])]));
  expect(applyHolderBlock(expired, b, 102, block(102, [tx(12, 11, [{ script: exchange, value: 5 * SAT }])], 31))).toEqual([]); expect(expired.ledger.expired).toBe(1);
  const f = book("fund"), fs = await init(f);
  expect(applyHolderBlock(fs, f, 101, block(101, [tx(11, 10, [{ script: exchange, value: 3 * SAT }, { script, value: 2 * SAT }])]))).toEqual([]);
  expect(fs.ledger.daily["2026-12-03"]?.["Fictional holder"]).toBe(-3 * SAT);
});

test("weekly bootstrap is anchored and does not mutate prior state on failure", async () => {
  const b = book(), s = await init(b); applyHolderBlock(s, b, 101, block(101, [tx(11, 10, [{ script: unknown, value: 5 * SAT }])]));
  const next = await initializeHolderState(b, 101, key(101), NOW + 7 * 86400000, async () => [], s);
  expect(next.baselineHeight).toBe(101); expect(Object.keys(next.ledger.coins)).toHaveLength(1);
  const before = structuredClone(s);
  await expect(initializeHolderState(b, 101, key(101), NOW, async () => [{ txid: key(12), vout: 0, value: SAT, height: 102 }], s)).rejects.toThrow("anchor"); expect(s).toEqual(before);
});

test("shared old-coin scan downloads one block, sends holder wakes only to lead and reserves limiter", async () => {
  const b = book(); let state = { ...emptyOldCoinState(new Date(NOW).toISOString()), startHeight: 100, lastHeight: 100, recentHashes: [{ height: 100, hash: key(100) }], bigHolders: await init(b) };
  let downloads = 0, phone = 0; const lead: string[] = [];
  const o: OldCoinOptions = { root: root(), now: () => NOW, signal: signal(), holderBook: b, satoshiBlocks: new Set(),
    load: () => structuredClone(state), save: value => { state = parseOldCoinState(JSON.stringify(value)) as typeof state; },
    sources: { tip: async () => 101, hash: async h => key(h), block: async () => { downloads++; return { hash: key(101), previousHash: key(100), time: NOW / 1000, inputs: [], outputs: {}, transactions: 1, candidates: [], holderBlock: block(101, [tx(11, 10, [{ script: exchange, value: 5 * SAT }])]) }; }, output: async () => { throw new Error("Unneeded old output request"); }, nonce: async () => 0 },
    telegram: async () => { phone++; return "accepted"; }, lead: async (text, _s, urgent) => { expect(urgent).toBe(false); lead.push(text); return "accepted"; } };
  const result = await runOldCoinWatch(o); expect(result.errors).toEqual([]); expect(downloads).toBe(1); expect(phone).toBe(0); expect(lead).toHaveLength(1);
  await runOldCoinWatch(o); expect(downloads).toBe(1); expect(lead).toHaveLength(1);
  writeHolderJson(o.root, "big-holder-filings.json", { version: 1, attemptedAt: NOW, holdings: [], seen: [], pending: ["Fictional digital-assets filing"], errors: [] });
  const dry = await runOldCoinWatch({ ...o, dryRun: true });
  expect(dry.messages).toEqual([]); expect(lead).toHaveLength(1); expect(phone).toBe(0);
  expect(readBigHolderSnapshot(o.root, NOW).join("\n")).toContain("Bitcoin fund flows");
});

test("the shared raw parser retains every input and output script without changing the old-coin projection", () => {
  const raw = Buffer.from(readFileSync(join(import.meta.dir, "fixtures/old-coin-block-170.hex"), "utf8").replace(/\s/g, ""), "hex");
  const parsed = parseOldCoinBlock(raw), full = parsed.holderBlock!;
  expect(full.txs).toHaveLength(parsed.transactions); expect(full.time).toBe(parsed.time);
  expect(full.txs.flatMap(t => t.inputs.map(i => ({ ...i, txid: t.txid })))).toEqual(parsed.inputs);
  for (const t of full.txs) { expect(t.outputs.map(o => o.value)).toEqual(parsed.outputs[t.txid]!); expect(t.outputs.every(o => o.script.length > 0)).toBe(true); }
});

test("bad holder book, corrupt holder projection and wallet gaps cannot stall the alarm cursor or a later Satoshi alarm", async () => {
  for (const failure of ["book", "projection", "gap", "reorg"] as const) {
    const b = book(), dir = root(), holder = await init(b);
    if (failure === "book") writeFileSync(join(dir, "big-holders.json"), "invalid");
    if (failure === "gap") { holder.height = 99; holder.baselineHeight = 99; }
    let state: OldCoinState = parseOldCoinState(JSON.stringify({ ...emptyOldCoinState(new Date(NOW).toISOString()), startHeight: 100, lastHeight: 100,
      recentHashes: [{ height: 100, hash: key(100) }], bigHolders: failure === "projection" ? { invalid: true } : holder }));
    let phone = 0, unspent = 0; const c = { txid: key(50), prevTxid: key(9), index: 0 };
    const result = await runOldCoinWatch({ root: dir, now: () => NOW, signal: signal(), satoshiBlocks: new Set([9]), ...(failure === "book" ? {} : { holderBook: b }),
      load: () => structuredClone(state), save: value => { state = structuredClone(value); },
      sources: { tip: async () => 102, hash: async h => failure === "reorg" && h === 100 ? key(999) : key(h),
        block: async hash => { const h = hash === key(999) ? 100 : parseInt(hash, 16), previousHash = failure === "reorg" && h === 101 ? key(999) : key(h - 1);
          return { hash, previousHash, time: NOW / 1000, transactions: 1, candidates: h === 102 ? [c] : [], inputs: h === 102 ? [c] : [],
            outputs: { [c.txid]: [50 * SAT] }, holderBlock: { ...block(h, []), hash, previousHash } }; },
        output: async () => ({ type: "p2pk", value: 50 * SAT, height: 9, time: 1230000000, coinbase: true, nonce: 0 }), nonce: async () => 0,
        unspent: async () => { unspent++; throw new Error("Holder source unavailable"); } },
      telegram: async () => { phone++; return "accepted"; }, lead: async () => "accepted" });
    expect(result.lastHeight).toBe(102); expect(result.scanned).toContain(102); expect(phone).toBe(1); expect(unspent).toBe(0);
    expect(result.bigHolders.error).not.toBeNull(); expect(state.lastSuccessAt).toBe(new Date(NOW).toISOString());
  }
});

test("an unresolved holder refresh cannot delay alarms; failed and racing rechecks preserve the live cursor", async () => {
  const b = book(), holder = await init(b); let state: OldCoinState = { ...emptyOldCoinState(new Date(NOW).toISOString()), startHeight: 100, lastHeight: 100,
    recentHashes: [{ height: 100, hash: key(100) }], bigHolders: holder, holderError: "Re-check requested" };
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
  const c = { txid: key(50), prevTxid: key(9), index: 0 }, events: string[] = [];
  const sources: OldCoinOptions["sources"] = { tip: async () => 101, hash: async h => key(h), block: async () => ({ hash: key(101), previousHash: key(100),
    time: NOW / 1000, transactions: 1, candidates: [c], inputs: [c], outputs: { [c.txid]: [50 * SAT] }, holderBlock: block(101, []) }),
    output: async () => ({ type: "p2pk", value: 50 * SAT, height: 9, time: 1230000000, coinbase: true, nonce: 0 }), nonce: async () => 0,
    unspent: async () => { entered(); await gate; throw new Error("Holder provider failed"); } };
  const worker = prepareHolderCheck({ book: b, state: structuredClone(state), sources, now: NOW, signal: signal() }).catch(e => { events.push("holder failed"); return e; });
  await waiting;
  const result = await runOldCoinWatch({ root: root(), now: () => NOW, signal: signal(), sources, satoshiBlocks: new Set([9]), holderBook: b,
    load: () => structuredClone(state), save: value => { state = structuredClone(value); },
    telegram: async () => { events.push("phone"); return "accepted"; }, lead: async () => "accepted" });
  expect(result.lastHeight).toBe(101); expect(events).toEqual(["phone"]); release(); await worker; expect(events).toEqual(["phone", "holder failed"]);
  const stale = { before: JSON.stringify(holder), projection: await initializeHolderState(b, 101, key(101), NOW, async () => []) };
  expect(() => mergeHolderCheck(state, b, stale)).toThrow("advanced"); expect(state.lastHeight).toBe(101);
  const check = await prepareHolderCheck({ book: b, state: { ...state, holderError: "force" }, sources: { ...sources, unspent: async () => [] }, now: NOW, signal: signal() });
  expect(check).not.toBeNull(); expect(mergeHolderCheck(state, b, check!).lastHeight).toBe(101);
  expect(mergeHolderCheck(state, b, check!).bigHolders?.baselineHeight).toBe(101);
});

test("wallet-source adapters import only explicitly named court and signed mainnet-era own-exchange rows", async () => {
  expect(extractCourtWallets(`seized from Bitcoin address ${addr}`)).toEqual([addr]);
  const csv = `BTC,x,BTC,900000,${addr},x,I am an OKX address,signature\nBTC,x,BTC,100,${addr},x,I am an OKX address,signature`;
  expect(extractExchangeWallets(csv)).toEqual([addr]);
  const b = await refreshHolderBook({ root: root(), now: NOW, signal: signal(), pdfText: async () => `seized from Bitcoin address ${addr}`, request: async url => new Response(String(url).endsWith(".pdf") ? "fixture pdf" : csv.replaceAll(addr, address(3, 5))) });
  expect(b.addresses).toHaveLength(1); expect(b.exchanges).toHaveLength(1); expect(b.holders.filter(h => h.group === "company").every(h => h.reportedBtc === null)).toBe(true);
});

test("snapshot treats missing chain days as zero only for a labelled fund with complete fresh coverage", async () => {
  const b = book("fund"), dir = root(); b.holders[0]!.holder = "IBIT"; b.addresses[0]!.holder = "IBIT";
  const s = await initializeHolderState(b, 100, key(100), NOW - 2 * 86400000, async () => []);
  writeHolderJson(dir, "big-holders.json", b);
  writeHolderJson(dir, "old-coin-watch.json", { bigHolders: s, lastHeight: 100, lastSuccessAt: new Date(NOW).toISOString() });
  expect(readBigHolderSnapshot(dir, NOW).at(-1)).toContain("IBIT not covered (automated monitoring requires permission); labelled on-chain 0.00 BTC");
  writeHolderJson(dir, "old-coin-watch.json", { bigHolders: s, lastHeight: 100, lastSuccessAt: new Date(NOW - 2 * 86400000).toISOString() });
  expect(readBigHolderSnapshot(dir, NOW).at(-1)).toContain("IBIT not covered (automated monitoring requires permission); labelled on-chain unavailable");
});

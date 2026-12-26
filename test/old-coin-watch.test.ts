import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyHolderBook, type BigHolderBook } from "../src/big-holders";
import { emptyOldCoinState, oldCoinLeadTransport, oldCoinNonce, oldCoinSources, oldCoinSpendLine, oldCoinTelegram, oldCoinTelegramTransport, oldCoinTier,
  parseOldCoinBlock, parseOldCoinState, parseSatoshiBlocks, readOldCoinState, readSatoshiBlocks, runOldCoinWatch, saveOldCoinState, SATOSHI_BLOCKS_COUNT,
  satoshiBlocksDigest, spentOutput,
  OLD_COIN_WATCH_AGE, OLD_COIN_WATCH_LIMIT, parseOldCoinSeedRange, pruneOldCoinWatched, seedOldCoinWatch,
  mergeOldCoinWatched, onCounterLine, rewardExtranonce,
  oldCoinSweep, oldCoinRun, parseOldCoinRuns, readOldCoinRuns, oldCoinNeighbours, collectMovedCoins, recordMovedCoin, mergeMovedCounters,
  backfillOldCoinCounters, keyHash, type OldCoinRunKind, type OldCoinSources,
  oldCoinDigestText, oldCoinMovedOnLine, outputScriptType, BEFORE_2012_HEIGHT, SATOSHI_BLOCKS_LAST, type OldCoinDigest,
  type WatchedOutput,
  type CoinCandidate, type CoinSpend, type OldCoinOptions, type OldCoinState, type ParsedBlock, type SpentOutput } from "../src/old-coin-watch";
import { extractSatoshiBlocks } from "../scripts/satoshi-blocks";
import { notifyOldCoinLead, oldCoinHeader, OLD_COIN_HEADER } from "../src/level-notify";
import { DESK_USER_AGENT } from "../src/data/polite-http";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
import "../scripts/old-coin-watch";
useFictionalCoplora();
// The notices print clock times, so the desk's zone is fixed here rather than taken from the computer.
const zoned = mkdtempSync(join(tmpdir(), "desk-old-coin-zone-")), dataDirBefore = process.env.DESK_DATA_DIR;
beforeAll(() => { writeFileSync(join(zoned, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin" })); process.env.DESK_DATA_DIR = zoned; });
afterAll(() => {
  if (dataDirBefore === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = dataDirBefore;
  rmSync(zoned, { recursive: true });
});

// Recorded once from mempool.space/api/block/<hash>/raw and /tx/<previous txid>.
const BLOCK_HASH = "00000000d1145790a8694403d4063f323d499e655c83426834d4ce2f8dd4a2ee";
const raw = Buffer.from(readFileSync(join(import.meta.dir, "fixtures/old-coin-block-170.hex"), "utf8").replace(/\s/g, ""), "hex");
const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/old-coin-block-9-tx.json"), "utf8"));
const block9Header = readFileSync(join(import.meta.dir, "fixtures/old-coin-header-9.hex"), "utf8");
const block9Nonce = oldCoinNonce(block9Header, "000000008d9dc510f23c2657fc4f67bea30078cc05a90eb89e84cc475c080805");
// Recorded from mempool.space/api/block-height/<height> and /block/<hash>/header.
const miningHeaders = ([
  { height: 30102, hash: "00000000f780b80f077a0f8f8ce9579ca69b7527cf0be9cbb2d771b50b55cf0a", low: 34 },
  { height: 30692, hash: "000000006e4be7e5e8f48b979201117c6a1d21d2a2788a6d80009c8b1075e116", low: 246 },
] as const).map(h => ({ ...h, hex: readFileSync(join(import.meta.dir, `fixtures/old-coin-header-${h.height}.hex`), "utf8").trim() }));
const parsed = () => parseOldCoinBlock(raw, BLOCK_HASH);
const candidate = () => parsed().candidates[0]!;
const output = () => spentOutput(recorded, candidate());
const signal = () => new AbortController().signal;
const key = (height: number, fork = 0) => (height * 10 + fork).toString(16).padStart(64, "0");
const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
const listed: ReadonlySet<number> = new Set([9]);
const root = mkdtempSync(join(tmpdir(), "desk-old-coin-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const freshRoot = () => mkdtempSync(join(tmpdir(), "desk-old-coin-"));
const quietRows = (dir: string, at: number) => {
  const file = join(dir, "watch-quiet", `${new Date(at).toISOString().slice(0, 10)}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
};
const labelBook = (entries: { script: string; holder: string; group: "company" | "fund" | "exchange" }[]): BigHolderBook => {
  const book = emptyHolderBook("2026-01-01T00:00:00.000Z"), at = "2026-01-01T00:00:00.000Z";
  for (const e of entries) (e.group === "exchange" ? book.exchanges : book.addresses)
    .push({ ...e, address: `fictional-address-${e.holder}`, source: "https://example.org/labels", readAt: at });
  return book;
};

function harness(initial?: OldCoinState) {
  // Most tests exercise an already initialized watch; startup backfill is tested separately with a missing file.
  let state = initial ?? { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170 }, now = Date.parse(state.startedAt), tip = 170, fork = 0;
  let failing = false, lookupFails = false, nonceFails = false, telegramResult: "accepted" | "uncertain" | "failed" = "accepted";
  const blocks: number[] = [], outputs: CoinCandidate[] = [], telegram: string[] = [], lead: { text: string; urgent: boolean; telegram?: string }[] = [];
  const blockCandidates = new Map<number, CoinCandidate[]>();
  const blockInputs = new Map<number, CoinCandidate[]>(), blockValues = new Map<string, number[]>(), blockTimes = new Map<number, number>();
  const blockScripts = new Map<string, string[]>();
  const blockShapes = new Map<string, NonNullable<ParsedBlock["shapes"]>[string]>();
  const blockOutputs = new Map<string, SpentOutput>();
  const nonces: number[] = [], blockNonces = new Map<number, number>();
  const saves: OldCoinState[] = [];
  // Block 9 is on the real published list; the other heights used here are not.
  const o: OldCoinOptions = { root, now: () => now, signal: signal(), satoshiBlocks: listed,
    sources: {
      tip: async () => { if (failing) throw new Error("Both sources failing."); return tip; },
      hash: async h => { if (failing) throw new Error("Both sources failing."); return key(h, fork); },
      block: async hash => {
        const height = Math.floor(parseInt(hash, 16) / 10); blocks.push(height);
        if (failing) throw new Error("Both sources failing.");
        const candidates = blockCandidates.get(height) ?? [];
        const time = blockTimes.get(height) ?? Math.floor(now / 1000);
        const outputs = Object.fromEntries(candidates.map(c => [c.txid, blockValues.get(c.txid) ?? [4_999_990_000]]));
        const inputs = blockInputs.get(height) ?? candidates, txids = [...new Set([...candidates, ...inputs].map(c => c.txid))];
        return { hash, previousHash: key(height - 1, fork), candidates, inputs,
          time, outputs, transactions: 2,
          shapes: Object.fromEntries(candidates.filter(c => blockShapes.has(c.txid)).map(c => [c.txid, blockShapes.get(c.txid)!])),
          holderBlock: txids.some(txid => blockScripts.has(txid)) ? { hash, previousHash: key(height - 1, fork), time,
            txs: txids.map(txid => {
              const spends = candidates.filter(c => c.txid === txid);
              return { txid, inputs: spends.length ? spends : inputs.filter(c => c.txid === txid),
                outputs: (blockValues.get(txid) ?? [4_999_990_000]).map((value, i) => ({ value, script: blockScripts.get(txid)?.[i] ?? "" })) };
            }) } : undefined };
      },
      output: async c => { outputs.push(c); if (lookupFails) throw new Error("Spent output unavailable."); return blockOutputs.get(`${c.prevTxid}:${c.index}`) ?? output(); },
      nonce: async height => { nonces.push(height); if (nonceFails) throw new Error("Mining header unavailable."); return blockNonces.get(height) ?? block9Nonce; },
    },
    load: () => structuredClone(state), save: s => { state = structuredClone(s); saves.push(state); parseOldCoinState(JSON.stringify(state)); },
    telegram: async text => { telegram.push(text); return telegramResult; },
    lead: async (text, _s, urgent, telegram) => { lead.push({ text, urgent, telegram }); return "accepted"; },
  };
  return { o, blocks, outputs, nonces, telegram, lead, saves, blockCandidates, blockOutputs, blockNonces, blockInputs, blockValues, blockTimes, blockScripts, blockShapes, state: () => state,
    time: (minutes: number) => { now += minutes * 60_000; }, tip: (n: number) => { tip = n; }, fork: () => { fork++; },
    fail: (v: boolean) => { failing = v; }, lookupFail: (v: boolean) => { lookupFails = v; },
    nonceFail: (v: boolean) => { nonceFails = v; },
    telegramResult: (r: typeof telegramResult) => { telegramResult = r; } };
}

test("block 170: verified 490 bytes, exactly one Finney-payment candidate and January 2009 trigger", () => {
  expect(raw.length).toBe(490); const block = parsed(); expect(block.hash).toBe(BLOCK_HASH); expect(block.transactions).toBe(2);
  expect(block.candidates).toHaveLength(1);
  expect(candidate()).toEqual({ txid: "f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16", prevTxid: recorded.txid, index: 0 });
  expect(block.inputs).toEqual([candidate()]);
  expect(block.outputs[candidate().txid]).toEqual([1_000_000_000, 4_000_000_000]);
  expect(block.time).toBe(raw.readUInt32LE(68));
  expect(block.shapes).toEqual({ [candidate().txid]: { version: 1, locktime: 0, inputs: 1, signed: 1, revealed: [], vsize: 275,
    outputs: block.holderBlock!.txs[1]!.outputs.map(o => o.script) } });
  expect(block.coinbaseScript).toBe("04ffff001d0102"); expect(rewardExtranonce(block.coinbaseScript!)).toBe(2);
  expect(output()).toMatchObject({ height: 9, value: 5_000_000_000, coinbase: true, type: "p2pk" });
  const s = { ...candidate(), output: { ...output(), nonce: block9Nonce }, spentHeight: 170 };
  expect(oldCoinTier(s.output, listed)).toBe("TRIGGER");
  expect(oldCoinTier(s.output, new Set([10]))).toBe("LEAD ONLY"); expect(oldCoinTier(s.output, null)).toBe("LEAD ONLY");
  expect(oldCoinTelegram([s], { ruleLine: "Example reminder: review the example plan." })).toBe(`Old bitcoin moved: 50 BTC mined in January 2009 (block 9) was spent in block 170. Its block is on the published list of blocks believed mined by Satoshi (Sergio Lerner's pattern). The list is an estimate from a pattern in early blocks; no single block on it is verified as Satoshi's. Example reminder: review the example plan. The desk is checking whose coins these are now.\nhttps://mempool.space/tx/${s.txid}`);
  expect(oldCoinSpendLine(s, listed)).toContain("Block 9 is on the published list of blocks believed mined by Satoshi (Lerner's pattern, Lopp's list; an estimate, no single block verified).");
  expect(oldCoinSpendLine(s, null)).toContain("The list of blocks believed mined by Satoshi is unavailable, so the phone stayed silent.");
  const broken = Buffer.from(raw); broken[0] = 2;
  expect(() => parseOldCoinBlock(broken, BLOCK_HASH)).toThrow("hash mismatch");
});

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const vector = (b: Buffer) => Buffer.concat([Buffer.from([b.length]), b]);
const sig = Buffer.from("300602010102010101", "hex");
function transaction(script: Buffer, witnesses?: Buffer[][], locktimeValue = 0) {
  const inputs = witnesses?.length ?? 1;
  const body = Buffer.concat([Buffer.from([inputs]), ...Array.from({ length: inputs }, (_, n) => Buffer.concat([
    Buffer.alloc(32, n + 1), u32(n), vector(script), Buffer.alloc(4, 255),
  ])), Buffer.from([1]), Buffer.alloc(8), Buffer.from([0])]);
  const version = u32(2), locktime = u32(locktimeValue);
  return { legacy: Buffer.concat([version, body, locktime]), bytes: Buffer.concat([version, ...(witnesses ? [Buffer.from([0, 1])] : []), body,
    ...(witnesses?.map(stack => Buffer.concat([Buffer.from([stack.length]), ...stack.map(vector)])) ?? []), locktime]) };
}
const blockWith = (tx: Buffer) => Buffer.concat([Buffer.alloc(80), Buffer.from([1]), tx]);

test("synthetic P2PKH and segwit inputs are excluded; mixed witness inputs and txid serialization work", () => {
  const p2pkh = transaction(Buffer.concat([vector(sig), vector(Buffer.alloc(33, 2))]));
  expect(parseOldCoinBlock(blockWith(p2pkh.bytes)).candidates).toEqual([]);
  expect(parseOldCoinBlock(blockWith(transaction(vector(sig), [[sig]]).bytes)).candidates).toEqual([]);
  const mixed = transaction(vector(sig), [[], [sig]]), block = parseOldCoinBlock(blockWith(mixed.bytes));
  expect(block.candidates).toHaveLength(1); expect(block.candidates[0]!.index).toBe(0);
  const hash = createHash("sha256").update(createHash("sha256").update(mixed.legacy).digest()).digest().reverse().toString("hex");
  expect(block.candidates[0]!.txid).toBe(hash);
  expect(block.inputs).toHaveLength(2); expect(block.inputs.map(i => i.index)).toEqual([0, 1]);
  expect(block.inputs.every(i => i.txid === hash)).toBe(true); expect(block.outputs[hash]).toEqual([0]);
  expect(block.shapes).toMatchObject({ [hash]: { version: 2, locktime: 0, inputs: 2, signed: 1, revealed: [null], outputs: [""] } });
  const excluded = parseOldCoinBlock(blockWith(p2pkh.bytes));
  expect(excluded.inputs).toHaveLength(1); expect(excluded.candidates).toHaveLength(0);
  expect(excluded.shapes).toEqual({});
  const locked = parseOldCoinBlock(blockWith(transaction(vector(sig), undefined, 171).bytes));
  expect(locked.shapes).toMatchObject({ [locked.candidates[0]!.txid]: { version: 2, locktime: 171, inputs: 1, signed: 1, revealed: [] } });
});

test("pushdata lengths, non-push opcodes and small integer pushes preserve the last-push rule", () => {
  for (const script of [Buffer.concat([Buffer.from([76, sig.length]), sig]), Buffer.concat([Buffer.from([77, sig.length, 0]), sig]), Buffer.concat([Buffer.from([78]), u32(sig.length), sig])])
    expect(parseOldCoinBlock(blockWith(transaction(script).bytes)).candidates).toHaveLength(1);
  expect(parseOldCoinBlock(blockWith(transaction(Buffer.concat([vector(sig), Buffer.from([0x61])])).bytes)).candidates).toHaveLength(1);
  expect(parseOldCoinBlock(blockWith(transaction(Buffer.concat([vector(sig), Buffer.from([0x51])])).bytes)).candidates).toHaveLength(0);
  expect(() => parseOldCoinBlock(raw.subarray(0, -1))).toThrow();
});

test("tiers distinguish other old p2pk, newer p2pk, small rewards and ordinary outputs", () => {
  expect(oldCoinTier({ ...output(), coinbase: false, height: 100_000 }, listed)).toBe("LEAD ONLY");
  expect(oldCoinTier({ ...output(), height: 230_000 }, listed)).toBe("nothing");
  expect(oldCoinTier({ ...output(), value: 4_999_999_999 }, listed)).toBe("LEAD ONLY");
  expect(oldCoinTier({ ...output(), type: "p2pkh" }, listed)).toBe("nothing");
  expect(oldCoinSpendLine({ ...candidate(), output: { ...output(), coinbase: false }, spentHeight: 170 }, listed)).not.toContain("published list");
});

test("real mining headers verify their hashes; a matching nonce byte alone never rings the phone", () => {
  // Block 30102's nonce low byte (34) passed the old 0 to 58 rule, but it is not on the published list.
  for (const h of miningHeaders) {
    const nonce = oldCoinNonce(h.hex, h.hash), o = { ...output(), height: h.height, nonce };
    expect(nonce & 255).toBe(h.low); expect(oldCoinTier(o, listed)).toBe("LEAD ONLY");
    expect(oldCoinSpendLine({ ...candidate(), output: o, spentHeight: 960001 }, listed))
      .toContain(`Block ${h.height} is not on the published list of blocks believed mined by Satoshi, so another early miner.`);
    expect(() => oldCoinNonce(`02${h.hex.slice(2)}`, h.hash)).toThrow("hash mismatch");
    expect(() => oldCoinNonce(h.hex.slice(2), h.hash)).toThrow("Invalid bitcoin block header");
  }
  for (const low of [0, 9, 19, 58, 255]) expect(oldCoinTier({ ...output(), height: 30102, nonce: low }, listed)).toBe("LEAD ONLY");
});

test("other early blocks stay lead only; listed heights ring", () => {
  // None of these heights is on the published list.
  for (const height of [30102, 30477, 30629, 30692, 32512, 32552, 33029, 33278, 33576, 33935])
    expect(oldCoinTier({ ...output(), height }, listed)).toBe("LEAD ONLY");
  const onList = new Set([30477]);
  expect(oldCoinTier({ ...output(), height: 30477 }, onList)).toBe("TRIGGER");
});

test("the published list is checked by count, order and digest", () => {
  const heights = Array.from({ length: SATOSHI_BLOCKS_COUNT }, (_, i) => i + 3);
  expect(() => parseSatoshiBlocks(JSON.stringify({ version: 1, heights }))).toThrow("Satoshi block list is invalid.");
  expect(() => parseSatoshiBlocks(JSON.stringify({ version: 1, heights: heights.slice(1) }))).toThrow("Satoshi block list is invalid.");
  expect(() => parseSatoshiBlocks("not json")).toThrow();
  expect(satoshiBlocksDigest([3, 4])).toBe(createHash("sha256").update("3,4").digest("hex"));
  expect(readSatoshiBlocks("/tmp/desk-stress/fictional-missing")).toBeNull();
  expect(() => extractSatoshiBlocks("<?php $patoshiBlocks = array(3, 4, 5);")).toThrow("Satoshi block list is invalid.");
  expect(() => extractSatoshiBlocks("<?php $other = array(3);")).toThrow("not found");
});

test("a missing list keeps early rewards lead only and says so", async () => {
  const h = harness(); h.blockCandidates.set(170, [candidate()]);
  const r = await runOldCoinWatch({ ...h.o, satoshiBlocks: null });
  expect(h.telegram).toHaveLength(0); expect(h.lead).toHaveLength(1); expect(h.lead[0]!.urgent).toBe(false);
  expect(h.lead[0]!.text).toContain("is unavailable, so the phone stayed silent");
  expect(r.errors.join(" ")).toContain("run bun scripts/satoshi-blocks.ts");
  expect(h.state().earlyDigest).toBeUndefined();
  expect(h.state().lastSuccessAt).toBeNull(); expect(h.state().lastHeight).toBe(170);
  h.time(21); await runOldCoinWatch({ ...h.o, satoshiBlocks: null });
  expect(h.lead.at(-1)!.text).toContain("cannot ring the phone since"); expect(h.telegram).toHaveLength(0);
});

test("old cached outputs without nonce parse, fetch once on rescan and retain the cursor on header failure", async () => {
  const state = emptyOldCoinState("2026-01-01T00:00:00Z"), c = candidate();
  state.startHeight = 170;
  state.lookups[`${c.prevTxid}:0`] = { output: output() };
  expect(parseOldCoinState(JSON.stringify(state)).lookups[`${c.prevTxid}:0`]!.output.nonce).toBeUndefined();
  const h = harness(state); h.blockCandidates.set(170, [c]); h.nonceFail(true);
  expect((await runOldCoinWatch(h.o)).errors).toEqual(["Mining header unavailable."]);
  expect(h.state().lastHeight).toBeNull(); expect(h.outputs).toHaveLength(0); expect(h.telegram).toHaveLength(0);
  h.nonceFail(false); await runOldCoinWatch(h.o); await runOldCoinWatch(h.o);
  expect(h.nonces).toEqual([9, 9]); expect(h.state().lastHeight).toBe(170); expect(h.telegram).toHaveLength(1);
  for (const nonce of [-1, 0x100000000, 1.5, null]) {
    const corrupt = structuredClone(state); (corrupt.lookups[`${c.prevTxid}:0`]!.output as any).nonce = nonce;
    expect(() => parseOldCoinState(JSON.stringify(corrupt))).toThrow("corrupt");
  }
});

test("existing start resumes and persists after every block; no repeat alerts or lookups", async () => {
  const h = harness(); h.blockCandidates.set(170, [candidate()]);
  const r = await runOldCoinWatch(h.o);
  expect(r.scanned).toEqual([170]); expect(r.lookups).toBe(2); expect(h.telegram).toHaveLength(1); expect(h.lead[0]!.urgent).toBe(true);
  expect(h.state().lastSuccessAt).toBe("2026-01-01T00:00:00.000Z");
  await runOldCoinWatch(h.o); expect(h.outputs).toHaveLength(1); expect(h.nonces).toEqual([9]); expect(h.telegram).toHaveLength(1); expect(h.lead).toHaveLength(1);
});

test("missing state backfills 144 blocks twelve per run; only the initial tip can tell the phone", async () => {
  const root = freshRoot(), h = harness();
  try {
    const historical = candidate(), historicalLast = { ...candidate(), txid: key(8100), prevTxid: key(8101) };
    const current = { ...candidate(), txid: key(8200), prevTxid: key(8201) };
    const regular = { ...candidate(), txid: key(8300), prevTxid: key(8301) };
    h.blockCandidates.set(27, [historical]); h.blockCandidates.set(169, [historicalLast]); h.blockCandidates.set(170, [current]);
    h.blockCandidates.set(28, [regular]); h.blockOutputs.set(`${regular.prevTxid}:0`, { ...output(), coinbase: false, height: 100_000 });
    const o = { ...h.o, root, load: undefined, save: undefined };
    const first = await runOldCoinWatch(o);
    expect(first.scanned).toEqual(Array.from({ length: 12 }, (_, i) => 27 + i));
    expect(first.messages.find(m => m.urgent)?.text).toContain("found by the start-up catch-up; the owner's phone was not told");
    expect(h.telegram).toEqual([]); expect(h.lead.find(l => l.urgent)?.telegram).toBe("catch-up");
    const saved = readOldCoinState(root, "2026-01-01T00:00:00Z");
    expect(saved.startHeight).toBe(27); expect(saved.catchUpTip).toBe(170); expect(saved.lastHeight).toBe(38);
    expect(saved.earlyDigest).toMatchObject({ dayCount: 1, daySats: 5_000_000_000, pending: { count: 0 } });
    expect(saved.limiter["old coins"]?.queued).toEqual([]);
    const heights = [...first.scanned];
    expect(first.quiet.join("\n")).toContain(regular.txid);
    for (let n = 1; n < 12; n++) { h.time(1); heights.push(...(await runOldCoinWatch(o)).scanned); }
    expect(heights).toEqual(Array.from({ length: 144 }, (_, i) => 27 + i));
    expect(h.telegram).toHaveLength(1); expect(h.telegram[0]).toContain(current.txid);
    expect(h.telegram[0]).not.toContain(historical.txid); expect(h.telegram[0]).not.toContain("further move");
    h.time(61); await runOldCoinWatch(o); expect(h.telegram).toHaveLength(1);
    const caughtUp = readOldCoinState(root, "2026-01-01T00:00:00Z");
    expect(caughtUp.triggers[historical.txid]!.telegram).toEqual([]); expect(caughtUp.triggers[historicalLast.txid]!.telegram).toEqual([]);
    expect(caughtUp.lastHeight).toBe(170); expect(caughtUp.lastSuccessAt).not.toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("startup boundary survives a failed first block and a rising tip; legacy states keep their start", async () => {
  const h = harness(emptyOldCoinState("2026-01-01T00:00:00Z"));
  h.blockCandidates.set(27, [candidate()]); h.lookupFail(true);
  await runOldCoinWatch(h.o);
  expect(h.state().startHeight).toBe(27); expect(h.state().catchUpTip).toBe(170); expect(h.state().lastHeight).toBeNull();
  h.lookupFail(false); h.tip(172);
  expect((await runOldCoinWatch(h.o)).scanned[0]).toBe(27); expect(h.telegram).toEqual([]);
  expect(h.lead[0]?.telegram).toBe("catch-up"); expect(h.state().catchUpTip).toBe(170);
  const { catchUpTip: _tip, ...legacy } = emptyOldCoinState("2026-01-01T00:00:00Z");
  expect(parseOldCoinState(JSON.stringify(legacy)).catchUpTip).toBeUndefined();
  const old = harness(legacy); old.blockCandidates.set(170, [candidate()]);
  expect((await runOldCoinWatch(old.o)).scanned).toEqual([170]); expect(old.telegram).toHaveLength(1);
  for (const bad of [-1, 1.5, "170"]) expect(() => parseOldCoinState(JSON.stringify({ ...legacy, catchUpTip: bad }))).toThrow("corrupt");
});

test("startup near genesis starts at zero and manual single-block scans retain their delivery preview", async () => {
  const h = harness(emptyOldCoinState("2026-01-01T00:00:00Z")); h.tip(2); h.blockCandidates.set(1, [candidate()]);
  expect((await runOldCoinWatch(h.o)).scanned).toEqual([0, 1, 2]); expect(h.state().startHeight).toBe(0); expect(h.telegram).toEqual([]);
  const preview = await runOldCoinWatch({ ...h.o, dryRun: true, scanHeight: 1 });
  expect(preview.messages.map(m => m.channel)).toEqual(["telegram", "lead"]);
});

test("changed stored hash rescans last six heights without resending the trigger", async () => {
  const h = harness(); h.blockCandidates.set(170, [candidate()]); await runOldCoinWatch(h.o);
  h.tip(175); await runOldCoinWatch(h.o); h.blocks.length = 0; h.fork();
  const r = await runOldCoinWatch(h.o);
  expect(r.scanned).toEqual([170, 171, 172, 173, 174, 175]); expect(h.outputs).toHaveLength(1);
  expect(h.nonces).toEqual([9]);
  expect(h.telegram).toHaveLength(1); expect(h.lead).toHaveLength(1); expect(h.state().recentHashes).toHaveLength(6);
});

test("source failure holds cursor; recovery visits every missed block, twelve per run", async () => {
  const h = harness(); await runOldCoinWatch(h.o); h.tip(197); h.fail(true);
  await runOldCoinWatch(h.o); expect(h.state().lastHeight).toBe(170); h.fail(false);
  expect((await runOldCoinWatch(h.o)).scanned).toEqual(Array.from({ length: 12 }, (_, i) => 171 + i));
  expect((await runOldCoinWatch(h.o)).scanned).toEqual(Array.from({ length: 12 }, (_, i) => 183 + i));
  expect((await runOldCoinWatch(h.o)).scanned).toEqual([195, 196, 197]);
});

test("failed first tip scan retains its starting height instead of skipping ahead on restart", async () => {
  const h = harness(); h.blockCandidates.set(170, [candidate()]); h.lookupFail(true);
  await runOldCoinWatch(h.o); expect(h.state().lastHeight).toBeNull(); expect(h.state().startHeight).toBe(170);
  h.lookupFail(false); h.tip(172); expect((await runOldCoinWatch(h.o)).scanned).toEqual([170, 171, 172]); expect(h.telegram).toHaveLength(1);
});

test("failed replacement scan retains a valid old cursor and restarts the six-block rescan", async () => {
  const h = harness(); await runOldCoinWatch(h.o); h.tip(175); await runOldCoinWatch(h.o);
  h.fork(); h.blockCandidates.set(170, [candidate()]); h.lookupFail(true);
  await runOldCoinWatch(h.o); expect(h.state().lastHeight).toBe(175);
  expect(parseOldCoinState(JSON.stringify(h.state())).recentHashes.at(-1)!.hash).toBe(key(175));
  h.lookupFail(false); expect((await runOldCoinWatch(h.o)).scanned).toEqual([170, 171, 172, 173, 174, 175]);
});

test("an exhausted run leaves a discovered trigger pending without burning phone attempts", async () => {
  const h = harness(), controller = new AbortController(); h.blockCandidates.set(170, [candidate()]);
  const o = { ...h.o, signal: controller.signal, sources: { ...h.o.sources, nonce: async () => { controller.abort(); return 34; } } };
  await runOldCoinWatch(o);
  expect(h.state().triggers[candidate().txid]!.telegram).toEqual([]); expect(h.telegram).toHaveLength(0); expect(h.lead).toHaveLength(0);
  await runOldCoinWatch(h.o); expect(h.telegram).toHaveLength(1); expect(h.lead).toHaveLength(1);
});

test("blind notice once after twenty minutes per spell, no recovery or still-watching notice", async () => {
  const h = harness(); await runOldCoinWatch(h.o); h.fail(true); h.time(19); await runOldCoinWatch(h.o);
  expect(h.lead).toHaveLength(0); h.time(1); await runOldCoinWatch(h.o);
  expect(h.lead).toHaveLength(1); expect(h.lead[0]!.text).toContain("blind since"); expect(h.lead[0]!.text).toContain("CET: both block sources failing");
  h.time(30); await runOldCoinWatch(h.o); expect(h.lead).toHaveLength(1);
  h.fail(false); await runOldCoinWatch(h.o); expect(h.lead).toHaveLength(1); expect(h.telegram).toHaveLength(0);
  h.fail(true); h.time(20); await runOldCoinWatch(h.o); expect(h.lead).toHaveLength(2);
});

test("Telegram non-200/uncertain attempts retry on later runs, capped at three, once per txid", async () => {
  const h = harness(); h.blockCandidates.set(170, [candidate()]); h.telegramResult("uncertain");
  for (let i = 0; i < 5; i++) await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(3); expect(h.lead).toHaveLength(1);
  expect(new Set(h.telegram).size).toBe(1);
  expect(h.state().triggers[candidate().txid]!.telegram.map(a => a.outcome)).toEqual(["uncertain", "uncertain", "uncertain"]);
  const j = harness(); j.blockCandidates.set(170, [candidate()]); j.telegramResult("failed"); await runOldCoinWatch(j.o);
  j.telegramResult("accepted"); await runOldCoinWatch(j.o); await runOldCoinWatch(j.o); expect(j.telegram).toHaveLength(2);
});

test("multiple trigger spends in a block are one phone message; each txid is recorded", async () => {
  const h = harness(), other = { ...candidate(), txid: key(2000), prevTxid: key(2001) };
  h.blockCandidates.set(170, [candidate(), other]); await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(1); expect(h.telegram[0]).toContain("2 early mining rewards totaling 100 BTC");
  expect(h.telegram[0]).toContain("January 2009"); expect(h.lead[0]!.text).toContain(other.txid);
  expect(Object.keys(h.state().triggers)).toHaveLength(2);
});

test("triggers twenty minutes apart wake the lead immediately but share the hourly phone allowance", async () => {
  const h = harness(), other = { ...candidate(), txid: key(6000), prevTxid: key(6001) };
  h.blockCandidates.set(170, [candidate()]); await runOldCoinWatch(h.o);
  h.time(20); h.tip(171); h.blockCandidates.set(171, [other]); await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(1); expect(h.lead).toHaveLength(2);
  expect(h.lead[1]!.urgent).toBe(true); expect(h.lead[1]!.telegram).toBe("held");
  expect(oldCoinHeader(h.lead[1]!.telegram)).toContain("phone was not told yet because of the one-an-hour limit; this move will be counted in the next phone message");
  expect(h.state().triggers[other.txid]!.telegram).toEqual([]);
  h.time(39); await runOldCoinWatch(h.o); expect(h.telegram).toHaveLength(1);
  h.time(1); await runOldCoinWatch(h.o); expect(h.telegram).toHaveLength(2);
  expect(h.telegram[1]).toContain(`https://mempool.space/tx/${other.txid}`);
  expect(h.telegram[1]).toContain("1 further move since 01:00 CET, 50 BTC in all; the desk has each one.");
  expect(h.lead).toHaveLength(2); expect(h.state().triggers[other.txid]!.telegram[0]!.outcome).toBe("accepted");
});

test("an hourly batch covers all pending moves with the newest move, and retries keep identical text", async () => {
  const h = harness(), second = { ...candidate(), txid: key(6100), prevTxid: key(6101) }, third = { ...candidate(), txid: key(6102), prevTxid: key(6103) };
  h.blockCandidates.set(170, [candidate()]); await runOldCoinWatch(h.o);
  h.time(20); h.tip(171); h.blockCandidates.set(171, [second]); await runOldCoinWatch(h.o);
  h.time(20); h.tip(172); h.blockCandidates.set(172, [third]); await runOldCoinWatch(h.o);
  h.time(20); h.telegramResult("uncertain"); await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(2); expect(h.telegram[1]).toContain(third.txid);
  expect(h.telegram[1]).toContain("2 further moves since 01:00 CET, 100 BTC in all");
  h.time(1); h.telegramResult("accepted"); await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(3); expect(h.telegram[2]).toBe(h.telegram[1]);
  expect(h.state().triggers[second.txid]!.telegram.map(a => a.outcome)).toEqual(["uncertain", "accepted"]);
  expect(h.state().triggers[third.txid]!.telegram.map(a => a.outcome)).toEqual(["uncertain", "accepted"]);
});

test("the hour begins at acceptance rather than an uncertain attempt", async () => {
  const h = harness(), other = { ...candidate(), txid: key(6200), prevTxid: key(6201) };
  h.blockCandidates.set(170, [candidate()]); h.telegramResult("uncertain"); await runOldCoinWatch(h.o);
  h.time(20); h.telegramResult("accepted"); h.tip(171); h.blockCandidates.set(171, [other]); await runOldCoinWatch(h.o);
  expect(h.telegram[1]).toBe(h.telegram[0]);
  expect(h.telegram[1]).not.toContain(other.txid);
  h.time(40); await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(2); expect(h.lead[1]!.telegram).toBe("held");
  h.time(20); await runOldCoinWatch(h.o); expect(h.telegram).toHaveLength(3);
  expect(h.telegram[2]).toContain("1 further move since 01:20 CET");
});

test("old pending alerts are nonce checked before retry and a nonmatching miner stays lead only", async () => {
  const state = emptyOldCoinState("2026-01-01T00:00:00Z"), c = candidate();
  state.triggers[c.txid] = { spends: [{ ...c, spentHeight: 170, output: { ...output(), height: 30692 } }], telegram: [{ at: state.startedAt, outcome: "uncertain" }], lead: [] };
  const h = harness(state); h.blockNonces.set(30692, oldCoinNonce(miningHeaders[1]!.hex, miningHeaders[1]!.hash));
  await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(0); expect(h.nonces).toEqual([30692]);
  expect(h.lead).toHaveLength(1); expect(h.lead[0]!.urgent).toBe(false); expect(h.lead[0]!.text).toContain("so another early miner");
  await runOldCoinWatch(h.o); expect(h.nonces).toHaveLength(1); expect(h.lead).toHaveLength(1);
});

test("lead-only old spends form an hourly digest; urgent triggers bypass the full ordinary subject budget", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170 }, at = Date.parse(initial.startedAt);
  initial.limiter["old coins"] = { sent: [at - 300_000, at - 200_000, at - 100_000], queued: [], dropped: 0 };
  const h = harness(initial);
  for (let i = 0; i < 4; i++) {
    const c = { ...candidate(), txid: key(3000 + i), prevTxid: key(4000 + i) };
    h.blockCandidates.set(170 + i, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 30102,
      time: Date.parse(i === 2 ? "2010-06-01T00:00:00Z" : "2010-04-01T00:00:00Z") / 1000 });
    h.blockScripts.set(c.txid, [`76a914${"ab".repeat(20)}88ac`]);
  }
  const logged: string[] = [], run = async () => { logged.push(...(await runOldCoinWatch(h.o)).quiet); };
  await run(); expect(h.telegram).toHaveLength(0); expect(h.lead).toHaveLength(0); expect(logged).toHaveLength(1);
  expect(logged[0]).toContain("hourly digest: 1 coin, 50 BTC");
  expect(logged[0]).toContain("Every spend sent the whole coin to one new output: 1 to a legacy address");
  expect(h.state().limiter["old coins"]!.sent).toHaveLength(3);
  h.tip(171); h.time(1); await run(); expect(logged).toHaveLength(1);
  h.tip(172); h.time(9); await run(); expect(logged).toHaveLength(1);
  h.tip(173); h.time(10); await run(); expect(logged).toHaveLength(1);
  h.tip(174); h.blockCandidates.set(174, [candidate()]); h.time(1); await run();
  expect(h.telegram).toHaveLength(1); expect(h.lead).toHaveLength(1); expect(h.lead[0]!.urgent).toBe(true);
  expect(h.lead[0]!.text).toContain(candidate().txid); expect(h.lead[0]!.text).not.toContain("hourly digest");
  expect(h.state().earlyDigest!.pending.count).toBe(3);
  expect(h.state().limiter["old coins"]!.sent).toHaveLength(4);
  h.time(38); await run(); expect(logged).toHaveLength(1);
  h.time(1); const result = await runOldCoinWatch(h.o);
  expect(result.quiet).toHaveLength(1); expect(result.messages).toEqual([]); expect(h.lead).toHaveLength(1);
  const text = result.quiet[0]!;
  for (const fragment of ["3 coins, 150 BTC", "since 01:00 CET", "3 transactions across 3 blocks (171 to 173)",
    "between April 2010 and June 2010", "Since this count began at 01:00 CET today: 4 coins, 200 BTC", "3 to a legacy address", `Newest: https://mempool.space/tx/${key(3003)}`])
    expect(text).toContain(fragment);
  expect(h.state().earlyDigest!.pending.count).toBe(0);
  await run(); h.time(61); await run(); expect(logged).toHaveLength(1); expect(h.lead).toHaveLength(1);
});

test("output script templates identify standard destinations and reject near matches", () => {
  const templates = [
    [`2102${"ab".repeat(32)}ac`, "p2pk"], [`2103${"cd".repeat(32)}ac`, "p2pk"], [`4104${"ef".repeat(64)}ac`, "p2pk"],
    [`76a914${"ab".repeat(20)}88ac`, "p2pkh"], [`a914${"ab".repeat(20)}87`, "p2sh"],
    [`0014${"ab".repeat(20)}`, "p2wpkh"], [`0020${"ab".repeat(32)}`, "p2wsh"], [`5120${"ab".repeat(32)}`, "p2tr"],
  ] as const;
  for (const [script, type] of templates) {
    expect(outputScriptType(script)).toBe(type); expect(outputScriptType(script.toUpperCase())).toBe(type);
    expect(outputScriptType(`${script}00`)).toBe("other"); expect(outputScriptType(script.slice(2))).toBe("other");
  }
  for (const script of ["", "6a", `2104${"ab".repeat(32)}ac`, `5120${"zz".repeat(32)}`]) expect(outputScriptType(script)).toBe("other");
});

test("several inputs count as one transaction and split exceptions name their transaction", async () => {
  const h = harness(), c = { ...candidate(), txid: key(3400), prevTxid: key(4400) };
  const other = { ...c, prevTxid: key(4401) }, whole = { ...c, txid: key(3401), prevTxid: key(4402) };
  h.blockCandidates.set(170, [c, other, whole]);
  for (const input of [c, other, whole]) h.blockOutputs.set(`${input.prevTxid}:0`, { ...output(), height: 30102 });
  h.blockValues.set(c.txid, [6_000_000_000, 3_999_990_000]);
  h.blockScripts.set(whole.txid, [`5120${"ab".repeat(32)}`]);
  const result = await runOldCoinWatch(h.o);
  expect(h.lead).toEqual([]); expect(h.telegram).toEqual([]); expect(result.quiet).toHaveLength(1);
  for (const fragment of ["3 coins, 150 BTC", "2 transactions across 1 block", "1 of 3 spends sent the whole coin",
    "1 to a taproot address (key exposed)", "2 spends went into 1 transaction with several outputs", `https://mempool.space/tx/${c.txid}`])
    expect(result.quiet[0]).toContain(fragment);
});

test("a digest is reserved and logged whatever the lead transport returns; block rescans never double count", async () => {
  const h = harness(), c = { ...candidate(), txid: key(3500), prevTxid: key(4500) };
  h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 100_000, coinbase: false });
  const first = await runOldCoinWatch(h.o);
  expect(first.quiet).toHaveLength(1); expect(h.state().earlyDigest!.sentAt).toBe(h.o.now());
  const second = { ...c, txid: key(3501), prevTxid: key(4501) };
  h.time(1); h.tip(171); h.blockCandidates.set(171, [second]);
  h.blockOutputs.set(`${second.prevTxid}:0`, { ...output(), height: 100_000, coinbase: false });
  expect((await runOldCoinWatch(h.o)).quiet).toEqual([]); h.time(59);
  let attempts = 0;
  const due = await runOldCoinWatch({ ...h.o, lead: async () => { attempts++; return "failed"; } });
  expect(attempts).toBe(0); expect(h.lead).toEqual([]);
  expect(due.quiet).toHaveLength(1); expect(due.quiet[0]).toContain("1 coin, 50 BTC"); expect(due.quiet[0]).toContain("2 coins, 100 BTC");
  expect(due.quiet[0]).toContain("an output whose type was not read");
  expect(h.state().earlyDigest).toMatchObject({ sentAt: h.o.now(), dayCount: 2, daySats: 10_000_000_000, pending: { count: 0 } });
  expect(h.state().lookups[`${second.prevTxid}:0`]!.leadQueued).toBe(true);
  h.fork(); expect((await runOldCoinWatch(h.o)).quiet).toEqual([]);
  expect(h.state().earlyDigest!.dayCount).toBe(2); expect(h.state().earlyDigest!.pending.count).toBe(0);
});

test("a first digest is reserved and logged whether lead delivery fails or is uncertain", async () => {
  for (const outcome of ["failed", "uncertain"] as const) {
    const h = harness(), c = candidate(); h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 30102 });
    const firstAt = h.o.now();
    const first = await runOldCoinWatch({ ...h.o, lead: async () => outcome });
    expect(first.quiet).toHaveLength(1); expect(first.quiet[0]).toContain("since 01:00 CET");
    expect(h.state().earlyDigest!.sentAt).toBe(firstAt); expect(h.state().earlyDigest!.pending.count).toBe(0);
    h.time(1); h.tip(171);
    const next = { ...c, txid: key(3600), prevTxid: key(4600) };
    h.blockCandidates.set(171, [next]); h.blockOutputs.set(`${next.prevTxid}:0`, { ...output(), height: 30102 });
    expect((await runOldCoinWatch(h.o)).quiet).toEqual([]);
    h.time(59); expect((await runOldCoinWatch(h.o)).quiet).toHaveLength(1); expect(h.lead).toEqual([]);
  }
});

test("a desk-time midnight resets day totals without resetting the digest hour", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T22:50:00Z"), startHeight: 170 }, h = harness(initial), c = candidate();
  h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 30102 });
  expect((await runOldCoinWatch(h.o)).quiet[0]).toContain("Since this count began at 23:50 CET today");
  const next = { ...c, txid: key(3700), prevTxid: key(4700) };
  h.time(20); h.tip(171); h.blockCandidates.set(171, [next]); h.blockOutputs.set(`${next.prevTxid}:0`, { ...output(), height: 30102 });
  expect((await runOldCoinWatch(h.o)).quiet).toEqual([]);
  expect(h.state().earlyDigest).toMatchObject({ day: "2026-01-02", dayFull: true, dayCount: 1, daySats: 5_000_000_000 });
  h.time(40); const later = (await runOldCoinWatch(h.o)).quiet[0]!;
  expect(later).toContain("since 23:50 CET on 1 January 2026");
  expect(later).toContain("Today so far (CET): 1 coin, 50 BTC");
});

test("digest text bounds split links, counts split transactions and labels an earlier day's counters", () => {
  const at = Date.parse("2026-01-01T22:30:00Z"), now = Date.parse("2026-01-02T00:20:00Z");
  const digest: OldCoinDigest = { sentAt: at, day: "2026-01-01", dayCount: 10, daySats: 50_000_000_000, dayFull: false, dayFrom: at,
    pending: { count: 10, sats: 50_000_000_000, since: at + 60_000, txs: 8, lastTxid: key(3807), blocks: [170, 172],
      minedFrom: Date.parse("2010-04-01T00:00:00Z") / 1000, minedTo: Date.parse("2010-06-01T00:00:00Z") / 1000,
      whole: 2, types: { p2pkh: 1, p2tr: 1 }, split: 8, splitTxs: 6, splitTxids: Array.from({ length: 5 }, (_, i) => key(3800 + i)), newestTxid: key(3807),
      afterList: 0, patterns: { "not read": { count: 10, mined: [30001, 30002, 30003, 30004, 30005], fee: null } } } };
  const text = oldCoinDigestText(digest, now);
  expect(text).toContain("Today so far (CET): none");
  expect(text).toContain("8 spends went into 6 transactions with several outputs");
  expect(text).toContain("and 1 more"); expect(text).not.toContain("and 3 more");
  expect(text.match(/https:\/\/mempool\.space\/tx\//g)).toHaveLength(6);
  expect(text).toContain("1 to a legacy address (key behind a hash), 1 to a taproot address (key exposed)");
  expect(text).toContain("10 coins: transaction pattern not read"); expect(text).not.toContain("Mined in blocks");
});

test("the digest counts transaction patterns, fees and mined blocks, including coins beyond the list", async () => {
  const h = harness();
  const candidates = Array.from({ length: 9 }, (_, i) => ({ txid: key(4000 + i), prevTxid: key(4100 + i), index: 0 }));
  h.blockCandidates.set(170, candidates);
  for (const [i, c] of candidates.entries()) {
    const custody = i < 6, height = custody ? 30000 + i : [30111, 30222, 62000][i - 6]!;
    h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height });
    h.blockValues.set(c.txid, [5_000_000_000 - (custody ? 100 : 2310)]);
    h.blockScripts.set(c.txid, [custody ? `0020${"ab".repeat(32)}` : `0014${"cd".repeat(20)}`]);
    h.blockShapes.set(c.txid, { version: custody ? 1 : 2, locktime: custody ? 0 : 170, inputs: custody ? 2 : 1 });
  }
  const result = await runOldCoinWatch(h.o);
  expect(result.errors).toEqual([]); expect(h.telegram).toEqual([]); expect(h.lead).toEqual([]); expect(result.quiet).toHaveLength(1);
  const text = result.quiet[0]!, lines = text.split("\n");
  expect(text).toContain("9 coins, 450 BTC"); expect(text).toContain("1 of them were mined after the list's last block (49,973)");
  expect(text).toContain("By transaction pattern:");
  const large = lines.find(line => line.startsWith("6 coins:"))!, small = lines.find(line => line.startsWith("3 coins:"))!;
  expect(large).toContain("version 1, locktime 0, several inputs, one output to a segwit script address");
  expect(large).not.toContain("fee"); expect(large).not.toContain("Mined in");
  expect(small).toContain("version 2, locktime at the chain tip, one input, one output to a segwit address (key behind a hash)");
  expect(small).toContain("fee of 2,310 sats"); expect(small).toContain("Mined in blocks 30111, 30222 and 62000");
  expect(text.indexOf(large)).toBeLessThan(text.indexOf(small));
  const pending = h.saves.filter(s => s.earlyDigest?.pending.count === 9).at(-1)!.earlyDigest!.pending;
  expect(pending.afterList).toBe(1); expect(Object.values(pending.patterns).map(p => p.count)).toEqual([6, 3]);
  expect(Object.values(pending.patterns)).toEqual([
    { count: 6, mined: [30000, 30001, 30002, 30003, 30004], fee: null },
    { count: 3, mined: [30111, 30222, 62000], fee: 2310 },
  ]);
});

test("a pattern loses its fee once fees differ, even if a later transaction matches the first", async () => {
  const h = harness(), candidates = Array.from({ length: 3 }, (_, i) => ({ txid: key(4200 + i), prevTxid: key(4300 + i), index: 0 }));
  h.blockCandidates.set(170, candidates);
  for (const [i, c] of candidates.entries()) {
    h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 30100 + i });
    h.blockValues.set(c.txid, [5_000_000_000 - [2310, 2500, 2310][i]!]);
    h.blockScripts.set(c.txid, [`0014${"ab".repeat(20)}`]);
    h.blockShapes.set(c.txid, { version: 2, locktime: [70, 170, 100][i]!, inputs: 1 });
  }
  const result = await runOldCoinWatch(h.o);
  const counted = h.saves.filter(s => s.earlyDigest?.pending.count === 3).at(-1)!, patterns = counted.earlyDigest!.pending.patterns;
  expect(Object.keys(patterns)).toHaveLength(1);
  expect(Object.keys(patterns)[0]).toContain("locktime at the chain tip");
  expect(Object.values(patterns)).toEqual([{ count: 3, mined: [30100, 30101, 30102], fee: null }]);
  expect(result.quiet.at(-1)).not.toContain("paying a fee");
  expect(parseOldCoinState(JSON.stringify(counted)).earlyDigest!.pending.patterns).toEqual(patterns);
});

test("the ninth distinct pattern overflows while known patterns keep their counts", async () => {
  const h = harness(), candidates = Array.from({ length: 11 }, (_, i) => ({ txid: key(4400 + i), prevTxid: key(4500 + i), index: 0 }));
  h.blockCandidates.set(170, candidates);
  for (const [i, c] of candidates.entries()) {
    h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 30100 + i });
    h.blockValues.set(c.txid, [4_999_997_690]); h.blockScripts.set(c.txid, [`0014${"ab".repeat(20)}`]);
    h.blockShapes.set(c.txid, { version: i === 10 ? 1 : i + 1, locktime: i === 9 ? 500_000_000 : 0, inputs: 1 });
  }
  const result = await runOldCoinWatch(h.o);
  const counted = h.saves.filter(s => s.earlyDigest?.pending.count === 11).at(-1)!;
  const pending = counted.earlyDigest!.pending, entries = Object.entries(pending.patterns);
  expect(entries).toHaveLength(9); expect(pending.patterns["other patterns"]).toEqual({ count: 2 });
  expect(entries.find(([key]) => key.startsWith("version 1,"))![1]).toMatchObject({ count: 2, mined: [30100, 30110], fee: 2310 });
  expect(entries.reduce((sum, [, pattern]) => sum + pattern.count, 0)).toBe(pending.count);
  expect(result.quiet.at(-1)).toContain("2 coins: other patterns.");
  expect(parseOldCoinState(JSON.stringify(counted)).earlyDigest!.pending).toEqual(pending);
});

test("old state needs no digest, while malformed digest counters and unbounded lists are refused", async () => {
  const old = emptyOldCoinState("2026-01-01T00:00:00Z");
  expect(parseOldCoinState(JSON.stringify(old)).earlyDigest).toBeUndefined();
  const h = harness(), c = candidate(); h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 30102 });
  await runOldCoinWatch(h.o);
  const good = h.saves.filter(s => s.earlyDigest?.pending.count === 1).at(-1)!, digest = good.earlyDigest!;
  expect(parseOldCoinState(JSON.stringify(good)).earlyDigest).toEqual(digest);
  for (const earlyDigest of [null, {}, { ...digest, sentAt: -1 }, { ...digest, day: "2026-02-30" }, { ...digest, dayFull: "yes" },
    { ...digest, dayCount: -1 }, { ...digest, daySats: 0.5 }, { ...digest, dayFrom: null }])
    expect(() => parseOldCoinState(JSON.stringify({ ...good, earlyDigest }))).toThrow("corrupt");
  for (const bad of [{ count: -1 }, { sats: "50" }, { since: null }, { txs: 2 }, { lastTxid: "bad" }, { newestTxid: "bad" },
    { blocks: [170, 170] }, { blocks: Array.from({ length: 301 }, (_, i) => i) }, { minedFrom: -1 }, { minedTo: 0 },
    { whole: 0 }, { types: { invalid: 1 } }, { types: { unknown: 2 } }, { splitTxs: 1 }, { splitTxids: Array(6).fill(key(3900)) },
    { afterList: -1 }, { afterList: 2 }, { patterns: undefined }, { patterns: {} },
    { patterns: { "not read": { count: 0, mined: [], fee: null } } }, { patterns: { "not read": { count: 1, mined: [], fee: null } } },
    { patterns: { "not read": { count: 1, mined: [BEFORE_2012_HEIGHT], fee: null } } },
    { patterns: { "not read": { count: 1, mined: [30102], fee: -1 } } },
    { patterns: { "other patterns": { count: 1, mined: [30102], fee: null } } },
    { patterns: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`pattern ${i}`, { count: 1, mined: [30102], fee: null }])) }])
    expect(() => parseOldCoinState(JSON.stringify({ ...good, earlyDigest: { ...digest, pending: { ...digest.pending, ...bad } } }))).toThrow("corrupt");
});

test("an aborted signal retains a due digest, and its dry-run preview neither sends, writes nor saves", async () => {
  const dir = freshRoot();
  try {
    const h = harness(), c = candidate(), next = { ...c, txid: key(3650), prevTxid: key(4650) };
    h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 30102 });
    h.blockOutputs.set(`${next.prevTxid}:0`, { ...output(), height: 30102 });
    await runOldCoinWatch(h.o); h.time(1); h.tip(171); h.blockCandidates.set(171, [next]); await runOldCoinWatch(h.o);
    h.time(60);
    const due = h.state(), abort = new AbortController(); abort.abort();
    expect(due.earlyDigest!.pending.count).toBe(1);
    const aborted = await runOldCoinWatch({ ...h.o, root: dir, signal: abort.signal });
    expect(aborted.messages).toEqual([]); expect(aborted.quiet).toEqual([]); expect(h.lead).toEqual([]);
    expect(h.state().earlyDigest).toEqual(due.earlyDigest);
    const before = h.state(), afterAbort = h.saves.length;
    const preview = await runOldCoinWatch({ ...h.o, root: dir, dryRun: true, scanHeight: 170 });
    expect(preview.followed).toEqual([`${c.txid}:0`]);
    expect(preview.messages).toEqual([]); expect(preview.quiet).toHaveLength(1);
    expect(preview.quiet[0]).toContain("hourly digest: 1 coin, 50 BTC");
    expect(h.state()).toEqual(before); expect(h.lead).toEqual([]); expect(h.telegram).toEqual([]);
    expect(h.saves).toHaveLength(afterAbort); expect(existsSync(join(dir, "watch-quiet"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a due digest reaches no transport and is written to the quiet log, except in a dry run", async () => {
  for (const dryRun of [false, true]) {
    const dir = freshRoot();
    try {
      const h = harness(), c = candidate(); h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
      const result = await runOldCoinWatch({ ...h.o, root: dir, dryRun });
      expect(result.messages).toEqual([]); expect(h.lead).toEqual([]); expect(h.telegram).toEqual([]);
      expect(result.quiet).toHaveLength(1); expect(result.quiet[0]).toContain("hourly digest: 1 coin, 50 BTC");
      if (dryRun) expect(existsSync(join(dir, "watch-quiet"))).toBe(false);
      else expect(quietRows(dir, h.o.now())).toEqual([{ at: new Date(h.o.now()).toISOString(), watch: "old-coin", text: result.quiet[0] }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("an off-list coin paying a labelled address is one ordinary line per transaction, never repeated on a rescan", async () => {
  const script = `0014${"ef".repeat(20)}`, holderBook = labelBook([{ script, holder: "Fictional Fund", group: "fund" }]);
  const h = harness(), c = { ...candidate(), txid: key(3660), prevTxid: key(4660) }, other = { ...c, prevTxid: key(4661) };
  h.blockCandidates.set(170, [c, other]); h.blockValues.set(c.txid, [9_999_990_000]); h.blockScripts.set(c.txid, [script]);
  for (const input of [c, other]) h.blockOutputs.set(`${input.prevTxid}:0`, unlistedOutput());
  const o = { ...h.o, holderBook };
  const result = await runOldCoinWatch(o);
  expect(h.telegram).toEqual([]); expect(h.lead).toHaveLength(1); expect(h.lead[0]!.urgent).toBe(false);
  expect(h.lead[0]!.text.match(/It paid an address labelled Fictional Fund \(fund\)\./g)).toHaveLength(1);
  expect(h.lead[0]!.text).toContain(`https://mempool.space/tx/${c.txid}`);
  expect(result.quiet).toHaveLength(1);
  h.fork(); await runOldCoinWatch(o); h.time(61); await runOldCoinWatch(o);
  expect(h.lead).toHaveLength(1);
});

test("a spending pattern is sent once when first seen after the watch has learned for a day", async () => {
  const h = harness(), shaped = (n: number, version: number | undefined) => {
    const c = { ...candidate(), txid: key(3700 + n), prevTxid: key(4700 + n) };
    h.tip(170 + n); h.blockCandidates.set(170 + n, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
    if (version !== undefined) h.blockShapes.set(c.txid, { version, locktime: 0, inputs: 1 });
    return c;
  };
  const pattern = (version: number) => `version ${version}, locktime 0, one input, one output whose type was not read`;
  const start = h.o.now();
  shaped(0, 1); await runOldCoinWatch(h.o);
  expect(h.state().digestPatterns).toEqual({ since: start, seen: [pattern(1)] }); expect(h.lead).toEqual([]);
  h.time(60); shaped(1, 2); await runOldCoinWatch(h.o);
  expect(h.state().digestPatterns!.seen).toEqual([pattern(1), pattern(2)]); expect(h.lead).toEqual([]);
  h.time(23 * 60); const fresh = shaped(2, 3); await runOldCoinWatch(h.o);
  expect(h.lead).toHaveLength(1);
  expect(h.lead[0]!.text).toContain(`${fresh.txid}.`);
  expect(h.lead[0]!.text).toContain(`Its spending pattern has not been seen on this watch before: ${pattern(3)}.`);
  h.time(1); shaped(3, 3); await runOldCoinWatch(h.o);
  h.time(1); shaped(4, undefined); await runOldCoinWatch(h.o);
  expect(h.lead).toHaveLength(1); expect(h.state().digestPatterns!.seen).toEqual([1, 2, 3].map(pattern));
  const full = harness({ ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170,
    digestPatterns: { since: 0, seen: Array.from({ length: 100 }, (_, i) => `pattern ${i}`) } });
  const c = candidate(); full.blockCandidates.set(170, [c]); full.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
  full.blockShapes.set(c.txid, { version: 2, locktime: 0, inputs: 1 });
  await runOldCoinWatch(full.o);
  const seen = full.state().digestPatterns!.seen;
  expect(seen).toHaveLength(100); expect(seen[0]).toBe("pattern 1"); expect(seen.at(-1)).toBe(pattern(2));
  expect(full.lead).toHaveLength(1); expect(full.lead[0]!.text).toContain(pattern(2));
});

test("a watched coin moved on is sent when it pays a labelled address or labels cannot be read, and is otherwise logged", async () => {
  const labelled = `0014${"ef".repeat(20)}`, plain = `0014${"cd".repeat(20)}`;
  const holderBook = labelBook([{ script: labelled, holder: "Fictional Exchange", group: "exchange" }]);
  for (const [destination, book] of [[labelled, holderBook], [plain, holderBook], [labelled, undefined]] as const) {
    const dir = freshRoot();
    try {
      const h = harness(), c = candidate(), next = { txid: key(9700), prevTxid: c.txid, index: 0 }, o = { ...h.o, root: dir, holderBook: book };
      h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
      await runOldCoinWatch(o);
      const watched = h.state().watched[`${c.txid}:0`]!;
      h.time(1); h.tip(171); h.blockInputs.set(171, [next]); h.blockScripts.set(next.txid, [destination]);
      const result = await runOldCoinWatch(o);
      expect(h.state().watched[`${c.txid}:0`]!.spent).toEqual({ txid: next.txid, height: 171 });
      const sent = h.lead.filter(l => l.text.includes("Old bitcoin moved on:")), line = oldCoinMovedOnLine(next, watched, 171);
      if (destination === plain) {
        expect(sent).toEqual([]); expect(result.quiet).toEqual([line]);
        expect(quietRows(dir, h.o.now()).at(-1)).toEqual({ at: new Date(h.o.now()).toISOString(), watch: "old-coin", text: line });
      } else {
        expect(sent).toHaveLength(1); expect(result.quiet).toEqual([]);
        expect(sent[0]!.text).toContain(book ? line.replace(" That can be", " It paid an address labelled Fictional Exchange (exchange). That can be") : line);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("state without pattern memory parses, saved memory reloads and malformed memory is refused", () => {
  const old = emptyOldCoinState("2026-01-01T00:00:00Z");
  expect(parseOldCoinState(JSON.stringify(old)).digestPatterns).toBeUndefined();
  const good = { ...old, digestPatterns: { since: 0, seen: ["version 1, locktime 0, one input, several outputs"] } };
  const dir = freshRoot();
  try { saveOldCoinState(dir, good); expect(readOldCoinState(dir, old.startedAt).digestPatterns).toEqual(good.digestPatterns); }
  finally { rmSync(dir, { recursive: true, force: true }); }
  for (const digestPatterns of [null, [], { since: -1, seen: [] }, { since: 0, seen: "pattern" }, { since: 0, seen: Array.from({ length: 101 }, (_, i) => `p${i}`) },
    { since: 0, seen: ["p", "p"] }, { since: 0, seen: ["p".repeat(201)] }, { since: 0, seen: [""] }, { since: 0, seen: ["not read"] }, { seen: [] }])
    expect(() => parseOldCoinState(JSON.stringify({ ...old, digestPatterns }))).toThrow("corrupt");
});

test("lookup cap is fifty per block and is visible in the lead message", async () => {
  const h = harness(); h.blockCandidates.set(170, Array.from({ length: 52 }, (_, i) => ({ ...candidate(), prevTxid: key(5000 + i) })));
  for (const c of h.blockCandidates.get(170)!) h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), type: "p2pkh" });
  const r = await runOldCoinWatch(h.o); expect(r.lookups).toBe(50); expect(h.lead[0]!.text).toContain("2 candidates were not checked"); expect(h.telegram).toHaveLength(0);
});

test("mining nonce requests share the fifty-lookup per-block budget", async () => {
  const h = harness(); h.blockCandidates.set(170, Array.from({ length: 26 }, (_, i) => ({ ...candidate(), prevTxid: key(7000 + i) })));
  const r = await runOldCoinWatch(h.o);
  expect(r.lookups).toBe(50); expect(h.outputs).toHaveLength(25); expect(h.nonces).toHaveLength(25);
  expect(r.findings).toHaveLength(25); expect(h.lead[0]!.text).toContain("1 candidates were not checked");
});

test("dry run and scan print candidates, confirmations and tiers, send nothing and save nothing", async () => {
  const h = harness(); h.blockCandidates.set(170, [candidate()]);
  const r = await runOldCoinWatch({ ...h.o, dryRun: true, scanHeight: 170 });
  expect(r.findings[0]!.tier).toBe("TRIGGER"); expect(r.candidates).toBe(1); expect(r.lookups).toBe(2);
  expect(r.messages.map(m => m.channel)).toEqual(["telegram", "lead"]);
  expect(h.saves).toHaveLength(0); expect(h.telegram).toHaveLength(0); expect(h.lead).toHaveLength(0);
  await expect(runOldCoinWatch({ ...h.o, scanHeight: 170 })).rejects.toThrow("--dry-run");
});

test("corrupt state stops before any source or delivery; malformed saved records cannot reset alerts", async () => {
  const h = harness();
  await expect(runOldCoinWatch({ ...h.o, load: () => parseOldCoinState('{"version":1}') })).rejects.toThrow("corrupt");
  expect(h.blocks).toHaveLength(0); expect(h.saves).toHaveLength(0); expect(h.telegram).toHaveLength(0);
  expect(() => parseOldCoinState("broken JSON")).toThrow();
  expect(() => parseOldCoinState(JSON.stringify({ ...emptyOldCoinState("2026-01-01"), lastHeight: 170 }))).toThrow();
});

test("per-request source fallback, user agent, 60s signal and raw header verification", async () => {
  const urls: string[] = [];
  const request = (async (input: string, init?: RequestInit) => {
    urls.push(input); expect(new Headers(init?.headers).get("User-Agent")).toBe(DESK_USER_AGENT); expect(init?.signal).toBeDefined();
    if (input.endsWith("/blocks/tip/height")) return new Response(input.includes("mempool") ? "bad tip" : "170");
    if (input.endsWith("/block-height/170")) return new Response(input.includes("mempool") ? "no hash" : BLOCK_HASH);
    if (input.endsWith("/block-height/30102")) return new Response(input.includes("mempool") ? "no hash" : miningHeaders[0]!.hash);
    if (input.endsWith("/header")) return new Response(input.includes("mempool") ? `02${miningHeaders[0]!.hex.slice(2)}` : miningHeaders[0]!.hex);
    if (input.endsWith("/raw")) { const data = Buffer.from(raw); if (input.includes("mempool")) data[0] = 2; return new Response(data); }
    if (input.includes("/tx/")) return new Response(JSON.stringify(input.includes("mempool") ? {} : recorded));
    throw new Error("Unexpected fake request.");
  }) as typeof fetch;
  const source = oldCoinSources(request), s = signal();
  expect(await source.tip(s)).toBe(170); expect(await source.hash(170, s)).toBe(BLOCK_HASH);
  expect((await source.block(BLOCK_HASH, s)).candidates).toHaveLength(1); expect(await source.output(candidate(), s)).toEqual(output());
  expect(await source.nonce(30102, s) & 255).toBe(34);
  expect(urls).toHaveLength(12);
  for (let i = 0; i < urls.length; i += 2) { expect(urls[i]).toStartWith("https://mempool.space/api/"); expect(urls[i + 1]).toStartWith("https://blockstream.info/api/"); }
});

test("both sources failing reject, rather than returning an empty successful scan", async () => {
  let calls = 0;
  const source = oldCoinSources((async () => { calls++; throw new Error("Fictional outage."); }) as unknown as typeof fetch);
  await expect(source.tip(signal())).rejects.toThrow("Both bitcoin block sources failed"); expect(calls).toBe(2);
});

test("Telegram transport is the existing receipt command; only status 200 marks sent", async () => {
  const commands: string[][] = [];
  for (const [result, expected] of [
    [{ code: 0, text: '{"status":200,"replyLink":true}' }, "accepted"],
    [{ code: 0, text: '{"status":200,"replyLink":false}' }, "accepted_without_reply_link"],
    [{ code: 0, text: '{"status":429}' }, "uncertain"], [{ code: 1, text: "ignored" }, "uncertain"],
  ] as const) {
    const send = oldCoinTelegramTransport(link, async (command, input) => { commands.push(command); expect(input).toBe("Fictional notice."); return result; });
    expect(await send("Fictional notice.", signal())).toBe(expected);
  }
  expect(commands[0]!.slice(-4)).toEqual([join(import.meta.dir, "../scripts/telegram-send.ts"), "--receipt-json", "Open", link]);
});

test("direct old-coin notifier has exact headers, urgency, and results-notice acceptance rules", async () => {
  for (const tg of [undefined, "accepted", "held", "catch-up"]) {
    const urgent = tg !== undefined;
    expect(await notifyOldCoinLead(link, "Fictional spend.", signal(), urgent, tg, async (name, args) => {
      expect(name).toBe("send"); expect(args.text).toBe(`${oldCoinHeader(tg)}\n\nFictional spend.`);
      expect(args.now).toBe(urgent ? true : undefined); return { waiting: true, clientId: "fictional-queue" };
    })).toBe("accepted");
  }
  expect(oldCoinHeader()).toBe(OLD_COIN_HEADER);
  for (const [response, expected] of [[{ ok: true }, "accepted"], [{ ok: false, waiting: false }, "failed"], [{ ok: false }, "uncertain"], [{ waiting: true }, "uncertain"]] as const)
    expect(await notifyOldCoinLead(link, "Fictional.", signal(), false, undefined, async () => response)).toBe(expected);
  expect(await notifyOldCoinLead(link, "Fictional.", signal(), false, undefined, async () => { throw new Error(); })).toBe("uncertain");
});

test("old-coin information lines go to the triage conversation and the agreed trigger stays with the lead", async () => {
  const triage = "https://board.example.org/hosts/example-host/codex/22222222-2222-2222-2222-222222222222";
  const sent: { id: unknown; text: unknown }[] = [];
  const call = async (_name: string, args: Record<string, unknown>) => { sent.push({ id: args.id, text: args.text }); return { ok: true }; };
  const outcomes = [undefined, "catch-up", "accepted, held", "accepted"];
  for (const tg of outcomes) expect(await oldCoinLeadTransport(link, triage, call)("Fictional spend.", signal(), tg !== undefined, tg)).toBe("accepted");
  expect(sent).toEqual(outcomes.map(tg => ({ id: (tg === undefined ? triage : link).split("/").at(-1), text: `${oldCoinHeader(tg)}\n\nFictional spend.` })));
  expect(sent[0]!.text).toBe(`${OLD_COIN_HEADER}\n\nFictional spend.`); expect(new Set(sent.map(s => s.text)).size).toBe(4);
  sent.length = 0;
  for (const tg of [undefined, "accepted"]) await oldCoinLeadTransport(link, undefined, call)("Fictional spend.", signal(), false, tg);
  expect(sent.map(s => s.id)).toEqual([link, link].map(l => l.split("/").at(-1)));
});

const unlistedOutput = () => ({ ...output(), height: 30102 });
const watchedOutput = (at = "2026-01-01T00:00:00.000Z"): WatchedOutput => ({
  value: 4_999_990_000, origins: [{ height: 30102, time: output().time }], firstBlock: 170, addedAt: at,
});

test("a listed reward in a version-1 RBF transaction with its own dust and one P2WSH output still rings", async () => {
  // The dust script reveals the same public key as the early P2PK reward. Its 546-sat prevout has that key's hash.
  const pubkey = Buffer.from("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "hex");
  const pubkeyHash = createHash("ripemd160").update(createHash("sha256").update(pubkey).digest()).digest("hex");
  const rewardTx = { ...recorded, vout: [{ ...recorded.vout[0], scriptpubkey: `21${pubkey.toString("hex")}ac` }] };
  const dustPrevout = { scriptpubkey_type: "p2pkh", scriptpubkey: `76a914${pubkeyHash}88ac`, value: 546 };
  const dustScript = Buffer.concat([vector(sig), vector(pubkey)]), value = Buffer.alloc(8); value.writeBigUInt64LE(4_999_999_900n);
  const tx = Buffer.concat([u32(1), Buffer.from([2]),
    Buffer.from(candidate().prevTxid, "hex").reverse(), u32(0), vector(vector(sig)), u32(0xfffffffd),
    Buffer.alloc(32, 1), u32(0), vector(dustScript), u32(0xfffffffd),
    Buffer.from([1]), value, vector(Buffer.concat([Buffer.from([0, 32]), Buffer.alloc(32, 2)])), u32(0)]);
  const block = parseOldCoinBlock(blockWith(tx)), h = harness();
  expect(block.inputs).toHaveLength(2); expect(block.candidates).toHaveLength(1);
  const result = await runOldCoinWatch({ ...h.o, sources: { ...h.o.sources,
    output: async (c, signal) => c.prevTxid === candidate().prevTxid ? spentOutput(rewardTx, c) : spentOutput({
      txid: c.prevTxid, vin: [{ is_coinbase: false }], vout: [dustPrevout], status: { block_height: 169, block_time: output().time },
    }, c),
    block: async hash => ({ ...block, hash, previousHash: key(169) }),
  } });
  expect(result.errors).toEqual([]); expect(h.telegram).toHaveLength(1); expect(h.telegram[0]).toContain(block.candidates[0]!.txid);
  expect(h.state().watched).toEqual({}); expect(h.lead[0]!.urgent).toBe(true);
  expect(result.lookups).toBe(2); expect(h.nonces).toEqual([9]);
});

test("only unlisted early mined coins watch their own raw-block outputs, with every source height and no extra lookup", async () => {
  const h = harness(), c = candidate(), other = { ...c, prevTxid: key(9001) };
  h.blockCandidates.set(170, [c, other]); h.blockValues.set(c.txid, [123, 4_999_990_000]);
  h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
  h.blockOutputs.set(`${other.prevTxid}:0`, { ...unlistedOutput(), height: 30692 });
  const result = await runOldCoinWatch(h.o);
  expect(result.errors).toEqual([]); expect(result.lookups).toBe(4); expect(h.outputs).toHaveLength(2);
  expect(result.followed).toEqual([`${c.txid}:0`, `${c.txid}:1`]);
  expect(h.telegram).toEqual([]); expect(Object.keys(h.state().watched)).toEqual([`${c.txid}:0`, `${c.txid}:1`]);
  expect(h.state().watched[`${c.txid}:0`]).toMatchObject({ value: 123, firstBlock: 170, origins: [
    { height: 30102, time: output().time }, { height: 30692, time: output().time },
  ] });
  for (const satoshiBlocks of [listed, null]) {
    const mixed = harness(); mixed.blockCandidates.set(170, [c, other]);
    mixed.blockOutputs.set(`${other.prevTxid}:0`, unlistedOutput());
    const result = await runOldCoinWatch({ ...mixed.o, satoshiBlocks }); expect(mixed.state().watched).toEqual({});
    expect(result.followed).toEqual([]);
    expect(mixed.telegram).toHaveLength(satoshiBlocks ? 1 : 0);
  }
  const ordinary = harness(); ordinary.blockCandidates.set(170, [c]);
  ordinary.blockOutputs.set(`${c.prevTxid}:0`, { ...unlistedOutput(), coinbase: false });
  await runOldCoinWatch(ordinary.o); expect(ordinary.state().watched).toEqual({});
});

test("coins mined beyond the former ceiling are followed through their next spend and survive reload", async () => {
  const h = harness(), c = candidate(), next = { txid: key(9050), prevTxid: c.txid, index: 0 };
  const late = { ...output(), height: 62000, time: Date.parse("2010-06-01T00:00:00Z") / 1000 };
  h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, late);
  const first = await runOldCoinWatch(h.o);
  expect(first.errors).toEqual([]); expect(first.lookups).toBe(1); expect(h.nonces).toEqual([]);
  expect(first.followed).toEqual([`${c.txid}:0`]); expect(h.telegram).toEqual([]);
  expect(h.state().watched[`${c.txid}:0`]!.origins).toEqual([{ height: 62000, time: late.time }]);
  expect(parseOldCoinState(JSON.stringify(h.state())).watched).toEqual(h.state().watched);
  expect(oldCoinSpendLine({ ...c, spentHeight: 170, output: late }, listed)).toContain("mined after the list's last block (49,973)");
  expect(first.quiet[0]).toContain("1 of them were mined after the list's last block (49,973)");
  expect((await runOldCoinWatch(h.o)).followed).toEqual([]);
  h.time(1); h.tip(171); h.blockInputs.set(171, [next]);
  const onward = await runOldCoinWatch(h.o);
  expect(onward.followed).toEqual([]); expect(onward.lookups).toBe(0); expect(h.telegram).toEqual([]);
  expect(h.lead.at(-1)!.text).toContain("Old bitcoin moved on:");
  expect(h.lead.at(-1)!.text).toContain("mined after the list's last block (49,973), so the list says nothing about it");
  expect(h.state().watched[`${c.txid}:0`]!.spent).toEqual({ txid: next.txid, height: 171 });
  expect(parseOldCoinState(JSON.stringify(h.state())).watched).toEqual(h.state().watched);
});

test("list wording distinguishes its last block, later mining and grouped moved-on origins", () => {
  const spend = { ...candidate(), spentHeight: 170, output: { ...output(), height: SATOSHI_BLOCKS_LAST } };
  expect(oldCoinSpendLine(spend, listed)).toContain("not on the published list");
  expect(oldCoinSpendLine(spend, listed)).toContain("so another early miner");
  const later = { ...spend, output: { ...spend.output, height: SATOSHI_BLOCKS_LAST + 1 } };
  expect(oldCoinSpendLine(later, listed)).toContain("mined after the list's last block (49,973)");
  expect(oldCoinSpendLine(later, listed)).not.toContain("another early miner");
  expect(oldCoinSpendLine(spend, null)).toContain("list of blocks believed mined by Satoshi is unavailable");
  expect(oldCoinSpendLine({ ...later, output: { ...later.output, height: 62000 } }, null)).not.toContain("unavailable");
  expect(oldCoinSpendLine({ ...later, output: { ...later.output, coinbase: false } }, listed)).not.toContain("list's last block");
  const watched = { ...watchedOutput(), origins: [30111, 30222, 62000].map(height => ({ height, time: output().time })) };
  const line = oldCoinMovedOnLine(candidate(), watched, 171);
  expect(line).toContain("blocks 30111 and 30222 (not on the published list");
  expect(line).toContain("block 62000 (mined after the list's last block (49,973)");
  expect(line.match(/not on the published list/g)).toHaveLength(1);
  expect(line.match(/mined after the list's last block/g)).toHaveLength(1);
});

test("followed returns only output keys added this run, including partial transactions on a rescan", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170 }, c = candidate();
  initial.watched[`${key(9060)}:0`] = watchedOutput(); initial.watched[`${c.txid}:0`] = watchedOutput();
  const h = harness(initial); h.blockCandidates.set(170, [c]); h.blockValues.set(c.txid, [100, 200]);
  h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 62000 });
  expect((await runOldCoinWatch(h.o)).followed).toEqual([`${c.txid}:1`]);
  expect(Object.keys(h.state().watched)).toHaveLength(3);
  h.fork(); expect((await runOldCoinWatch(h.o)).followed).toEqual([]);
});

test("a watched segwit outpoint spent later reaches the ordinary lead once, never the phone", async () => {
  const h = harness(), c = candidate(), next = { txid: key(9100), prevTxid: c.txid, index: 0 };
  h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
  await runOldCoinWatch(h.o); h.time(1); h.tip(171); h.blockInputs.set(171, [next]);
  const result = await runOldCoinWatch(h.o);
  expect(h.lead.at(-1)).toMatchObject({ urgent: false, telegram: undefined });
  for (const fragment of ["Old bitcoin moved on: 49.9999 BTC", "January 2009 (block 30102", "not on the published list",
    "so another early miner", "first moved in block 170", "spent again in block 171", `https://mempool.space/tx/${next.txid}`])
    expect(h.lead.at(-1)!.text).toContain(fragment);
  expect(result.lookups).toBe(0); expect(h.outputs).toHaveLength(1); expect(h.telegram).toEqual([]);
  expect(h.state().triggers).toEqual({}); expect(h.state().watched[`${c.txid}:0`]!.spent).toEqual({ txid: next.txid, height: 171 });
  await runOldCoinWatch(h.o); h.fork(); await runOldCoinWatch(h.o);
  expect(h.lead.filter(l => l.text.includes("Old bitcoin moved on:"))).toHaveLength(1);
  expect(h.telegram).toEqual([]);
});

test("moved-on lines combine without riding a listed reward's urgent lead copy or hourly phone batch", async () => {
  const h = harness(), c = candidate(), first = { ...c, txid: key(9200) };
  h.blockCandidates.set(170, [first]); h.blockOutputs.set(`${first.prevTxid}:0`, unlistedOutput());
  h.blockValues.set(first.txid, [2_000_000_000, 2_999_990_000]); await runOldCoinWatch(h.o);
  const next = { txid: key(9201), prevTxid: first.txid, index: 0 };
  const listedSpend = { ...c, txid: key(9202), prevTxid: key(9203) };
  const pending = { ...c, txid: key(9204), prevTxid: key(9205) };
  h.blockOutputs.set(`${pending.prevTxid}:0`, unlistedOutput());
  h.time(1); h.tip(171); h.blockInputs.set(171, [next, { ...next, index: 1 }, listedSpend]); h.blockCandidates.set(171, [pending, listedSpend]);
  await runOldCoinWatch(h.o);
  const onward = h.lead.filter(l => l.text.includes("Old bitcoin moved on:"));
  expect(onward).toHaveLength(1); expect(onward[0]!.text.match(/Old bitcoin moved on:/g)).toHaveLength(2);
  expect(onward[0]!.urgent).toBe(false); expect(h.lead.filter(l => l.urgent).every(l => !l.text.includes("Old bitcoin moved on:"))).toBe(true);
  expect(h.telegram).toHaveLength(1); expect(h.telegram[0]).not.toContain("moved on");
  expect(h.state().earlyDigest!.pending.count).toBe(1);
  expect(h.lead.some(l => l.text.includes("hourly digest"))).toBe(false);
  expect(h.state().watched[`${listedSpend.txid}:0`]).toBeUndefined();
  h.time(61); await runOldCoinWatch(h.o); expect(h.telegram).toHaveLength(1);
});

test("same-block onward spends are noticed; a definitely failed ordinary delivery stays queued", async () => {
  const h = harness(), c = candidate(), next = { txid: key(9300), prevTxid: c.txid, index: 0 };
  h.blockCandidates.set(170, [c]); h.blockInputs.set(170, [c, next]); h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
  let failed = false;
  await runOldCoinWatch({ ...h.o, lead: async (text, signal, urgent, telegram) => {
    if (text.includes("Old bitcoin moved on:")) { failed = true; return "failed"; }
    return h.o.lead(text, signal, urgent, telegram);
  } });
  expect(failed).toBe(true); expect(h.state().limiter["old coins moved on"]!.queued).toHaveLength(1);
  h.time(10); await runOldCoinWatch(h.o);
  expect(h.lead.filter(l => l.text.includes("Old bitcoin moved on:"))).toHaveLength(1);
  expect(h.lead.at(-1)!.urgent).toBe(false); expect(h.telegram).toEqual([]);
});

test("watched outputs cap at 2,000, drop oldest first and report one total line", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170 };
  for (let i = 0; i < OLD_COIN_WATCH_LIMIT; i++) initial.watched[`${key(10_000 + i)}:0`] = watchedOutput(new Date(Date.parse(initial.startedAt) - 1000 * (OLD_COIN_WATCH_LIMIT - i)).toISOString());
  const h = harness(initial), c = candidate(); h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
  h.blockValues.set(c.txid, [100, 200, 300]); await runOldCoinWatch(h.o);
  expect(Object.keys(h.state().watched)).toHaveLength(OLD_COIN_WATCH_LIMIT);
  for (let i = 0; i < 3; i++) expect(h.state().watched[`${key(10_000 + i)}:0`]).toBeUndefined();
  expect(h.state().watched[`${key(10_003)}:0`]).toBeDefined(); expect(h.state().watched[`${c.txid}:2`]!.value).toBe(300);
  expect(h.lead.map(l => l.text).join("\n").match(/dropped 3 watched outputs/g)).toHaveLength(1);
});

test("90-day expiry is inclusive, cannot notify on an expired outpoint and does not renew during a rescan", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170 }, now = Date.parse(initial.startedAt);
  initial.watched[`${key(9400)}:0`] = watchedOutput(new Date(now - OLD_COIN_WATCH_AGE).toISOString());
  initial.watched[`${key(9401)}:0`] = watchedOutput(new Date(now - OLD_COIN_WATCH_AGE + 1).toISOString());
  const copy = structuredClone(initial.watched);
  expect(pruneOldCoinWatched(copy, now)).toBe(1); expect(Object.keys(copy)).toEqual([`${key(9401)}:0`]);
  const h = harness(initial); h.blockInputs.set(170, [{ txid: key(9402), prevTxid: key(9400), index: 0 }]);
  await runOldCoinWatch(h.o); expect(h.lead[0]!.text).toContain("dropped 1 watched outputs");
  expect(h.lead.some(l => l.text.includes("Old bitcoin moved on:"))).toBe(false); expect(h.telegram).toEqual([]);
  const old = harness(); old.blockCandidates.set(170, [candidate()]); old.blockOutputs.set(`${candidate().prevTxid}:0`, unlistedOutput());
  old.blockInputs.set(170, [candidate(), { txid: key(9403), prevTxid: candidate().txid, index: 0 }]);
  old.blockTimes.set(170, (now - OLD_COIN_WATCH_AGE) / 1000); await runOldCoinWatch(old.o);
  expect(old.state().watched).toEqual({}); expect(old.lead[0]!.text).toContain("dropped 1 watched outputs");
  expect(old.lead.some(l => l.text.includes("Old bitcoin moved on:"))).toBe(false);
});

test("old state defaults watched outputs; new records and spent markers are validated", () => {
  const { watched: _watched, ...old } = emptyOldCoinState("2026-01-01T00:00:00Z");
  expect(parseOldCoinState(JSON.stringify(old)).watched).toEqual({});
  const good = { ...old, watched: { [`${key(9500)}:0`]: watchedOutput() } };
  expect(parseOldCoinState(JSON.stringify(good)).watched).toEqual(good.watched);
  for (const bad of [null, [], { bad: watchedOutput() }, { [`${key(9500)}:-1`]: watchedOutput() }])
    expect(() => parseOldCoinState(JSON.stringify({ ...old, watched: bad }))).toThrow("corrupt");
  for (const bad of [{ value: -1 }, { value: 0.1 }, { firstBlock: -1 }, { addedAt: "bad" }, { origins: [] },
    { origins: [{ height: BEFORE_2012_HEIGHT, time: 1 }] }, { origins: [{ height: 1, time: -1 }] },
    { spent: { txid: "bad", height: 171 } }, { spent: { txid: key(9501), height: 169 } }])
    expect(() => parseOldCoinState(JSON.stringify({ ...old, watched: { [`${key(9500)}:0`]: { ...watchedOutput(), ...bad } } }))).toThrow("corrupt");
  expect(parseOldCoinState(JSON.stringify({ ...old, watched: { [`${key(9500)}:0`]: { ...watchedOutput(), spent: { txid: key(9501), height: 171 } } } })).watched).toBeDefined();
  for (const height of [54316, 54317, 62000, BEFORE_2012_HEIGHT - 1]) {
    const watched = { [`${key(9500)}:0`]: { ...watchedOutput(), origins: [{ height, time: 1 }] } };
    expect(parseOldCoinState(JSON.stringify({ ...old, watched })).watched).toEqual(watched);
  }
});

test("seed ranges are inclusive, at most 300 blocks and no higher than the saved cursor", async () => {
  expect(parseOldCoinSeedRange("0-299", 299)).toEqual({ from: 0, to: 299 });
  expect(parseOldCoinSeedRange("170-170", 170)).toEqual({ from: 170, to: 170 });
  for (const [range, lastHeight] of [["0-300", 300], ["170-171", 170], ["171-170", 200], ["-1-2", 200],
    ["1.5-2", 200], ["1-2x", 200], ["1-2", null], ["9007199254740992-9007199254740992", 170]] as const) {
    expect(() => parseOldCoinSeedRange(range, lastHeight)).toThrow("--seed-watch");
    const h = harness(); await expect(seedOldCoinWatch(h.o, range)).rejects.toThrow("--seed-watch");
    expect(h.blocks).toEqual([]); expect(h.saves).toEqual([]); expect(h.lead).toEqual([]); expect(h.telegram).toEqual([]);
  }
});

test("seed sends nothing, saves only watched outputs and is idempotent including spends in the range", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170, lastHeight: 172, recentHashes: [{ height: 172, hash: key(172) }] };
  const h = harness(initial), c = candidate(), unlisted = { ...c, txid: key(9600), prevTxid: key(9601) };
  h.blockCandidates.set(170, [unlisted]); h.blockOutputs.set(`${unlisted.prevTxid}:0`, { ...unlistedOutput(), height: 62000 }); h.blockValues.set(unlisted.txid, [100, 200]);
  h.blockCandidates.set(171, [c]); h.blockInputs.set(172, [{ txid: key(9602), prevTxid: unlisted.txid, index: 0 }]);
  const result = await seedOldCoinWatch(h.o, "170-172");
  expect(result).toMatchObject({ seeded: { from: 170, to: 172 }, watched: 2, dropped: 0 });
  expect(h.saves).toHaveLength(1); expect(h.telegram).toEqual([]); expect(h.lead).toEqual([]); expect(h.nonces).toEqual([]);
  const { watched, ...unchanged } = h.state(); const { watched: _watched, ...before } = initial;
  expect(unchanged).toEqual(before); expect(watched[`${unlisted.txid}:0`]!.spent).toEqual({ txid: key(9602), height: 172 });
  expect(watched[`${unlisted.txid}:1`]!.spent).toBeUndefined(); expect(watched[`${c.txid}:0`]).toBeUndefined();
  expect(watched[`${unlisted.txid}:0`]!.origins).toEqual([{ height: 62000, time: output().time }]);
  expect(parseOldCoinState(JSON.stringify(h.state())).watched).toEqual(watched);
  await seedOldCoinWatch(h.o, "170-172"); expect(h.state().watched).toEqual(watched);
  await seedOldCoinWatch({ ...h.o, dryRun: true }, "170-172"); expect(h.saves).toHaveLength(2);
});

test("seed failures, an unknown list and its lookup budget never save partial state", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170, lastHeight: 170, recentHashes: [{ height: 170, hash: key(170) }] };
  const h = harness(initial); h.blockCandidates.set(170, [candidate()]); h.lookupFail(true);
  await expect(seedOldCoinWatch(h.o, "170-170")).rejects.toThrow("Spent output unavailable");
  await expect(seedOldCoinWatch({ ...h.o, satoshiBlocks: null }, "170-170")).rejects.toThrow("published list");
  expect(h.state()).toEqual(initial); expect(h.saves).toEqual([]);
  h.lookupFail(false); h.blockCandidates.set(170, Array.from({ length: 51 }, (_, n) => ({ ...candidate(), prevTxid: key(9700 + n) })));
  await expect(seedOldCoinWatch(h.o, "170-170")).rejects.toThrow("50 output lookups");
  expect(h.saves).toEqual([]); expect(h.telegram).toEqual([]); expect(h.lead).toEqual([]);
});

test("seed completion awaits the asynchronous watched-output merge", async () => {
  const initial = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170, lastHeight: 170, recentHashes: [{ height: 170, hash: key(170) }] };
  const h = harness(initial), c = candidate(); h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, unlistedOutput());
  let saved = false;
  await seedOldCoinWatch({ ...h.o, save: async state => {
    await Promise.resolve();
    saved = true; expect(state.watched[`${c.txid}:0`]).toBeDefined();
  } }, "170-170");
  expect(saved).toBe(true); expect(h.saves).toEqual([]);
});

test("the locked seed merge preserves newer live state and both live and seeded spent markers", () => {
  const current = { ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170, lastHeight: 175, recentHashes: [{ height: 175, hash: key(175) }],
    lastSuccessAt: "2026-01-01T00:01:00Z" };
  current.watched[`${key(9800)}:0`] = { ...watchedOutput(), spent: { txid: key(9801), height: 174 } };
  current.watched[`${key(9802)}:0`] = watchedOutput();
  current.watched[`${key(9803)}:0`] = watchedOutput();
  const seeded = { [`${key(9800)}:0`]: watchedOutput(), [`${key(9802)}:0`]: { ...watchedOutput(), spent: { txid: key(9804), height: 172 } },
    [`${key(9805)}:0`]: watchedOutput() };
  const merged = mergeOldCoinWatched(current, seeded, Date.parse(current.startedAt));
  const { watched, ...rest } = merged, { watched: _watched, ...expected } = current;
  expect(rest).toEqual(expected); expect(Object.keys(watched)).toHaveLength(4);
  expect(watched[`${key(9800)}:0`]!.spent).toEqual(current.watched[`${key(9800)}:0`]!.spent);
  expect(watched[`${key(9802)}:0`]!.spent).toEqual(seeded[`${key(9802)}:0`]!.spent);
  expect(current.watched[`${key(9802)}:0`]!.spent).toBeUndefined();
});

test("seed source bounds slow-primary waits and uses the independent blockstream source first", async () => {
  const paths: string[] = [], timeouts: AbortSignal[] = [];
  const source = oldCoinSources((async (url: string, init?: RequestInit) => {
    paths.push(url); timeouts.push(init!.signal!);
    if (url.includes("blockstream")) throw new Error("Temporary source failure.");
    return new Response("170");
  }) as typeof fetch, true);
  expect(await source.tip(signal())).toBe(170);
  expect(paths).toEqual(["https://blockstream.info/api/blocks/tip/height", "https://mempool.space/api/blocks/tip/height"]);
  expect(timeouts).toHaveLength(2); expect(timeouts.every(s => !s.aborted)).toBe(true);
});

test("a source that runs out of time is tried second for the rest of the run; a fast failure keeps the order", async () => {
  const paths: string[] = [];
  const hang = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(new Error("Fictional hang."))));
  const source = oldCoinSources(async (url, init) => {
    paths.push(url.split("/api")[0]!);
    if (url.includes("mempool") && url.endsWith("/blocks/tip/height")) return hang(init.signal!);
    if (url.includes("mempool")) return new Response("bad");
    return new Response("170");
  }, false, { attemptMs: 30 });
  expect(await source.tip(signal())).toBe(170); expect(await source.tip(signal())).toBe(170);
  expect(paths).toEqual(["https://mempool.space", "https://blockstream.info", "https://blockstream.info"]);

  paths.length = 0;
  const fast = oldCoinSources(async url => { paths.push(url.split("/api")[0]!); return new Response(url.includes("mempool") ? "bad" : "170"); });
  await fast.tip(signal()); await fast.tip(signal());
  expect(paths).toEqual(["https://mempool.space", "https://blockstream.info", "https://mempool.space", "https://blockstream.info"]);
});

test("a historical read's answer clock starts once the host's turn comes, not while it waits for it", async () => {
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  const paths: string[] = [];
  const queued = (answerMs: number) => oldCoinSources(async (url, init, policy) => {
    paths.push(url.split("/api")[0]!);
    await wait(80); policy?.beforeRequest?.();
    await Promise.race([wait(answerMs), new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("Fictional abort."))))]);
    return new Response("170");
  }, true, { responseMs: 40, attemptMs: 1_000 });
  expect(await queued(10).tip(signal())).toBe(170);
  expect(paths).toEqual(["https://blockstream.info"]);
  paths.length = 0;
  await expect(queued(100).tip(signal())).rejects.toThrow("Both bitcoin block sources failed");
  expect(paths).toEqual(["https://blockstream.info", "https://mempool.space"]);
});

const reward = (scriptsig?: string, is_coinbase = true) => ({ ...recorded, vin: [scriptsig === undefined ? { is_coinbase } : { is_coinbase, scriptsig }] });
const withoutCounter = (o: SpentOutput): SpentOutput => { const { extranonce: _, ...rest } = o; return rest; };

test("the mining counter is read only from the early reward script form", () => {
  expect(rewardExtranonce("04ffff001d0134")).toBe(52);
  expect(rewardExtranonce("04ffff001d02e803")).toBe(1000);
  expect(rewardExtranonce("04ffff001d03010203")).toBe(0x030201);
  expect(rewardExtranonce("04FFFF001D04FFFFFFFF")).toBe(0xffffffff);
  for (const script of ["04ffff001d0234", "04ffff001d013435", "04ffff001d00", "04ffff001d050102030405", "03a08601", "04ffff001d", "", "zz"])
    expect(rewardExtranonce(script)).toBeNull();
});

test("spent rewards carry their counter, other forms null and ordinary outputs none", () => {
  expect(spentOutput(reward("04ffff001d0134"), candidate()).extranonce).toBe(52);
  expect(spentOutput(reward("03a08601"), candidate()).extranonce).toBeNull();
  expect(spentOutput(reward(), candidate()).extranonce).toBeNull();
  expect("extranonce" in spentOutput(reward("04ffff001d0134", false), candidate())).toBe(false);
});

test("saved alarms without a counter still load, and numbers and null survive a save", () => {
  const c = candidate(), other = { ...candidate(), txid: key(7100), prevTxid: key(7101) };
  const older = emptyOldCoinState("2026-01-01T00:00:00Z");
  older.triggers[c.txid] = { spends: [{ ...c, spentHeight: 170, output: withoutCounter(output()) }], telegram: [{ at: older.startedAt, outcome: "accepted" }], lead: [] };
  const dir = freshRoot();
  const newer = structuredClone(older);
  newer.triggers[other.txid] = { spends: [{ ...other, spentHeight: 171, output: { ...output(), extranonce: 52 } }, { ...other, prevTxid: key(7102), spentHeight: 171, output: { ...output(), extranonce: null } }],
    telegram: [], lead: [] };
  try {
    saveOldCoinState(dir, older);
    const loaded = readOldCoinState(dir, older.startedAt);
    expect(loaded.triggers).toEqual(older.triggers); expect(loaded.triggers[c.txid]!.spends[0]!.output.extranonce).toBeUndefined();
    saveOldCoinState(dir, newer);
    expect(readOldCoinState(dir, newer.startedAt).triggers).toEqual(newer.triggers);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  for (const extranonce of [-1, 1.5, 0x100000000, "52"]) {
    const bad = structuredClone(newer) as any; bad.triggers[other.txid].spends[0].output.extranonce = extranonce;
    expect(() => parseOldCoinState(JSON.stringify(bad))).toThrow();
  }
});

test("two blocks share a counter line only within 150 blocks and about their distance in counter steps", () => {
  const at = (height: number, extranonce?: number | null) => ({ height, extranonce });
  const base = at(1000, 500);
  expect(onCounterLine(base, at(1000, 500))).toBe(false);
  expect(onCounterLine(base, at(1001, 501))).toBe(true);
  expect(onCounterLine(base, at(1150, 650))).toBe(true);
  expect(onCounterLine(base, at(1151, 651))).toBe(false);
  expect(onCounterLine(base, at(1010, 511))).toBe(true);
  expect(onCounterLine(base, at(1010, 509))).toBe(true);
  expect(onCounterLine(base, at(1010, 512))).toBe(false);
  // At 140 blocks apart, 5% allows a counter gain of 133 to 147.
  expect(onCounterLine(base, at(1140, 647))).toBe(true);
  expect(onCounterLine(base, at(1140, 648))).toBe(false);
  expect(onCounterLine(base, at(1140, 633))).toBe(true);
  expect(onCounterLine(base, at(1140, 632))).toBe(false);
  expect(onCounterLine(at(1140, 647), base)).toBe(true);
  expect(onCounterLine(base, at(1010, 3))).toBe(false);
  for (const missing of [null, undefined]) {
    expect(onCounterLine(base, at(1010, missing))).toBe(false);
    expect(onCounterLine(at(1000, missing), at(1010, 510))).toBe(false);
  }
});

test("phone text adds the chain pattern and an installation's own line only when given", () => {
  const s = { ...candidate(), output: { ...output(), nonce: block9Nonce }, spentHeight: 170 }, other = { ...s, txid: key(7200), prevTxid: key(7201) };
  const head = "Old bitcoin moved: 50 BTC mined in January 2009 (block 9) was spent in block 170. Its block is on the published list of blocks believed mined by Satoshi (Sergio Lerner's pattern). The list is an estimate from a pattern in early blocks; no single block on it is verified as Satoshi's.";
  const tail = ` The desk is checking whose coins these are now.\nhttps://mempool.space/tx/${s.txid}`;
  const mark = { height: 5, distance: 4, date: "2 March 2026" };
  expect(oldCoinTelegram([s])).toBe(`${head}${tail}`);
  expect(oldCoinTelegram([s], { ruleLine: "   " })).toBe(`${head}${tail}`);
  expect(oldCoinTelegram([s], { ruleLine: "  Example reminder: review the example plan.  " })).toBe(`${head} Example reminder: review the example plan.${tail}`);
  expect(oldCoinTelegram([s], { marks: [mark], ruleLine: "Example reminder." })).toBe(`${head} Chain pattern: this block's mining counter lines up with block 5 from the alarm of 2 March 2026, 4 blocks apart, as when one mining program ran through both. Example reminder.${tail}`);
  expect(oldCoinTelegram([s], { marks: [undefined] })).toBe(`${head}${tail}`);
  const near = { ...mark, distance: 1 };
  expect(oldCoinTelegram([s], { marks: [near] })).toContain("from the alarm of 2 March 2026, 1 block apart, as when");
  expect(oldCoinSpendLine(s, null, near)).toContain(" Its mining counter lines up with block 5 from the alarm of 2 March 2026, 1 block apart, as when one mining program ran through both.");
  const several = oldCoinTelegram([s, other], { marks: [undefined, mark] });
  expect(several).toContain("blocks believed mined by Satoshi (Sergio Lerner's pattern). The list is an estimate from a pattern in early blocks; no single block on it is verified as Satoshi's. Chain pattern: 1 of these 2 blocks carries a mining counter that lines up with a block from an earlier alarm, as when one mining program ran through both. The desk is checking whose coins these are now.");
  expect(oldCoinTelegram([s, other], { marks: [mark, mark] })).toContain(" Chain pattern: 2 of these 2 blocks carry mining counters that line up with blocks from earlier alarms, as when one mining program ran through both. The desk is checking");
  expect(oldCoinTelegram([s, other])).not.toContain("Chain pattern");
});

async function counterAlarms(secondCounter: number) {
  const h = harness(); h.o.satoshiBlocks = new Set([9, 100, 110]);
  const first = candidate(), second = { ...candidate(), txid: key(7300), prevTxid: key(7301) };
  h.blockCandidates.set(170, [first]); h.blockOutputs.set(`${first.prevTxid}:0`, { ...output(), height: 100, extranonce: 50 });
  await runOldCoinWatch(h.o);
  h.time(61); h.tip(171); h.blockCandidates.set(171, [second]); h.blockOutputs.set(`${second.prevTxid}:0`, { ...output(), height: 110, extranonce: secondCounter });
  await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(2); expect(h.lead).toHaveLength(2);
  expect(h.telegram[0]).not.toContain("Chain pattern"); expect(h.lead[0]!.text).not.toContain("mining counter");
  return h;
}

test("a later alarm on the counter line of an accepted alarm says so on the phone and to the lead", async () => {
  const on = await counterAlarms(60);
  expect(on.telegram[1]).toContain("Chain pattern: this block's mining counter lines up with block 100 from the alarm of 1 January 2026, 10 blocks apart, as when one mining program ran through both. The desk is checking");
  expect(on.lead[1]!.text).toContain(" Its mining counter lines up with block 100 from the alarm of 1 January 2026, 10 blocks apart, as when one mining program ran through both.");
  const off = await counterAlarms(80);
  expect(off.telegram[1]).not.toContain("Chain pattern"); expect(off.lead[1]!.text).not.toContain("mining counter");
});

test("alarms spent in the same block never mark each other", async () => {
  const h = harness(); h.o.satoshiBlocks = new Set([9, 100, 110]);
  const first = candidate(), second = { ...candidate(), txid: key(7400), prevTxid: key(7401) };
  h.blockCandidates.set(170, [first, second]);
  h.blockOutputs.set(`${first.prevTxid}:0`, { ...output(), height: 100, extranonce: 50 });
  h.blockOutputs.set(`${second.prevTxid}:0`, { ...output(), height: 110, extranonce: 60 });
  h.telegramResult("uncertain"); await runOldCoinWatch(h.o);
  h.time(1); h.telegramResult("accepted"); await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(2); expect(h.telegram[1]).toBe(h.telegram[0]!);
  expect(h.telegram[0]).not.toContain("Chain pattern"); expect(h.lead[0]!.text).not.toContain("mining counter");
});

test("an accepted alarm saved without its counter gets it after deliveries, one lookup a run, silently on failure", async () => {
  const first = harness(), c = candidate(), at = `${c.prevTxid}:0`;
  first.blockCandidates.set(170, [c]); first.blockOutputs.set(at, withoutCounter(output()));
  await runOldCoinWatch(first.o);
  const saved = first.state(); delete saved.triggers[c.txid]!.spends[0]!.output.extranonce;

  const failing = harness(structuredClone(saved)); failing.lookupFail(true);
  const r = await runOldCoinWatch(failing.o);
  expect(failing.outputs).toHaveLength(1); expect(r.errors).toEqual([]);
  expect(failing.state().triggers).toEqual(saved.triggers);

  const dry = harness(structuredClone(saved)); await runOldCoinWatch({ ...dry.o, dryRun: true });
  expect(dry.outputs).toHaveLength(0);

  const h = harness(structuredClone(saved)); h.blockOutputs.set(at, { ...output(), extranonce: 52 });
  await runOldCoinWatch(h.o);
  expect(h.outputs).toHaveLength(1); expect(h.telegram).toHaveLength(0);
  expect(h.state().triggers[c.txid]!.spends[0]!.output.extranonce).toBe(52);
  await runOldCoinWatch(h.o); expect(h.outputs).toHaveLength(1);
});

test("a run that delivers and fills sends the alarm first and without the mark", async () => {
  const h = harness(); h.o.satoshiBlocks = new Set([9, 100, 110]);
  const first = candidate(), second = { ...candidate(), txid: key(7500), prevTxid: key(7501) };
  h.blockCandidates.set(170, [first]); h.blockOutputs.set(`${first.prevTxid}:0`, { ...output(), height: 100, extranonce: 50 });
  await runOldCoinWatch(h.o);
  h.time(61); h.tip(171); h.blockCandidates.set(171, [second]); h.blockOutputs.set(`${second.prevTxid}:0`, { ...output(), height: 110, extranonce: 60 });
  const order: string[] = [];
  await runOldCoinWatch({ ...h.o,
    sources: { ...h.o.sources, output: async (c, s) => {
      order.push("output"); const o = await h.o.sources.output(c, s);
      return order.filter(x => x === "output").length === 1 ? withoutCounter(o) : o;
    } },
    telegram: async (text, s) => { order.push("telegram"); return h.o.telegram(text, s); } });
  expect(order).toEqual(["output", "telegram", "output"]);
  expect(h.telegram[1]).not.toContain("Chain pattern"); expect(h.lead[1]!.text).not.toContain("mining counter");
  expect(h.state().triggers[second.txid]!.spends[0]!.output.extranonce).toBe(60);
});

// Invented sweep transactions: the reward input signs alone, each dust input reveals a public key, and the outputs follow.
const sweepPubkey = Buffer.from("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "hex");
const otherPubkey = Buffer.from("02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5", "hex");
const p2wsh = Buffer.concat([Buffer.from([0, 32]), Buffer.alloc(32, 2)]);
const sweepCoin = (): SpentOutput => ({ type: "p2pk", value: 5_000_000_000, height: 30150, time: 1_260_000_000, coinbase: true, extranonce: 93, key: keyHash(sweepPubkey) });
function sweepTx(o: { version?: number; locktime?: number; dust?: Buffer[]; outputs?: [bigint, Buffer][] } = {}) {
  const dust = o.dust ?? [sweepPubkey], outputs = o.outputs ?? [[4_999_999_000n, p2wsh]];
  const tx = Buffer.concat([u32(o.version ?? 1), Buffer.from([1 + dust.length]),
    Buffer.alloc(32, 9), u32(0), vector(vector(sig)), u32(0xffffffff),
    ...dust.map((pubkey, i) => Buffer.concat([Buffer.alloc(32, 10 + i), u32(0), vector(Buffer.concat([vector(sig), vector(pubkey)])), u32(0xffffffff)])),
    Buffer.from([outputs.length]), ...outputs.map(([value, script]) => { const v = Buffer.alloc(8); v.writeBigUInt64LE(value); return Buffer.concat([v, vector(script)]); }),
    u32(o.locktime ?? 0)]);
  const block = parseOldCoinBlock(blockWith(tx)), txid = block.candidates[0]!.txid;
  return { block, txid, shape: block.shapes![txid], values: block.outputs[txid] };
}

test("the block parser records the signed inputs, the keys the other inputs reveal, the virtual size and the output scripts", () => {
  const { block, shape } = sweepTx({ dust: [sweepPubkey, otherPubkey] });
  expect(block.candidates).toHaveLength(1); expect(block.inputs).toHaveLength(3);
  // 4 version + 1 count + 51 reward input + 2 * 85 dust inputs + 44 for the output + 4 locktime, with no witness.
  expect(shape).toEqual({ version: 1, locktime: 0, inputs: 3, signed: 1, revealed: [keyHash(sweepPubkey), keyHash(otherPubkey)], vsize: 274, outputs: [p2wsh.toString("hex")] });
  expect(keyHash(sweepPubkey)).toBe(createHash("ripemd160").update(createHash("sha256").update(sweepPubkey).digest()).digest("hex"));
});

test("the main mover's sweep shape needs version 1, locktime 0, the reward with same-key dust and one script-hash output at a low fee", () => {
  const is = (o: Parameters<typeof sweepTx>[0], coin = sweepCoin()) => { const t = sweepTx(o); return oldCoinSweep(t.shape, t.values, coin); };
  expect(is({})).toBe(true);
  expect(is({ dust: [sweepPubkey, sweepPubkey, sweepPubkey] })).toBe(true);
  // The dust adds up to 0.001 BTC an input to the output, and the fee may reach 10 sats a virtual byte.
  expect(is({ outputs: [[5_000_100_000n, p2wsh]] })).toBe(true);
  expect(is({ outputs: [[4_999_998_110n, p2wsh]] })).toBe(true);
  expect(is({ version: 2 })).toBe(false);
  expect(is({ locktime: 1 })).toBe(false);
  expect(is({ dust: [] })).toBe(false);
  expect(is({ dust: [otherPubkey] })).toBe(false);
  expect(is({ dust: [sweepPubkey, otherPubkey] })).toBe(false);
  expect(is({ outputs: [[2_000_000_000n, p2wsh], [2_999_999_000n, p2wsh]] })).toBe(false);
  expect(is({ outputs: [[4_999_999_000n, Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, 3)])]] })).toBe(false);
  expect(is({ outputs: [[4_999_999_000n, Buffer.concat([Buffer.from([0x51, 32]), Buffer.alloc(32, 3)])]] })).toBe(false);
  expect(is({ outputs: [[4_999_990_000n, p2wsh]] })).toBe(false);
  expect(is({ outputs: [[5_000_100_001n, p2wsh]] })).toBe(false);
  const { key: _, ...unread } = sweepCoin();
  expect(is({}, unread)).toBe(false);
  expect(is({}, { ...sweepCoin(), value: 1_000_000_000 })).toBe(false);
  expect(is({}, { ...sweepCoin(), coinbase: false })).toBe(false);
  const t = sweepTx();
  expect(oldCoinSweep(undefined, t.values, sweepCoin())).toBe(false);
  expect(oldCoinSweep(t.shape, undefined, sweepCoin())).toBe(false);
  expect(oldCoinSweep({ version: 1, locktime: 0, inputs: 2 }, t.values, sweepCoin())).toBe(false);
  // A second reward signing in the same transaction is not the one-reward sweep.
  expect(oldCoinSweep({ ...t.shape!, signed: 2 }, t.values, sweepCoin())).toBe(false);
});

test("a coinbase P2PK output carries its key hash; other outputs carry none", () => {
  const p2pk = (script: string, is_coinbase = true) => spentOutput({ ...recorded, vin: [{ is_coinbase }], vout: [{ ...recorded.vout[0], scriptpubkey: script }] }, candidate());
  expect(p2pk(`21${sweepPubkey.toString("hex")}ac`).key).toBe(keyHash(sweepPubkey));
  const long = `04${"ab".repeat(64)}`;
  expect(p2pk(`41${long}ac`).key).toBe(keyHash(Buffer.from(long, "hex")));
  expect("key" in p2pk(`21${sweepPubkey.toString("hex")}ac`, false)).toBe(false);
  expect("key" in p2pk(`21${sweepPubkey.toString("hex")}`)).toBe(false);
  expect("key" in output()).toBe(false);
});

const testRuns: ReadonlyMap<number, OldCoinRunKind> = new Map([[30150, "movers"], [30241, "crossing"], [29000, "other"]]);
const runSpend = (height: number, o: { sweep?: boolean; nonce?: number; txid?: string } = {}): CoinSpend => ({ ...candidate(), txid: o.txid ?? candidate().txid,
  output: { ...output(), height, ...(o.nonce === undefined ? {} : { nonce: o.nonce }) }, spentHeight: 170, ...(o.sweep === undefined ? {} : { sweep: o.sweep }) });

test("a listed block's run comes from the run file first, then the nonce rule above block 26,000, else Satoshi's run", () => {
  const at = (height: number, nonce?: number) => runSpend(height, { nonce }).output;
  expect(oldCoinRun(at(30150), testRuns)).toBe("off");
  expect(oldCoinRun(at(29000, 0x1205), testRuns)).toBe("off");
  expect(oldCoinRun(at(30241, 0x1234), testRuns)).toBe("crossing");
  expect(oldCoinRun(at(30500, 0x1234), testRuns)).toBe("off");
  expect(oldCoinRun(at(30500, 0x121e), testRuns)).toBe("off");
  expect(oldCoinRun(at(30500, 0x121d), testRuns)).toBe("satoshi");
  expect(oldCoinRun(at(30500, 0x1200), testRuns)).toBe("satoshi");
  expect(oldCoinRun(at(30500), testRuns)).toBe("satoshi");
  expect(oldCoinRun(at(26000, 0x12ff), testRuns)).toBe("satoshi");
  expect(oldCoinRun(at(26001, 0x12ff), null)).toBe("off");
  expect(oldCoinRun(at(30150, 0x1205), null)).toBe("satoshi");
  expect(oldCoinRun(at(9, block9Nonce), testRuns)).toBe("satoshi");
});

test("the run file is read and checked, and the repository's copy names the research's 40 blocks", () => {
  const file = (blocks: unknown[]) => JSON.stringify({ source: "example", blocks });
  expect(parseOldCoinRuns(file([{ height: 30150, run: "a movers' run", kind: "movers" }]))).toEqual(new Map([[30150, "movers"]]));
  for (const bad of [file([]), file([{ height: 30150, run: "x", kind: "satoshi" }]), file([{ height: 60000, run: "x", kind: "other" }]),
    file([{ height: 30150, kind: "other" }]), file([{ height: 30150, run: "x", kind: "other" }, { height: 30150, run: "y", kind: "movers" }]), "{}", "not json"])
    expect(() => parseOldCoinRuns(bad)).toThrow();
  const runs = readOldCoinRuns()!;
  expect(runs.size).toBe(40);
  const kinds = [...runs.values()].reduce<Record<string, number>>((n, k) => ({ ...n, [k]: (n[k] ?? 0) + 1 }), {});
  expect(kinds).toEqual({ movers: 4, crossing: 6, other: 30 });
  for (const height of [30150, 30169, 30178, 30250]) expect(runs.get(height)).toBe("movers");
  for (const height of [29566, 29570, 30241, 30247, 30256, 30259]) expect(runs.get(height)).toBe("crossing");
  expect(runs.has(9)).toBe(false);
});

test("the phone's first line says likely not Satoshi's only when the block is off Satoshi's run and the spend has the sweep shape", () => {
  const today = (height: number) => `Old bitcoin moved: 50 BTC mined in January 2009 (block ${height}) was spent in block 170. Its block is on the published list of blocks believed mined by Satoshi (Sergio Lerner's pattern).`;
  const rest = (txid = candidate().txid) => ` The list is an estimate from a pattern in early blocks; no single block on it is verified as Satoshi's. The desk is checking whose coins these are now.\nhttps://mempool.space/tx/${txid}`;
  const likelyNot = "Old bitcoin moved, likely not Satoshi's: 50 BTC mined in January 2009 (block 30150) was spent in block 170. The block is on the published Satoshi list, but its mining counter sits on another early miner's run, and the spend has the same shape as that miner's earlier sweeps.";
  expect(oldCoinTelegram([runSpend(30150, { sweep: true })], { runs: testRuns })).toBe(`${likelyNot}${rest()}`);
  expect(oldCoinTelegram([runSpend(30500, { sweep: true, nonce: 0x1234 })], { runs: null })).toStartWith("Old bitcoin moved, likely not Satoshi's: 50 BTC mined in January 2009 (block 30500)");
  expect(oldCoinTelegram([runSpend(30150)], { runs: testRuns })).toBe(`${today(30150)} Its mining counter sits on another early miner's run, but the spend does not have that miner's usual shape.${rest()}`);
  expect(oldCoinTelegram([runSpend(30150, { sweep: false })], { runs: testRuns })).toBe(`${today(30150)} Its mining counter sits on another early miner's run, but the spend does not have that miner's usual shape.${rest()}`);
  expect(oldCoinTelegram([runSpend(9, { sweep: true })], { runs: testRuns })).toBe(`${today(9)} The spend has the same shape as another early miner's earlier sweeps, but its mining counter sits on Satoshi's run.${rest()}`);
  expect(oldCoinTelegram([runSpend(30241, { sweep: false })], { runs: testRuns })).toBe(`${today(30241)} This block sits where Satoshi's run crosses another miner's; the spend does not have that miner's shape.${rest()}`);
  expect(oldCoinTelegram([runSpend(30241, { sweep: true })], { runs: testRuns })).toBe(`${today(30241)} This block sits where Satoshi's run crosses another miner's; the spend has that miner's shape.${rest()}`);
  // On Satoshi's run without the sweep shape, and whenever the runs are not read, the text is today's exactly.
  expect(oldCoinTelegram([runSpend(9, { sweep: false })], { runs: testRuns })).toBe(`${today(9)}${rest()}`);
  expect(oldCoinTelegram([runSpend(30500, { nonce: 0x1205 })], { runs: testRuns })).toBe(`${today(30500)}${rest()}`);
  expect(oldCoinTelegram([runSpend(30150, { sweep: true })])).toBe(`${today(30150)}${rest()}`);
  const second = (height: number, sweep: boolean) => runSpend(height, { sweep, txid: key(7800) });
  expect(oldCoinTelegram([runSpend(30150, { sweep: true }), second(30500, true)], { runs: testRuns })).toStartWith("Old bitcoin moved: 2 early mining rewards totaling 100 BTC");
  expect(oldCoinTelegram([runSpend(30150, { sweep: true }), second(29000, true)], { runs: testRuns }))
    .toBe(`Old bitcoin moved, likely not Satoshi's: 2 early mining rewards totaling 100 BTC, mined as early as January 2009, were spent in block 170. Their blocks are on the published Satoshi list, but their mining counters sit on another early miner's run, and the spends have the same shape as that miner's earlier sweeps.${rest()}`);
  expect(oldCoinTelegram([runSpend(30150, { sweep: true }), second(9, false)], { runs: testRuns }))
    .toBe(`Old bitcoin moved: 2 early mining rewards totaling 100 BTC, mined as early as January 2009, were spent in block 170. All their blocks are on the published list of blocks believed mined by Satoshi (Sergio Lerner's pattern).${rest()}`);
});

test("the lead line carries each listed spend's run and shape after the list sentence", () => {
  const onList = new Set([9, 30150, 30241]);
  expect(oldCoinSpendLine(runSpend(30150, { sweep: true }), onList, undefined, { runs: testRuns })).toMatch(/\(Lerner's pattern, Lopp's list; an estimate, no single block verified\)\. Its mining counter sits on another early miner's run, and the spend has the same shape as that miner's earlier sweeps, so it is likely not Satoshi's\.$/);
  expect(oldCoinSpendLine(runSpend(30150), onList, undefined, { runs: testRuns })).toEndWith(" Its mining counter sits on another early miner's run, but the spend does not have that miner's usual shape.");
  expect(oldCoinSpendLine(runSpend(9, { sweep: true }), onList, undefined, { runs: testRuns })).toEndWith(" The spend has the same shape as another early miner's earlier sweeps, but its mining counter sits on Satoshi's run.");
  expect(oldCoinSpendLine(runSpend(30241), onList, undefined, { runs: testRuns })).toEndWith(" This block sits where Satoshi's run crosses another miner's; the spend does not have that miner's shape.");
  expect(oldCoinSpendLine(runSpend(9), onList, undefined, { runs: testRuns })).toBe(oldCoinSpendLine(runSpend(9), onList));
  expect(oldCoinSpendLine(runSpend(30150, { sweep: true }), new Set([9]), undefined, { runs: testRuns })).toBe(oldCoinSpendLine(runSpend(30150, { sweep: true }), new Set([9])));
  expect(oldCoinSpendLine(runSpend(30150, { sweep: true }), onList)).not.toContain("mining counter");
});

test("an old state without the moved-coin record loads unchanged and fills it from its lookups, alarms and watched coins", () => {
  const c = candidate(), s = emptyOldCoinState("2026-01-01T00:00:00Z");
  s.lookups[`${key(7600)}:1`] = { output: { ...output(), height: 20, extranonce: 60 } };
  s.lookups[`${key(7601)}:0`] = { output: withoutCounter({ ...output(), height: 21 }) };
  s.lookups[`${key(7602)}:0`] = { output: { type: "p2pkh", value: 1_000, height: 22, time: output().time, coinbase: false } };
  s.triggers[c.txid] = { spends: [{ ...c, spentHeight: 170, output: { ...output(), extranonce: null } }], telegram: [], lead: [] };
  s.watched[`${key(7603)}:0`] = { value: 1, firstBlock: 170, addedAt: "2026-01-01T00:00:00.000Z", origins: [{ height: 23, time: output().time }, { height: 9, time: output().time }] };
  const loaded = parseOldCoinState(JSON.stringify(s));
  expect(loaded).toEqual(s); expect(loaded.moved).toBeUndefined();
  expect(collectMovedCoins(loaded)).toBe(4);
  expect(loaded.moved).toEqual({ "20": { extranonce: 60, prev: `${key(7600)}:1` }, "21": { prev: `${key(7601)}:0` }, "9": { extranonce: null, prev: `${c.prevTxid}:0` }, "23": {} });
  expect(collectMovedCoins(loaded)).toBe(0);
  expect(parseOldCoinState(JSON.stringify(loaded))).toEqual(loaded);
  for (const moved of [[], { abc: {} }, { "9": { extranonce: -1 } }, { "9": { extranonce: "5" } }, { "9": { prev: "zz:0" } }, { "200000": {} }, { "9": null }]) {
    const read = parseOldCoinState(JSON.stringify({ ...loaded, moved }));
    expect(read.moved).toBeUndefined(); expect(read.triggers).toEqual(loaded.triggers);
  }
});

test("a moved coin is recorded once: only full early rewards, keeping the first counter and outpoint read", () => {
  const r = emptyOldCoinState("2026-01-01T00:00:00Z");
  recordMovedCoin(r, { type: "p2pkh", value: 5_000_000_000, height: 30, time: 1, coinbase: false });
  recordMovedCoin(r, { ...output(), height: 31, value: 1_000_000_000 });
  recordMovedCoin(r, { ...output(), height: BEFORE_2012_HEIGHT });
  expect(r.moved).toBeUndefined();
  recordMovedCoin(r, withoutCounter({ ...output(), height: 30 }), `${key(1)}:0`);
  expect(r.moved).toEqual({ "30": { prev: `${key(1)}:0` } });
  recordMovedCoin(r, { ...output(), height: 30, extranonce: 7 }, `${key(2)}:0`);
  recordMovedCoin(r, { ...output(), height: 30, extranonce: 8 });
  expect(r.moved).toEqual({ "30": { extranonce: 7, prev: `${key(1)}:0` } });
});

test("nearby moved coins count only unlisted ones on the block's own counter line within 150 blocks", () => {
  const at = (height: number, extranonce: number | null = 500) => ({ ...output(), height, extranonce });
  const moved = { "1000": { extranonce: 500 }, "1010": { extranonce: 510 }, "1100": { extranonce: 600 }, "1005": { extranonce: 3 }, "1020": {}, "1030": { extranonce: null },
    "1050": { extranonce: 550 }, "1151": { extranonce: 651 }, "900": { extranonce: 401 } };
  expect(oldCoinNeighbours(at(1000), moved, new Set([1000, 1050]))).toEqual({ count: 3, distance: 100 });
  expect(oldCoinNeighbours(at(1000), moved, new Set([1000]))).toEqual({ count: 4, distance: 100 });
  expect(oldCoinNeighbours(at(1000, null), moved, new Set([1000]))).toBeUndefined();
  expect(oldCoinNeighbours(withoutCounter(at(1000)), moved, new Set([1000]))).toBeUndefined();
  expect(oldCoinNeighbours(at(1000), moved, null)).toBeUndefined();
  expect(oldCoinNeighbours(at(1000), undefined, new Set([1000]))).toBeUndefined();
  expect(oldCoinNeighbours(at(1000, 900), moved, new Set([1000]))).toBeUndefined();
});

test("the nearby moved-coins count replaces the earlier-alarm pattern on the phone and the lead line", () => {
  const s = { ...candidate(), output: { ...output(), nonce: block9Nonce }, spentHeight: 170 };
  const head = "Old bitcoin moved: 50 BTC mined in January 2009 (block 9) was spent in block 170. Its block is on the published list of blocks believed mined by Satoshi (Sergio Lerner's pattern). The list is an estimate from a pattern in early blocks; no single block on it is verified as Satoshi's.";
  const tail = ` The desk is checking whose coins these are now.\nhttps://mempool.space/tx/${s.txid}`;
  const mark = { height: 5, distance: 4, date: "2 March 2026" };
  expect(oldCoinTelegram([s], { marks: [mark], neighbours: [{ count: 6, distance: 120 }], ruleLine: "Example reminder." }))
    .toBe(`${head} Chain pattern: 6 moved coins mined within 120 blocks sit on this block's own mining counter line, as when one mining program mined them all. Example reminder.${tail}`);
  expect(oldCoinTelegram([s], { neighbours: [{ count: 1, distance: 1 }] }))
    .toBe(`${head} Chain pattern: 1 moved coin mined within 1 block sits on this block's own mining counter line, as when one mining program mined both.${tail}`);
  expect(oldCoinTelegram([s], { marks: [mark], neighbours: [undefined] })).toContain("Chain pattern: this block's mining counter lines up with block 5");
  const other = { ...s, txid: key(7900), prevTxid: key(7901), output: { ...s.output, height: 12 } };
  expect(oldCoinTelegram([s, other], { marks: [mark, undefined], neighbours: [{ count: 2, distance: 9 }, { count: 3, distance: 40 }] }))
    .toContain(" Chain pattern: 3 moved coins mined within 40 blocks sit on block 12's own mining counter line, as when one mining program mined them all. The desk is checking");
  const line = oldCoinSpendLine(s, listed, mark, { neighbours: { count: 2, distance: 5 } });
  expect(line).toEndWith(" 2 moved coins mined within 5 blocks sit on this block's own mining counter line, as when one mining program mined them all.");
  expect(line).not.toContain("lines up with");
});

test("the nearby moved-coins count splits the measurement's 46 unmoved listed blocks 36 with none and 8 with 6 to 13", () => {
  // Public heights and reward counters from the 5 December measurement (blocks 30,000 to 30,300 on the list that had not
  // moved, and the unlisted moved blocks it compared them with); the split it found must come out the same.
  const quiet = [[30000,1235],[30004,1236],[30005,1240],[30010,1260],[30013,1266],[30016,1297],[30022,1321],[30029,1324],[30034,1335],[30040,1336],[30045,1364],[30052,1404],[30060,1429],[30062,1432],[30067,1441],[30070,1445],[30075,1489],[30078,1518],[30081,1570],[30087,1575],[30095,1582],[30104,1586],[30110,1635],[30117,1638],[30120,1656],[30127,1665],[30129,5],[30143,7],[30150,93],[30169,113],[30218,137],[30223,139],[30229,164],[30234,169],[30239,170],[30241,187],[30243,190],[30247,193],[30250,195],[30256,203],[30259,205],[30264,223],[30279,240],[30286,255],[30295,257],[30299,266]] as const;
  const refs = [[28704,81],[29778,70],[29817,109],[29822,114],[29829,121],[29989,44],[30051,106],[30082,25],[30083,26],[30089,31],[30090,32],[30102,44],[30107,51],[30116,4],[30123,66],[30139,27],[30151,39],[30176,121],[30179,123],[30201,146],[30255,200],[30258,202],[30265,210],[30272,161],[30346,290],[30393,282],[30414,359],[30415,360],[30418,362],[30434,379],[30458,404],[30477,367],[30515,461],[30539,60],[30582,527],[30629,519],[30636,526],[30681,626],[30685,630],[30690,580],[30692,582],[30693,638],[30747,692],[30752,698],[30758,703],[30774,665],[30783,730],[30808,754],[30827,718],[30844,791],[30879,826],[30880,826],[30944,821],[30958,888],[31075,988],[31097,1004],[31114,1020],[31143,1034],[31160,1050],[31290,1113],[31349,1163],[31367,142],[31371,146],[31391,218],[31494,250],[31505,259],[31509,263],[31522,274],[31524,276],[31553,299],[31560,306],[31596,337],[31692,417],[31704,1462],[31726,447],[31742,462],[31749,467],[31848,553],[31853,558],[31883,587],[31884,1627],[31890,593],[31933,635],[31947,644],[31955,651],[31959,1693],[31980,673],[31998,687],[32018,704],[32043,724],[32062,740],[32094,1804],[32098,1806],[32138,806],[32168,832],[32170,834],[32179,1880],[32213,866],[32220,873],[32225,878],[32230,883],[32248,898],[32251,1940],[32254,904],[32257,907],[32277,925],[32388,2057],[32392,2061],[32423,1043],[32454,1071],[32487,1101],[32512,2165],[32515,2168],[32552,1159],[32575,1177],[32616,1208],[32619,1212],[32624,1216],[32642,1232],[32673,2294],[32676,1258],[32737,1316],[32769,1340],[32771,1342],[32799,1369],[32815,1383],[32828,1396],[32880,1439],[32897,1456],[32899,1458],[32981,1519],[33007,1543],[33013,1549],[33020,1556],[33029,1565],[33034,1569],[33043,1579],[33070,1607],[33098,1635],[33174,1711],[33254,55],[33268,69],[33270,1807],[33278,79],[33312,113],[33372,1909],[33381,1918],[33387,188],[33524,5],[33548,29],[33551,32],[33572,53],[33576,57],[33579,60],[33582,63],[33592,73],[33599,80],[33621,102],[33646,127],[33666,147],[33671,152],[33672,153],[33676,157],[33721,202],[33731,212],[33736,217],[33743,224],[33759,240],[33786,267],[33787,268],[33855,336],[33861,342],[33888,369],[33901,382],[33907,388],[33929,410],[33935,416],[33937,418],[33945,426],[61175,246],[62413,55]] as const;
  expect(quiet).toHaveLength(46); expect(refs).toHaveLength(181);
  const satoshi = new Set(quiet.map(([height]) => height));
  const moved = Object.fromEntries(refs.map(([height, extranonce]) => [String(height), { extranonce }]));
  const counts = quiet.map(([height, extranonce]) => oldCoinNeighbours({ ...output(), height, extranonce }, moved, satoshi)?.count ?? 0);
  const spread = counts.reduce<Record<number, number>>((n, k) => ({ ...n, [k]: (n[k] ?? 0) + 1 }), {});
  expect(spread).toEqual({ 0: 36, 1: 1, 2: 1, 6: 1, 7: 2, 9: 2, 10: 1, 12: 1, 13: 1 });
  expect(counts.filter(n => n >= 6)).toHaveLength(8);
  // Listed moved coins in the record never count, so adding the quiet blocks themselves as moved changes nothing.
  const withListed = { ...moved, ...Object.fromEntries(quiet.map(([height, extranonce]) => [String(height), { extranonce }])) };
  expect(quiet.map(([height, extranonce]) => oldCoinNeighbours({ ...output(), height, extranonce }, withListed, satoshi)?.count ?? 0)).toEqual(counts);
});

test("a live alarm on a block off Satoshi's run whose spend has the sweep shape opens with likely not Satoshi's and keeps the verdict", async () => {
  const k = keyHash(sweepPubkey), c = candidate();
  const shape = { version: 1, locktime: 0, inputs: 2, signed: 1, revealed: [k], vsize: 200, outputs: [`0020${"22".repeat(32)}`] };
  const h = harness(); h.o.runs = new Map([[9, "movers"]]);
  h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), key: k });
  h.blockValues.set(c.txid, [4_999_999_000]); h.blockShapes.set(c.txid, shape);
  await runOldCoinWatch(h.o);
  expect(h.telegram).toHaveLength(1);
  expect(h.telegram[0]).toStartWith("Old bitcoin moved, likely not Satoshi's: 50 BTC mined in January 2009 (block 9) was spent in block 170. The block is on the published Satoshi list");
  expect(h.lead[0]!.text).toContain("so it is likely not Satoshi's."); expect(h.lead[0]!.urgent).toBe(true);
  expect(h.state().triggers[c.txid]!.spends[0]!.sweep).toBe(true);

  const plain = harness(); plain.o.runs = new Map([[9, "movers"]]);
  plain.blockCandidates.set(170, [c]); plain.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), key: k });
  await runOldCoinWatch(plain.o);
  expect(plain.telegram[0]).toContain("(Sergio Lerner's pattern). Its mining counter sits on another early miner's run, but the spend does not have that miner's usual shape.");
  expect(plain.state().triggers[c.txid]!.spends[0]!.sweep).toBe(false);

  const onRun = harness(); onRun.o.runs = null;
  onRun.blockCandidates.set(170, [c]); onRun.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), key: k });
  onRun.blockValues.set(c.txid, [4_999_999_000]); onRun.blockShapes.set(c.txid, shape);
  await runOldCoinWatch(onRun.o);
  expect(onRun.telegram[0]).toContain("(Sergio Lerner's pattern). The spend has the same shape as another early miner's earlier sweeps, but its mining counter sits on Satoshi's run.");
});

test("a live alarm counts the moved coins already recorded on its counter line and records its own", async () => {
  const c = candidate();
  const h = harness({ ...emptyOldCoinState("2026-01-01T00:00:00Z"), startHeight: 170, moved: { "105": { extranonce: 55 }, "120": { extranonce: 70 }, "130": {}, "110": { extranonce: 60 } } });
  h.o.satoshiBlocks = new Set([9, 100, 110]);
  h.blockCandidates.set(170, [c]); h.blockOutputs.set(`${c.prevTxid}:0`, { ...output(), height: 100, extranonce: 50 });
  await runOldCoinWatch(h.o);
  expect(h.telegram[0]).toContain(" Chain pattern: 2 moved coins mined within 20 blocks sit on this block's own mining counter line, as when one mining program mined them all. The desk is checking");
  expect(h.lead[0]!.text).toContain(" 2 moved coins mined within 20 blocks sit on this block's own mining counter line");
  expect(h.state().moved?.["100"]).toEqual({ extranonce: 50, prev: `${c.prevTxid}:0` });
});

function backfillState() {
  const s = emptyOldCoinState("2026-01-01T00:00:00Z");
  s.lookups[`${key(7700)}:0`] = { output: { ...output(), height: 40, extranonce: 80 } };
  s.lookups[`${key(7701)}:0`] = { output: withoutCounter({ ...output(), height: 41 }) };
  s.lookups[`${key(7702)}:1`] = { output: withoutCounter({ ...output(), height: 42 }) };
  s.watched[`${key(7703)}:0`] = { value: 1, firstBlock: 170, addedAt: "2026-01-01T00:00:00.000Z", origins: [{ height: 43, time: output().time }] };
  return s;
}
function backfillSources(calls: string[], o: { height?: number; failBlock?: boolean } = {}): OldCoinSources {
  const heights: Record<string, number> = { [key(7701)]: 41, [key(7702)]: 42 }, counters: Record<number, number> = { 41: 81, 42: 82, 43: 83 };
  return {
    tip: async () => 170, nonce: async () => 0,
    hash: async height => { calls.push(`hash ${height}`); return key(height); },
    block: async hash => {
      const height = parseInt(hash, 16) / 10; calls.push(`block ${height}`);
      if (o.failBlock) throw new Error("Block unavailable.");
      return { ...parsed(), coinbaseScript: `04ffff001d01${counters[height]!.toString(16)}` };
    },
    output: async c => { calls.push(`output ${c.prevTxid}:${c.index}`); const height = o.height ?? heights[c.prevTxid]!; return { ...output(), height, extranonce: counters[height] }; },
  };
}

test("the backfill's dry run only counts: one lookup for a coin with a known outpoint, two through its block", async () => {
  const calls: string[] = [], saves: unknown[] = [], s = backfillState(), before = structuredClone(s);
  const dry = await backfillOldCoinCounters({ state: s, sources: backfillSources(calls), signal: signal(), dryRun: true, save: f => { saves.push(f); } });
  expect(dry).toEqual({ moved: 4, read: 1, toRead: 3, viaOutput: 2, viaBlock: 1, lookups: 4, filled: 0, skipped: 0 });
  expect(calls).toEqual([]); expect(saves).toEqual([]); expect(s).toEqual(before);
});

test("the backfill fills unread counters in batches, leaves an unreadable coin for the next run, and never overwrites a counter read meanwhile", async () => {
  const calls: string[] = [], saves: Record<string, number | null>[] = [];
  let live = backfillState();
  const save = (f: Record<string, number | null>) => { saves.push(f); live = mergeMovedCounters(live, f); };
  expect(await backfillOldCoinCounters({ state: live, sources: backfillSources(calls, { failBlock: true }), signal: signal(), batch: 2, save }))
    .toMatchObject({ filled: 2, skipped: 1, reasons: { "unreadable answer": 1 } });
  expect(saves).toEqual([{ "41": 81, "42": 82 }]);
  expect(calls).toEqual([`output ${key(7701)}:0`, `output ${key(7702)}:1`, "hash 43", "block 43"]);
  expect(await backfillOldCoinCounters({ state: live, sources: backfillSources([]), signal: signal(), dryRun: true, save })).toMatchObject({ toRead: 1, viaBlock: 1, lookups: 2 });

  const resumed: string[] = [];
  expect(await backfillOldCoinCounters({ state: live, sources: backfillSources(resumed), signal: signal(), batch: 2, save })).toMatchObject({ toRead: 1, filled: 1 });
  expect(resumed).toEqual(["hash 43", "block 43"]); expect(saves[1]).toEqual({ "43": 83 });
  expect(live.moved).toEqual({ "40": { extranonce: 80, prev: `${key(7700)}:0` }, "41": { extranonce: 81, prev: `${key(7701)}:0` },
    "42": { extranonce: 82, prev: `${key(7702)}:1` }, "43": { extranonce: 83 } });
  expect(parseOldCoinState(JSON.stringify(live))).toEqual(live);

  const current = backfillState(); current.moved = { "41": { extranonce: 70, prev: `${key(7701)}:0` } };
  const merged = mergeMovedCounters(current, { "41": 81, "42": 82, "44": null });
  expect(merged.moved).toEqual({ "40": { extranonce: 80, prev: `${key(7700)}:0` }, "41": { extranonce: 70, prev: `${key(7701)}:0` },
    "42": { extranonce: 82, prev: `${key(7702)}:1` }, "43": {}, "44": { extranonce: null } });
  expect(merged.lookups).toEqual(current.lookups);
});

test("the backfill skips a coin read back from another block, carries on with the rest, and stops when aborted", async () => {
  const saves: unknown[] = [];
  expect(await backfillOldCoinCounters({ state: backfillState(), sources: backfillSources([], { height: 99 }), signal: signal(), save: f => { saves.push(f); } }))
    .toMatchObject({ filled: 1, skipped: 2, reasons: { "read back from another block": 2 } });
  expect(saves).toEqual([{ "43": 83 }]);
  const stop = new AbortController(); stop.abort();
  await expect(backfillOldCoinCounters({ state: backfillState(), sources: backfillSources([]), signal: stop.signal, save: f => { saves.push(f); } })).rejects.toThrow();
  expect(saves).toHaveLength(1);
});

test("the backfill counts coins both sources failed on, and stops after five failures in a row", async () => {
  const s = emptyOldCoinState("2026-01-01T00:00:00Z"), calls: string[] = [];
  for (let h = 50; h < 58; h++) s.lookups[`${key(h)}:0`] = { output: withoutCounter({ ...output(), height: h }) };
  const failing = (fail: (height: number) => boolean): OldCoinSources => ({ ...backfillSources([]), output: async c => {
    const height = parseInt(c.prevTxid, 16) / 10; calls.push(`output ${height}`);
    if (fail(height)) throw new Error("Both bitcoin block sources failed for a spent output.");
    return { ...output(), height, extranonce: height };
  } });
  const saves: Record<string, number | null>[] = [];
  expect(await backfillOldCoinCounters({ state: s, sources: failing(h => h === 51), signal: signal(), save: f => { saves.push(f); } }))
    .toMatchObject({ toRead: 8, filled: 7, skipped: 1, reasons: { "both sources failed": 1 } });
  expect(saves).toEqual([{ "50": 50, "52": 52, "53": 53, "54": 54, "55": 55, "56": 56, "57": 57 }]);

  calls.length = 0;
  const down = await backfillOldCoinCounters({ state: s, sources: failing(() => true), signal: signal(), save: () => { throw new Error("Nothing to save."); } });
  expect(down).toMatchObject({ filled: 0, skipped: 5, reasons: { "both sources failed": 5 } });
  expect(down.stopped).toContain("5 reads in a row failed"); expect(calls).toHaveLength(5);
});

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, deskTimeZone, deskZoneName } from "./config";
import { outboundIdentity } from "./data/outbound-identity";
import { DESK_USER_AGENT, politeFetch } from "./data/polite-http";
import { levelProcess, notifyOldCoinLead, oldCoinHeader } from "./level-notify";
import { queueStressWake, takeStressWake, validStressWake, type StressWakeState } from "./stress-wake";
import { applyHolderBlock, holderCoverage, holderStateSchema, readHolderBook, rewindHolders, type BigHolderBook, type HolderBlock, type HolderState, type HolderTransaction, type HolderUtxo } from "./big-holders";
import { readHolderFilings } from "./data/big-holder-filings";
import { logQuietWatch } from "./watch-quiet-log";

const SOURCES = ["https://mempool.space/api", "https://blockstream.info/api"];
// The lookup cache only spares repeat lookups when a reorg rescans the last 6 blocks, and the whole state file is
// rewritten after each lookup, so it stays small.
const FILE = "old-coin-watch.json", SUBJECT = "old coins", MAX_LOOKUPS = 50, CACHE_LIMIT = 5_000;
// Separate ordinary queue: an urgent listed reward must not pull a moved-on line into its urgent lead copy.
const MOVED_SUBJECT = "old coins moved on";
const HOLDER_SUBJECT = "big holders";
export const OLD_COIN_WATCH_LIMIT = 2_000, OLD_COIN_WATCH_AGE = 90 * 86_400_000;
// Block 160037 (Jan 1 2012 00:00:01 UTC) is the first block dated 2012; block timestamps are not strictly ordered,
// so a height is the plain cut. https://www.blockchain.com/explorer/blocks/btc/160037
export const BEFORE_2012_HEIGHT = 160037;
const HASH = /^[a-f0-9]{64}$/;
const integer = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const timestamp = (s: unknown): s is string => typeof s === "string" && Number.isFinite(Date.parse(s));
const doubleHash = (bytes: Uint8Array) => createHash("sha256").update(createHash("sha256").update(bytes).digest()).digest();
const displayHash = (bytes: Uint8Array) => Buffer.from(bytes).reverse().toString("hex");

class Reader {
  offset = 0;
  constructor(readonly bytes: Buffer) {}
  take(n: number) {
    if (!integer(n) || this.offset + n > this.bytes.length) throw new Error("Truncated bitcoin block.");
    const b = this.bytes.subarray(this.offset, this.offset + n); this.offset += n; return b;
  }
  u32() { return this.take(4).readUInt32LE(); }
  varint() {
    const first = this.take(1)[0]!;
    if (first < 253) return first;
    const n = first === 253 ? this.take(2).readUInt16LE() : first === 254 ? this.u32() : Number(this.take(8).readBigUInt64LE());
    if (!integer(n) || n < (first === 253 ? 253 : first === 254 ? 65536 : 4294967296)) throw new Error("Invalid bitcoin length.");
    return n;
  }
  vector() { return this.take(this.varint()); }
}

export type CoinCandidate = { txid: string; prevTxid: string; index: number };
export type ParsedBlock = {
  hash: string; previousHash: string; time: number; candidates: CoinCandidate[]; inputs: CoinCandidate[];
  outputs: Record<string, number[]>; transactions: number; holderBlock?: HolderBlock;
  shapes?: Record<string, TxShape>;
  /** The block's own reward input script, for the counter it carries. */
  coinbaseScript?: string;
};
/** A transaction that spends a signature-only input. `signed` counts those inputs; `revealed` lists, for every other input,
 * the key hash of the public key it reveals, or null. `vsize` and `outputs` (scripts) are absent on shapes parsed before them. */
export type TxShape = { version: number; locktime: number; inputs: number; signed?: number; revealed?: (string | null)[]; vsize?: number; outputs?: string[] };
export const keyHash = (key: Uint8Array) => createHash("ripemd160").update(createHash("sha256").update(key).digest()).digest("hex");

/** P2PK leaves a signature as the last pushed item; P2PKH leaves a public key.
 * Parse the entire script so bytes inside a push cannot masquerade as an opcode.
 * Historical scripts need not be push-only; track their last push literally. */
function lastPush(script: Buffer) {
  const r = new Reader(script); let last: Buffer | undefined;
  while (r.offset < script.length) {
    const op = r.take(1)[0]!;
    const n = op <= 75 ? op : op === 76 ? r.take(1)[0]! : op === 77 ? r.take(2).readUInt16LE() : op === 78 ? r.u32() : undefined;
    if (n === undefined) {
      if (op === 0x4f || op >= 0x51 && op <= 0x60) last = Buffer.from([op === 0x4f ? 0x81 : op - 0x50]);
      continue;
    }
    last = r.take(n);
  }
  return last;
}
const isSignature = (last: Buffer | undefined) => !!last && last.length >= 9 && last.length <= 73 && last[0] === 0x30;
const isPublicKey = (last: Buffer | undefined) => !!last && (last.length === 33 && (last[0] === 2 || last[0] === 3) || last.length === 65 && last[0] === 4);

export function parseOldCoinBlock(raw: Uint8Array, expectedHash?: string): ParsedBlock {
  if (raw.length < 81 || raw.length > 4_000_000) throw new Error("Invalid bitcoin block size.");
  const r = new Reader(Buffer.from(raw)), header = r.take(80), hash = displayHash(doubleHash(header));
  if (expectedHash !== undefined && hash !== expectedHash) throw new Error("Bitcoin block header hash mismatch.");
  const transactions = r.varint(), candidates: CoinCandidate[] = [], spentInputs: CoinCandidate[] = [], txOutputs: Record<string, number[]> = {}, txs: HolderTransaction[] = [];
  const shapes: NonNullable<ParsedBlock["shapes"]> = {};
  let coinbaseScript: string | undefined;
  if (!transactions || transactions > raw.length / 10) throw new Error("Invalid bitcoin transaction count.");
  for (let t = 0; t < transactions; t++) {
    const start = r.offset, version = r.take(4);
    const segwit = r.bytes[r.offset] === 0 && r.bytes[r.offset + 1] !== 0;
    if (segwit) { const flag = r.take(2)[1]; if (flag !== 1) throw new Error("Unsupported bitcoin witness flag."); }
    const bodyStart = r.offset, count = r.varint();
    if (!count || count > raw.length / 41) throw new Error("Invalid bitcoin input count.");
    const inputs: { prevTxid: string; index: number; script: Buffer; coinbase: boolean; witness: number }[] = [];
    for (let i = 0; i < count; i++) {
      const prev = r.take(32), index = r.u32(), script = r.vector(); r.take(4);
      inputs.push({ prevTxid: displayHash(prev), index, script, coinbase: prev.every(b => b === 0) && index === 0xffffffff, witness: 0 });
    }
    const outputs = r.varint();
    if (!outputs || outputs > raw.length / 9) throw new Error("Invalid bitcoin output count.");
    const values: number[] = [], holderOutputs: HolderTransaction["outputs"] = [];
    for (let i = 0; i < outputs; i++) {
      const value = Number(r.take(8).readBigUInt64LE());
      if (!integer(value) || value > 2_100_000_000_000_000) throw new Error("Invalid bitcoin output value.");
      values.push(value); holderOutputs.push({ value, script: r.vector().toString("hex") });
    }
    const bodyEnd = r.offset;
    if (segwit) for (const input of inputs) {
      input.witness = r.varint();
      if (input.witness > raw.length) throw new Error("Invalid bitcoin witness count.");
      for (let w = 0; w < input.witness; w++) r.vector();
    }
    const locktime = r.take(4);
    const serialized = segwit ? Buffer.concat([version, r.bytes.subarray(bodyStart, bodyEnd), locktime]) : r.bytes.subarray(start, r.offset);
    const txid = displayHash(doubleHash(serialized));
    txOutputs[txid] = values;
    if (t === 0 && inputs[0]?.coinbase) coinbaseScript = inputs[0].script.toString("hex");
    txs.push({ txid, inputs: inputs.filter(i => !i.coinbase).map(({ prevTxid, index }) => ({ prevTxid, index })), outputs: holderOutputs });
    const pushes = inputs.map(input => input.coinbase || input.witness !== 0 ? undefined : lastPush(input.script));
    if (pushes.some(isSignature)) {
      // Virtual size: the witness part weighs a quarter of the rest.
      const vsize = Math.ceil((serialized.length * 3 + (r.offset - start)) / 4);
      shapes[txid] = { version: version.readInt32LE(), locktime: locktime.readUInt32LE(), inputs: count, signed: pushes.filter(isSignature).length,
        revealed: pushes.filter(p => !isSignature(p)).map(p => isPublicKey(p) ? keyHash(p!) : null), vsize, outputs: holderOutputs.map(x => x.script) };
    }
    for (const [i, input] of inputs.entries()) if (!input.coinbase) {
      const outpoint = { txid, prevTxid: input.prevTxid, index: input.index };
      spentInputs.push(outpoint);
      if (isSignature(pushes[i])) candidates.push(outpoint);
    }
  }
  if (r.offset !== raw.length) throw new Error("Trailing bitcoin block bytes.");
  const previousHash = displayHash(header.subarray(4, 36)), time = header.readUInt32LE(68);
  return { hash, previousHash, time, candidates, inputs: spentInputs, outputs: txOutputs, transactions, shapes, coinbaseScript, holderBlock: { hash, previousHash, time, txs } };
}

/** extranonce: the reward's counter; null when its input script has another form; absent when never read.
 * key: the key hash of a mined coin's public key, so a spend can tell which other inputs reveal the same key. */
export type SpentOutput = { type: string; value: number; height: number; time: number; coinbase: boolean; nonce?: number; extranonce?: number | null; key?: string };
export type CoinTier = "TRIGGER" | "LEAD ONLY" | "nothing";
const earlyReward = (o: SpentOutput) => o.type === "p2pk" && o.coinbase && o.height <= 54316 && o.value >= 5_000_000_000;
const minedCoin = (o: SpentOutput) => o.type === "p2pk" && o.coinbase && o.height < BEFORE_2012_HEIGHT && o.value >= 5_000_000_000;

/** Blocks believed mined by Satoshi: Sergio Lerner's ExtraNonce pattern, curated by Jameson Lopp (21,953 blocks, 3 to 49,973).
 * The nonce low byte alone passes 1 block in 5 by chance, which would ring for unrelated holders,
 * so only this list may ring it. The source carries no licence, so `scripts/satoshi-blocks.ts` fetches it into the
 * private data folder instead of this repository; the hash pins the exact reviewed list. */
export const SATOSHI_BLOCKS_FILE = "satoshi-blocks.json", SATOSHI_BLOCKS_COUNT = 21_953;
export const SATOSHI_BLOCKS_LAST = 49_973;
export const SATOSHI_BLOCKS_SHA256 = "feab4c15c3b58161e6ad4883bff5e6ed4f54d79d2a9123b6156bc610359fbfb8";
export const satoshiBlocksDigest = (heights: readonly number[]) => createHash("sha256").update(heights.join(",")).digest("hex");
export function parseSatoshiBlocks(text: string): ReadonlySet<number> {
  const heights = JSON.parse(text)?.heights;
  if (!Array.isArray(heights) || heights.length !== SATOSHI_BLOCKS_COUNT || !heights.every((h, i) => integer(h) && h <= 54316 && (i === 0 || h > heights[i - 1]))
    || satoshiBlocksDigest(heights) !== SATOSHI_BLOCKS_SHA256) throw new Error("Satoshi block list is invalid.");
  return new Set(heights);
}
export function readSatoshiBlocks(root: string): ReadonlySet<number> | null {
  try { return parseSatoshiBlocks(readFileSync(join(root, SATOSHI_BLOCKS_FILE), "utf8")); } catch { return null; }
}
/** null means the list is missing or invalid: early rewards then reach the lead only, never the phone. */
export function oldCoinTier(output: SpentOutput, satoshi: ReadonlySet<number> | null): CoinTier {
  if (output.type !== "p2pk") return "nothing";
  if (earlyReward(output) && satoshi?.has(output.height)) return "TRIGGER";
  return output.height < BEFORE_2012_HEIGHT ? "LEAD ONLY" : "nothing";
}

export function oldCoinNonce(hex: string, hash: string): number {
  const text = hex.trim();
  if (!/^[a-f0-9]{160}$/i.test(text)) throw new Error("Invalid bitcoin block header.");
  const bytes = Buffer.from(text, "hex");
  if (displayHash(doubleHash(bytes)) !== hash) throw new Error("Bitcoin block header hash mismatch.");
  return bytes.readUInt32LE(76);
}

/** A reward input script of one four-byte push, then one push of one to four bytes holding the counter, least significant byte first. */
export function rewardExtranonce(scriptHex: string): number | null {
  if (!/^(?:[a-f0-9]{2})+$/i.test(scriptHex)) return null;
  const b = Buffer.from(scriptHex, "hex"), n = b[5];
  return b[0] === 4 && n !== undefined && n >= 1 && n <= 4 && b.length === 6 + n ? b.readUIntLE(6, n) : null;
}

// Early mining software raised a counter in each reward's input script about once per network block while it ran and
// restarted it at zero, so along one run height minus counter stays nearly constant. Two blocks share a run when they
// are at most this far apart and the counter gained their distance, give or take the larger of one step and this share.
const COUNTER_LINE_SPAN = 150, COUNTER_LINE_SLACK = 1, COUNTER_LINE_PERCENT = 5;
export function onCounterLine(a: { height: number; extranonce?: number | null }, b: { height: number; extranonce?: number | null }): boolean {
  const [low, high] = a.height <= b.height ? [a, b] : [b, a], d = high.height - low.height;
  if (typeof low.extranonce !== "number" || typeof high.extranonce !== "number") return false;
  return d >= 1 && d <= COUNTER_LINE_SPAN
    && Math.abs(high.extranonce - low.extranonce - d) <= Math.max(COUNTER_LINE_SLACK, d * COUNTER_LINE_PERCENT / 100);
}

export function spentOutput(payload: any, candidate: CoinCandidate): SpentOutput {
  const vout = payload?.vout?.[candidate.index], status = payload?.status;
  if (payload?.txid !== candidate.prevTxid || typeof vout?.scriptpubkey_type !== "string" || !integer(vout.value)
    || !integer(status?.block_height) || !integer(status?.block_time) || typeof payload?.vin?.[0]?.is_coinbase !== "boolean")
    throw new Error("Spent bitcoin output response is invalid.");
  const input = payload.vin[0];
  const pubkey = vout.scriptpubkey_type === "p2pk" && input.is_coinbase && typeof vout.scriptpubkey === "string"
    ? /^(?:21(0[23][a-f0-9]{64})|41(04[a-f0-9]{128}))ac$/i.exec(vout.scriptpubkey) : null;
  return { type: vout.scriptpubkey_type, value: vout.value, height: status.block_height, time: status.block_time, coinbase: input.is_coinbase,
    ...(input.is_coinbase ? { extranonce: typeof input.scriptsig === "string" ? rewardExtranonce(input.scriptsig) : null } : {}),
    ...(pubkey ? { key: keyHash(Buffer.from(pubkey[1] ?? pubkey[2]!, "hex")) } : {}) };
}

/** Where a listed block's mining counter sits: on Satoshi's run, on another early miner's run, or where the two cross. */
export type OldCoinRun = "satoshi" | "off" | "crossing";
export type OldCoinRunKind = "movers" | "crossing" | "other";
export type OldCoinRuns = ReadonlyMap<number, OldCoinRunKind>;
export const OLD_COIN_RUNS_FILE = "config/old-coin-runs.json";
export function parseOldCoinRuns(text: string): OldCoinRuns {
  const blocks = JSON.parse(text)?.blocks;
  if (!Array.isArray(blocks) || !blocks.length || !blocks.every(b => integer(b?.height) && b.height <= SATOSHI_BLOCKS_LAST && typeof b.run === "string" && ["movers", "crossing", "other"].includes(b.kind))
    || new Set(blocks.map(b => b.height)).size !== blocks.length) throw new Error("Old-coin run file is invalid.");
  return new Map(blocks.map(b => [b.height, b.kind]));
}
/** null when the file is missing or invalid: every listed block then keeps today's wording, apart from the nonce rule. */
export function readOldCoinRuns(): OldCoinRuns | null {
  try { return parseOldCoinRuns(readFileSync(join(ROOT, OLD_COIN_RUNS_FILE), "utf8")); } catch { return null; }
}
// Above block 26,000 every block on Satoshi's runs has a nonce low byte of 0 to 9 or 19 to 29 (none of 3,376 differ), so a
// listed block there with 30 or more sits on another miner's run. Below 26,000 the rule was not measured.
const NONCE_RULE_FROM = 26_000, NONCE_LOW_BYTE_LIMIT = 30;
export function oldCoinRun(output: SpentOutput, runs: OldCoinRuns | null): OldCoinRun {
  const kind = runs?.get(output.height);
  if (kind) return kind === "crossing" ? "crossing" : "off";
  return output.height > NONCE_RULE_FROM && output.nonce !== undefined && (output.nonce & 0xff) >= NONCE_LOW_BYTE_LIMIT ? "off" : "satoshi";
}

// The main mover's sweeps: version 1, locktime 0, the reward plus small inputs revealing the same key (its plain address),
// into one new segwit script address, at 0.75 to 3.27 sats a virtual byte. The dust values are not in the block, so the fee
// is bounded from the reward alone: at most 10 sats a virtual byte paid, and no more than 0.001 BTC of dust per input.
const SWEEP_FEE_RATE = 10, SWEEP_DUST_LIMIT = 100_000;
export function oldCoinSweep(shape: TxShape | undefined, values: readonly number[] | undefined, coin: SpentOutput): boolean {
  if (!shape || !values || shape.revealed === undefined || shape.vsize === undefined || shape.outputs === undefined || coin.key === undefined) return false;
  const paid = coin.value - (values[0] ?? 0);
  return shape.version === 1 && shape.locktime === 0 && shape.signed === 1 && coin.coinbase && coin.type === "p2pk" && coin.value >= 5_000_000_000
    && shape.revealed.length >= 1 && shape.revealed.every(k => k === coin.key)
    && values.length === 1 && shape.outputs.length === 1 && /^0020[a-f0-9]{64}$/i.test(shape.outputs[0]!)
    && paid <= SWEEP_FEE_RATE * shape.vsize && -paid <= SWEEP_DUST_LIMIT * shape.revealed.length;
}

export type OldCoinSources = {
  tip(signal: AbortSignal): Promise<number>;
  hash(height: number, signal: AbortSignal): Promise<string>;
  block(hash: string, signal: AbortSignal): Promise<ParsedBlock>;
  output(candidate: CoinCandidate, signal: AbortSignal): Promise<SpentOutput>;
  nonce(height: number, signal: AbortSignal): Promise<number>;
  /** Used only by the separate holder refresh worker, never inside the alarm scan. */
  unspent?(address: string, signal: AbortSignal): Promise<HolderUtxo[]>;
};

/** The paced fetch; its optional third argument runs `beforeRequest` once the host's turn has come, just before dispatch. */
export type OldCoinFetch = (url: string, init: RequestInit, policy?: { beforeRequest?: () => void }) => Promise<Response>;
/** attemptMs bounds one attempt including its wait for the host's turn; responseMs (historical reads only) bounds the
 * answer once sent. Tests shorten them. */
export type OldCoinSourceLimits = { attemptMs?: number; responseMs?: number };
/** Validation belongs inside each attempt, so corrupt bytes/JSON also use source two. */
export function oldCoinSources(request: OldCoinFetch = politeFetch, seed = false, limits: OldCoinSourceLimits = {}): OldCoinSources {
  const attemptMs = limits.attemptMs ?? 60_000, responseMs = limits.responseMs ?? 15_000;
  // A source whose attempt ran out of time is tried second for the rest of this run (one sources object per run).
  // A source that hangs on every request would otherwise cost the live run, whose whole budget is 240 seconds,
  // 60 seconds before each read, so a block with an old-coin spend could not finish. A fast failure (bad data,
  // a refusal) costs nothing and keeps the reviewed order.
  const slow = new Set<string>();
  const get = async <T>(path: string, signal: AbortSignal, read: (r: Response) => Promise<T>): Promise<T> => {
    // Historical reads must not spend a minute on an unavailable primary for every hash and raw block.
    // Live scanning retains its reviewed source order and timeout.
    const order = seed ? [...SOURCES].reverse() : SOURCES;
    for (const base of [...order.filter(b => !slow.has(b)), ...order.filter(b => slow.has(b))]) {
      signal.throwIfAborted();
      const limit = AbortSignal.timeout(attemptMs), answer = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const bounded = AbortSignal.any([signal, limit, answer.signal]);
        // Historical reads share the host's 10-second pacing with the live watch, so a 15-second clock started before
        // the wait expired in the queue during a counter backfill. Their 15 seconds start at dispatch; the
        // minute still bounds the whole attempt.
        const r = await request(base + path, { signal: bounded, headers: { "User-Agent": outboundIdentity(DESK_USER_AGENT, "Old-coin block source User-Agent") }, redirect: "error" },
          seed ? { beforeRequest: () => { timer = setTimeout(() => answer.abort(), responseMs); } } : undefined);
        if (!r.ok) { void r.body?.cancel().catch(() => {}); throw new Error(); }
        const value = await read(r); bounded.throwIfAborted(); slow.delete(base); return value;
      } catch {
        // A failed request never advances the block cursor.
        if (!signal.aborted && (limit.aborted || answer.signal.aborted)) slow.add(base);
      } finally { clearTimeout(timer); }
    }
    throw new Error(`Both bitcoin block sources failed for ${path.startsWith("/tx/") ? "a spent output" : path}.`);
  };
  const hashAt = (height: number, signal: AbortSignal) => get(`/block-height/${height}`, signal, async r => { const s = (await r.text()).trim(); if (!HASH.test(s)) throw new Error(); return s; });
  return {
    tip: signal => get("/blocks/tip/height", signal, async r => { const s = (await r.text()).trim(); if (!/^\d+$/.test(s) || !integer(Number(s))) throw new Error(); return Number(s); }),
    hash: hashAt,
    block: (hash, signal) => get(`/block/${hash}/raw`, signal, async r => parseOldCoinBlock(new Uint8Array(await r.arrayBuffer()), hash)),
    output: (candidate, signal) => get(`/tx/${candidate.prevTxid}`, signal, async r => spentOutput(await r.json(), candidate)),
    nonce: async (height, signal) => {
      const hash = await hashAt(height, signal);
      return get(`/block/${hash}/header`, signal, async r => oldCoinNonce(await r.text(), hash));
    },
    unspent: (address, signal) => get(`/address/${encodeURIComponent(address)}/utxo`, signal, async r => {
      const rows = await r.json() as any;
      if (!Array.isArray(rows) || rows.length > 20_000 || rows.some(u => !HASH.test(u?.txid) || !integer(u?.vout) || !integer(u?.value)
        || typeof u?.status?.confirmed !== "boolean" || u.status.confirmed && !integer(u.status.block_height))) throw new Error("Invalid watched unspent outputs");
      return rows.filter(u => u.status.confirmed).map(u => ({ txid: u.txid, vout: u.vout, value: u.value, height: u.status.block_height }));
    }),
  };
}

type Delivery = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
type Attempt = { at: string; outcome: Delivery };
/** sweep: whether the spending transaction had the main mover's sweep shape, read while its block was at hand. */
export type CoinSpend = CoinCandidate & { spentHeight: number; output: SpentOutput; sweep?: boolean };
type Trigger = { spends: CoinSpend[]; telegram: Attempt[]; lead: Attempt[]; telegramText?: string };
export type WatchedOutput = {
  value: number; origins: { height: number; time: number }[]; firstBlock: number; addedAt: string;
  // Retain a small spent marker until expiry/cap eviction, so a rescan or seed cannot repeat a lead notice.
  spent?: { txid: string; height: number };
};
type OutputScriptType = "p2pk" | "p2pkh" | "p2sh" | "p2wpkh" | "p2wsh" | "p2tr" | "other";
type DigestPattern = { count: number; mined: number[]; fee: number | null } | { count: number };
type EarlyDigestPending = {
  count: number; sats: number; since: number | null; txs: number; lastTxid: string | null; blocks: number[];
  minedFrom: number | null; minedTo: number | null; whole: number;
  types: Partial<Record<OutputScriptType | "unknown", number>>;
  split: number; splitTxs: number; splitTxids: string[]; newestTxid: string | null;
  afterList: number; patterns: Record<string, DigestPattern>;
};
export type OldCoinDigest = {
  sentAt: number | null; day: string; dayCount: number; daySats: number; dayFull: boolean; dayFrom: number;
  pending: EarlyDigestPending;
};
export type OldCoinState = {
  version: 1; startedAt: string; startHeight: number | null; lastHeight: number | null; recentHashes: { height: number; hash: string }[];
  catchUpTip?: number | null;
  pendingBlock?: { height: number; hash: string; nextCandidate: number; early: CoinSpend[] };
  lastSuccessAt: string | null; blindQueued: boolean; triggers: Record<string, Trigger>;
  lookups: Record<string, { output: SpentOutput; leadQueued?: boolean }>; limiter: StressWakeState; limitedBlocks: number[];
  watched: Record<string, WatchedOutput>;
  earlyDigest?: OldCoinDigest;
  // Spending patterns already seen on off-list coins, newest last; a new one is sent once a day has passed since `since`.
  digestPatterns?: { since: number; seen: string[] };
  bigHolders?: HolderState; holderError?: string; holderFilingsSeen?: string[];
  // Every mined coin seen moving, listed or not, by the height it was mined at: its reward counter (null in another form,
  // absent until read) and the coin's outpoint, so the backfill can read the counter with one lookup. Added after
  // version 1 shipped; a file without it loads as before and fills from the lookups, alarms and watched coins it holds.
  moved?: Record<string, MovedCoin>;
};
export type MovedCoin = { extranonce?: number | null; prev?: string };
const MOVED_LIMIT = 10_000;
export function emptyOldCoinState(now: string): OldCoinState {
  return { version: 1, startedAt: now, startHeight: null, catchUpTip: null, lastHeight: null, recentHashes: [], lastSuccessAt: null, blindQueued: false, triggers: {}, lookups: {}, watched: {}, limiter: {}, limitedBlocks: [] };
}
const validOutput = (o: any): o is SpentOutput => o && typeof o.type === "string" && integer(o.value) && integer(o.height) && integer(o.time) && typeof o.coinbase === "boolean"
  && (o.nonce === undefined || integer(o.nonce) && o.nonce <= 0xffffffff)
  && (o.extranonce === undefined || o.extranonce === null || integer(o.extranonce) && o.extranonce <= 0xffffffff)
  && (o.key === undefined || typeof o.key === "string" && /^[a-f0-9]{40}$/.test(o.key));
const validMoved = (m: any) => record(m) && Object.keys(m).length <= MOVED_LIMIT && Object.entries(m).every(([height, c]: [string, any]) => /^\d+$/.test(height)
  && Number(height) < BEFORE_2012_HEIGHT && record(c) && (c.extranonce === undefined || c.extranonce === null || integer(c.extranonce) && c.extranonce <= 0xffffffff)
  && (c.prev === undefined || typeof c.prev === "string" && /^[a-f0-9]{64}:\d+$/.test(c.prev)));
const validAttempts = (a: any): a is Attempt[] => Array.isArray(a) && a.every(x => timestamp(x?.at) && ["accepted", "accepted_without_reply_link", "failed", "uncertain"].includes(x.outcome));
const validSpend = (s: any): s is CoinSpend => s && HASH.test(s.txid) && HASH.test(s.prevTxid) && integer(s.index) && integer(s.spentHeight) && validOutput(s.output)
  && (s.sweep === undefined || typeof s.sweep === "boolean");
const record = (v: any) => v && typeof v === "object" && !Array.isArray(v);
const digestTypes: Record<OutputScriptType | "unknown", string> = {
  p2pk: "a bare public key again (key exposed)", p2pkh: "a legacy address (key behind a hash)",
  p2sh: "a script address", p2wpkh: "a segwit address (key behind a hash)", p2wsh: "a segwit script address",
  p2tr: "a taproot address (key exposed)", other: "another script type", unknown: "an output whose type was not read",
};
const emptyDigestPending = (): EarlyDigestPending => ({
  count: 0, sats: 0, since: null, txs: 0, lastTxid: null, blocks: [], minedFrom: null, minedTo: null,
  whole: 0, types: {}, split: 0, splitTxs: 0, splitTxids: [], newestTxid: null, afterList: 0, patterns: {},
});
const validDigest = (d: any): d is OldCoinDigest => {
  const p = d?.pending;
  if (!record(d) || !(d.sentAt === null || integer(d.sentAt)) || typeof d.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.day)
    || !timestamp(`${d.day}T00:00:00Z`) || new Date(`${d.day}T00:00:00Z`).toISOString().slice(0, 10) !== d.day
    || !integer(d.dayCount) || !integer(d.daySats) || typeof d.dayFull !== "boolean" || !integer(d.dayFrom)
    || !record(p) || ![p.count, p.sats, p.txs, p.whole, p.split, p.splitTxs, p.afterList].every(integer) || p.afterList > p.count
    || !record(p.patterns) || Object.keys(p.patterns).filter(key => key !== "other patterns").length > 8
    || !Object.entries(p.patterns).every(([key, pattern]: [string, any]) => key.length > 0 && key.length <= 200 && record(pattern) && integer(pattern.count) && pattern.count > 0
      && (key === "other patterns" ? pattern.mined === undefined && pattern.fee === undefined
        : Array.isArray(pattern.mined) && pattern.mined.length === Math.min(5, pattern.count)
          && pattern.mined.every((height: unknown) => integer(height) && height < BEFORE_2012_HEIGHT) && (pattern.fee === null || integer(pattern.fee))))
    || Object.values(p.patterns).reduce<number>((sum, pattern: any) => sum + pattern.count, 0) !== p.count
    || !Array.isArray(p.blocks) || p.blocks.length > 300 || !p.blocks.every(integer) || new Set(p.blocks).size !== p.blocks.length
    || !Array.isArray(p.splitTxids) || p.splitTxids.length !== Math.min(5, p.splitTxs)
    || !p.splitTxids.every((id: unknown) => typeof id === "string" && HASH.test(id)) || new Set(p.splitTxids).size !== p.splitTxids.length
    || !record(p.types) || !Object.entries(p.types).every(([type, count]) => Object.hasOwn(digestTypes, type) && integer(count) && count > 0)
    || Object.values(p.types).reduce<number>((sum, count) => sum + (count as number), 0) !== p.whole
    || p.whole + p.split !== p.count || p.txs > p.count || p.splitTxs > p.txs || p.splitTxs > p.split || (p.split > 0 && !p.splitTxs)) return false;
  return p.count === 0
    ? p.sats === 0 && p.txs === 0 && p.blocks.length === 0 && p.since === null && p.minedFrom === null && p.minedTo === null && p.lastTxid === null && p.newestTxid === null
    : p.txs > 0 && p.blocks.length > 0 && p.blocks.length <= p.txs && integer(p.since) && integer(p.minedFrom) && integer(p.minedTo) && p.minedFrom <= p.minedTo
      && typeof p.lastTxid === "string" && HASH.test(p.lastTxid) && p.newestTxid === p.lastTxid;
};
const validWatch = (w: any): w is WatchedOutput => w && integer(w.value) && integer(w.firstBlock) && timestamp(w.addedAt)
  && Array.isArray(w.origins) && w.origins.length > 0 && w.origins.length <= 10_000
  && w.origins.every((p: any) => integer(p?.height) && p.height < BEFORE_2012_HEIGHT && integer(p.time))
  && (w.spent === undefined || w.spent && HASH.test(w.spent.txid) && integer(w.spent.height) && w.spent.height >= w.firstBlock);
export function parseOldCoinState(text: string): OldCoinState {
  const s = JSON.parse(text);
  if (s && typeof s === "object" && s.watched === undefined) s.watched = {};
  // The moved-coin record only words a sentence and is rebuilt from the rest of the state, so a damaged one is dropped
  // rather than stopping the alarm.
  if (s && typeof s === "object" && s.moved !== undefined && !validMoved(s.moved)) delete s.moved;
  if (s?.version !== 1 || !timestamp(s.startedAt) || !(s.startHeight === null || integer(s.startHeight)) || !(s.lastHeight === null || integer(s.lastHeight))
    || !(s.catchUpTip === undefined || s.catchUpTip === null || integer(s.catchUpTip))
    || (s.pendingBlock !== undefined && !(integer(s.pendingBlock?.height) && HASH.test(s.pendingBlock.hash)
      && integer(s.pendingBlock.nextCandidate) && Array.isArray(s.pendingBlock.early)
      && s.pendingBlock.early.every((spend: unknown) => validSpend(spend) && (spend as CoinSpend).spentHeight === s.pendingBlock.height)))
    || !(s.lastSuccessAt === null || timestamp(s.lastSuccessAt)) || typeof s.blindQueued !== "boolean"
    || !Array.isArray(s.recentHashes) || s.recentHashes.length > 6 || !s.recentHashes.every((h: any) => integer(h?.height) && HASH.test(h.hash))
    || (s.lastHeight !== null && !s.recentHashes.some((h: any) => h.height === s.lastHeight))
    || !record(s.triggers) || !Object.entries(s.triggers).every(([txid, t]: [string, any]) => HASH.test(txid)
      && Array.isArray(t?.spends) && t.spends.length > 0 && t.spends.every((p: any) => validSpend(p) && p.txid === txid)
      && validAttempts(t.telegram) && t.telegram.length <= 3 && validAttempts(t.lead) && (t.telegramText === undefined || typeof t.telegramText === "string" && t.telegramText.length > 0))
    || !record(s.lookups) || Object.keys(s.lookups).length > CACHE_LIMIT || !Object.entries(s.lookups).every(([key, l]: [string, any]) => /^[a-f0-9]{64}:\d+$/.test(key) && validOutput(l?.output) && (l.leadQueued === undefined || typeof l.leadQueued === "boolean"))
    || !record(s.watched) || Object.keys(s.watched).length > OLD_COIN_WATCH_LIMIT || !Object.entries(s.watched).every(([key, w]) => /^[a-f0-9]{64}:\d+$/.test(key) && validWatch(w))
    || (s.earlyDigest !== undefined && !validDigest(s.earlyDigest))
    || (s.digestPatterns !== undefined && !(record(s.digestPatterns) && integer(s.digestPatterns.since) && Array.isArray(s.digestPatterns.seen)
      && s.digestPatterns.seen.length <= 100 && new Set(s.digestPatterns.seen).size === s.digestPatterns.seen.length
      && s.digestPatterns.seen.every((d: unknown) => typeof d === "string" && d.length > 0 && d.length <= 200 && d !== "not read")))
    || !validStressWake(s.limiter) || !Array.isArray(s.limitedBlocks) || !s.limitedBlocks.every(integer)) throw new Error("Old-coin watch state is corrupt; retained without resetting.");
  // An optional projection must never make the alarm cursor unreadable. Keep its
  // original bytes in the file; the holder path validates it independently below.
  return s;
}
export function readOldCoinState(root: string, now: string): OldCoinState {
  const path = join(root, FILE);
  return existsSync(path) ? parseOldCoinState(readFileSync(path, "utf8")) : emptyOldCoinState(now);
}
export function saveOldCoinState(root: string, state: OldCoinState) {
  const path = join(root, FILE), temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, path);
}

/** Caller holds the watcher lock. Reload so a seed cannot overwrite cursor/delivery changes made during fetching. */
export function mergeOldCoinWatched(current: OldCoinState, seeded: OldCoinState["watched"], now: number): OldCoinState {
  const watched = structuredClone(current.watched);
  for (const [key, output] of Object.entries(seeded)) {
    const live = watched[key];
    watched[key] = live ? { ...output, ...live, ...(live.spent || output.spent ? { spent: live.spent ?? output.spent } : {}) } : output;
  }
  pruneOldCoinWatched(watched, now);
  return parseOldCoinState(JSON.stringify({ ...current, watched }));
}

/** Age starts at the first-move block, so a historical seed cannot renew an expired watch. */
export function pruneOldCoinWatched(watched: OldCoinState["watched"], now: number): number {
  let dropped = 0;
  const entries = Object.entries(watched).sort((a, b) => Date.parse(a[1].addedAt) - Date.parse(b[1].addedAt));
  for (const [key, w] of entries) if (now - Date.parse(w.addedAt) >= OLD_COIN_WATCH_AGE) { delete watched[key]; dropped++; }
  const remaining = entries.filter(([key]) => watched[key]);
  for (const [key] of remaining.slice(0, Math.max(0, remaining.length - OLD_COIN_WATCH_LIMIT))) { delete watched[key]; dropped++; }
  return dropped;
}

/** Adds a mined coin seen moving. A counter already read is kept; a newly read one fills an unread entry. */
export function recordMovedCoin(state: OldCoinState, output: SpentOutput, prev?: string) {
  if (!minedCoin(output)) return;
  const moved = state.moved ??= {}, key = String(output.height), entry = moved[key];
  if (!entry && Object.keys(moved).length >= MOVED_LIMIT) return;
  const next: MovedCoin = { ...entry };
  if (next.extranonce === undefined && output.extranonce !== undefined) next.extranonce = output.extranonce;
  if (next.prev === undefined && prev !== undefined) next.prev = prev;
  moved[key] = next;
}
/** Fills the moved-coin record from what the state already holds, without a request. Returns how many entries it added. */
export function collectMovedCoins(state: OldCoinState): number {
  const before = Object.keys(state.moved ?? {}).length;
  for (const [key, l] of Object.entries(state.lookups)) recordMovedCoin(state, l.output, key);
  for (const t of Object.values(state.triggers)) for (const s of t.spends) recordMovedCoin(state, s.output, `${s.prevTxid}:${s.index}`);
  for (const w of Object.values(state.watched)) for (const origin of w.origins) {
    const moved = state.moved ??= {}, key = String(origin.height);
    if (!moved[key] && Object.keys(moved).length < MOVED_LIMIT) moved[key] = {};
  }
  return Object.keys(state.moved ?? {}).length - before;
}
/** Moved coins not on the list whose counter sits on this block's own counter line; the measurement's window (150 blocks). */
export type OldCoinNeighbours = { count: number; distance: number };
export function oldCoinNeighbours(output: SpentOutput, moved: OldCoinState["moved"], satoshi: ReadonlySet<number> | null): OldCoinNeighbours | undefined {
  if (typeof output.extranonce !== "number" || !moved || !satoshi) return undefined;
  let count = 0, distance = 0;
  for (const [key, coin] of Object.entries(moved)) {
    const height = Number(key);
    if (height === output.height || satoshi.has(height) || !onCounterLine(output, { height, extranonce: coin.extranonce })) continue;
    count++; distance = Math.max(distance, Math.abs(height - output.height));
  }
  return count ? { count, distance } : undefined;
}

function watchTransaction(state: OldCoinState, txid: string, spends: CoinSpend[], values: number[], time: number): string[] {
  const origins = [...new Map(spends.map(s => [s.output.height, { height: s.output.height, time: s.output.time }])).values()].sort((a, b) => a.height - b.height);
  const added: string[] = [];
  for (const [index, value] of values.entries()) {
    const key = `${txid}:${index}`;
    if (state.watched[key]) continue;
    state.watched[key] = { value, origins, firstBlock: spends[0]!.spentHeight, addedAt: new Date(time * 1000).toISOString() };
    added.push(key);
  }
  return added;
}

export function parseOldCoinSeedRange(text: string, lastHeight: number | null): { from: number; to: number } {
  const match = /^(\d+)-(\d+)$/.exec(text), from = Number(match?.[1]), to = Number(match?.[2]);
  if (!match || !integer(from) || !integer(to) || to < from || to - from + 1 > 300 || lastHeight === null || to > lastHeight)
    throw new Error("--seed-watch requires an inclusive range of at most 300 blocks at or below lastHeight.");
  return { from, to };
}

const btc = (sats: number) => (sats / 100_000_000).toLocaleString("en-US", { maximumFractionDigits: 8, useGrouping: false });
const month = (time: number) => new Date(time * 1000).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const txLink = (txid: string) => `https://mempool.space/tx/${txid}`;
const andList = (items: (number | string)[]) => items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const listStatement = (height: number, onList = false) => onList
  ? "on the published list of blocks believed mined by Satoshi (Lerner's pattern, Lopp's list; an estimate, no single block verified)"
  : height > SATOSHI_BLOCKS_LAST ? "mined after the list's last block (49,973), so the list says nothing about it"
    : "not on the published list of blocks believed mined by Satoshi, so another early miner";
const digestDay = (at: number) => new Date(at).toLocaleDateString("en-CA", { timeZone: deskTimeZone() });
export function outputScriptType(scriptHex: string): OutputScriptType {
  if (/^(?:210[23][a-f0-9]{64}|4104[a-f0-9]{128})ac$/i.test(scriptHex)) return "p2pk";
  if (/^76a914[a-f0-9]{40}88ac$/i.test(scriptHex)) return "p2pkh";
  if (/^a914[a-f0-9]{40}87$/i.test(scriptHex)) return "p2sh";
  if (/^0014[a-f0-9]{40}$/i.test(scriptHex)) return "p2wpkh";
  if (/^0020[a-f0-9]{64}$/i.test(scriptHex)) return "p2wsh";
  if (/^5120[a-f0-9]{64}$/i.test(scriptHex)) return "p2tr";
  return "other";
}
export function oldCoinDigestText(digest: OldCoinDigest, now: number): string {
  const p = digest.pending, today = digestDay(now);
  const clock = (at: number) => `${new Date(at).toLocaleTimeString("en-GB", { timeZone: deskTimeZone(), hour: "2-digit", minute: "2-digit", hour12: false })} ${deskZoneName(at)}`;
  const since = digest.sentAt ?? p.since!;
  const date = digestDay(since) === today ? "" : ` on ${new Date(since).toLocaleDateString("en-GB", { timeZone: deskTimeZone(), day: "numeric", month: "long", year: "numeric" })}`;
  const heights = p.blocks.length === 1 ? `${p.blocks[0]}` : `${Math.min(...p.blocks)} to ${Math.max(...p.blocks)}`;
  const mined = p.minedFrom === p.minedTo ? `in ${month(p.minedFrom!)}` : `between ${month(p.minedFrom!)} and ${month(p.minedTo!)}`;
  const lines = [`Early coins not on the Satoshi list, hourly digest: ${p.count} coin${p.count === 1 ? "" : "s"}, ${btc(p.sats)} BTC, ${p.count === 1 ? "was" : "were"} spent since ${clock(since)}${date} in ${p.txs} transaction${p.txs === 1 ? "" : "s"} across ${p.blocks.length} block${p.blocks.length === 1 ? "" : "s"} (${heights}). ${p.count === 1 ? "It was" : "They were"} mined ${mined}.`];
  if (p.afterList) lines[0] += ` ${p.afterList} of them were mined after the list's last block (49,973), where the list says nothing.`;
  lines.push(digest.day !== today ? `Today so far (${deskZoneName(now)}): none.`
    : `${digest.dayFull ? `Today so far (${deskZoneName(now)})` : `Since this count began at ${clock(digest.dayFrom)} today`}: ${digest.dayCount} coin${digest.dayCount === 1 ? "" : "s"}, ${btc(digest.daySats)} BTC.`);
  const types = Object.entries(p.types).map(([type, count]) => `${count} to ${digestTypes[type as keyof typeof digestTypes]}`).join(", ");
  lines.push(`${p.whole === p.count ? "Every spend" : `${p.whole} of ${p.count} spends`} sent the whole coin to one new output${p.whole ? `: ${types}` : ""}.`);
  lines.push("By transaction pattern:");
  for (const [key, pattern] of Object.entries(p.patterns).sort((a, b) => b[1].count - a[1].count)) {
    const fee = "fee" in pattern && pattern.fee !== null ? `, each paying a fee of ${pattern.fee.toLocaleString("en-US")} sats` : "";
    const mined = "mined" in pattern && pattern.count <= 5 ? ` Mined in block${pattern.mined.length === 1 ? "" : "s"} ${andList(pattern.mined)}.` : "";
    lines.push(`${pattern.count} coin${pattern.count === 1 ? "" : "s"}: ${key === "not read" ? "transaction pattern not read" : key}${fee}.${mined}`);
  }
  if (p.split) lines.push(`${p.split} spend${p.split === 1 ? "" : "s"} went into ${p.splitTxs} transaction${p.splitTxs === 1 ? "" : "s"} with several outputs, which can be a payment with change: ${p.splitTxids.map(txLink).join(", ")}${p.splitTxs > p.splitTxids.length ? ` and ${p.splitTxs - p.splitTxids.length} more` : ""}.`);
  lines.push(`Newest: ${txLink(p.newestTxid!)}`);
  return lines.join("\n");
}
export function oldCoinMovedOnLine(input: CoinCandidate, watched: WatchedOutput, spentHeight: number, labels: string[] = []) {
  const origins = watched.origins, first = origins[0]!;
  const groups = new Map<string, number[]>();
  for (const origin of origins) { const statement = listStatement(origin.height), heights = groups.get(statement) ?? []; heights.push(origin.height); groups.set(statement, heights); }
  const blocks = [...groups].map(([statement, heights]) => `${heights.length === 1 ? "block" : "blocks"} ${andList(heights)} (${statement})`);
  const mined = origins.length === 1 ? `in ${month(first.time)} (block ${first.height}, ${listStatement(first.height)})`
    : `as early as ${month(Math.min(...origins.map(p => p.time)))} (${andList(blocks)})`;
  return `Old bitcoin moved on: ${btc(watched.value)} BTC from coins mined ${mined}, first moved in block ${watched.firstBlock}, was spent again in block ${spentHeight}.${labels.length ? ` It paid an address labelled ${andList(labels)}.` : ""} That can be a sale or an exchange deposit; judge whether the owner should hear it. ${txLink(input.txid)}`;
}

/** An earlier alarm's block on one counter line with a spend's block: its height, their distance and the alarm's date. */
export type OldCoinMark = { height: number; distance: number; date: string };
const markLine = (m: OldCoinMark) =>
  `lines up with block ${m.height} from the alarm of ${m.date}, ${m.distance} ${m.distance === 1 ? "block" : "blocks"} apart, as when one mining program ran through both.`;
const neighbourLine = (n: OldCoinNeighbours, whose = "this block's") => n.count === 1
  ? `1 moved coin mined within ${n.distance} ${n.distance === 1 ? "block" : "blocks"} sits on ${whose} own mining counter line, as when one mining program mined both.`
  : `${n.count} moved coins mined within ${n.distance} blocks sit on ${whose} own mining counter line, as when one mining program mined them all.`;
/** The sentence a listed block's counter run and the spend's shape add after the list sentence; "" when both point to Satoshi.
 * Off the run with the sweep shape changes the phone's opening instead, so the phone text leaves that case out. */
function runLine(run: OldCoinRun, sweep: boolean, lead: boolean) {
  if (run === "crossing") return ` This block sits where Satoshi's run crosses another miner's; the spend ${sweep ? "has" : "does not have"} that miner's shape.`;
  if (run === "off") return sweep ? lead ? " Its mining counter sits on another early miner's run, and the spend has the same shape as that miner's earlier sweeps, so it is likely not Satoshi's." : ""
    : " Its mining counter sits on another early miner's run, but the spend does not have that miner's usual shape.";
  return sweep ? " The spend has the same shape as another early miner's earlier sweeps, but its mining counter sits on Satoshi's run." : "";
}
/** `reading` adds what the counter run and the spend's shape say; the nearby moved coins take the place of the earlier alarm. */
export function oldCoinSpendLine(s: CoinSpend, satoshi: ReadonlySet<number> | null, mark?: OldCoinMark,
  reading: { runs?: OldCoinRuns | null; neighbours?: OldCoinNeighbours } = {}) {
  const onList = !!satoshi?.has(s.output.height) && minedCoin(s.output);
  const listed = !minedCoin(s.output) ? ""
    : satoshi === null ? earlyReward(s.output) ? " The list of blocks believed mined by Satoshi is unavailable, so the phone stayed silent." : ""
      : s.output.height > SATOSHI_BLOCKS_LAST ? ` It was ${listStatement(s.output.height)}.`
        : ` Block ${s.output.height} is ${listStatement(s.output.height, satoshi.has(s.output.height))}.`;
  const run = onList && reading.runs !== undefined ? runLine(oldCoinRun(s.output, reading.runs), s.sweep === true, true) : "";
  const line = reading.neighbours ? ` ${neighbourLine(reading.neighbours)}` : mark ? ` Its mining counter ${markLine(mark)}` : "";
  return `${btc(s.output.value)} BTC mined in ${month(s.output.time)} (block ${s.output.height}) was spent in block ${s.spentHeight}. ${txLink(s.txid)}.${listed}${run}${line}`;
}
/** Only spends from listed blocks reach this text. `marks` and `neighbours` follow the order of `spends`. Without `runs`
 * the counter run is not read; null stands for a missing run file, which still leaves the nonce rule. */
export function oldCoinTelegram(spends: CoinSpend[], options: { ruleLine?: string; marks?: (OldCoinMark | undefined)[];
  runs?: OldCoinRuns | null; neighbours?: (OldCoinNeighbours | undefined)[] } = {}) {
  const first = spends[0]!;
  const moved = spends.length === 1 ? `${btc(first.output.value)} BTC mined in ${month(first.output.time)} (block ${first.output.height}) was spent in block ${first.spentHeight}.`
    : `${spends.length} early mining rewards totaling ${btc(spends.reduce((n, s) => n + s.output.value, 0))} BTC, mined as early as ${month(Math.min(...spends.map(s => s.output.time)))}, were spent in block ${first.spentHeight}.`;
  const listed = spends.length === 1 ? "Its block is" : "All their blocks are";
  const runs = options.runs !== undefined ? spends.map(s => oldCoinRun(s.output, options.runs!)) : undefined;
  const likelyNot = !!runs && runs.every((run, i) => run === "off" && spends[i]!.sweep === true);
  // Several spends keep today's sentence unless every one of them is the main mover's; the lead gets each spend's reading.
  const run = runs && spends.length === 1 && !likelyNot ? runLine(runs[0]!, first.sweep === true, false) : "";
  const opening = !likelyNot ? `Old bitcoin moved: ${moved} ${listed} on the published list of blocks believed mined by Satoshi (Sergio Lerner's pattern).${run}`
    : spends.length === 1 ? `Old bitcoin moved, likely not Satoshi's: ${moved} The block is on the published Satoshi list, but its mining counter sits on another early miner's run, and the spend has the same shape as that miner's earlier sweeps.`
      : `Old bitcoin moved, likely not Satoshi's: ${moved} Their blocks are on the published Satoshi list, but their mining counters sit on another early miner's run, and the spends have the same shape as that miner's earlier sweeps.`;
  const near = spends.map((s, i) => ({ s, n: options.neighbours?.[i] })).filter((x): x is { s: CoinSpend; n: OldCoinNeighbours } => x.n !== undefined)
    .sort((a, b) => b.n.count - a.n.count)[0];
  const marked = spends.map((_, i) => options.marks?.[i]).filter((m): m is OldCoinMark => m !== undefined), only = marked[0];
  const pattern = near ? ` Chain pattern: ${neighbourLine(near.n, spends.length === 1 ? "this block's" : `block ${near.s.output.height}'s`)}`
    : !only ? "" : spends.length === 1
    ? ` Chain pattern: this block's mining counter ${markLine(only)}`
    : ` Chain pattern: ${marked.length} of these ${spends.length} blocks ${marked.length === 1 ? "carries a mining counter that lines up with a block from an earlier alarm" : "carry mining counters that line up with blocks from earlier alarms"}, as when one mining program ran through both.`;
  const rule = typeof options.ruleLine === "string" && options.ruleLine.trim() ? ` ${options.ruleLine.trim()}` : "";
  // The combined phone notice stays short; the lead receives every spend and link.
  return `${opening} The list is an estimate from a pattern in early blocks; no single block on it is verified as Satoshi's.${pattern}${rule} The desk is checking whose coins these are now.\n${txLink(first.txid)}`;
}

export function oldCoinTelegramTransport(leadLink: string, processCall = levelProcess) {
  return async (text: string, signal: AbortSignal): Promise<Delivery> => {
    try {
      const r = await processCall([process.execPath, join(ROOT, "scripts/telegram-send.ts"), "--receipt-json", "Open", leadLink], text,
        AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
      if (r.code !== 0) return "uncertain";
      const receipt = JSON.parse(r.text);
      return receipt?.status === 200 ? receipt.replyLink === false ? "accepted_without_reply_link" : "accepted" : "uncertain";
    } catch { return "uncertain"; }
  };
}

export type OldCoinOptions = {
  root: string; now: () => number; signal: AbortSignal; sources: OldCoinSources; dryRun?: boolean; scanHeight?: number;
  telegram(text: string, signal: AbortSignal): Promise<Delivery>;
  lead(text: string, signal: AbortSignal, urgent: boolean, telegram?: string): Promise<Delivery>;
  load?: (now: string) => OldCoinState; save?: (state: OldCoinState) => void;
  /** Defaults to the private list file; null stands for a missing list. */
  satoshiBlocks?: ReadonlySet<number> | null;
  holderBook?: BigHolderBook;
  ruleLine?: string;
  /** Defaults to the repository's run file; null stands for a missing one. */
  runs?: OldCoinRuns | null;
};

/** Fetch without the alarm lock; the CLI supplies a short locked merge for the asynchronous save boundary. */
export async function seedOldCoinWatch(o: Pick<OldCoinOptions, "root" | "now" | "signal" | "sources" | "load" | "satoshiBlocks" | "dryRun"> & {
  save?: (state: OldCoinState) => void | Promise<void>;
}, range: string) {
  const original = (o.load ?? (at => readOldCoinState(o.root, at)))(new Date(o.now()).toISOString());
  const { from, to } = parseOldCoinSeedRange(range, original.lastHeight);
  const satoshi = o.satoshiBlocks !== undefined ? o.satoshiBlocks : readSatoshiBlocks(o.root);
  if (!satoshi) throw new Error("--seed-watch requires the published list of blocks believed mined by Satoshi.");
  const state = { ...original, watched: structuredClone(original.watched) }, outputs = new Map<string, SpentOutput>();
  let dropped = pruneOldCoinWatched(state.watched, o.now()), previousHash: string | undefined;
  for (let height = from; height <= to; height++) {
    o.signal.throwIfAborted();
    const hash = await o.sources.hash(height, o.signal), block = await o.sources.block(hash, o.signal);
    if (previousHash && block.previousHash !== previousHash) throw new Error("Bitcoin chain changed during seeding; watched outputs were not saved.");
    previousHash = hash;
    const early = new Map<string, CoinSpend[]>(); let lookups = 0;
    for (const candidate of block.candidates) {
      const key = `${candidate.prevTxid}:${candidate.index}`;
      let output = outputs.get(key) ?? original.lookups[key]?.output;
      if (!output) {
        if (++lookups > MAX_LOOKUPS) throw new Error("Seed block exceeded 50 output lookups; watched outputs were not saved.");
        output = await o.sources.output(candidate, o.signal); outputs.set(key, output);
        if (outputs.size > CACHE_LIMIT) outputs.delete(outputs.keys().next().value!);
      }
      if (!minedCoin(output)) continue;
      const spends = early.get(candidate.txid) ?? [];
      spends.push({ ...candidate, output, spentHeight: height }); early.set(candidate.txid, spends);
    }
    for (const [txid, spends] of early) if (!spends.some(s => satoshi.has(s.output.height)))
      watchTransaction(state, txid, spends, block.outputs[txid]!, block.time);
    for (const input of block.inputs) {
      const watched = state.watched[`${input.prevTxid}:${input.index}`];
      if (watched && !watched.spent) watched.spent = { txid: input.txid, height };
    }
    dropped += pruneOldCoinWatched(state.watched, o.now());
  }
  o.signal.throwIfAborted();
  if (!o.dryRun) {
    const save = o.save ?? (s => {
      const current = readOldCoinState(o.root, new Date(o.now()).toISOString());
      saveOldCoinState(o.root, mergeOldCoinWatched(current, s.watched, o.now()));
    });
    await save({ ...original, watched: state.watched });
  }
  return { dryRun: !!o.dryRun, seeded: { from, to }, watched: Object.keys(state.watched).length, dropped };
}

/** Caller holds the watcher lock. Fills only counters still unread, so a rerun or a live read in between loses nothing. */
export function mergeMovedCounters(current: OldCoinState, found: Record<string, number | null>): OldCoinState {
  const next = structuredClone(current);
  collectMovedCoins(next);
  for (const [height, extranonce] of Object.entries(found)) {
    const moved = next.moved ??= {}, entry = moved[height];
    if (entry ? entry.extranonce === undefined : Object.keys(moved).length < MOVED_LIMIT) moved[height] = { ...entry, extranonce };
  }
  return parseOldCoinState(JSON.stringify(next));
}

/** One-time fill of the counters of moved coins seen before they were recorded: one output lookup when the coin's outpoint
 * is known, otherwise the block's hash and raw block. Fetches without the alarm lock and hands each batch to `save`, so a
 * stopped run resumes where it saved. A dry run only counts. */
export async function backfillOldCoinCounters(o: { state: OldCoinState; sources: OldCoinSources; signal: AbortSignal; dryRun?: boolean; batch?: number;
  save(found: Record<string, number | null>): void | Promise<void> }) {
  const state = structuredClone(o.state);
  collectMovedCoins(state);
  const moved = Object.entries(state.moved ?? {}), todo = moved.filter(([, c]) => c.extranonce === undefined);
  const viaOutput = todo.filter(([, c]) => c.prev !== undefined).length, viaBlock = todo.length - viaOutput;
  const counts: { moved: number; read: number; toRead: number; viaOutput: number; viaBlock: number; lookups: number; filled: number;
    skipped: number; reasons?: Record<string, number>; stopped?: string } =
    { moved: moved.length, read: moved.length - todo.length, toRead: todo.length, viaOutput, viaBlock, lookups: viaOutput + 2 * viaBlock, filled: 0, skipped: 0 };
  if (o.dryRun) return counts;
  let found: Record<string, number | null> = {}, failedInRow = 0;
  const flush = async () => { if (Object.keys(found).length) { await o.save(found); counts.filled += Object.keys(found).length; found = {}; } };
  for (const [height, coin] of todo) {
    o.signal.throwIfAborted();
    try {
      if (coin.prev !== undefined) {
        const [prevTxid, index] = coin.prev.split(":") as [string, string];
        const output = await o.sources.output({ txid: prevTxid, prevTxid, index: Number(index) }, o.signal);
        if (output.height !== Number(height)) throw new BackfillSkip("read back from another block");
        found[height] = output.extranonce ?? null;
      } else {
        const block = await o.sources.block(await o.sources.hash(Number(height), o.signal), o.signal);
        found[height] = block.coinbaseScript === undefined ? null : rewardExtranonce(block.coinbaseScript);
      }
      failedInRow = 0;
    } catch (e) {
      // An unreadable coin stays unread for the next run; the rest carry on, so one failed read cannot end the run.
      if (o.signal.aborted) throw e;
      const reason = e instanceof BackfillSkip ? e.message
        : e instanceof Error && e.message.startsWith("Both bitcoin block sources failed") ? "both sources failed" : "unreadable answer";
      counts.skipped++; (counts.reasons ??= {})[reason] = (counts.reasons[reason] ?? 0) + 1;
      if (++failedInRow >= BACKFILL_STOP_AFTER) {
        counts.stopped = `${BACKFILL_STOP_AFTER} reads in a row failed, so the sources look down; the rest wait for the next run.`;
        break;
      }
    }
    if (Object.keys(found).length >= (o.batch ?? 10)) await flush();
  }
  await flush();
  return counts;
}
class BackfillSkip extends Error {}
const BACKFILL_STOP_AFTER = 5;

/** All I/O is supplied at the boundary; fixtures never reach the network or a notifier. */
export async function runOldCoinWatch(o: OldCoinOptions) {
  if (o.scanHeight !== undefined && (!o.dryRun || !integer(o.scanHeight))) throw new Error("--scan requires --dry-run and a nonnegative block height.");
  const iso = () => new Date(o.now()).toISOString();
  const state = o.scanHeight === undefined ? (o.load ?? (at => readOldCoinState(o.root, at)))(iso()) : emptyOldCoinState(iso());
  const save = () => { if (!o.dryRun) (o.save ?? (s => saveOldCoinState(o.root, s)))(state); };
  const messages: { channel: string; text: string; urgent?: boolean }[] = [], errors: string[] = [], scanned: number[] = [], followed: string[] = [];
  const findings: { candidate: CoinCandidate; output: SpentOutput; tier: CoinTier }[] = [];
  let book: BigHolderBook | undefined, holders: HolderState | undefined, holderBlocked = false;
  const holderFailure = (message: string) => { state.holderError = message; if (!errors.includes(message)) errors.push(message); };
  try { book = o.holderBook ?? readHolderBook(o.root); }
  catch { holderFailure("Big-holder address book unreadable; wallet coverage requires a re-check."); }
  const quiet: string[] = [];
  const logQuiet = (lines: string[]) => { quiet.push(...lines); if (!o.dryRun) logQuietWatch(o.root, "old-coin", lines, o.now()); };
  // A book without any label cannot show where a coin went, so it counts as no book.
  const labelled = book && [...book.addresses, ...book.exchanges];
  const labelOf = labelled?.length ? new Map(labelled.map(l => [l.script, `${l.holder} (${l.group})`])) : undefined;
  /** Distinct labels the transaction pays; undefined when the labels or the transaction were not read. */
  const paidLabels = (tx: HolderTransaction | undefined) => !labelOf || !tx ? undefined
    : [...new Set(tx.outputs.flatMap(x => x.value > 0 ? labelOf.get(x.script) ?? [] : []))];
  if (state.bigHolders !== undefined) {
    const parsed = holderStateSchema.safeParse(state.bigHolders);
    if (parsed.success) holders = parsed.data;
    else holderFailure("Big-holder wallet projection unreadable; full wallet re-check required.");
  }
  const satoshi = o.satoshiBlocks !== undefined ? o.satoshiBlocks : readSatoshiBlocks(o.root);
  if (!satoshi) errors.push("The list of blocks believed mined by Satoshi is missing or invalid, so early rewards reach the lead only; run bun scripts/satoshi-blocks.ts.");
  let tip: number | undefined, candidates = 0, lookups = 0;
  const attemptedTelegram = new Set<string>(), attemptedLead = new Set<string>();
  const last = (a: Attempt[]) => a.at(-1)?.outcome;
  const sent = (a: Attempt[]) => a.some(x => x.outcome === "accepted" || x.outcome === "accepted_without_reply_link");
  const queue = (lines: string[]) => { state.limiter = queueStressWake(state.limiter, SUBJECT, lines); };
  let droppedWatched = pruneOldCoinWatched(state.watched, o.now());
  const blockLookups = new Map<number, number>();
  const lookupSlot = (height: number) => {
    const n = blockLookups.get(height) ?? 0;
    if (n >= MAX_LOOKUPS) return false;
    blockLookups.set(height, n + 1); lookups++; return true;
  };
  const trimLookups = () => {
    const keys = Object.keys(state.lookups);
    if (keys.length > CACHE_LIMIT) for (const key of keys.slice(0, keys.length - CACHE_LIMIT)) delete state.lookups[key];
  };
  const confirmNonce = async (output: SpentOutput, spentHeight: number) => {
    if (!earlyReward(output) || output.nonce !== undefined) return true;
    if (!lookupSlot(spentHeight)) return false;
    const nonce = await o.sources.nonce(output.height, o.signal);
    if (!integer(nonce) || nonce > 0xffffffff) throw new Error("Invalid bitcoin block nonce.");
    output.nonce = nonce; return true;
  };
  const triggerSpends = (t: Trigger) => t.spends.filter(s => oldCoinTier(s.output, satoshi) === "TRIGGER");
  const catchUp = (height: number) => state.catchUpTip !== undefined && state.catchUpTip !== null && height < state.catchUpTip;
  const lastAcceptedPhone = () => {
    const times = Object.values(state.triggers).flatMap(t => t.telegram.filter(a => a.outcome === "accepted" || a.outcome === "accepted_without_reply_link").map(a => Date.parse(a.at)));
    return times.length ? Math.max(...times) : undefined;
  };
  const phoneHeld = () => { const at = lastAcceptedPhone(); return at !== undefined && o.now() - at < 3_600_000; };
  // Only alarms spent in a lower block count, so members of one alarm never mark each other, now or on a retry.
  const mark = (s: CoinSpend): OldCoinMark | undefined => {
    let best: { height: number; distance: number; at: number } | undefined;
    for (const t of Object.values(state.triggers)) {
      const accepted = t.telegram.find(a => sent([a]));
      if (!accepted) continue;
      const at = Date.parse(accepted.at);
      for (const r of triggerSpends(t)) {
        if (r.spentHeight >= s.spentHeight || !onCounterLine(r.output, s.output)) continue;
        const distance = Math.abs(r.output.height - s.output.height);
        if (!best || distance < best.distance || distance === best.distance && at > best.at) best = { height: r.output.height, distance, at };
      }
    }
    return best && { height: best.height, distance: best.distance,
      date: new Date(best.at).toLocaleDateString("en-GB", { timeZone: deskTimeZone(), day: "numeric", month: "long", year: "numeric" }) };
  };
  const runs = o.runs !== undefined ? o.runs : readOldCoinRuns();
  collectMovedCoins(state);
  const near = (s: CoinSpend) => oldCoinNeighbours(s.output, state.moved, satoshi);
  const phoneText = (spends: CoinSpend[]) => oldCoinTelegram(spends, { ruleLine: o.ruleLine, marks: spends.map(mark), runs, neighbours: spends.map(near) });
  const alarmLine = (s: CoinSpend) => oldCoinSpendLine(s, satoshi, mark(s), { runs, neighbours: near(s) });

  const deliverTriggers = async () => {
    // A scan can exhaust its budget. Leave unsent records pending rather than
    // using up the three phone attempts without starting a delivery.
    if (o.signal.aborted) return;
    // Older state can have pending alerts and cached outputs without a nonce. Verify before retrying them too.
    for (const t of Object.values(state.triggers)) {
      const needsLead = !t.lead.length || last(t.lead) === "failed";
      if ((!sent(t.telegram) && t.telegram.length < 3) || needsLead) for (const spend of t.spends) {
        if (!earlyReward(spend.output) || spend.output.nonce !== undefined) continue;
        const key = `${spend.prevTxid}:${spend.index}`, cached = state.lookups[key];
        const output = cached?.output ?? spend.output;
        if (!await confirmNonce(output, spend.spentHeight)) throw new Error("Old-coin watch: pending nonce checks reached the per-block lookup limit; retrying next minute.");
        spend.output = output;
        if (oldCoinTier(output, satoshi) === "LEAD ONLY" && needsLead && !cached?.leadQueued) {
          queue([oldCoinSpendLine(spend, satoshi)]); state.lookups[key] = { output, leadQueued: true }; trimLookups();
        }
        save();
      }
    }
    const groups = new Map<number, [string, Trigger][]>();
    for (const [txid, t] of Object.entries(state.triggers)) {
      if (!triggerSpends(t).length) continue;
      const height = t.spends[0]!.spentHeight;
      const list = groups.get(height) ?? []; list.push([txid, t]); groups.set(height, list);
    }
    const sendPhone = async (phone: [string, Trigger][], text: string) => {
      if (!phone.length || o.signal.aborted) return;
      messages.push({ channel: "telegram", text, urgent: true });
      for (const [, t] of phone) t.telegramText = text;
      // Reserve an uncertain attempt before sending. Here a missed agreed sell
      // trigger costs more than a duplicate: retry any non-200, at most 3 times.
      const attempts = phone.map(([id, t]) => { attemptedTelegram.add(id); const a: Attempt = { at: iso(), outcome: "uncertain" }; t.telegram.push(a); return a; });
      save();
      const outcome = o.dryRun ? "accepted" : await o.telegram(text, o.signal).catch((): Delivery => "uncertain");
      for (const a of attempts) { a.outcome = outcome; if (sent([a])) a.at = iso(); } save();
    };
    // Freeze each batch, so later discoveries never change a retry's message or membership.
    const retries = new Map<string, [string, Trigger][]>();
    for (const [height, group] of groups) {
      if (catchUp(height)) continue;
      const legacy = group.filter(([, t]) => !sent(t.telegram) && t.telegram.length > 0 && t.telegram.length < 3 && !t.telegramText);
      if (legacy.length) {
        const text = phoneText(legacy.flatMap(([, t]) => triggerSpends(t)));
        for (const [, t] of legacy) t.telegramText = text;
      }
      for (const entry of group) {
        const [id, t] = entry;
        if (!sent(t.telegram) && t.telegram.length > 0 && t.telegram.length < 3 && !attemptedTelegram.has(id)) {
          const text = t.telegramText!, batch = retries.get(text) ?? []; batch.push(entry); retries.set(text, batch);
        }
      }
    }
    for (const [text, phone] of retries) await sendPhone(phone, text);
    const pending = [...groups].filter(([height]) => !catchUp(height)).flatMap(([, group]) => group)
      .filter(([id, t]) => !t.telegram.length && !attemptedTelegram.has(id));
    // Only an accepted receipt starts the hour. Retries above keep their original batch and do not spend a new allowance.
    if (pending.length && !phoneHeld()) {
      const newest = Math.max(...pending.map(([, t]) => t.spends[0]!.spentHeight));
      let text = phoneText(pending.filter(([, t]) => t.spends[0]!.spentHeight === newest).flatMap(([, t]) => triggerSpends(t)));
      const since = lastAcceptedPhone(), total = btc(pending.reduce((n, [, t]) => n + triggerSpends(t).reduce((sum, s) => sum + s.output.value, 0), 0));
      if (since !== undefined) {
        const time = new Date(since).toLocaleTimeString("en-GB", { timeZone: deskTimeZone(), hour: "2-digit", minute: "2-digit", hour12: false });
        text += `\n${pending.length} further move${pending.length === 1 ? "" : "s"} since ${time} ${deskZoneName(since)}, ${total} BTC in all; the desk has each one.`;
      } else if (new Set(pending.map(([, t]) => t.spends[0]!.spentHeight)).size > 1) {
        // A first message can cover several blocks; the sentence above names only the newest.
        text += `\n${pending.length} moves in all, ${total} BTC; the desk has each one.`;
      }
      await sendPhone(pending, text);
    }
    for (const group of groups.values()) {
      if (o.signal.aborted) return;
      const lead = group.filter(([id, t]) => (!t.lead.length || last(t.lead) === "failed") && !attemptedLead.has(id));
      if (lead.length) {
        const telegram = catchUp(lead[0]![1].spends[0]!.spentHeight) ? "catch-up"
          : [...new Set(lead.map(([, t]) => last(t.telegram) ?? (phoneHeld() ? "held" : "not attempted")))].join(", ");
        if (o.signal.aborted) return;
        const queued = state.limiter[SUBJECT]?.queued ?? [];
        const wake = takeStressWake(state.limiter, SUBJECT, o.now(), lead.flatMap(([, t]) => triggerSpends(t).map(alarmLine)));
        state.limiter = wake.state;
        const text = wake.message!; messages.push({ channel: "lead", text: `${oldCoinHeader(telegram)}\n\n${text}`, urgent: true });
        const attempts = lead.map(([id, t]) => { attemptedLead.add(id); const a: Attempt = { at: iso(), outcome: "uncertain" }; t.lead.push(a); return a; });
        save();
        const outcome = o.dryRun ? "accepted" : await o.lead(text, o.signal, true, telegram).catch((): Delivery => "uncertain");
        if (outcome === "failed") queue(queued);
        for (const a of attempts) a.outcome = outcome; save();
      }
    }
  };

  const inspect = async (height: number, hash: string, replacingChain = false) => {
    const block = await o.sources.block(hash, o.signal);
    const previous = state.recentHashes.find(h => h.height === height - 1);
    if (!replacingChain && previous && block.previousHash !== previous.hash) throw new Error("Bitcoin chain changed during scanning; the next run will recheck it.");
    candidates += block.candidates.length;
    let skipped = 0;
    // The block hash anchors the cursor; a replacement chain starts this block afresh.
    if (state.pendingBlock?.height !== height || state.pendingBlock.hash !== hash)
      state.pendingBlock = { height, hash, nextCandidate: 0, early: [] };
    const pending = state.pendingBlock;
    if (pending.nextCandidate > block.candidates.length) throw new Error("Old-coin watch: unfinished block position is invalid.");
    const early = new Map<string, CoinSpend[]>(), labelNoted = new Set<string>();
    for (const spend of pending.early) {
      const spends = early.get(spend.txid) ?? []; spends.push(spend); early.set(spend.txid, spends);
    }
    save();
    let txsById: Map<string, HolderTransaction> | undefined;
    try {
      for (let index = pending.nextCandidate; index < block.candidates.length; index++) {
        const candidate = block.candidates[index]!;
        o.signal.throwIfAborted();
        const key = `${candidate.prevTxid}:${candidate.index}`;
        let cached = state.lookups[key];
        if (!cached) {
          if (!lookupSlot(height)) { skipped = block.candidates.length - index; break; }
          cached = { output: await o.sources.output(candidate, o.signal) }; state.lookups[key] = cached;
          trimLookups();
          save();
        }
        if (!await confirmNonce(cached.output, height)) { skipped = block.candidates.length - index; break; }
        const output = cached.output, tier = oldCoinTier(output, satoshi), spend: CoinSpend = { ...candidate, output, spentHeight: height };
        recordMovedCoin(state, output, key);
        // The block is gone by delivery time, so the spend keeps whether its transaction had the main mover's sweep shape.
        if (tier === "TRIGGER") spend.sweep = oldCoinSweep(block.shapes?.[candidate.txid], block.outputs[candidate.txid], output);
        if (minedCoin(output)) {
          const spends = early.get(candidate.txid) ?? []; spends.push(spend); early.set(candidate.txid, spends);
          pending.early.push(spend);
        }
        findings.push({ candidate, output, tier });
        if (tier === "TRIGGER") {
          const t = state.triggers[candidate.txid] ??= { spends: [], telegram: [], lead: [] };
          if (!t.spends.some(s => s.prevTxid === candidate.prevTxid && s.index === candidate.index)) t.spends.push(spend);
        } else if (tier === "LEAD ONLY" && !cached.leadQueued) {
          if (satoshi === null) queue([oldCoinSpendLine(spend, satoshi)]);
          else {
            const now = o.now(), day = digestDay(now);
            const digest: OldCoinDigest = state.earlyDigest ??= { sentAt: null, day, dayCount: 0, daySats: 0, dayFull: false, dayFrom: now, pending: emptyDigestPending() };
            if (digest.day !== day) { digest.day = day; digest.dayCount = 0; digest.daySats = 0; digest.dayFull = true; digest.dayFrom = now; }
            digest.dayCount++; digest.daySats += output.value;
            const p = digest.pending, newTx = p.lastTxid !== candidate.txid;
            p.count++; p.sats += output.value; p.since ??= now;
            if (output.height > SATOSHI_BLOCKS_LAST) p.afterList++;
            if (newTx) p.txs++;
            if (!p.blocks.includes(height)) p.blocks = [...p.blocks, height].slice(-300);
            p.minedFrom = Math.min(p.minedFrom ?? output.time, output.time); p.minedTo = Math.max(p.minedTo ?? output.time, output.time);
            const tx = block.holderBlock ? (txsById ??= new Map(block.holderBlock.txs.map(t => [t.txid, t]))).get(candidate.txid) : undefined;
            const values = block.outputs[candidate.txid]!, script = tx?.outputs[0]?.script, type = script === undefined ? "unknown" : outputScriptType(script);
            if (values.length === 1) {
              p.whole++; p.types[type] = (p.types[type] ?? 0) + 1;
            } else {
              p.split++;
              if (newTx) p.splitTxs++;
              if (p.splitTxids.length < 5 && !p.splitTxids.includes(candidate.txid)) p.splitTxids.push(candidate.txid);
            }
            const shape = block.shapes?.[candidate.txid];
            const locktime = !shape?.locktime ? "0" : shape.locktime >= height - 100 && shape.locktime <= height ? "at the chain tip" : "other";
            const destination = values.length > 1 ? "several outputs" : type === "unknown" ? "one output whose type was not read" : `one output to ${digestTypes[type]}`;
            const description = shape ? `version ${shape.version}, locktime ${locktime}, ${shape.inputs === 1 ? "one input" : "several inputs"}, ${destination}` : "not read";
            const patternKey = !Object.hasOwn(p.patterns, description) && Object.keys(p.patterns).filter(key => key !== "other patterns").length >= 8 ? "other patterns" : description;
            const fee = shape?.inputs === 1 ? output.value - values.reduce((sum, value) => sum + value, 0) : null;
            const pattern: DigestPattern = p.patterns[patternKey] ??= patternKey === "other patterns" ? { count: 0 } : { count: 0, mined: [], fee };
            pattern.count++;
            if ("mined" in pattern) {
              if (pattern.mined.length < 5) pattern.mined.push(output.height);
              if (pattern.fee !== fee) pattern.fee = null;
            }
            p.lastTxid = candidate.txid; p.newestTxid = candidate.txid;
            const notes: string[] = [], labels = paidLabels(tx);
            if (labels?.length && !labelNoted.has(candidate.txid)) {
              labelNoted.add(candidate.txid); notes.push(` It paid an address labelled ${andList(labels)}.`);
            }
            // The first day only learns the patterns that are routine.
            const memory = state.digestPatterns ??= { since: now, seen: [] };
            if (description !== "not read" && !memory.seen.includes(description)) {
              memory.seen = [...memory.seen, description].slice(-100);
              if (now - memory.since >= 24 * 3_600_000) notes.push(` Its spending pattern has not been seen on this watch before: ${description}.`);
            }
            if (notes.length) queue([oldCoinSpendLine(spend, satoshi) + notes.join("")]);
          }
          cached.leadQueued = true;
        }
        pending.nextCandidate = index + 1;
        save();
      }
      if (!skipped) {
        if (satoshi) for (const [txid, spends] of early) {
          // A mixed transaction with even one listed reward remains entirely on the existing phone path.
          if (!spends.some(s => satoshi.has(s.output.height)))
            followed.push(...watchTransaction(state, txid, spends, block.outputs[txid]!, block.time));
        }
        // Prune before matching too: a historical rescan must not revive an expired output and report its old spend.
        droppedWatched += pruneOldCoinWatched(state.watched, o.now());
        // A later spend is sent when it pays a labelled address or the labels cannot be checked, and is otherwise only logged.
        // Match after adding this block's outputs as a transaction may spend an earlier transaction in the same block.
        for (const input of block.inputs) {
          const key = `${input.prevTxid}:${input.index}`, watched = state.watched[key];
          if (!watched || watched.spent) continue;
          const labels = paidLabels(block.holderBlock ? (txsById ??= new Map(block.holderBlock.txs.map(t => [t.txid, t]))).get(input.txid) : undefined);
          if (labels?.length === 0) logQuiet([oldCoinMovedOnLine(input, watched, height)]);
          else state.limiter = queueStressWake(state.limiter, MOVED_SUBJECT, [oldCoinMovedOnLine(input, watched, height, labels)]);
          watched.spent = { txid: input.txid, height };
        }
        save();
      }
      if (skipped && !state.limitedBlocks.includes(height)) {
        queue([`Old-coin watch: block ${height} had more than 50 new candidate lookups; ${skipped} candidates were not checked because of the per-block limit.`]);
        state.limitedBlocks = [...state.limitedBlocks, height].slice(-100); save();
      }
    } finally { await deliverTriggers(); }
    return { block, complete: skipped === 0 };
  };

  try {
    await deliverTriggers();
    tip = o.scanHeight ?? await o.sources.tip(o.signal);
    if (state.startHeight === null) {
      // Only a newly created state has the null marker. Existing installations retain their cursor and delivery rules.
      const backfill = o.scanHeight === undefined && state.catchUpTip === null;
      state.startHeight = backfill ? Math.max(0, tip - 143) : tip;
      if (backfill) state.catchUpTip = tip;
      // Freeze the boundary before fetching a block: restart/recovery must never turn catch-up moves into phone alerts.
      save();
    }
    let start = state.lastHeight === null ? state.startHeight : state.lastHeight + 1, reorg = false;
    if (o.scanHeight === undefined && state.lastHeight !== null) {
      const stored = state.recentHashes.find(h => h.height === state.lastHeight)!;
      if (await o.sources.hash(state.lastHeight, o.signal) !== stored.hash) {
        start = Math.max(0, state.lastHeight - 5);
        // Retain the complete old cursor until a replacement block is scanned;
        // lookup/delivery saves during inspection must also remain restartable.
        reorg = true;
      }
    }
    for (let height = start; height <= tip && scanned.length < 12; height++) {
      const hash = await o.sources.hash(height, o.signal);
      const replacingChain = reorg;
      const { block, complete } = await inspect(height, hash, reorg);
      if (!complete) break;
      if (reorg) { state.recentHashes = []; reorg = false; }
      delete state.pendingBlock;
      state.lastHeight = height;
      state.recentHashes = [...state.recentHashes.filter(h => h.height < height), { height, hash }].slice(-6);
      scanned.push(height); save();
      // Old-coin delivery and cursor persistence always precede this local-only
      // projection. It performs no requests and its errors never escape to the scan.
      if (book && holders && !holderBlocked && height > holders.baselineHeight) {
        try {
          if (holders.bookAt !== book.refreshedAt) throw new Error("Address book changed; full wallet re-check required.");
          if (replacingChain && height <= holders.height || height === holders.height && block.hash !== holders.hash) rewindHolders(holders, height);
          if (!block.holderBlock) throw new Error("Raw wallet transactions unavailable; full wallet re-check required.");
          state.limiter = queueStressWake(state.limiter, HOLDER_SUBJECT, applyHolderBlock(holders, book, height, block.holderBlock));
          state.bigHolders = holders; delete state.holderError;
        } catch (e) { holderBlocked = true; holderFailure(e instanceof Error ? e.message : "Wallet projection failed; full re-check required."); }
        // A holder save failure also leaves the already saved alarm cursor intact.
        try { save(); } catch { holderFailure("Wallet projection could not be saved; full re-check required."); }
      } else if (holders && replacingChain && height <= holders.baselineHeight) {
        holderBlocked = true;
        holderFailure("Reorg crossed wallet bootstrap; full wallet re-check required.");
      }
    }
    // Without the list the watch still scans and tells the lead, but it cannot ring the phone, so it is not a success:
    // the blind line reaches the lead after 20 minutes and the daily health sweep flags it.
    if (state.lastHeight === tip && satoshi) { state.lastSuccessAt = iso(); state.blindQueued = false; save(); }
  } catch (e) {
    errors.push(e instanceof Error ? e.message : "Bitcoin block scan failed.");
  }
  // The separate worker fetches filings. Consume only its saved outbox here,
  // without rewriting that file or racing a refresh that is still in progress.
  try {
    const filings = readHolderFilings(o.root);
    const seen = new Set(Array.isArray(state.holderFilingsSeen) ? state.holderFilingsSeen.filter(x => typeof x === "string") : []);
    const lines = filings.pending.filter(line => !seen.has(createHash("sha256").update(line).digest("hex")));
    state.limiter = queueStressWake(state.limiter, HOLDER_SUBJECT, lines);
    state.holderFilingsSeen = filings.pending.map(line => createHash("sha256").update(line).digest("hex"));
  } catch { errors.push("Saved big-holder filings unavailable; prior evidence retained."); }
  if (droppedWatched) queue([`Old-coin watch dropped ${droppedWatched} watched outputs: expired after 90 days or oldest beyond the 2,000-output limit.`]);
  if (o.scanHeight === undefined && !state.blindQueued && o.now() - Date.parse(state.lastSuccessAt ?? state.startedAt) >= 20 * 60_000) {
    const sinceAt = Date.parse(state.lastSuccessAt ?? state.startedAt), zone = deskZoneName(sinceAt);
    const since = new Date(sinceAt).toLocaleString("en-GB", { timeZone: deskTimeZone(), hour12: false });
    queue([satoshi ? `Old-coin watch blind since ${since} ${zone}: both block sources failing; it will rescan every missed block on recovery.`
      : `Old-coin watch cannot ring the phone since ${since} ${zone}: the list of blocks believed mined by Satoshi is missing or invalid; run bun scripts/satoshi-blocks.ts.`]);
    state.blindQueued = true; save();
  }
  for (const subject of [SUBJECT, MOVED_SUBJECT, HOLDER_SUBJECT]) {
    const queued = state.limiter[subject]?.queued ?? [];
    const wake = o.signal.aborted ? { state: state.limiter } : takeStressWake(state.limiter, subject, o.now()); state.limiter = wake.state;
    if (wake.message) {
      messages.push({ channel: "lead", text: `${oldCoinHeader()}\n\n${wake.message}`, urgent: false }); save();
      const result = o.dryRun ? "accepted" : await o.lead(wake.message, o.signal, false).catch((): Delivery => "uncertain");
      if (result === "failed") state.limiter = queueStressWake(state.limiter, subject, queued);
    }
  }
  const digest = state.earlyDigest;
  if (digest && digest.pending.count > 0 && !o.signal.aborted && (digest.sentAt === null || o.now() - digest.sentAt >= 3_600_000)) {
    const text = oldCoinDigestText(digest, o.now());
    // The digest is logged, not sent; reserve with the counted-output markers so it is logged once an hour.
    digest.sentAt = o.now(); digest.pending = emptyDigestPending(); save();
    logQuiet([text]);
  }
  // Alarms saved before the counter was read get it here, one lookup a run and only after every delivery,
  // so a slow or failing source never delays or blocks an alarm. A failure retries next run.
  if (!o.dryRun && o.scanHeight === undefined && !o.signal.aborted) {
    const spend = Object.values(state.triggers).filter(t => sent(t.telegram)).flatMap(triggerSpends)
      .find(s => s.output.coinbase && s.output.extranonce === undefined);
    if (spend) try {
      spend.output.extranonce = (await o.sources.output(spend, o.signal)).extranonce ?? null;
      recordMovedCoin(state, spend.output, `${spend.prevTxid}:${spend.index}`);
    } catch {}
  }
  save();
  return { dryRun: !!o.dryRun, tip, scanned, candidates, lookups, findings, followed, messages, quiet, errors, lastHeight: state.lastHeight, lastSuccessAt: state.lastSuccessAt,
    bigHolders: { coverage: book ? holderCoverage(book, holders) : [], baselineHeight: holders?.baselineHeight ?? null,
      lastHeight: holders?.height ?? null, checkedAt: holders?.checkedAt ?? null, error: state.holderError ?? null } };
}

// Only the agreed trigger carries a Telegram outcome; every other line is information.
export const oldCoinLeadTransport = (link: string, triage = link, call?: Parameters<typeof notifyOldCoinLead>[5]) =>
  (text: string, signal: AbortSignal, urgent: boolean, telegram?: string) =>
    notifyOldCoinLead(telegram === undefined ? triage : link, text, AbortSignal.any([signal, AbortSignal.timeout(20_000)]), urgent, telegram, call);

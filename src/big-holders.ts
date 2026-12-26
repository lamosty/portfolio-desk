import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { deskTimeZone } from "./config";

const DAY = 86_400_000, SAT = 100_000_000;
export const HOLDER_ADDRESS_CAP = 8, EXCHANGE_ADDRESS_CAP = 2_000, HOLDER_UTXO_CAP = 20_000;
const hex = z.string().regex(/^(?:[a-f0-9]{2})+$/), hash = z.string().regex(/^[a-f0-9]{64}$/);
const stamp = z.string().datetime(), day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const holderName = z.string().min(1).max(100).refine(s => !["__proto__", "constructor", "prototype"].includes(s));
export const holderSchema = z.object({ holder: holderName, group: z.enum(["company", "government", "fund"]),
  reportedBtc: z.number().nonnegative().nullable(), reportedAt: day.nullable(), source: z.string().url().nullable(), note: z.string().max(500) });
const labelSchema = z.object({ address: z.string().min(14).max(90), script: hex, holder: holderName,
  group: z.enum(["company", "government", "fund", "exchange"]), source: z.string().url(), readAt: stamp });
export const bigHolderBookSchema = z.object({ version: z.literal(1), refreshedAt: stamp, holders: z.array(holderSchema).max(30),
  addresses: z.array(labelSchema).max(HOLDER_ADDRESS_CAP), exchanges: z.array(labelSchema).max(EXCHANGE_ADDRESS_CAP), notes: z.array(z.string()).max(50) })
  .superRefine((b, ctx) => {
    const scripts = new Set<string>();
    for (const l of [...b.addresses, ...b.exchanges]) {
      if (scripts.has(l.script) || addressScript(l.address) !== l.script || (l.group === "exchange") !== b.exchanges.includes(l)
        || l.group !== "exchange" && !b.holders.some(h => h.holder === l.holder && h.group === l.group))
        ctx.addIssue({ code: "custom", message: "Conflicting or invalid wallet label" });
      scripts.add(l.script);
    }
  });
export type BigHolderBook = z.infer<typeof bigHolderBookSchema>;
export type HolderTransaction = { txid: string; inputs: { prevTxid: string; index: number }[]; outputs: { script: string; value: number }[] };
export type HolderBlock = { hash: string; previousHash: string; time: number; txs: HolderTransaction[] };
const coinSchema = z.object({ holder: holderName, group: z.enum(["company", "government", "fund"]), script: z.string().regex(/^(?:[a-f0-9]{2})*$/),
  value: z.number().int().nonnegative(), leftAt: z.number().nonnegative().nullable(), hops: z.number().int().min(0).max(3) });
type Coin = z.infer<typeof coinSchema>;
const ledgerSchema = z.object({ coins: z.record(z.string().regex(/^[a-f0-9]{64}:\d+$/), coinSchema),
  daily: z.record(day, z.record(z.string(), z.number().int())), expired: z.number().int().nonnegative() });
export const holderStateSchema = z.object({ version: z.literal(1), baselineHeight: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(), hash, checkedAt: stamp, bookAt: stamp, ledger: ledgerSchema,
  undo: z.array(z.object({ height: z.number().int().nonnegative(), hash, ledger: ledgerSchema })).max(6) });
export type HolderState = z.infer<typeof holderStateSchema>;
export const emptyHolderBook = (at = new Date().toISOString()): BigHolderBook => ({ version: 1, refreshedAt: at, holders: [], addresses: [], exchanges: [], notes: ["Address book has not been built."] });

export function writeHolderJson(root: string, file: string, value: unknown) {
  const path = join(root, file), temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, path);
}
export function readHolderBook(root: string): BigHolderBook {
  const file = join(root, "big-holders.json");
  return existsSync(file) ? bigHolderBookSchema.parse(JSON.parse(readFileSync(file, "utf8"))) : emptyHolderBook();
}

/** Decode mainnet addresses once, outside the per-block path; verify both checksums. */
export function addressScript(address: string): string {
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
  if (/^[13]/.test(address)) {
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = 0n;
    for (const c of address) { const i = alphabet.indexOf(c); if (i < 0) throw new Error("Invalid bitcoin address"); n = n * 58n + BigInt(i); }
    let s = n.toString(16); if (s.length % 2) s = `0${s}`;
    const b = Buffer.concat([Buffer.alloc(address.match(/^1*/)?.[0].length ?? 0), Buffer.from(s, "hex")]);
    if (b.length !== 25 || !sha(sha(b.subarray(0, 21))).subarray(0, 4).equals(b.subarray(21))) throw new Error("Invalid bitcoin address checksum");
    const key = b.subarray(1, 21).toString("hex");
    if (b[0] === 0) return `76a914${key}88ac`;
    if (b[0] === 5) return `a914${key}87`;
    throw new Error("Only mainnet bitcoin addresses are allowed");
  }
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) throw new Error("Mixed-case bitcoin address");
  const a = address.toLowerCase(), alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  if (!a.startsWith("bc1") || a.length > 90) throw new Error("Only mainnet bitcoin addresses are allowed");
  const data = [...a.slice(3)].map(c => alphabet.indexOf(c));
  if (data.length < 7 || data.some(i => i < 0)) throw new Error("Invalid bitcoin witness address");
  const hrp = [..."bc"].map(c => c.charCodeAt(0)), values = [...hrp.map(n => n >> 5), 0, ...hrp.map(n => n & 31), ...data];
  let chk = 1;
  for (const v of values) { const top = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3][i]!; }
  const version = data[0]!;
  if (version > 16 || (chk >>> 0) !== (version === 0 ? 1 : 0x2bc830a3)) throw new Error("Invalid bitcoin witness checksum");
  let bits = 0, acc = 0; const bytes: number[] = [];
  for (const v of data.slice(1, -6)) { acc = ((acc << 5) | v) & 0xffff; bits += 5; while (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 255); } }
  if (bits >= 5 || ((acc << (8 - bits)) & 255) || bytes.length < 2 || bytes.length > 40 || version === 0 && ![20, 32].includes(bytes.length)) throw new Error("Invalid bitcoin witness program");
  return Buffer.from([version === 0 ? 0 : 0x50 + version, bytes.length, ...bytes]).toString("hex");
}

export type HolderUtxo = { txid: string; vout: number; value: number; height: number };
export async function initializeHolderState(book: BigHolderBook, height: number, hash: string, now: number,
  unspent: (address: string) => Promise<HolderUtxo[]>, old?: HolderState): Promise<HolderState> {
  const coins: Record<string, Coin> = {}; let count = 0;
  for (const label of book.addresses) {
    for (const u of await unspent(label.address)) {
      if (u.height > height) throw new Error("Wallet bootstrap crossed its block anchor; retained prior state");
      const key = `${u.txid}:${u.vout}`;
      if (coins[key]) throw new Error("Duplicate watched output");
      coins[key] = { holder: label.holder, group: label.group as Coin["group"], script: label.script, value: u.value, leftAt: null, hops: 0 };
      if (++count > HOLDER_UTXO_CAP) throw new Error("Watched outputs exceed the 20000-output cap");
    }
  }
  // Followed outputs cannot be rebuilt from the original holder's address endpoint.
  for (const [k, c] of Object.entries(old?.ledger.coins ?? {})) if (!coins[k] && c.leftAt !== null && now - c.leftAt <= 30 * DAY) {
    coins[k] = c; if (++count > HOLDER_UTXO_CAP) throw new Error("Watched outputs exceed the 20000-output cap");
  }
  return holderStateSchema.parse({ version: 1, baselineHeight: height, height, hash,
    checkedAt: new Date(now).toISOString(), bookAt: book.refreshedAt, ledger: { coins, daily: old?.ledger.daily ?? {}, expired: old?.ledger.expired ?? 0 }, undo: [] });
}

export function rewindHolders(state: HolderState, height: number) {
  if (height <= state.baselineHeight) throw new Error("Wallet reorg crosses the bootstrap anchor; full wallet re-check required");
  const prior = state.undo.find(u => u.height === height - 1);
  if (!prior) throw new Error("Wallet reorg exceeds six-block history; full wallet re-check required");
  state.height = prior.height; state.hash = prior.hash; state.ledger = structuredClone(prior.ledger);
  state.undo = state.undo.filter(u => u.height < prior.height);
}

/** Follow all possible descendants. Bitcoin does not assign individual inputs to outputs;
 * downstream amounts are conservative exposure caps, never proof that a holder sold. */
export function applyHolderBlock(state: HolderState, book: BigHolderBook, height: number, block: HolderBlock): string[] {
  if (height <= state.height) return [];
  if (height !== state.height + 1 || block.previousHash !== state.hash) throw new Error("Wallet block gap or reorg; cursor retained");
  const before = { height: state.height, hash: state.hash, ledger: structuredClone(state.ledger) };
  const ledger = structuredClone(state.ledger), wakes: string[] = [], labels = new Map(book.addresses.map(l => [l.script, l])), exchanges = new Map(book.exchanges.map(l => [l.script, l.holder]));
  const date = new Date(block.time * 1000).toISOString().slice(0, 10), at = new Date(block.time * 1000).toLocaleString("en-GB", { timeZone: deskTimeZone(), hour12: false, timeZoneName: "short" });
  for (const [key, c] of Object.entries(ledger.coins)) if (c.leftAt !== null && block.time * 1000 - c.leftAt > 30 * DAY) { delete ledger.coins[key]; ledger.expired++; }
  const delta = (holder: string, value: number) => { const d = ledger.daily[date] ??= {}; d[holder] = (d[holder] ?? 0) + value; };
  for (const tx of block.txs) {
    const spent = new Map<string, Coin[]>();
    for (const i of tx.inputs) { const key = `${i.prevTxid}:${i.index}`, coin = ledger.coins[key]; if (!coin) continue;
      const list = spent.get(coin.holder) ?? []; list.push(coin); spent.set(coin.holder, list); delete ledger.coins[key];
      if (coin.leftAt === null && coin.group === "fund") delta(coin.holder, -coin.value);
    }
    for (const [holder, coins] of spent) {
      const value = coins.reduce((sum, c) => sum + c.value, 0), first = coins[0]!, direct = coins.some(c => c.leftAt === null);
      const self = tx.outputs.reduce((sum, out) => sum + (labels.get(out.script)?.holder === holder ? out.value : 0), 0);
      const external = Math.min(value, Math.max(0, tx.outputs.reduce((n, o) => n + (labels.get(o.script)?.holder === holder ? 0 : o.value), 0)));
      const destinations = [...new Set(tx.outputs.filter(o => o.value > 0 && labels.get(o.script)?.holder !== holder).map(o => exchanges.get(o.script)).filter((v): v is string => !!v))];
      const unknown = tx.outputs.some(o => o.value > 0 && !exchanges.has(o.script) && labels.get(o.script)?.holder !== holder && !o.script.startsWith("6a"));
      const leftAt = Math.min(...coins.map(c => c.leftAt ?? block.time * 1000)), hops = Math.max(...coins.map(c => c.hops)) + 1;
      if (first.group !== "fund" && (direct ? value >= SAT : destinations.length > 0 && hops <= 3)) {
        const moved = direct ? value : Math.min(value, external), amount = (moved / SAT).toLocaleString("en-US", { maximumFractionDigits: 8 });
        const destination = [destinations.length ? `known exchange ${destinations.join(", ")} (deposit, not proof of sale)` : "",
          self ? "internal move to the same holder" : "", unknown ? "new addresses: likely a custody change, not a sale" : ""].filter(Boolean).join("; ") || "no spendable destination identified";
        if (moved > 0) wakes.push(`${holder}: ${direct ? "" : "up to "}${amount} BTC ${direct ? "spent" : `followed exposure reached an exchange ${Math.floor((block.time * 1000 - leftAt) / DAY)} days after leaving`}, block ${height}, ${at}; ${destination}. https://mempool.space/tx/${tx.txid}${direct ? "" : " (Input/output mixing prevents exact attribution; branch exposure caps must not be added.)"}`);
      }
      if (external && hops <= 3) for (let n = 0; n < tx.outputs.length; n++) {
        const out = tx.outputs[n]!;
        if (!out.value || labels.has(out.script) || exchanges.has(out.script) || out.script.startsWith("6a")) continue;
        const key = `${tx.txid}:${n}`;
        // Avoid asserting exclusive ownership after a transaction mixes different labelled holders.
        if (spent.size > 1) continue;
        ledger.coins[key] = { ...first, script: out.script, value: Math.min(out.value, value), leftAt, hops };
      }
    }
    for (let n = 0; n < tx.outputs.length; n++) { const out = tx.outputs[n]!, l = labels.get(out.script); if (!l || !out.value) continue;
      ledger.coins[`${tx.txid}:${n}`] = { holder: l.holder, group: l.group as Coin["group"], script: out.script, value: out.value, leftAt: null, hops: 0 };
      if (l.group === "fund") delta(l.holder, out.value);
    }
    if (Object.keys(ledger.coins).length > HOLDER_UTXO_CAP) throw new Error("Wallet follow set exceeds 20000 outputs; block retained for recheck");
  }
  for (const d of Object.keys(ledger.daily)) if (Date.parse(d) < block.time * 1000 - 35 * DAY) delete ledger.daily[d];
  state.undo = [...state.undo, before].slice(-6); state.height = height; state.hash = block.hash; state.ledger = ledger;
  return wakes;
}

export function holderCoverage(book: BigHolderBook, state?: HolderState) {
  return book.holders.map(h => ({ ...h, labelledBtc: !book.addresses.some(a => a.holder === h.holder) ? 0 : state ? Object.values(state.ledger.coins).filter(c => c.holder === h.holder && c.leftAt === null).reduce((n, c) => n + c.value, 0) / SAT : null,
    addresses: book.addresses.filter(a => a.holder === h.holder).length }));
}

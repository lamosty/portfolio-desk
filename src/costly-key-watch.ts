import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { addressScript } from "./big-holders";
import { ownTerms } from "./config";
import { politeFetch } from "./data/polite-http";
import { notifyLead } from "./level-notify";
import { queueStressWake, takeStressWake, validStressWake, type StressWakeState } from "./stress-wake";
import { logQuietWatch } from "./watch-quiet-log";

const SAT = 100_000_000, MINUTE = 60_000, DAY = 86_400_000;
export const COSTLY_KEY = {
  richMinimum: 10_000 * SAT, outflowLine: 5_000 * SAT, halfBalance: 0.5,
  listAge: DAY, window: DAY, retention: 2 * DAY, stale: 15 * MINUTE, blind: 30 * MINUTE,
  fallbackEvery: 30 * MINUTE, richCap: 80, puzzleCap: 26, candidateCap: 1000,
  batchSize: 100, transactionCap: 512, sampleCap: 600, messageSize: 3000,
  netFall: 0.25, emptied: 0.01, dormantAfter: 90 * DAY,
} as const;
export const COSTLY_KEY_HEADER = "Costly-key watch, bitcoin. Information only; no order is authorized. Judge whether this is an owner moving coins or a thief, then decide whether the owner should hear it and answer the owner in this lead conversation; do not send a phone notification.";
const SUBJECT = "costly-key", FILE = "costly-key-watch.json";
export const PUZZLE_FUNDING = "08389f34c98c606322740c0be6a7125d9860bb8d5cb182c02f98461e5fa6cd15";
const RISQ = "https://bitcoin-risq-list.projecteleven.com/api/btc-at-risk/addresses";
const BLOCKSTREAM = "https://blockstream.info/api", MEMPOOL = "https://mempool.space/api";
const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const clock = z.number().int().nonnegative();
const address = z.string().min(14).max(90);
const totalsSchema = z.object({ balance: amount, received: amount, spent: amount, transactions: clock });
export type CostlyTotals = z.infer<typeof totalsSchema>;
const destinationSchema = z.object({ address: z.string().max(100), amount });
const spendSchema = z.object({
  id: z.string().max(90), firstSeen: clock, confirmed: z.boolean(), block: clock.optional(),
  net: amount, inputs: amount, destinations: z.array(destinationSchema).max(3), otherCount: clock,
  otherAmount: amount, fromBalance: z.boolean().optional(), countedNet: amount.optional(),
});
export type CostlySpend = z.infer<typeof spendSchema>;
const rowSchema = z.object({
  address, label: z.string().max(100), kind: z.enum(["rich", "puzzle"]), bits: clock.optional(),
  source: z.enum(["risq", "extra", "puzzle"]), checkedBalance: amount,
  totals: totalsSchema.optional(), observedAt: clock.optional(),
  samples: z.array(z.object({ at: clock, balance: amount })).max(COSTLY_KEY.sampleCap),
  spends: z.array(spendSchema).max(COSTLY_KEY.transactionCap),
  sinceWake: amount, lastWakeAt: clock.optional(),
  lastSpendAt: clock.optional(), sent: z.object({ at: clock, balance: amount, emptied: z.boolean() }).optional(),
});
export type CostlyAddress = z.infer<typeof rowSchema>;
export type ListReport = { candidates: number; rich: number; puzzles: number[]; invalid: number; small: number; unexposed: number; trimmed: number };
const reportSchema = z.object({ candidates: clock, rich: clock, puzzles: z.array(clock).max(26), invalid: clock, small: clock, unexposed: clock, trimmed: clock });
const stateSchema = z.object({
  version: z.literal(1), startedAt: clock, lastAttemptAt: clock, lastSuccessAt: z.string().datetime().optional(),
  listAt: clock.optional(), listReport: reportSchema.optional(),
  addresses: z.array(rowSchema).max(COSTLY_KEY.richCap + COSTLY_KEY.puzzleCap),
  fallbackAt: clock.optional(), blind: z.boolean(), crossed: z.array(clock).max(100),
  limiter: z.custom<StressWakeState>(validStressWake).refine(s => Object.keys(s).every(k => k === SUBJECT)
    && Object.values(s).every(v => v.sent.length <= 3)),
});
export type CostlyState = z.infer<typeof stateSchema>;
export const emptyCostlyState = (now: number): CostlyState => ({ version: 1, startedAt: now, lastAttemptAt: now, addresses: [], blind: false, crossed: [], limiter: {} });

export function readCostlyState(root: string, now: number): CostlyState {
  if (!existsSync(join(root, FILE))) return emptyCostlyState(now);
  try { return stateSchema.parse(JSON.parse(readFileSync(join(root, FILE), "utf8"))); }
  catch { throw new Error("Saved costly-key state is invalid; it has not been reset."); }
}
function save(root: string, state: CostlyState) {
  const body = JSON.stringify(stateSchema.parse(state));
  mkdirSync(root, { recursive: true });
  const target = join(root, FILE), temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, body, { mode: 0o600 }); renameSync(temporary, target);
}

const statsSchema = z.object({ funded_txo_sum: amount, spent_txo_sum: amount, spent_txo_count: clock, tx_count: clock });
const chainSchema = z.object({ chain_stats: statsSchema, mempool_stats: statsSchema });
export type CostlyChainTotals = z.infer<typeof chainSchema>;
const outputSchema = z.object({ scriptpubkey_address: address.optional(), scriptpubkey: z.string().max(10000), value: amount });
const txSchema = z.object({ txid: z.string().regex(/^[0-9a-f]{64}$/),
  vin: z.array(z.object({ prevout: outputSchema.nullable().optional() })).max(20000),
  vout: z.array(outputSchema).max(20000),
  status: z.object({ confirmed: z.boolean(), block_height: clock.optional(), block_time: clock.optional() }),
});
export type CostlyTransaction = z.infer<typeof txSchema>;
export type CostlySources = {
  candidates(): Promise<{ address: string; label?: string }[]>;
  chain(address: string, blockstreamOnly?: boolean): Promise<CostlyChainTotals>;
  funding(): Promise<CostlyTransaction>;
  batch(addresses: string[]): Promise<Record<string, CostlyTotals>>;
  recent(address: string): Promise<CostlyTransaction[]>;
};

/** Host failures apply for the rest of this run, including the daily list check. */
export function costlySources(signal: AbortSignal, request: typeof fetch = politeFetch): CostlySources {
  const failed = new Set<string>();
  async function json(url: string) {
    const r = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]) });
    if (!r.ok) { void r.body?.cancel(); throw new Error(`Costly-key source HTTP ${r.status}.`); }
    const text = await r.text();
    if (text.length > 12_000_000) throw new Error("Costly-key source response exceeds its size bound.");
    return JSON.parse(text) as unknown;
  }
  async function esplora<T>(path: string, parse: (value: unknown) => T, mempoolFirst = false, onlyBlockstream = false): Promise<T> {
    const hosts = onlyBlockstream ? [BLOCKSTREAM] : mempoolFirst ? [MEMPOOL, BLOCKSTREAM] : [BLOCKSTREAM, MEMPOOL];
    for (const host of hosts) {
      if (failed.has(host)) continue;
      try { return parse(await json(host + path)); }
      catch { failed.add(host); }
    }
    throw new Error(onlyBlockstream ? "Blockstream totals unavailable; retained the previous sweep." : "Both Esplora hosts unavailable; retained the previous reading.");
  }
  return {
    async candidates() {
      if (!ownTerms("project-eleven")) return [];
      const rows: { address: string; label?: string }[] = [];
      let cursor = "0";
      while (rows.length < COSTLY_KEY.candidateCap) {
        const page = z.object({ data: z.array(z.object({ address: z.string().max(200), balance: z.string().regex(/^\d+$/), label: z.string().max(100).optional() })).max(100), newLastId: z.string().nullable() })
          .parse(await json(`${RISQ}?lastId=${encodeURIComponent(cursor)}`));
        // The published richest-first snapshot shortlists candidates only. The chain decides inclusion.
        rows.push(...page.data.filter(r => Number(r.balance) > COSTLY_KEY.richMinimum).map(r => ({ address: r.address, label: r.label })));
        if (!page.data.length || page.data.some(r => Number(r.balance) <= COSTLY_KEY.richMinimum) || !page.newLastId) return rows;
        if (page.newLastId === cursor) throw new Error("Project Eleven's candidate cursor did not advance.");
        cursor = page.newLastId;
      }
      throw new Error("Project Eleven candidate list exceeds the bounded daily check.");
    },
    chain(a, only = false) { return esplora(`/address/${encodeURIComponent(a)}`, v => chainSchema.parse(v), false, only); },
    funding() { return esplora(`/tx/${PUZZLE_FUNDING}`, v => txSchema.parse(v)); },
    recent(a) { return esplora(`/address/${encodeURIComponent(a)}/txs`, v => z.array(txSchema).max(100).parse(v), true); },
    async batch(addresses) {
      const all: Record<string, CostlyTotals> = {};
      for (let i = 0; i < addresses.length; i += COSTLY_KEY.batchSize) {
        const chunk = addresses.slice(i, i + COSTLY_KEY.batchSize);
        const raw = z.record(z.string(), z.object({ final_balance: amount, n_tx: clock, total_received: amount }))
          .parse(await json(`https://blockchain.info/balance?active=${chunk.join("|")}`));
        for (const a of chunk) {
          const v = raw[a];
          if (!v || v.total_received < v.final_balance) throw new Error("Batch balance coverage is incomplete.");
          all[a] = { balance: v.final_balance, received: v.total_received, spent: v.total_received - v.final_balance, transactions: v.n_tx };
        }
      }
      return all;
    },
  };
}

function combined(v: CostlyChainTotals): CostlyTotals {
  const received = v.chain_stats.funded_txo_sum + v.mempool_stats.funded_txo_sum;
  const spent = v.chain_stats.spent_txo_sum + v.mempool_stats.spent_txo_sum;
  return totalsSchema.parse({ balance: received - spent, received, spent, transactions: v.chain_stats.tx_count + v.mempool_stats.tx_count });
}
export async function refreshCostlyList(state: CostlyState, sources: CostlySources, extra: { address: string; label?: string }[], now: number, time = () => now, quiet?: string[]) {
  const candidates = new Map((await sources.candidates()).map(c => [c.address, { ...c, source: "risq" as "risq" | "extra" }]));
  for (const c of extra) {
    const old = candidates.get(c.address);
    if (!old) candidates.set(c.address, { ...c, source: "extra" });
    else if (!old.label) old.label = c.label;
  }
  if (candidates.size > COSTLY_KEY.candidateCap) throw new Error("Costly-key candidates exceed the bounded daily check.");
  const report: ListReport = { candidates: candidates.size, rich: 0, puzzles: [], invalid: 0, small: 0, unexposed: 0, trimmed: 0 };
  const rows: CostlyAddress[] = [];
  const checkedScripts = new Set<string>();
  const enrollments = new Map<string, { stats: CostlyChainTotals; at: number }>();
  function row(a: string, label: string, kind: CostlyAddress["kind"], source: CostlyAddress["source"], stats: CostlyChainTotals, bits?: number): CostlyAddress {
    const previous = state.addresses.find(r => r.address === a);
    if (!previous?.totals) enrollments.set(a, { stats, at: time() });
    return { ...(previous ?? { samples: [], spends: [], sinceWake: 0 }), address: a, label: label.slice(0, 100), kind, source,
      checkedBalance: stats.chain_stats.funded_txo_sum - stats.chain_stats.spent_txo_sum, ...(bits ? { bits } : {}) };
  }
  for (const c of candidates.values()) {
    let script: string;
    try { script = addressScript(c.address); } catch { report.invalid++; continue; }
    if (checkedScripts.has(script)) continue;
    checkedScripts.add(script);
    const a = /^bc1/i.test(c.address) ? c.address.toLowerCase() : c.address;
    const v = await sources.chain(a), balance = v.chain_stats.funded_txo_sum - v.chain_stats.spent_txo_sum;
    if (balance <= COSTLY_KEY.richMinimum) { report.small++; continue; }
    if (!script.startsWith("5120") && !/^(?:21|41)[a-f0-9]+ac$/.test(script) && !v.chain_stats.spent_txo_count) { report.unexposed++; continue; }
    rows.push(row(a, c.label ?? "", "rich", c.source, v));
  }
  rows.sort((a, b) => b.checkedBalance - a.checkedBalance);
  report.trimmed = Math.max(0, rows.length - COSTLY_KEY.richCap); rows.splice(COSTLY_KEY.richCap); report.rich = rows.length;
  const funding = await sources.funding();
  if (funding.txid !== PUZZLE_FUNDING || !funding.status.confirmed || funding.vout.length !== 256) throw new Error("Puzzle funding transaction failed its 256-output chain check.");
  for (let bits = 135; bits <= 160; bits++) {
    const output = funding.vout[bits - 1]!, a = output.scriptpubkey_address;
    if (!a || addressScript(a) !== output.scriptpubkey) throw new Error("Puzzle funding address does not match its output script.");
    const v = await sources.chain(a), balance = v.chain_stats.funded_txo_sum - v.chain_stats.spent_txo_sum;
    if (v.chain_stats.spent_txo_count > 0 && balance > 0) {
      const duplicate = rows.findIndex(r => r.address === a); if (duplicate >= 0) rows.splice(duplicate, 1);
      rows.push(row(a, `Puzzle ${bits} bits`, "puzzle", "puzzle", v, bits)); report.puzzles.push(bits);
    }
  }
  report.rich = rows.filter(r => r.kind === "rich").length;
  const lines: string[] = [], labels = new Map(rows.filter(r => r.label).map(r => [r.address, r.label]));
  for (const r of rows) {
    const enrolled = enrollments.get(r.address); if (!enrolled) continue;
    const { stats, at } = enrolled, c = stats.chain_stats, balance = c.funded_txo_sum - c.spent_txo_sum;
    r.totals = { balance, received: c.funded_txo_sum, spent: c.spent_txo_sum, transactions: c.tx_count };
    r.observedAt = at; r.samples = [{ at, balance }];
    const pending = stats.mempool_stats.spent_txo_count ? (await sources.recent(r.address)).filter(tx => !tx.status.confirmed) : [];
    let baseline = combined(stats);
    if (stats.mempool_stats.spent_txo_count) {
      const received = c.funded_txo_sum + pending.reduce((sum, tx) => sum + tx.vout.reduce((v, o) => v + (o.scriptpubkey_address === r.address ? o.value : 0), 0), 0);
      const spent = c.spent_txo_sum + pending.reduce((sum, tx) => sum + tx.vin.reduce((v, i) => v + (i.prevout?.scriptpubkey_address === r.address ? i.prevout.value : 0), 0), 0);
      baseline = totalsSchema.parse({ balance: received - spent, received, spent, transactions: c.tx_count + pending.length });
    }
    lines.push(...observeCostlyAddress(r, baseline, pending, at, labels, quiet));
  }
  state.addresses = rows; state.listAt = now; state.listReport = report;
  return { report, lines };
}

export function costlySpend(a: string, tx: CostlyTransaction, now: number): CostlySpend | undefined {
  const inputs = tx.vin.reduce((sum, i) => sum + (i.prevout?.scriptpubkey_address === a ? i.prevout.value : 0), 0);
  if (!inputs) return;
  const change = tx.vout.reduce((sum, o) => sum + (o.scriptpubkey_address === a ? o.value : 0), 0);
  const destinations = new Map<string, { amount: number; count: number }>(); let otherCount = 0, otherAmount = 0;
  for (const o of tx.vout) {
    if (o.scriptpubkey_address === a) continue;
    if (!o.scriptpubkey_address) { otherCount++; otherAmount += o.value; continue; }
    const old = destinations.get(o.scriptpubkey_address) ?? { amount: 0, count: 0 };
    destinations.set(o.scriptpubkey_address, { amount: old.amount + o.value, count: old.count + 1 });
  }
  const sorted = [...destinations].map(([address, value]) => ({ address, ...value })).sort((x, y) => y.amount - x.amount);
  for (const d of sorted.slice(3)) { otherCount += d.count; otherAmount += d.amount; }
  return spendSchema.parse({ id: tx.txid, firstSeen: now, confirmed: tx.status.confirmed, block: tx.status.block_height,
    net: Math.max(0, inputs - change), inputs, destinations: sorted.slice(0, 3).map(({ address, amount }) => ({ address, amount })), otherCount, otherAmount });
}
const btc = (n: number) => `${(n / SAT).toLocaleString("en-GB", { maximumFractionDigits: 8 })} BTC`;
function wakeLine(row: CostlyAddress, spend: CostlySpend, rolling: number, labels: Map<string, string>) {
  const where = spend.destinations.map(d => `${d.address}${labels.get(d.address) ? " (" + labels.get(d.address) + ")" : ""}: ${btc(d.amount)}`).join("; ");
  return `${row.label ? row.label + ": " : ""}${row.address}. ${btc(spend.net)} ${spend.fromBalance ? "from the fall in balance" : "net outflow in transaction " + spend.id}; ${btc(rolling)} over 24 hours${spend.countedNet === undefined ? "" : "; this transaction adds " + btc(spend.countedNet) + " from the fall in balance"}; ${spend.fromBalance ? "confirmation unavailable" : spend.confirmed ? "confirmed in block " + spend.block : "unconfirmed"}; ${btc(row.totals!.balance)} left. ${where ? "Destinations: " + where + ". " : ""}${spend.otherCount} other outputs, ${btc(spend.otherAmount)}.`;
}

const MERGE_AGE = 180 * MINUTE;
function mergeSettled(spends: CostlySpend[], eligible: (s: CostlySpend) => boolean): CostlySpend[] {
  const groups = new Map<number, CostlySpend[]>();
  for (const s of spends) if ((s.confirmed || s.fromBalance) && eligible(s)) groups.set(s.firstSeen, [...(groups.get(s.firstSeen) ?? []), s]);
  const merged: CostlySpend[] = [];
  for (const s of spends) {
    const group = groups.get(s.firstSeen);
    if (!group?.includes(s) || group.length === 1) { merged.push(s); continue; }
    if (group[0] !== s) continue;
    merged.push({ id: `sum:${s.firstSeen}`, firstSeen: s.firstSeen, confirmed: true, net: group.reduce((sum, g) => sum + (g.countedNet ?? g.net), 0),
      inputs: group.reduce((sum, g) => sum + g.inputs, 0), destinations: [], otherCount: 0, otherAmount: 0 });
  }
  return merged;
}
/**
 * Brings a busy address's stored spends down to `room` without changing its outflow over the window.
 * After a spend is stored, only its id (to recognise a transaction listed again), its first-seen time, its
 * counted amount and, for a listed id, its confirmation are read; the rolling sum and the wake reset read only
 * the first-seen time and the counted amount, which a merge by first-seen time keeps. A transaction listed
 * again without its id counts as new only when its block time is at or after the previous observation, and a
 * block's time runs at most two hours ahead of the clock, so a spend confirmed when first seen is safe to merge
 * after three hours. A spend that confirmed late, or one merged regardless of age, can be listed again as new;
 * the clamp to the real fall in balance then keeps the counted outflow within what left the address.
 * Unconfirmed spends are never dropped or merged.
 */
export function compactCostlySpends(spends: CostlySpend[], room: number, now: number): CostlySpend[] {
  const kept = spends.filter(s => !((s.confirmed || s.fromBalance) && s.firstSeen <= now - COSTLY_KEY.window));
  if (kept.length <= room) return kept;
  const older = mergeSettled(kept, s => s.firstSeen < now - MERGE_AGE);
  return older.length <= room ? older : mergeSettled(older, () => true);
}

export function observeCostlyAddress(row: CostlyAddress, totals: CostlyTotals, recent: CostlyTransaction[], now: number, labels = new Map<string, string>(), quiet?: string[]): string[] {
  if (row.sent && now - row.sent.at >= COSTLY_KEY.window) row.sent = undefined;
  const old = row.totals, previousAt = row.observedAt ?? now, lines: string[] = [];
  row.spends = row.spends.filter(s => s.firstSeen > now - COSTLY_KEY.retention);
  row.samples = row.samples.filter(s => s.at >= now - COSTLY_KEY.retention).slice(-(COSTLY_KEY.sampleCap - 1));
  const settled = row.samples.filter(s => s.at <= now - COSTLY_KEY.window).at(-1), full = settled !== undefined, boundary = settled ?? row.samples[0];
  const startBalance = boundary?.balance ?? old?.balance ?? totals.balance;
  const fresh: CostlySpend[] = [];
  const newCount = old ? Math.max(1, totals.transactions - old.transactions) : 0;
  for (const [index, tx] of recent.entries()) {
    const known = row.spends.find(s => s.id === tx.txid);
    if (known) { known.confirmed = tx.status.confirmed; known.block = tx.status.block_height; continue; }
    if (!old || fresh.some(s => s.id === tx.txid)) continue;
    if (tx.status.confirmed ? (tx.status.block_time ?? 0) * 1000 < previousAt : index >= newCount) continue;
    const spend = costlySpend(row.address, tx, now); if (spend) fresh.push(spend);
  }
  if (old) {
    const knownInputs = fresh.reduce((sum, s) => sum + s.inputs, 0), knownNet = fresh.reduce((sum, s) => sum + s.net, 0);
    if (knownInputs > Math.max(0, totals.spent - old.spent)) {
      let left = Math.max(0, old.balance - totals.balance);
      for (const s of fresh) { s.countedNet = Math.min(s.net, left); left -= s.countedNet; }
    }
    const missing = Math.max(0, old.balance - totals.balance - knownNet);
    if (missing > 0 && (totals.spent - old.spent > knownInputs || totals.transactions - old.transactions > recent.length)) {
      fresh.push({ id: `balance:${now}`, firstSeen: now, confirmed: false, net: missing, inputs: 0, destinations: [], otherCount: 0, otherAmount: 0, fromBalance: true });
    }
  }
  // A spend list that reaches back past the dormant period without an earlier spend shows dormancy; a shorter one
  // with no spend known before shows nothing either way.
  let dormant = false, unknown = false;
  if (row.kind === "rich" && fresh.length) {
    const ids = new Set(fresh.map(s => s.id)), at = (tx: CostlyTransaction) => tx.status.confirmed && tx.status.block_time !== undefined ? tx.status.block_time * 1000 : now;
    const spent = recent.filter(tx => !ids.has(tx.txid) && tx.vin.some(i => i.prevout?.scriptpubkey_address === row.address && i.prevout.value > 0)).map(at);
    const times = [...(row.lastSpendAt === undefined ? [] : [row.lastSpendAt]), ...row.spends.map(s => s.firstSeen), ...spent];
    const listed = recent.filter(tx => tx.status.confirmed && tx.status.block_time !== undefined).map(at);
    if (times.length) dormant = now - Math.max(...times) >= COSTLY_KEY.dormantAfter;
    else if (listed.length && now - Math.min(...listed) >= COSTLY_KEY.dormantAfter) dormant = true;
    else unknown = true;
    row.lastSpendAt = now;
  }
  const room = COSTLY_KEY.transactionCap - fresh.length;
  if (row.spends.length > room) row.spends = compactCostlySpends(row.spends, room, now);
  if (row.spends.length > room) throw new Error("Costly-key transaction retention is full; address check incomplete.");
  row.spends.push(...fresh); row.totals = totals; row.observedAt = now; row.samples.push({ at: now, balance: totals.balance });
  if (row.lastWakeAt !== undefined && !row.spends.some(s => s.firstSeen > now - COSTLY_KEY.window && s.firstSeen <= row.lastWakeAt!)) row.lastWakeAt = undefined;
  row.sinceWake += fresh.reduce((sum, s) => sum + (s.countedNet ?? s.net), 0);
  const rolling = row.spends.filter(s => s.firstSeen > now - COSTLY_KEY.window).reduce((sum, s) => sum + (s.countedNet ?? s.net), 0);
  if (row.kind === "puzzle") for (const s of fresh) lines.push(wakeLine(row, s, rolling, labels));
  else if (fresh.length) {
    const outflow = (rolling > COSTLY_KEY.outflowLine || totals.balance < COSTLY_KEY.richMinimum && rolling > startBalance * COSTLY_KEY.halfBalance)
      && (row.lastWakeAt === undefined || row.sinceWake >= COSTLY_KEY.outflowLine);
    if (outflow) { row.lastWakeAt = now; row.sinceWake = 0; }
    const fall = startBalance > 0 && startBalance - totals.balance > startBalance * COSTLY_KEY.netFall;
    const emptied = startBalance > 0 && totals.balance < startBalance * COSTLY_KEY.emptied, holds = emptied || dormant || fall;
    const due = !row.sent || totals.balance < row.sent.balance * (1 - COSTLY_KEY.netFall) || emptied && !row.sent.emptied;
    const change = startBalance > 0 ? `: ${totals.balance < startBalance ? "down" : "up"} ${(Math.abs(totals.balance - startBalance) / startBalance * 100).toFixed(1)}%` : "";
    const text = `${wakeLine(row, fresh.at(-1)!, rolling, labels)} Balance ${full ? "24 hours ago" : "at the first reading"} ${btc(startBalance)}, now ${btc(totals.balance)}${change}.`;
    if (holds && due) {
      lines.push(`${text} Sent: ${emptied ? "the address was emptied" : dormant ? "the address had not spent for at least 90 days" : `the balance fell by more than 25% ${full ? "in 24 hours" : "since the first reading"}`}.`);
      row.sent = { at: now, balance: totals.balance, emptied };
    } else {
      const parts = [...(outflow ? [holds ? "already reported within 24 hours and the balance has not fallen a further 25% since"
        : "the 24-hour outflow passed the line without a net fall above 25%, an emptied address or a dormant one"] : []),
        ...(unknown ? ["first spend seen from this address, and whether it had been dormant could not be read"] : [])];
      if (parts.length) quiet?.push(`${text} Not sent: ${parts.join("; ")}.`);
    }
  }
  return lines;
}

export function costlyKeyLine(root: string, now = Date.now()): string {
  try {
    if (!existsSync(join(root, FILE))) return "Costly-key watch: not started.";
    const state = readCostlyState(root, now), rich = state.addresses.filter(r => r.kind === "rich").length, puzzles = state.addresses.length - rich;
    const last = state.lastSuccessAt, age = last ? now - Date.parse(last) : Infinity;
    return `Costly-key watch: ${rich} rich and ${puzzles} puzzle addresses; ${last ? age > COSTLY_KEY.stale ? "stale since " + last : "last complete check " + last : "no complete check yet"}; list chain-checked ${state.listAt === undefined ? "not yet" : new Date(state.listAt).toISOString()}; ${state.crossed.some(t => t > now - COSTLY_KEY.window) ? "a wake line crossed in the last 24 hours" : "no wake line crossed in the last 24 hours"}.`;
  } catch { return "Costly-key watch: saved check unavailable."; }
}

export const costlyKeyLeadTransport = (link: string) => (text: string, signal: AbortSignal) => notifyLead(link, text, COSTLY_KEY_HEADER, signal);
type Delivery = "accepted" | "failed" | "uncertain";
export async function runCostlyKeyWatch(options: { root: string; signal: AbortSignal; now?: () => number; dryRun?: boolean; refresh?: boolean;
  sources?: CostlySources; lead?: (text: string, signal: AbortSignal) => Promise<Delivery> }) {
  const time = options.now ?? Date.now, started = time(), state = readCostlyState(options.root, started), sources = options.sources ?? costlySources(options.signal);
  const errors: string[] = [], lines: string[] = [], quiet: string[] = [];
  let queuedLines = 0;
  const queueLines = () => {
    state.crossed = state.crossed.slice(-100);
    state.limiter = queueStressWake(state.limiter, SUBJECT, lines.slice(queuedLines)); queuedLines = lines.length;
  };
  state.lastAttemptAt = started; state.crossed = state.crossed.filter(t => t > started - COSTLY_KEY.window);
  const checkBlind = (at: number) => {
    if (!state.blind && at - (state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : state.startedAt) >= COSTLY_KEY.blind) {
      lines.push(`Costly-key watch blind at ${new Date(at).toISOString()}: no complete address check for 30 minutes. Last complete check: ${state.lastSuccessAt ?? "none since startup"}.`);
      state.blind = true;
    }
  };
  checkBlind(started);
  if (options.refresh || state.listAt === undefined || started - state.listAt >= COSTLY_KEY.listAge) {
    try {
      const extraFile = join(options.root, "costly-key-extra.json");
      const extra = existsSync(extraFile) ? z.array(z.object({ address: z.string().max(200), label: z.string().max(100) })).max(COSTLY_KEY.candidateCap)
        .parse(JSON.parse(readFileSync(extraFile, "utf8"))) : [];
      const { report, lines: enrolled } = await refreshCostlyList(state, sources, extra, started, time, quiet);
      state.listAt = time();
      lines.push(...enrolled); if (enrolled.length) state.crossed.push(time());
      if (report.trimmed) lines.push(`Costly-key list: retained the richest ${COSTLY_KEY.richCap}; ${report.trimmed} other qualifying rich addresses exceed the watch cap.`);
    } catch { errors.push("Daily list check incomplete; the saved list and its chain-check date remain in use."); }
  }
  let totals: Record<string, CostlyTotals> | undefined, complete = state.listAt !== undefined;
  try {
    if (!complete) throw new Error("No chain-checked list is available yet.");
    try { totals = await sources.batch(state.addresses.map(r => r.address)); }
    catch {
      if (state.fallbackAt !== undefined && time() - state.fallbackAt < COSTLY_KEY.fallbackEvery) throw new Error("Batch unavailable; the 30-minute Blockstream fallback is not due yet.");
      state.fallbackAt = time();
      queueLines();
      if (!options.dryRun) save(options.root, state);
      totals = {};
      for (const row of state.addresses) totals[row.address] = combined(await sources.chain(row.address, true));
    }
    const labels = new Map(state.addresses.filter(r => r.label).map(r => [r.address, r.label]));
    for (const row of state.addresses) {
      const next = totals[row.address]; if (!next) throw new Error("Address totals coverage is incomplete.");
      try {
        const changed = row.totals && (next.spent > row.totals.spent || next.balance < row.totals.balance);
        const recent = changed ? await sources.recent(row.address) : [];
        const observedAt = time(), wakes = observeCostlyAddress(row, next, recent, observedAt, labels, quiet); lines.push(...wakes);
        if (wakes.length) state.crossed.push(observedAt);
      } catch (e) {
        if (options.signal.aborted) throw e;
        complete = false;
        const message = e instanceof Error ? e.message : "Costly-key address check incomplete.";
        if (!errors.includes(message)) errors.push(message);
      }
    }
  } catch (e) { complete = false; errors.push(e instanceof Error ? e.message : "Costly-key sweep incomplete."); }
  const now = time();
  if (complete) { state.lastSuccessAt = new Date(now).toISOString(); state.blind = false; }
  else checkBlind(now);
  queueLines();
  const queued = state.limiter[SUBJECT]!, batch: string[] = []; let size = 0;
  for (const line of queued.queued) { if (size + line.length + 1 > COSTLY_KEY.messageSize) break; batch.push(line); size += line.length + 1; }
  const remainder = queued.queued.slice(batch.length), before = structuredClone(state.limiter);
  const taken: { state: StressWakeState; message?: string } = options.signal.aborted ? { state: { [SUBJECT]: { ...queued, queued: batch } } }
    : takeStressWake({ [SUBJECT]: { ...queued, queued: batch } }, SUBJECT, now);
  state.limiter = taken.state;
  state.limiter[SUBJECT]!.queued.push(...remainder);
  if (!options.dryRun) logQuietWatch(options.root, "costly-key", quiet, now);
  if (!options.dryRun) save(options.root, state);
  let delivery: Delivery | undefined;
  if (taken.message && !options.dryRun) {
    delivery = options.lead ? await options.lead(taken.message, options.signal).catch(() => "uncertain" as const) : "failed";
    if (delivery === "failed") { state.limiter = before; save(options.root, state); }
  }
  return { state, complete, errors, lines, quiet, wouldSend: taken.message, delivery };
}

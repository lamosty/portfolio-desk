import "./fixtures/scoring-config";
import { config } from "../src/config";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addressScript } from "../src/big-holders";
import { COSTLY_KEY, PUZZLE_FUNDING, compactCostlySpends, costlyKeyLine, costlySources, costlySpend, emptyCostlyState, observeCostlyAddress,
  readCostlyState, refreshCostlyList, runCostlyKeyWatch, type CostlyAddress, type CostlyChainTotals, type CostlySources,
  type CostlySpend, type CostlyTotals, type CostlyTransaction } from "../src/costly-key-watch";

const SAT = 100_000_000, T = Date.parse("2026-01-03T12:00:00Z"), FIVE = 300_000;
function address(n: number) {
  const hash = (b: Uint8Array) => createHash("sha256").update(b).digest();
  const body = Buffer.concat([Buffer.from([0]), hash(Buffer.from(`Fictional costly-key fixture ${n}`)).subarray(0, 20)]);
  const bytes = Buffer.concat([body, hash(hash(body)).subarray(0, 4)]);
  let value = BigInt(`0x${bytes.toString("hex")}`), encoded = "";
  while (value) { encoded = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[Number(value % 58n)] + encoded; value /= 58n; }
  return "1".repeat(bytes.findIndex(b => b !== 0)) + encoded;
}
const A = address(1), B = address(2), C = address(3);
const output = (a: string, value: number) => ({ scriptpubkey_address: a, scriptpubkey: addressScript(a), value });
function transaction(net: number, id = 1, from = A, change = 0, confirmed = false): CostlyTransaction {
  return { txid: id.toString(16).padStart(64, "0"), vin: [{ prevout: output(from, net + change) }],
    vout: [...(change ? [output(from, change)] : []), output(B, Math.max(0, net - 1))],
    status: confirmed ? { confirmed: true, block_height: 100, block_time: T / 1000 } : { confirmed: false } };
}
function totals(balance = 30_000 * SAT, spent = 0, transactions = 1): CostlyTotals {
  return { balance, received: balance + spent, spent, transactions };
}
function row(kind: "rich" | "puzzle" = "rich", a = A, balance = 30_000 * SAT): CostlyAddress {
  return { address: a, label: "Fictional address", kind, source: kind === "puzzle" ? "puzzle" : "risq", checkedBalance: 30_000 * SAT,
    totals: totals(balance), observedAt: T - FIVE, samples: [{ at: T - FIVE, balance }], spends: [], sinceWake: 0 };
}
function chain(balance: number, spends = 0): CostlyChainTotals {
  return { chain_stats: { funded_txo_sum: balance, spent_txo_sum: 0, spent_txo_count: spends, tx_count: spends + 1 },
    mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0, spent_txo_count: 0, tx_count: 0 } };
}
function funding(): CostlyTransaction {
  return { txid: PUZZLE_FUNDING, vin: [], vout: Array.from({ length: 256 }, (_, i) => output(address(1000 + i + 1), i + 1)), status: { confirmed: true, block_height: 1 } };
}
function sources(overrides: Partial<CostlySources> = {}): CostlySources {
  return { candidates: async () => [], chain: async () => chain(100), funding: async () => funding(),
    batch: async addresses => Object.fromEntries(addresses.map(a => [a, totals()])), recent: async () => [], ...overrides };
}
function saved(rows: CostlyAddress[] = [row()]) {
  const root = mkdtempSync(join(tmpdir(), "costly-key-")), state = emptyCostlyState(T);
  state.listAt = T; state.addresses = rows;
  writeFileSync(join(root, "costly-key-watch.json"), JSON.stringify(state));
  return { root, state };
}
const signal = () => new AbortController().signal;

test("just under the old outflow line logs nothing for it and just over it logs one quiet line", () => {
  const r = row(), quiet: string[] = [];
  expect(observeCostlyAddress(r, totals(25_001 * SAT, 4_999 * SAT, 2), [transaction(4_999 * SAT)], T, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(1); expect(quiet[0]).not.toContain("outflow passed the line");
  const lines = observeCostlyAddress(r, totals(24_999 * SAT, 5_001 * SAT, 3), [transaction(2 * SAT, 2)], T + FIVE, undefined, quiet);
  expect(lines).toHaveLength(0); expect(quiet).toHaveLength(2); expect(quiet[1]).toContain("5,001 BTC over 24 hours");
  expect(quiet[1]).toContain("Not sent: the 24-hour outflow passed the line without a net fall above 25%, an emptied address or a dormant one.");
});

test("change returned to the watched address is excluded from net outflow", () => {
  const tx = transaction(3_000 * SAT, 1, A, 7_000 * SAT), r = row();
  expect(costlySpend(A, tx, T)?.net).toBe(3_000 * SAT);
  expect(observeCostlyAddress(r, totals(27_000 * SAT, 10_000 * SAT, 2), [tx], T)).toHaveLength(0);
  expect(r.spends[0]?.destinations.some(d => d.address === A)).toBe(false);
});

test("a spend first seen unconfirmed is counted once when it confirms", () => {
  const r = row(), tx = transaction(8_000 * SAT), next = totals(22_000 * SAT, 8_000 * SAT, 2);
  expect(observeCostlyAddress(r, next, [tx], T)).toHaveLength(1);
  expect(observeCostlyAddress(r, next, [{ ...tx, status: { confirmed: true, block_height: 100, block_time: T / 1000 } }], T + FIVE)).toHaveLength(0);
  expect(r.spends).toHaveLength(1); expect(r.spends[0]).toMatchObject({ confirmed: true, block: 100, net: 8_000 * SAT });
});

test("a repeated quiet outflow line needs a further 5,000 BTC", () => {
  const r = row(), quiet: string[] = [];
  expect(observeCostlyAddress(r, totals(30_000 * SAT, 6_000 * SAT, 2), [transaction(6_000 * SAT)], T, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(1);
  expect(observeCostlyAddress(r, totals(30_000 * SAT, 10_999 * SAT, 3), [transaction(4_999 * SAT, 2)], T + FIVE, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(1);
  expect(observeCostlyAddress(r, totals(30_000 * SAT, 11_000 * SAT, 4), [transaction(SAT, 3)], T + 2 * FIVE, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(2); expect(quiet[1]).toContain("11,000 BTC over 24 hours");
});

test("a replacement spending the same amount of inputs does not double the rolling outflow", () => {
  const r = row();
  expect(observeCostlyAddress(r, totals(27_000 * SAT, 10_000 * SAT, 2), [transaction(3_000 * SAT, 1, A, 7_000 * SAT)], T)).toHaveLength(0);
  const lines = observeCostlyAddress(r, totals(26_999 * SAT, 10_000 * SAT, 2), [transaction(3_001 * SAT, 2, A, 6_999 * SAT)], T + FIVE);
  expect(lines).toHaveLength(0); expect(r.spends[1]).toMatchObject({ net: 3_001 * SAT, countedNet: SAT });
});

test("half the starting balance below 10,000 BTC now only logs, and a net fall still sends", () => {
  const quiet: string[] = [], refilled = row("rich", A, 6_000 * SAT), r = row("rich", A, 6_000 * SAT);
  expect(observeCostlyAddress(refilled, totals(4_600 * SAT, 3_001 * SAT, 2), [transaction(3_001 * SAT)], T, undefined, quiet)).toHaveLength(0);
  expect(quiet[0]).toContain("Not sent: the 24-hour outflow passed the line"); expect(refilled.lastWakeAt).toBe(T);
  expect(observeCostlyAddress(r, totals(2_999 * SAT, 3_001 * SAT, 2), [transaction(3_001 * SAT)], T)).toHaveLength(1);
});

test("a puzzle spending transaction wakes at once, including a self-transfer", () => {
  const r = row("puzzle"), tx = transaction(1, 1, A, SAT);
  expect(observeCostlyAddress(r, totals(30_000 * SAT - 1, SAT + 1, 2), [tx], T)).toHaveLength(1);
  expect(observeCostlyAddress(r, r.totals!, [tx], T + FIVE)).toHaveLength(0);
});

test("missing recent spending uses only the unexplained balance fall", () => {
  const r = row(), quiet: string[] = [], lines = observeCostlyAddress(r, totals(24_999 * SAT, 5_001 * SAT, 4), [], T, undefined, quiet);
  expect(lines).toHaveLength(0); expect(quiet[0]).toContain("from the fall in balance"); expect(r.spends[0]?.net).toBe(5_001 * SAT);
});

test("the daily list drops invalid, small and unexposed rich candidates and chain-checks the puzzles", async () => {
  const state = emptyCostlyState(T), puzzle = address(1140);
  const { report } = await refreshCostlyList(state, sources({
    candidates: async () => [{ address: A }, { address: B }, { address: C }, { address: "invalid-fixture" }],
    chain: async a => a === A ? chain(COSTLY_KEY.richMinimum, 1) : a === B ? chain(20_000 * SAT) : a === C ? chain(20_000 * SAT, 1) : chain(100, a === puzzle ? 1 : 0),
  }), [], T);
  expect(report).toMatchObject({ candidates: 4, rich: 1, small: 1, unexposed: 1, invalid: 1, puzzles: [140] });
  expect(state.addresses.map(r => r.address)).toEqual([C, puzzle]);
  expect(state.listAt).toBe(T);
});

test("without Project Eleven the daily list still checks puzzles and extra addresses", async () => {
  const cfg = config(), enabled = cfg.ownTermsSources!, state = emptyCostlyState(T);
  let requests = 0;
  const client = costlySources(signal(), (async () => {
    requests++;
    return Response.json({ data: [], newLastId: null });
  }) as unknown as typeof fetch);
  try {
    cfg.ownTermsSources = enabled.filter(key => key !== "project-eleven");
    const { report } = await refreshCostlyList(state, sources({ candidates: client.candidates,
      chain: async a => a === A ? chain(20_000 * SAT, 1) : chain(100, a === address(1140) ? 1 : 0),
    }), [{ address: A }], T);
    expect(requests).toBe(0);
    expect(report).toMatchObject({ candidates: 1, rich: 1, puzzles: [140] });
    expect(state.addresses.map(r => r.source)).toEqual(["extra", "puzzle"]);
  } finally { cfg.ownTermsSources = enabled; }
  await client.candidates();
  expect(requests).toBe(1);
});

test("enrolment counts pending spends once and never imports old confirmed history", async () => {
  const state = emptyCostlyState(T), puzzle = address(1140), recentCalls: string[] = [];
  const pending = chain(20_000 * SAT, 1);
  pending.mempool_stats = { funded_txo_sum: 0, spent_txo_sum: 6_000 * SAT, spent_txo_count: 1, tx_count: 1 };
  const client = sources({ candidates: async () => [{ address: A }], chain: async a => a === A || a === puzzle ? pending : chain(100),
    recent: async a => { recentCalls.push(a); return [transaction(6_000 * SAT, a === A ? 1 : 2, a), transaction(9_000 * SAT, 3, a, 0, true)]; } });
  const first = await refreshCostlyList(state, client, [], T);
  expect(recentCalls).toEqual([A, puzzle]); expect(first.lines).toHaveLength(2);
  expect(state.addresses.every(r => r.spends.length === 1 && r.spends[0]?.net === 6_000 * SAT)).toBe(true);
  const second = await refreshCostlyList(state, client, [], T + FIVE);
  expect(second.lines).toHaveLength(0); expect(recentCalls).toHaveLength(2);
});

test("an unverified puzzle funding transaction cannot replace the saved list", async () => {
  const state = emptyCostlyState(T); state.addresses = [row()];
  const bad = funding(); bad.vout.pop();
  await expect(refreshCostlyList(state, sources({ funding: async () => bad }), [], T)).rejects.toThrow("256-output");
  expect(state.addresses.map(r => r.address)).toEqual([A]);
});

test("first-host refusal switches the rest of the run to the other Esplora host", async () => {
  const calls: string[] = [];
  const request = (async (input: string | URL | Request) => {
    const url = String(input); calls.push(url);
    return url.startsWith("https://blockstream.info") ? new Response("refused", { status: 429 }) : Response.json(chain(100, 1));
  }) as unknown as typeof fetch;
  const client = costlySources(signal(), request);
  await client.chain(A); await client.chain(B);
  expect(calls.map(s => new URL(s).host)).toEqual(["blockstream.info", "mempool.space", "mempool.space"]);
});

test("batch totals split at 100 addresses and derive sent totals", async () => {
  const calls: string[][] = [], addresses = Array.from({ length: 106 }, (_, i) => address(2000 + i));
  const request = (async (input: string | URL | Request) => {
    const active = new URL(String(input)).searchParams.get("active")!.split("|"); calls.push(active);
    return Response.json(Object.fromEntries(active.map(a => [a, { final_balance: 7, total_received: 10, n_tx: 3 }])));
  }) as unknown as typeof fetch;
  const result = await costlySources(signal(), request).batch(addresses);
  expect(calls.map(c => c.length)).toEqual([100, 6]); expect(result[addresses[0]!]).toEqual({ balance: 7, received: 10, spent: 3, transactions: 3 });
});

test("two changed addresses batch into one lead message and save mode 0600", async () => {
  const { root } = saved([row(), row("rich", C)]), messages: string[] = [];
  const result = await runCostlyKeyWatch({ root, now: () => T, signal: signal(), sources: sources({
    batch: async addresses => Object.fromEntries(addresses.map(a => [a, totals(22_000 * SAT, 8_000 * SAT, 2)])),
    recent: async a => [transaction(8_000 * SAT, a === A ? 1 : 2, a)],
  }), lead: async text => { messages.push(text); return "accepted"; } });
  expect(messages).toHaveLength(1); expect(messages[0]).toContain(A); expect(messages[0]).toContain(C);
  expect(messages[0]!.length).toBeLessThan(3500); expect(result.delivery).toBe("accepted");
  expect(statSync(join(root, "costly-key-watch.json")).mode & 0o777).toBe(0o600);
});

test("a refused lead send restores the queue and an uncertain one consumes it", async () => {
  const { root } = saved(), client = sources({ batch: async () => ({ [A]: totals(22_000 * SAT, 8_000 * SAT, 2) }), recent: async () => [transaction(8_000 * SAT)] });
  const first = await runCostlyKeyWatch({ root, now: () => T, signal: signal(), sources: client, lead: async () => "failed" });
  expect(first.state.limiter["costly-key"]?.queued).toHaveLength(1); expect(first.state.limiter["costly-key"]?.sent).toHaveLength(0);
  const next = await runCostlyKeyWatch({ root, now: () => T + FIVE, signal: signal(), sources: client, lead: async () => "uncertain" });
  expect(next.state.limiter["costly-key"]?.queued).toHaveLength(0); expect(next.state.limiter["costly-key"]?.sent).toHaveLength(1);
});

test("a failed batch falls back only to Blockstream and at most every 30 minutes", async () => {
  const { root } = saved(), calls: boolean[] = [];
  const client = sources({ batch: async () => { throw new Error("Synthetic batch outage"); }, chain: async (_a, only) => { calls.push(!!only); return chain(30_000 * SAT); } });
  const one = await runCostlyKeyWatch({ root, now: () => T, signal: signal(), sources: client });
  const two = await runCostlyKeyWatch({ root, now: () => T + FIVE, signal: signal(), sources: client });
  expect(one.complete).toBe(true); expect(two.complete).toBe(false); expect(calls).toEqual([true]);
});

test("blind wakes once per outage and complete recovery is silent", async () => {
  const { root, state } = saved(); state.lastSuccessAt = new Date(T - 31 * 60_000).toISOString();
  writeFileSync(join(root, "costly-key-watch.json"), JSON.stringify(state));
  const broken = sources({ batch: async () => { throw new Error("Synthetic outage"); }, chain: async () => {
    const persisted = JSON.parse(readFileSync(join(root, "costly-key-watch.json"), "utf8"));
    expect(persisted.limiter["costly-key"].queued).toHaveLength(1);
    throw new Error("Synthetic outage");
  } });
  const first = await runCostlyKeyWatch({ root, now: () => T, signal: signal(), sources: broken, lead: async () => "accepted" });
  const next = await runCostlyKeyWatch({ root, now: () => T + FIVE, signal: signal(), sources: broken, lead: async () => "accepted" });
  expect(first.lines.filter(l => l.includes("watch blind"))).toHaveLength(1); expect(next.lines).toHaveLength(0);
  const recovered = await runCostlyKeyWatch({ root, now: () => T + 2 * FIVE, signal: signal(), sources: sources(), lead: async () => "accepted" });
  expect(recovered.state.blind).toBe(false); expect(recovered.lines).toHaveLength(0);
});

test("dry run neither writes watch state nor sends", async () => {
  const { root } = saved(), before = readFileSync(join(root, "costly-key-watch.json"), "utf8"); let sent = 0;
  await runCostlyKeyWatch({ root, now: () => T, signal: signal(), dryRun: true, sources: sources({
    batch: async () => ({ [A]: totals(24_000 * SAT, 6_000 * SAT, 2) }), recent: async () => [transaction(6_000 * SAT)],
  }), lead: async () => { sent++; return "accepted"; } });
  expect(readFileSync(join(root, "costly-key-watch.json"), "utf8")).toBe(before); expect(sent).toBe(0);
});

const HOUR = 3_600_000, hex = (n: number) => n.toString(16).padStart(64, "0");
const stored = (id: string, firstSeen: number, net: number, confirmed = true, extra: Partial<CostlySpend> = {}): CostlySpend =>
  ({ id, firstSeen, confirmed, ...(confirmed ? { block: 90 } : {}), net, inputs: net, destinations: [], otherCount: 0, otherAmount: 0, ...extra });
const outflow = (spends: CostlySpend[], now: number) => spends.filter(s => s.firstSeen > now - COSTLY_KEY.window).reduce((sum, s) => sum + (s.countedNet ?? s.net), 0);
const waiting = () => Array.from({ length: 5 }, (_, i) => stored(hex(2001 + i), T - 4 * HOUR, SAT, false));
const young = () => Array.from({ length: 10 }, (_, i) => stored(`young-${i}`, T - 2 * HOUR + i * 60_000, SAT));
function busy(): CostlySpend[] {
  const old = Array.from({ length: 2 }, (_, i) => stored(`old-${i}`, T - 30 * HOUR, 1_000 * SAT));
  const groups = Array.from({ length: 495 }, (_, i) => stored(`group-${i}`, T - (10 - Math.floor(i / 99)) * HOUR, 10 * SAT, true, i ? {} : { countedNet: 5 * SAT }));
  return [...old, ...groups, ...waiting(), ...young()];
}
function compactedBusyRow() {
  const full = row(), roomy = row();
  full.spends = busy(); roomy.spends = [...Array.from({ length: 5 }, (_, g) => stored(`hand-${g}`, T - (10 - g) * HOUR, (g ? 990 : 985) * SAT)), ...waiting(), ...young()];
  const before = outflow(full.spends, T), recent = Array.from({ length: 5 }, (_, i) => transaction(20 * SAT, 1001 + i)), next = totals(29_900 * SAT, 100 * SAT, 6);
  expect(full.spends).toHaveLength(COSTLY_KEY.transactionCap);
  const quiet: string[] = [], roomyQuiet: string[] = [];
  const lines = observeCostlyAddress(full, next, recent, T, undefined, quiet), roomyLines = observeCostlyAddress(roomy, next, recent, T, undefined, roomyQuiet);
  return { full, roomy, before, lines, roomyLines, quiet, roomyQuiet, fresh: new Set(recent.map(tx => tx.txid)) };
}

test("a row at the transaction cap is compacted with the same 24-hour outflow and quiet line as a row with room", () => {
  const { full, roomy, before, lines, roomyLines, quiet, roomyQuiet, fresh } = compactedBusyRow();
  expect(outflow(full.spends.filter(s => !fresh.has(s.id)), T)).toBe(before);
  expect(lines).toEqual([]); expect(roomyLines).toEqual([]);
  expect(quiet).toHaveLength(1); expect(quiet[0]).toContain("5,060 BTC over 24 hours"); expect(quiet).toEqual(roomyQuiet);
  expect(full.lastWakeAt).toBe(T); expect(roomy.lastWakeAt).toBe(T); expect(full.sinceWake).toBe(roomy.sinceWake);
});

test("compaction drops settled spends older than the window and merges only those older than three hours", () => {
  const { full } = compactedBusyRow(), ids = full.spends.map(s => s.id);
  expect(ids.some(id => id.startsWith("old-") || id.startsWith("group-"))).toBe(false);
  expect(ids.filter(id => id.startsWith("young-"))).toHaveLength(10);
  expect(full.spends.filter(s => s.id.startsWith("sum:")).map(s => s.net)).toEqual([985 * SAT, 990 * SAT, 990 * SAT, 990 * SAT, 990 * SAT]);
  expect(full.spends.map(s => s.firstSeen)).toEqual(full.spends.map(s => s.firstSeen).sort((a, b) => a - b));
  expect(full.spends).toHaveLength(25);
});

test("unconfirmed spends survive compaction and still confirm when listed again", () => {
  const { full } = compactedBusyRow();
  expect(full.spends.filter(s => !s.confirmed).map(s => s.id)).toEqual([...waiting().map(s => s.id), ...Array.from({ length: 5 }, (_, i) => hex(1001 + i))]);
  expect(observeCostlyAddress(full, full.totals!, [{ ...transaction(SAT, 2001), status: { confirmed: true, block_height: 101, block_time: T / 1000 } }], T + FIVE)).toHaveLength(0);
  expect(full.spends.find(s => s.id === hex(2001))).toMatchObject({ confirmed: true, block: 101 });
});

test("compacting a compacted list changes nothing and a spend confirmed later joins its merged entry", () => {
  const recent = [stored(hex(3000), T - HOUR, SAT, false), ...Array.from({ length: 4 }, (_, i) => stored(hex(3001 + i), T - HOUR, SAT))];
  const once = compactCostlySpends(recent, 2, T);
  expect(once.map(s => s.id)).toEqual([hex(3000), `sum:${T - HOUR}`]);
  expect(compactCostlySpends(once, 1, T)).toEqual(once);
  const later = compactCostlySpends([{ ...once[0]!, confirmed: true, block: 102 }, once[1]!], 1, T);
  expect(later).toEqual([{ id: `sum:${T - HOUR}`, firstSeen: T - HOUR, confirmed: true, net: 5 * SAT, inputs: 5 * SAT, destinations: [], otherCount: 0, otherAmount: 0 }]);
  expect(outflow(later, T)).toBe(outflow(recent, T));
});

test("a row of unconfirmed spends at the cap still stops its check", () => {
  const r = row(); r.spends = Array.from({ length: COSTLY_KEY.transactionCap }, (_, i) => stored(hex(5000 + i), T - HOUR, SAT, false));
  expect(() => observeCostlyAddress(r, totals(29_980 * SAT, 20 * SAT, 2), [transaction(20 * SAT, 1)], T)).toThrow("retention is full");
});

test("a failing address read leaves the later rows observed and the run incomplete", async () => {
  const D = address(4), E = address(5), { root } = saved([row(), row("rich", C), row("rich", D), row("rich", E)]);
  const result = await runCostlyKeyWatch({ root, now: () => T, signal: signal(), sources: sources({
    batch: async addresses => Object.fromEntries(addresses.map(a => [a, totals(29_000 * SAT, 1_000 * SAT, 2)])),
    recent: async a => { if (a === C || a === D) throw new Error("Synthetic recent outage"); return [transaction(1_000 * SAT, 1, a)]; },
  }), lead: async () => "accepted" });
  expect(result.complete).toBe(false); expect(result.errors).toEqual(["Synthetic recent outage"]);
  expect(result.state.addresses.map(r => r.observedAt)).toEqual([T, T - FIVE, T - FIVE, T]);
  expect(result.state.addresses.at(-1)?.spends).toHaveLength(1);
});

test("saved-only whats_new line distinguishes fresh, stale, absent and unreadable state", () => {
  const { root, state } = saved([row(), row("puzzle", C)]);
  state.lastSuccessAt = new Date(T).toISOString(); state.crossed = [T];
  writeFileSync(join(root, "costly-key-watch.json"), JSON.stringify(state));
  expect(costlyKeyLine(root, T)).toContain("1 rich and 1 puzzle"); expect(costlyKeyLine(root, T)).toContain("last complete check");
  expect(costlyKeyLine(root, T)).toContain("a wake line crossed"); expect(costlyKeyLine(root, T + 16 * 60_000)).toContain("stale since");
  const absent = mkdtempSync(join(tmpdir(), "costly-key-absent-"));
  expect(costlyKeyLine(absent, T)).toContain("not started"); expect(existsSync(join(absent, "costly-key-watch.json"))).toBe(false);
  writeFileSync(join(root, "costly-key-watch.json"), "invalid"); expect(costlyKeyLine(root, T)).toContain("unavailable");
});

const DAY = 24 * HOUR;
const confirmedAt = (tx: CostlyTransaction, at: number): CostlyTransaction => ({ ...tx, status: { confirmed: true, block_height: 50, block_time: at / 1000 } });
const receipt = (id: number, at: number): CostlyTransaction =>
  confirmedAt({ txid: hex(id), vin: [{ prevout: output(B, 50 * SAT) }], vout: [output(A, 50 * SAT)], status: { confirmed: false } }, at);

test("a saved state without a spend time or a sent record loads and runs", async () => {
  const { root } = saved([row(), row("rich", C)]);
  expect(readCostlyState(root, T).addresses.map(r => r.address)).toEqual([A, C]);
  expect((await runCostlyKeyWatch({ root, now: () => T, signal: signal(), sources: sources(), lead: async () => "accepted" })).complete).toBe(true);
});

test("gross outflow over the line while the balance rose sends nothing and logs one quiet line", () => {
  const r = row(), quiet: string[] = [];
  expect(observeCostlyAddress(r, totals(31_000 * SAT, 6_000 * SAT, 2), [transaction(6_000 * SAT)], T, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(1); expect(quiet[0]).toContain("Balance at the first reading 30,000 BTC, now 31,000 BTC: up 3.3%."); expect(quiet[0]).toContain("Not sent");
  expect(r.lastWakeAt).toBe(T); expect(r.sinceWake).toBe(0);
  expect(observeCostlyAddress(r, totals(31_000 * SAT, 6_001 * SAT, 3), [transaction(SAT, 2)], T + FIVE, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(1);
});

test("a net fall just under 25% sends nothing and just over it sends with the reason", () => {
  const under = row(), over = row(); over.samples.unshift({ at: T - 25 * HOUR, balance: 30_000 * SAT });
  expect(observeCostlyAddress(under, totals(22_501 * SAT, 7_499 * SAT, 2), [transaction(7_499 * SAT)], T)).toHaveLength(0);
  const lines = observeCostlyAddress(over, totals(22_000 * SAT, 8_000 * SAT, 2), [transaction(8_000 * SAT)], T);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toEndWith(" Balance 24 hours ago 30,000 BTC, now 22,000 BTC: down 26.7%. Sent: the balance fell by more than 25% in 24 hours.");
  expect(over.sent).toEqual({ at: T, balance: 22_000 * SAT, emptied: false });
  const first = row();
  expect(observeCostlyAddress(first, totals(22_499 * SAT, 7_501 * SAT, 2), [transaction(7_501 * SAT)], T)[0])
    .toEndWith("Balance at the first reading 30,000 BTC, now 22,499 BTC: down 25.0%. Sent: the balance fell by more than 25% since the first reading.");
});

test("an emptied address sends, also after a net-fall line in the same 24 hours", () => {
  const r = row();
  expect(observeCostlyAddress(r, totals(360 * SAT, 29_640 * SAT, 2), [transaction(29_640 * SAT)], T)[0]).toContain("Sent: the balance fell by more than 25%");
  const lines = observeCostlyAddress(r, totals(290 * SAT, 29_710 * SAT, 3), [transaction(70 * SAT, 2)], T + FIVE);
  expect(lines).toHaveLength(1); expect(lines[0]).toEndWith("Sent: the address was emptied."); expect(r.sent).toEqual({ at: T + FIVE, balance: 290 * SAT, emptied: true });
  expect(observeCostlyAddress(r, totals(280 * SAT, 29_720 * SAT, 4), [transaction(10 * SAT, 3)], T + 2 * FIVE)).toHaveLength(0);
});

test("after a send, only a further 25% fall sends again within 24 hours, and the record then lapses", () => {
  const r = row(), quiet: string[] = [];
  expect(observeCostlyAddress(r, totals(22_000 * SAT, 8_000 * SAT, 2), [transaction(8_000 * SAT)], T, undefined, quiet)).toHaveLength(1);
  expect(observeCostlyAddress(r, totals(16_600 * SAT, 13_400 * SAT, 3), [transaction(5_400 * SAT, 2)], T + FIVE, undefined, quiet)).toHaveLength(0);
  expect(quiet).toEqual([expect.stringContaining("Not sent: already reported within 24 hours and the balance has not fallen a further 25% since.")]);
  expect(observeCostlyAddress(r, totals(16_400 * SAT, 13_600 * SAT, 4), [transaction(200 * SAT, 3)], T + 2 * FIVE)).toHaveLength(1);
  expect(r.sent?.balance).toBe(16_400 * SAT);
  expect(observeCostlyAddress(r, totals(16_300 * SAT, 13_700 * SAT, 5), [transaction(100 * SAT, 4)], T + 2 * FIVE + DAY)).toHaveLength(0);
  expect(r.sent).toBeUndefined();
});

test("an earlier listed spend 91 days back makes the address dormant and 89 days back does not", () => {
  for (const [days, sent] of [[91, 1], [89, 0]] as const) {
    const r = row(), quiet: string[] = [];
    const lines = observeCostlyAddress(r, totals(29_900 * SAT, 100 * SAT, 3), [transaction(100 * SAT), confirmedAt(transaction(SAT, 9), T - days * DAY)], T, undefined, quiet);
    expect(lines).toHaveLength(sent); expect(quiet).toHaveLength(0);
    if (sent) expect(lines[0]).toEndWith("Sent: the address had not spent for at least 90 days.");
    expect(r.lastSpendAt).toBe(T);
  }
});

test("a listed history reaching back 91 days without a spend shows dormancy, and a shorter one is unknown once", () => {
  const old = row();
  expect(observeCostlyAddress(old, totals(29_950 * SAT, 100 * SAT, 3), [transaction(100 * SAT), receipt(9, T - 91 * DAY)], T)[0])
    .toEndWith("Sent: the address had not spent for at least 90 days.");
  const r = row(), quiet: string[] = [];
  expect(observeCostlyAddress(r, totals(29_950 * SAT, 100 * SAT, 3), [transaction(100 * SAT), receipt(9, T - DAY)], T, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(1); expect(quiet[0]).toEndWith("Not sent: first spend seen from this address, and whether it had been dormant could not be read.");
  expect(observeCostlyAddress(r, totals(29_900 * SAT, 150 * SAT, 4), [transaction(50 * SAT, 2)], T + FIVE, undefined, quiet)).toHaveLength(0);
  expect(quiet).toHaveLength(1);
});

test("a run writes its quiet lines to the day's quiet log, a dry run writes none, and both return them", async () => {
  const client = sources({ batch: async () => ({ [A]: totals(24_000 * SAT, 6_000 * SAT, 2) }), recent: async () => [transaction(6_000 * SAT)] });
  const dry = saved(), dryRun = await runCostlyKeyWatch({ root: dry.root, now: () => T, signal: signal(), dryRun: true, sources: client });
  expect(dryRun.quiet).toHaveLength(1); expect(dryRun.lines).toHaveLength(0); expect(existsSync(join(dry.root, "watch-quiet"))).toBe(false);
  const { root } = saved(), result = await runCostlyKeyWatch({ root, now: () => T, signal: signal(), sources: client, lead: async () => "accepted" });
  expect(result.quiet).toHaveLength(1); expect(result.lines).toHaveLength(0);
  const logged = readFileSync(join(root, "watch-quiet", "2026-01-03.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(logged).toEqual([{ at: new Date(T).toISOString(), watch: "costly-key", text: result.quiet[0] }]);
});

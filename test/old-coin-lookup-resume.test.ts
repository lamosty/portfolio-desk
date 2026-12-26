import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyHolderBook } from "../src/big-holders";
import { emptyOldCoinState, parseOldCoinState, runOldCoinWatch, type CoinCandidate, type OldCoinOptions, type OldCoinState, type SpentOutput } from "../src/old-coin-watch";
import { useFictionalCoplora } from "./fixtures/coplora-settings";

useFictionalCoplora();
const hash = (n: number) => n.toString(16).padStart(64, "0");
const at = "2026-10-20T15:00:00Z";

function fixture(count: number, nonceMissing = false) {
  let state: OldCoinState = { ...emptyOldCoinState(at), startHeight: 170 }, tip = 170, fork = 0;
  const candidates: CoinCandidate[] = Array.from({ length: count }, (_, n) => ({ txid: hash(1000 + n), prevTxid: hash(2000 + n), index: 0 }));
  const reads: string[] = [], phones: string[] = [], blocks: number[] = [];
  const reward: SpentOutput = { type: "p2pk", value: 5_000_000_000, height: 9, time: 1231006505, coinbase: true, extranonce: null, ...(nonceMissing ? {} : { nonce: 0 }) };
  const options: OldCoinOptions = {
    root: mkdtempSync(join(tmpdir(), "desk-old-coin-resume-")), now: () => Date.parse(at), signal: new AbortController().signal,
    satoshiBlocks: new Set([9]), runs: null, holderBook: emptyHolderBook(at),
    load: () => structuredClone(state), save: value => { state = parseOldCoinState(JSON.stringify(value)); },
    sources: {
      tip: async () => tip, hash: async height => hash(height * 10 + fork),
      block: async key => {
        const height = Math.floor(parseInt(key, 16) / 10); blocks.push(height);
        const items = height === 170 ? candidates : [];
        return { hash: key, previousHash: hash((height - 1) * 10 + fork), time: Date.parse(at) / 1000, candidates: items, inputs: items,
          outputs: Object.fromEntries(items.map(c => [c.txid, [4_999_990_000]])), transactions: items.length + 1 };
      },
      output: async c => {
        reads.push(c.txid);
        return nonceMissing || c.txid === candidates.at(-1)!.txid ? { ...reward } : { ...reward, type: "p2pkh", coinbase: false };
      },
      nonce: async () => 0,
    },
    telegram: async text => { phones.push(text); return "accepted"; }, lead: async () => "accepted",
  };
  return { options, candidates, reads, phones, blocks, state: () => state,
    clearCache: () => { state.lookups = {}; }, tip: (n: number) => { tip = n; }, fork: () => { fork++; } };
}

test("an unfinished block resumes before the next block and delivers its final listed reward once", async () => {
  const h = fixture(101);
  expect((await runOldCoinWatch(h.options)).lookups).toBe(50);
  expect(h.state().lastHeight).toBeNull();
  expect(h.state().pendingBlock?.nextCandidate).toBe(50);
  h.clearCache(); h.tip(171);
  expect((await runOldCoinWatch(h.options)).lookups).toBe(50);
  expect(h.blocks).toEqual([170, 170]);
  expect(h.state().pendingBlock?.nextCandidate).toBe(100);
  h.clearCache();
  await runOldCoinWatch(h.options);
  await runOldCoinWatch(h.options);
  expect(h.phones).toHaveLength(1);
  expect(h.reads).toEqual(h.candidates.map(c => c.txid));
  expect(h.state().lastHeight).toBe(171);
  expect(h.state().pendingBlock).toBeUndefined();
});

test("a candidate whose nonce would exceed the budget remains unfinished after restart", async () => {
  const h = fixture(26, true);
  expect((await runOldCoinWatch(h.options)).lookups).toBe(50);
  expect(h.state().pendingBlock?.nextCandidate).toBe(25);
  const next = await runOldCoinWatch(h.options);
  expect(next.lookups).toBe(2);
  expect(next.findings.map(f => f.candidate.txid)).toContain(h.candidates[25]!.txid);
  expect(h.state().lastHeight).toBe(170);
});

test("a replacement block discards the old partial position without repeating an accepted alarm", async () => {
  const h = fixture(51);
  await runOldCoinWatch(h.options);
  h.fork();
  const replacement = await runOldCoinWatch(h.options);
  expect(replacement.lookups).toBe(1);
  expect(replacement.findings).toHaveLength(51);
  expect(h.state().lastHeight).toBe(170);
  expect(h.phones).toHaveLength(1);
  await runOldCoinWatch(h.options);
  expect(h.phones).toHaveLength(1);
});

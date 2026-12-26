import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config";
import { readJournal, requireJournalIntegrity, withJournalLock } from "./idea-journal";
import { readNotes, type Idea, type Note } from "./store";
import type { ThreadMessage } from "./telegram";
import { projectPriceDelivery } from "./price-delivery";
import { savedTradeEvidence } from "./fill-evidence";
import type { Trade } from "./mirror";
import { historyBars, type Bar } from "./data/bars";
import { expectedHistorySessions, settledUSSessionDate } from "./data/volume";
import { cachedDataOnly, withCachedData } from "./data/access";
import { wealthComparators } from "./wealth";

export type DiaryCall = { ideaId?: string; symbol: string; action: string; direction: "long" | "short"; option?: true; conditional?: true; unsupportedAsset?: true; currency?: string; entryPrice?: number };
export type DiaryRow = { key: string; kind: "delivery" | "morning" | "fill"; at: string; calls: DiaryCall[]; unlinked?: true };
const lines = <T>(file: string): T[] => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
const call = (i: Idea, triggered = false): DiaryCall => ({ ideaId: i.id, symbol: i.symbol, action: i.action, direction: i.direction, ...(i.legs?.length ? { option: true as const } : {}), ...(!triggered && [i.entryMin, i.entryMax, i.entryNotBefore, i.entryCondition].some(v => v !== undefined) ? { conditional: true as const } : {}) });

/** No prose matching. A legacy alarm needs its own structured symbol and agreed
 * level, and must resolve to one idea. An ambiguous match stays unlinked. */
export function diaryRows(input: { messages: ThreadMessage[]; notes: Note[]; ideas: Idea[]; trades: Trade[]; alarmIds?: Map<string, string[]> }): DiaryRow[] {
  const byId = new Map(input.ideas.map(i => [i.id, i]));
  const rows: DiaryRow[] = input.messages.flatMap((m, n) => {
    if (m.direction !== "out") return [];
    const alarmIds = input.alarmIds?.get(m.deliveryBatchId ?? `message:${m.messageId}`) ?? [];
    let ids = m.ideaIds ?? alarmIds;
    let structuredAlarm = false;
    if (!ids.length && m.alarm && Number.isFinite(m.alarm.level)) {
      const candidates = input.ideas.filter(i => i.symbol === m.alarm!.symbol && i.createdAt <= m.time
        && (i.entryMin === m.alarm!.level || i.entryMax === m.alarm!.level || i.exitPrice === m.alarm!.level));
      if (candidates.length === 1) { ids = [candidates[0]!.id]; structuredAlarm = true; }
    }
    const calls = [...new Set(ids)].flatMap(id => byId.has(id) ? [call(byId.get(id)!, structuredAlarm || alarmIds.includes(id))] : []);
    return [{ key: `delivery:${m.deliveryBatchId ?? m.messageId ?? `${m.time}:${n}`}`, kind: "delivery" as const, at: m.time, calls, ...(!calls.length || calls.length < new Set(ids).size ? { unlinked: true as const } : {}) }];
  });
  for (const n of input.notes.filter(n => n.job === "morning")) for (const id of new Set(n.ideaIds ?? [])) {
    const idea = byId.get(id);
    rows.push({ key: `morning:${n.runId ?? n.file}:${id}`, kind: "morning", at: n.createdAt, calls: idea ? [call(idea)] : [], ...(!idea ? { unlinked: true as const } : {}) });
  }
  const occurrences = new Map<string, number>();
  for (const t of input.trades) {
    const identity = JSON.stringify([t.date, t.symbol ?? t.underlying, t.side, t.quantity, t.price, t.currency, t.assetClass]);
    const occurrence = (occurrences.get(identity) ?? 0) + 1; occurrences.set(identity, occurrence);
    rows.push({ key: `fill:${t.execId ?? `${identity}:${occurrence}`}`, kind: "fill", at: t.date, calls: [{ symbol: t.underlying,
      action: t.side === "SELL" ? "sell" : "buy", direction: t.side === "SELL" ? "short" : "long", currency: t.currency,
      entryPrice: t.price, ...(t.assetClass === "OPT" ? { option: true as const } : !["STK", "ETF"].includes(t.assetClass) ? { unsupportedAsset: true as const } : {}) }] });
  }
  return rows;
}
export function syncDiary(root: string, rows: DiaryRow[]) {
  const sync = () => {
  const file = join(root, "diary.jsonl"), existing = lines<DiaryRow>(file), keys = new Set(existing.map(r => r.key));
  const added = rows.filter(r => { if (keys.has(r.key)) return false; keys.add(r.key); return true; });
  if (added.length && !cachedDataOnly()) appendFileSync(file, added.map(r => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  return [...existing, ...added];
  };
  return cachedDataOnly() ? sync() : withJournalLock(root, sync);
}

/** Retained calls and fills only. Neither this path nor its scoreboard may fetch. */
export function refreshDiary(root = config().dataDir): DiaryRow[] {
  const rows = withCachedData(() => {
    const j = readJournal(root), alarmIds = new Map<string, string[]>(); requireJournalIntegrity(j);
    for (const r of projectPriceDelivery(j, Date.now())) {
      if (r.terminal?.outcome !== "delivered" || ![r.packet.level, r.packet.decision.entryMin, r.packet.decision.entryMax].some(Number.isFinite)) continue;
      // The alarm journal stores both the exact head and the agreed level.
      for (const key of [String(r.terminal.batchId), `message:${r.terminal.messageId}`]) alarmIds.set(key, [...new Set([...(alarmIds.get(key) ?? []), r.packet.headId])]);
    }
    const evidence = savedTradeEvidence();
    return diaryRows({ messages: lines<ThreadMessage>(join(root, "telegram/thread.jsonl")), notes: readNotes(root), ideas: j.ideas,
      trades: evidence.ambiguous ? [] : evidence.trades, alarmIds });
  });
  return syncDiary(root, rows);
}

export type DiaryOutcome = { key: string; kind: DiaryRow["kind"]; symbol?: string; sessions: number; status: "scored" | "pending" | "unscorable"; entryBasis?: "next-close" | "native-execution" | "close-to-close"; reason?: string; through?: string; returnPct?: number; vsCashPct?: number; vsNothingPct?: number; vsFundPct?: number; vsQqqPct?: number; fundUnavailable?: string; qqqUnavailable?: string };
export function scoreDiary(rows: DiaryRow[], fund: { symbol: string; currency: string } | undefined, history: (symbol: string) => Bar[], now = new Date().toISOString()): DiaryOutcome[] {
  const through = settledUSSessionDate(now), cached = new Map<string, Bar[]>();
  const read = (s: string) => { if (!cached.has(s)) cached.set(s, history(s).filter(b => b.complete !== false && Number.isFinite(b.close) && b.close > 0 && b.provenance?.source && !["unknown", "local-history-unknown"].includes(b.provenance.source) && b.provenance.adjustment && b.provenance.adjustment !== "unknown")); return cached.get(s)!; };
  const fx = (currency: string, date: string) => currency === "USD" ? 1 : currency === "EUR" ? read("EURUSD").find(b => b.date === date)?.close : undefined;
  return rows.flatMap(row => (row.calls.length ? row.calls : [undefined]).flatMap(c => [5, 21, 63].map(sessions => {
    const base = { key: row.key, kind: row.kind, symbol: c?.symbol, sessions };
    if (!c) return { ...base, status: "unscorable" as const, reason: "unlinked delivery" };
    if (c.option) return { ...base, status: "unscorable" as const, reason: "option execution history does not provide daily option marks" };
    if (c.conditional) return { ...base, status: "unscorable" as const, reason: "conditional call: entry execution is not established by its delivery" };
    if (c.unsupportedAsset) return { ...base, status: "unscorable" as const, reason: "non-share fill requires native instrument payoff evidence" };
    const day = row.at.length === 10 ? row.at : new Date(row.at).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const dates = expectedHistorySessions([], through, day).filter(d => row.kind === "fill" ? d >= day : d > day);
    if (dates.length <= sessions) return { ...base, status: "pending" as const };
    const first = dates[0]!, end = dates[sessions]!, stock = read(c.symbol);
    const a = stock.find(b => b.date === first), b = stock.find(b => b.date === end);
    const currency = c.currency ?? a?.provenance?.currency;
    const x0 = currency && fx(currency, first), x1 = currency && fx(currency, end);
    if (!a || !b || !x0 || !x1) return { ...base, status: "unscorable" as const, through: end, reason: "missing verified endpoint bars, currency or saved FX" };
    if (a.provenance?.currency !== currency || b.provenance?.currency !== currency) return { ...base, status: "unscorable" as const, through: end, reason: "endpoint currency differs from the saved fill or start bar" };
    if (a.provenance?.adjustment !== b.provenance?.adjustment) return { ...base, status: "unscorable" as const, through: end, reason: "endpoint adjustment basis changed" };
    // Approved diary convention: use native execution only inside the adjusted
    // day's range. Otherwise retain a close-to-close observation, without trying
    // to reconstruct splits or claiming an account execution return.
    const native = row.kind === "fill" && Number.isFinite(c.entryPrice) && c.entryPrice! > 0
      && Number.isFinite(a.low) && a.low! > 0 && Number.isFinite(a.high) && a.high! >= a.low!
      && c.entryPrice! >= a.low! && c.entryPrice! <= a.high!;
    const entryBasis: NonNullable<DiaryOutcome["entryBasis"]> = row.kind !== "fill" ? "next-close" : native ? "native-execution" : "close-to-close";
    const raw = (b.close * x1 / (native ? c.entryPrice! : a.close) / x0 - 1) * 100;
    const sale = /^(sell|sold|trim|exit|reduce|cut)\b/i.test(c.action), ret = sale ? 0 : c.direction === "short" ? -raw : raw;
    const compare = (benchmark: { symbol: string; currency: string } | undefined) => {
      if (!benchmark) return;
      const xs = read(benchmark.symbol), fa = xs.find(b => b.date === first), fb = xs.find(b => b.date === end);
      const f0 = fx(benchmark.currency, first), f1 = fx(benchmark.currency, end);
      if (!fa || !fb || !f0 || !f1 || fa.provenance?.currency !== benchmark.currency || fb.provenance?.currency !== benchmark.currency || fa.provenance?.adjustment !== fb.provenance?.adjustment) return;
      return ret - (fb.close * f1 / (fa.close * f0) - 1) * 100;
    };
    const vsFundPct = compare(fund), vsQqqPct = compare({ symbol: "QQQ", currency: "USD" });
    return { ...base, status: "scored" as const, entryBasis, through: end, returnPct: ret, vsCashPct: ret, vsNothingPct: sale ? -raw : ret,
      ...(vsFundPct === undefined ? { fundUnavailable: "configured fund endpoint bars or saved FX unavailable" } : { vsFundPct }),
      ...(vsQqqPct === undefined ? { qqqUnavailable: "QQQ endpoint bars unavailable" } : { vsQqqPct }) };
  })));
}
export function diaryTotals(rows: DiaryRow[], outcomes: DiaryOutcome[]) {
  return { rows: rows.length, unlinked: rows.filter(r => r.unlinked).length, line: `unlinked: ${rows.filter(r => r.unlinked).length}`,
    entryBases: [...new Map(outcomes.filter(o => o.entryBasis).map(o => [JSON.stringify([o.key, o.symbol]), { key: o.key, symbol: o.symbol, basis: o.entryBasis }])).values()],
    horizons: [5, 21, 63].map(sessions => { const xs = outcomes.filter(r => r.sessions === sessions), graded = xs.filter(r => r.status === "scored");
      const result = (key: "vsCashPct" | "vsNothingPct" | "vsFundPct" | "vsQqqPct") => {
        const samples = graded.flatMap(r => r[key] === undefined ? [] : [r[key]!]), sum = samples.reduce((a,b) => a+b, 0);
        return { samples: samples.length, unavailable: graded.length - samples.length, sumUnitReturnPct: samples.length ? sum : null, meanReturnPct: samples.length ? sum / samples.length : null };
      };
      return { sessions, scored: graded.length, pending: xs.filter(r => r.status === "pending").length, unscorable: xs.filter(r => r.status === "unscorable").length,
        vsCash: result("vsCashPct"), vsNothing: result("vsNothingPct"), vsFund: result("vsFundPct"), qqqDollarStandIn: result("vsQqqPct") };
    }), qqqLabel: "QQQ, dollar stand-in", method: "Each delivery call, morning-linked call and saved fill is an observation, so channels can repeat a call. Equal-unit sums and means are diagnostics, not portfolio returns. Buys compare with cash; sales compare with keeping the sold shares. Outcomes use 5, 21 and 63 US sessions after the next close, or execution-day basis for fills, with saved FX into USD. A fill uses native execution price only inside its day's adjusted low-to-high range; otherwise it is labelled close-to-close. Entry basis is recorded per observation. A sale earns zero cash interest. The fund is config wealth.comparators.nasdaq, whether held today or not; missing fund windows stay unavailable. QQQ is a separately labelled dollar stand-in. Option marks are unavailable. No delivery text is interpreted." };
}
export function diaryScoreboard(root = config().dataDir) {
  const rows = refreshDiary(root);
  return withCachedData(() => {
    const fund = wealthComparators().nasdaq;
    return { ...diaryTotals(rows, scoreDiary(rows, fund, historyBars)), comparators: { fund,
      qqq: { symbol: "QQQ", currency: "USD", label: "QQQ, dollar stand-in" } } };
  });
}

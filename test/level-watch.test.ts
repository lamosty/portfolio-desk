import { config } from "../src/config";
import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bookLevelKey, bookStressKey, type SourcedLevel } from "../src/agreement-types";
import { agreementLevelId, emptyAgreementsStore, initAgreements, readAgreements, writeAgreements } from "../src/agreements";
import { localClock, evaluateBookLevels, fetchYahooLevel, inLevelWindow, levelSession, newLevelState, readLevelState, runLevelPoll, saveLevelJson, yahooLevelQuote, type LevelNotice, type LevelQuote } from "../src/level-watch";

const time = (s = "2026-10-20T15:00:00Z") => Date.parse(s);
const level = (extra: Partial<SourcedLevel> = {}): SourcedLevel => ({ symbol: "FICY", op: "below", level: 100, basis: "touch", note: "Ficy sell line", sources: ["agreements.json"], ...extra });
const seedLevels = (root: string, rows: SourcedLevel[]) => {
  const levels = rows.map(r => ({
    id: agreementLevelId(r),
    tag: "owner" as const,
    kind: r.note.toLowerCase().includes("sell line") ? ("sell-line" as const) : ("alert" as const),
    symbol: r.symbol, op: r.op, level: r.level, basis: r.basis, note: r.note,
    ...(r.until ? { until: r.until } : {}),
    ...(r.phone === false ? { phone: false as const } : {}),
  }));
  const cur = readAgreements(root);
  if (cur.ok) {
    writeAgreements(root, s => ({ ...s, levels }), { expectedRevision: cur.data.revision, actor: "test", op: "replace", id: "levels", ownerWords: "Update test levels", source: "test", now: "2026-10-20T14:00:00Z" });
  } else {
    initAgreements(root, { ...emptyAgreementsStore("2026-10-20T14:00:00Z"), levels }, { actor: "test", source: "test", ownerWords: "Init test levels", now: "2026-10-20T14:00:00Z" });
  }
};
async function fixture(fn: (root: string) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "desk-levels-"));
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function observe(l: SourcedLevel, state: ReturnType<typeof newLevelState>, price: number, now = time(), extra: Partial<LevelQuote> = {}, names: Record<string, string> = { FICY: "Ficy" }) {
  return evaluateBookLevels([l], { [l.symbol]: { price, at: now, ...extra } }, state, now, names);
}

test("last observed price uses native time, survives missing quotes and restart, and never regresses on close retry", () => fixture((root) => {
  const state = newLevelState(), l = level();
  expect(state).not.toHaveProperty("observations");
  observe(l, state, 110, time(), { at: time() - 60000 });
  expect(state.observations).toEqual({ FICY: { price: 110, at: time() - 60000 } });
  evaluateBookLevels([l], {}, state, time() + 60000);
  observe(l, state, 109, time() + 60000, { at: -1, close: { price: 109, at: time() - 120000, day: "2026-10-19" } });
  expect(state.observations!.FICY).toEqual({ price: 110, at: time() - 60000 });
  saveLevelJson(root, "level-watch-state.json", state);
  expect(readLevelState(root).observations).toEqual(state.observations);
  observe(l, state, 111, time(), { at: time() + 60000 });
  expect(state.observations!.FICY!.price).toBe(110);
}));

test("stress keys distinguish crypto, stock and theme subjects", () => {
  const base = { note: "Follow the move", until: "2030-06-30T16:00:00+02:00" };
  expect(bookStressKey({ ...base, class: "crypto", subject: "Example coin", symbols: ["FICX"] })).toBe("FICX");
  expect(bookStressKey({ ...base, class: "stock", subject: "Example stock", symbols: ["FICX", "FICQ"] })).toBe("stock:FICX");
  expect(bookStressKey({ ...base, class: "theme", subject: "Fictional group", symbols: ["FICX", "FICY", "FICQ"] })).toBe("theme:Fictional group");
});

test("Berlin window includes its 23:00 poll and follows both DST transitions", () => {
  expect(inLevelWindow(time("2026-10-20T04:59:00Z"))).toBe(false);
  expect(inLevelWindow(time("2026-10-20T05:00:00Z"))).toBe(true);
  expect(inLevelWindow(time("2026-10-20T21:00:00Z"))).toBe(true);
  expect(inLevelWindow(time("2026-10-20T21:05:00Z"))).toBe(false);
  expect(localClock(time("2026-10-26T06:00:00Z")).minute).toBe(420);
  expect(levelSession(time("2026-10-26T13:30:00Z")).phase).toBe("regular");
  expect(levelSession(time("2026-11-02T13:30:00Z")).phase).toBe("extended");
  expect(levelSession(time("2026-11-02T14:30:00Z")).phase).toBe("regular");
  expect(levelSession(time("2026-11-27T18:05:00Z")).phase).toBe("extended");
  expect(levelSession(time("2026-11-26T16:00:00Z")).phase).toBe("closed");
});

function yahoo(symbol: string, now: number, price = 99) { return { chart: { result: [{ meta: { symbol, regularMarketPrice: price, regularMarketTime: now / 1000, chartPreviousClose: 105 }, timestamp: [], indicators: { quote: [{ close: [] }] } }] } }; }
test("Yahoo uses native observation clocks, including meta-only and null candle tails", () => {
  const now = time(), payload = yahoo("FICY", now);
  expect(yahooLevelQuote(payload, "FICY", now)?.at).toBe(now);
  expect(yahooLevelQuote(payload, "FICX", now)).toBeUndefined();
  expect(yahooLevelQuote(yahoo("FICY", now - 300001), "FICY", now)).toBeUndefined();
  expect(yahooLevelQuote(yahoo("FICY", now + 1), "FICY", now)).toBeUndefined();
  const p = payload.chart.result[0]!; p.timestamp = [now / 1000 - 120, now / 1000] as never; p.indicators.quote[0]!.close = [98, null] as never;
  p.meta.regularMarketTime = now / 1000 - 600;
  expect(yahooLevelQuote(payload, "FICY", now)?.at).toBe(now - 120000);
  p.timestamp = [now / 1000 - 600] as never; p.indicators.quote[0]!.close = [98] as never;
  expect(yahooLevelQuote(payload, "FICY", now)).toBeUndefined();
});

test("Yahoo extended candle is current; regular close never uses the after-hours candle", () => {
  const now = time("2026-10-20T20:05:00Z"), end = time("2026-10-20T20:00:00Z"), payload = yahoo("FICY", end - 10 * 60000, 101);
  const p = payload.chart.result[0]!;
  p.timestamp = [(end - 300000) / 1000, end / 1000] as never; p.indicators.quote[0]!.close = [102, 90] as never;
  const q = yahooLevelQuote(payload, "FICY", now)!;
  expect(q.price).toBe(90); expect(q.at).toBe(end); expect(q.close).toMatchObject({ price: 102, at: end - 300000, day: "2026-10-20" });
  p.timestamp = [end / 1000] as never; p.indicators.quote[0]!.close = [90] as never;
  expect(yahooLevelQuote(payload, "FICY", now)?.close).toBeUndefined();
});

test("premarket observation cannot lose its buffer by carrying into the regular session", () => {
  const now = time("2026-10-20T13:31:00Z"), prior = time("2026-10-20T13:29:00Z");
  expect(yahooLevelQuote(yahoo("FICY", prior), "FICY", now)).toBeUndefined();
});

test("Yahoo HTTP path is bounded and handles refusal/malformed data with mocked fetch only", async () => {
  const stub = spyOn(globalThis, "fetch"), now = time();
  const dirs: string[] = [];
  const cfg = config(), originalSources = cfg.ownTermsSources;
  cfg.ownTermsSources = ["yahoo"];
  const quote = () => { const stateDir = mkdtempSync(join(tmpdir(), "level-http-")); dirs.push(stateDir); return fetchYahooLevel("FICY", now, new AbortController().signal, () => now, undefined, { stateDir, cacheMs: 0 }); };
  try {
    stub.mockImplementation((async (url: Parameters<typeof fetch>[0], options: Parameters<typeof fetch>[1]) => {
      expect(String(url)).toContain("includePrePost=true"); expect(options?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify(yahoo("FICY", now)));
    }) as typeof fetch);
    expect((await quote())?.price).toBe(99);
    for (const response of [new Response("rate limited", { status: 429 }), new Response("bad JSON"), new Response("x".repeat(1048577))]) {
      stub.mockResolvedValue(response); expect(await quote()).toBeUndefined();
    }
    stub.mockRejectedValue(new Error("transport failure")); expect(await quote()).toBeUndefined();
  } finally { cfg.ownTermsSources = originalSources; stub.mockRestore(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); }
});

test("stale, future and closed-session prices cannot trigger; futures and bitcoin can on weekends", () => {
  const now = time();
  for (const at of [now - 300001, now + 1, -1]) expect(observe(level(), newLevelState(), 90, now, { at })).toHaveLength(0);
  const weekend = time("2026-10-24T12:00:00Z");
  expect(observe(level(), newLevelState(), 90, weekend)).toHaveLength(0);
  for (const symbol of ["CL=F", "BTC-USD"]) expect(observe(level({ symbol }), newLevelState(), 90, weekend)).toHaveLength(1);
  // Yahoo delays CME futures about ten minutes; a crossing that old must still fire.
  expect(observe(level({ symbol: "CL=F" }), newLevelState(), 90, now, { at: now - 10 * 60_000 })).toHaveLength(1);
  expect(observe(level({ symbol: "CL=F" }), newLevelState(), 90, now, { at: now - 20 * 60_000 - 1 })).toHaveLength(0);
});

test("extended-hour shares require 2% beyond the line, including percentage moves", () => {
  const pre = time("2026-10-20T10:00:00Z");
  expect(observe(level(), newLevelState(), 99, pre)).toHaveLength(0);
  expect(observe(level(), newLevelState(), 97.9, pre)[0]!.text).toContain("before US hours, thin trading");
  expect(observe(level({ op: "above" }), newLevelState(), 101, pre)).toHaveLength(0);
  expect(observe(level({ op: "above" }), newLevelState(), 102.1, pre)).toHaveLength(1);
  expect(observe(level({ op: "dropPct", level: 3 }), newLevelState(), 96, pre, { previous: 100 })).toHaveLength(0);
  expect(observe(level({ op: "risePct", level: 3 }), newLevelState(), 106, pre, { previous: 100 })).toHaveLength(1);
  expect(observe(level({ symbol: "CL=F" }), newLevelState(), 99, pre)).toHaveLength(1);
});

test("touches rearm only beyond the 1% safe margin and remain capped per trading day", () => {
  const l = level(), state = newLevelState(), now = time();
  expect(observe(l, state, 99, now)).toHaveLength(1);
  observe(l, state, 100.9, now); expect(state.levels[bookLevelKey(l)]!.armed).toBe(false);
  expect(observe(l, state, 99, time("2026-10-21T15:00:00Z"))).toHaveLength(0);
  observe(l, state, 101, time("2026-10-21T15:05:00Z"));
  expect(observe(l, state, 99, time("2026-10-21T15:10:00Z"))).toHaveLength(1);
  observe(l, state, 105, time("2026-10-21T15:15:00Z"));
  expect(observe(l, state, 99, time("2026-10-21T15:20:00Z"))).toHaveLength(0);
  const up = level({ op: "above" }), ups = newLevelState(); observe(up, ups, 101); observe(up, ups, 99.1);
  expect(ups.levels[bookLevelKey(up)]!.armed).toBe(false); observe(up, ups, 99); expect(ups.levels[bookLevelKey(up)]!.armed).toBe(true);
});

test("around-clock daily cap uses Berlin rather than the New York date", () => {
  const l = level({ symbol: "BTC-USD" }), s = newLevelState();
  observe(l, s, 99, time("2026-10-20T21:00:00Z")); observe(l, s, 102, time("2026-10-20T21:05:00Z"));
  expect(observe(l, s, 99, time("2026-10-20T22:05:00Z"))).toHaveLength(1);
});

test("until is inclusive; editing and removal reset memory", () => {
  const l = level({ until: "2026-10-20" }), s = newLevelState();
  expect(observe(l, s, 90)).toHaveLength(1);
  expect(observe(l, s, 90, time("2026-10-21T15:00:00Z"))).toHaveLength(0);
  const original = level(), state = newLevelState(); observe(original, state, 90);
  expect(observe({ ...original, note: "Changed instruction" }, state, 90)).toHaveLength(1);
  evaluateBookLevels([], {}, state, time());
  expect(observe(original, state, 90)).toHaveLength(1);
});

test("close warnings and held/confirmation are once per New York day with no false stale close", () => {
  for (const closing of [99, 101]) {
    const l = level({ basis: "close" }), s = newLevelState();
    const warning = observe(l, s, 99); expect(warning[0]!.text).toContain("judged at the close");
    expect(observe(l, s, 99)).toHaveLength(0);
    const after = time("2026-10-20T20:05:00Z");
    expect(observe(l, s, 101, after, { at: -1 })).toHaveLength(0);
    const q = { at: -1, close: { price: closing, at: after - 5 * 60000, day: "2026-10-20" } };
    expect(observe(l, s, 101, after, q)[0]!.kind).toBe(closing < 100 ? "confirmed" : "held");
    expect(observe(l, s, 101, after, q)).toHaveLength(0);
  }
  expect(observe(level({ basis: "close" }), newLevelState(), 99, time("2026-10-26T20:05:00Z"), { close: { price: 99, at: time("2026-10-26T20:00:00Z"), day: "2026-10-26" } })[0]!.kind).toBe("confirmed");
  expect(observe(level({ basis: "close" }), newLevelState(), 99, time("2026-11-02T20:05:00Z"))[0]!.kind).toBe("warning");
});

test("poll records source warnings and missing coverage while good symbols keep working", () => fixture(async (root) => {
  const calls: string[] = [];
  const result = await runLevelPoll({ root, now: time(), signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: [level(), level({ symbol: "FICX" })], errors: [{ path: "agreements.json", block: 0, message: "warning" }] }),
    loadPlan: () => ({ ok: true, plan: [] }),
    quote: async symbol => symbol === "FICY" ? { price: 99, at: time() } : undefined,
    send: async channel => { calls.push(channel); return "accepted"; } });
  expect(result.errors).toHaveLength(1); expect(result.coverage.find(q => q.symbol === "FICX")?.state).toBe("missing_coverage");
  expect(calls.sort()).toEqual(["lead", "telegram"]);
}));

test("observation arriving after poll start is assessed against the advancing clock", () => fixture(async (root) => {
  seedLevels(root, [level()]); let sent = 0;
  await runLevelPoll({ root, now: time(), clock: () => time() + 5000, signal: new AbortController().signal,
    quote: async () => ({ price: 99, at: time() + 2000 }), send: async () => { sent++; return "accepted"; } });
  expect(sent).toBe(2);
}));

test("separate delivery claims survive restart; uncertain or failed channel never blocks the other or replays", () => fixture(async (root) => {
  seedLevels(root, [level()]);
  const sent: string[] = [], poll = () => runLevelPoll({ root, now: time(), signal: new AbortController().signal, quote: async () => ({ price: 99, at: time() }),
    send: async channel => { sent.push(channel); const persisted = readLevelState(root); expect(persisted.notices[0]!.channels[channel]).toBe("uncertain"); if (channel === "telegram") throw new Error("uncertain"); return "accepted"; } });
  await poll(); await poll(); expect(sent.sort()).toEqual(["lead", "telegram"]);
  const s = readLevelState(root); expect(s.notices[0]!.channels).toEqual({ telegram: "uncertain", lead: "accepted" });
  s.notices[0]!.channels.lead = "sending"; saveLevelJson(root, "level-watch-state.json", s);
  expect(readLevelState(root).notices[0]!.channels.lead).toBe("uncertain");
  await poll(); expect(sent).toHaveLength(2);
}));

test("removal or edit during the fetch prevents dispatch of the old crossing", () => fixture(async (root) => {
  seedLevels(root, [level()]);
  let sent = 0;
  await runLevelPoll({ root, now: time(), signal: new AbortController().signal,
    quote: async () => { seedLevels(root, []); return { price: 99, at: time() }; }, send: async () => { sent++; return "accepted"; } });
  expect(sent).toBe(0);
}));

test("competing sell lines are withheld before evaluation", () => fixture(async (root) => {
  const sell = level({ symbol: "SYN" });
  seedLevels(root, [sell, { ...sell, level: 97 }]);
  writeFileSync(join(root, "ideas.jsonl"), JSON.stringify({ id: "original", createdAt: "2026-10-19T15:00:00Z",
    source: "interactive", origin: "desk", action: "hold", direction: "long", symbol: "SYN", horizonDays: 30, exitPrice: 100 }) + "\n");
  const sent: string[] = [];
  await runLevelPoll({ root, now: time(), signal: new AbortController().signal,
    quote: async () => ({ price: 95, at: time() }), send: async channel => { sent.push(channel); return "accepted"; } });
  expect(sent).toEqual([]);
  expect(readLevelState(root).notices).toEqual([]);
}));

test("dispatch rechecks the journal before sending a queued sell line", () => fixture(async (root) => {
  const sell = level({ symbol: "SYN" });
  seedLevels(root, [sell]);
  const journal = join(root, "ideas.jsonl"), original = { id: "original", createdAt: "2026-10-19T15:00:00Z",
    source: "interactive", origin: "desk", action: "hold", direction: "long", symbol: "SYN", horizonDays: 30, exitPrice: 100 };
  writeFileSync(journal, JSON.stringify(original) + "\n");
  const sent: string[] = [];
  const poll = () => runLevelPoll({ root, now: time(), signal: new AbortController().signal,
    quote: async () => ({ price: 95, at: time() }), send: async channel => {
      sent.push(channel);
      if (channel === "telegram") writeFileSync(journal, [original, { ...original, id: "amended", amends: original.id,
        createdAt: "2026-10-20T14:59:00Z", exitPrice: 90 }].map(i => JSON.stringify(i) + "\n").join(""));
      return "accepted";
    } });
  await poll();
  expect(readLevelState(root).notices).toHaveLength(1);
  expect(sent).toEqual(["telegram"]);
  await poll();
  expect(sent).toEqual(["telegram"]);
}));

test("definite failure does not suppress the lead and missing percent baseline is visible", () => fixture(async (root) => {
  seedLevels(root, [level(), level({ symbol: "CL=F", op: "dropPct", level: 3 })]);
  const channels: string[] = [];
  const result = await runLevelPoll({ root, now: time(), signal: new AbortController().signal, quote: async () => ({ price: 99, at: time() }),
    send: async channel => { channels.push(channel); return channel === "telegram" ? "failed" : "accepted"; } });
  expect(channels.sort()).toEqual(["lead", "telegram"]);
  expect(result.coverage.find(c => c.symbol === "CL=F")?.reason).toBe("previous_close_unavailable");
  expect(readLevelState(root).notices[0]!.channels).toEqual({ telegram: "failed", lead: "accepted" });
}));

test("fresh flat holdings withhold a sell-line alarm and name it; unavailable stale holdings leave it armed", () => fixture(async (root) => {
  const fictional = level({ symbol: "FICT", note: "Fictional sell line" });
  seedLevels(root, [fictional]);
  let sends = 0;
  const poll = (held: Set<string> | undefined) => runLevelPoll({ root, now: time(), signal: new AbortController().signal,
    quote: async () => ({ price: 99, at: time() }), heldSymbols: () => held,
    send: async () => { sends++; return "accepted"; } });
  expect((await poll(new Set())).noLongerHeld).toEqual(["FICT"]); expect(sends).toBe(0);
  expect((await poll(undefined)).noLongerHeld).toEqual([]); expect(sends).toBeGreaterThan(0);
}));

test("an expired sell line on a sold name is not named as withheld; an unexpired one still is", () => fixture(async (root) => {
  const poll = (until: string) => {
    seedLevels(root, [level({ symbol: "FICT", note: "Fictional sell line", until })]);
    return runLevelPoll({ root, now: time(), signal: new AbortController().signal,
      quote: async () => ({ price: 99, at: time() }), heldSymbols: () => new Set(), send: async () => "accepted" });
  };
  expect((await poll("2026-10-19")).noLongerHeld).toEqual([]);
  expect((await poll("2026-10-20")).noLongerHeld).toEqual(["FICT"]);
}));

test("off-window poll fetches nothing and corrupt retained state is never silently reset", () => fixture(async (root) => {
  seedLevels(root, [level()]); let called = false;
  const args = { root, signal: new AbortController().signal, quote: async () => { called = true; return undefined; }, send: async () => "accepted" as const };
  await runLevelPoll({ ...args, now: time("2026-10-20T22:00:00Z") }); expect(called).toBe(false);
  writeFileSync(join(root, "level-watch-state.json"), "broken");
  await expect(runLevelPoll({ ...args, now: time() })).rejects.toThrow(); expect(called).toBe(false);
}));

test("calendar timer is inert, runs every day and uses one shared flock", () => {
  const service = readFileSync(join(import.meta.dir, "../ops/systemd/desk-level-watch.service"), "utf8"), timer = readFileSync(join(import.meta.dir, "../ops/systemd/desk-level-watch.timer"), "utf8");
  expect(service).toContain("flock -n -E 0"); expect(service).toContain("nice -n 19"); expect(service).toContain("--locked");
  expect(timer).toContain("OnCalendar=*-*-* 07..22:00/5:00\n"); expect(timer).toContain("OnCalendar=*-*-* 23:00:00\n"); expect(timer).toContain("Persistent=false");
});

test("concurrent OS lock contender cannot enter a poll and does not terminate its owner", () => fixture(async root => {
  const lock = join(root, "level-watch.lock"), marker = join(root, "ready"), entry = join(root, "owned.ts");
  writeFileSync(entry, `await Bun.write(${JSON.stringify(marker)}, 'ready');await Bun.stdin.text();`);
  const owner = Bun.spawn(["flock", "-n", "-E", "0", lock, process.execPath, entry], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  try {
    for (let n = 0; n < 100 && !await Bun.file(marker).exists(); n++) await Bun.sleep(10);
    expect(await Bun.file(marker).exists()).toBe(true);
    const other = Bun.spawn(["flock", "-n", "-E", "0", lock, "sh", "-c", "exit 17"], { stdout: "ignore", stderr: "ignore" });
    expect(await other.exited).toBe(0); owner.stdin.end(); expect(await owner.exited).toBe(0);
  } finally { owner.stdin.end(); await owner.exited; }
}));

test("notice templates use the note verbatim, plain prices, Berlin clock and operation direction", () => {
  expect(observe(level(), newLevelState(), 99)[0]!.text).toBe("Ficy sell line: Ficy (FICY) at 99, below the 100 line (17:00 Berlin). Nothing was traded; the desk has seen it too.");
  const l = level({ basis: "close" }), state = newLevelState();
  expect(observe(l, state, 99)[0]!.text).toBe("Ficy sell line: Ficy (FICY) at 99, below the 100 line (17:00 Berlin). This line is judged at the close, so nothing to do yet; the close result follows tonight.");
  expect(observe(l, state, 101, time("2026-10-20T20:05:00Z"), { close: { price: 101, at: time("2026-10-20T20:00:00Z"), day: "2026-10-20" } })[0]!.text).toBe("Ficy sell line: Ficy (FICY) closed at 101, back above the 100 line, so the close did not confirm it. No action.");
  expect(observe(l, newLevelState(), 99, time("2026-10-20T20:05:00Z"), { close: { price: 99, at: time("2026-10-20T20:00:00Z"), day: "2026-10-20" } })[0]!.text).toBe("Ficy sell line: Ficy (FICY) closed at 99, below the 100 line. The close confirms it. Nothing was traded; the desk has seen it too.");
  expect(observe(level({ op: "dropPct", level: 3 }), newLevelState(), 96, time(), { previous: 100 })[0]!.text).toContain("down 4% on the day");
  expect(observe(level({ op: "risePct", level: 3 }), newLevelState(), 104, time(), { previous: 100 })[0]!.text).toContain("up 4% on the day");
});

test("notices name futures and coins, qualify stocks and funds, and keep unknown tickers", () => {
  for (const [symbol, name] of [["NQ=F", "Nasdaq futures"], ["CL=F", "Oil (US)"], ["BTC-USD", "Bitcoin"], ["FICTB", "Fictb (FICTB)"], ["QQQ", "Nasdaq 100 fund (QQQ)"], ["ZZZZZZ", "ZZZZZZ"]]) {
    const l = level({ symbol, note: "Watch this line" });
    const notice = observe(l, newLevelState(), 99, time(), {}, { FICTB: "Fictb", QQQ: "Nasdaq 100 fund" })[0]!;
    expect(notice.text).toBe(`Watch this line: ${name} at 99, below the 100 line (17:00 Berlin). Nothing was traded; the desk has seen it too.`);
  }
  expect(observe(level({ symbol: "FICTB", note: "Fictb line" }), newLevelState(), 97, time("2026-10-20T10:00:00Z"), {}, { FICTB: "Fictb" })[0]!.text)
    .toBe("Fictb line: Fictb (FICTB) at 97, below the 100 line (12:00 Berlin, before US hours, thin trading). Nothing was traded; the desk has seen it too.");
});

test("saved notice text and deduplication ids survive naming changes and restart", () => fixture(root => {
  const l = level(), state = newLevelState(), notice = observe(l, state, 99)[0]!;
  const id = JSON.stringify([bookLevelKey(l), state.levels[bookLevelKey(l)]!.generation, "touch", "2026-10-20"]);
  expect(notice.id).toBe(id);
  const oldText = "Ficy sell line: FICY at 99, below the 100 line (17:00 Berlin). The desk lead has been alerted. Information only; nothing was traded.";
  notice.text = oldText;
  saveLevelJson(root, "level-watch-state.json", state);
  const restarted = readLevelState(root);
  expect(observe(l, restarted, 99, time(), {}, { FICY: "New company name" })).toEqual([]);
  expect(restarted.notices).toHaveLength(1);
  expect(restarted.notices[0]!.id).toBe(id);
  expect(restarted.notices[0]!.text).toBe(oldText);
}));

test("poll resolves page names from configuration and saved issuers without HTTP", () => fixture(async (root) => {
  seedLevels(root, ["FICTB", "FICTG", "ZZZZZZ"].map(symbol => level({ symbol, note: "Watch this line" })));
  const data = join(root, "desk"); mkdirSync(join(data, "cache/sec"), { recursive: true });
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ dailyPage: { instruments: { FICTB: { name: "Fictb", kind: "company", currency: "USD" } } } }));
  writeFileSync(join(data, "cache/sec/company_tickers.json"), JSON.stringify({ at: 0, text: JSON.stringify({ 0: { cik_str: 1, ticker: "FICTG", title: "FICTG INC." } }) }));
  const script = `
    const { runLevelPoll } = await import(${JSON.stringify(join(import.meta.dir, "../src/level-watch.ts"))});
    globalThis.fetch = () => { throw new Error("Unexpected HTTP name lookup"); };
    const messages = [];
    await runLevelPoll({ root: ${JSON.stringify(root)}, now: ${time()}, signal: new AbortController().signal,
      quote: async () => ({ price: 99, at: ${time()} }), send: async (channel, notice) => { if (channel === "telegram") messages.push(notice.text); return "accepted"; } });
    console.log(JSON.stringify(messages));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, DESK_DATA_DIR: data, OML_DIR: join(root, "source") }, stdout: "pipe", stderr: "pipe" });
  const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(errors).toBe(""); expect(code).toBe(0);
  const messages = JSON.parse(output) as string[];
  expect(messages).toHaveLength(3);
  for (const name of ["Fictb (FICTB)", "Fictg (FICTG)", "ZZZZZZ"]) expect(messages.some(text => text.startsWith(`${name} at 99,`))).toBe(true);
}));

test("missing close at 23:00 survives restart, missing mornings and expiry, then sends its original date once", () => fixture(async (root) => {
  const l = level({ basis: "close", until: "2026-10-20" }); seedLevels(root, [l]);
  const messages: string[] = [], dates: string[] = [];
  const poll = (now: number, available: boolean) => runLevelPoll({ root, now, signal: new AbortController().signal,
    quote: async (_symbol, _now, _signal, _clock, date) => {
      if (date) dates.push(date);
      return date === "2026-10-20" && available ? { price: 99, at: -1, close: { price: 99, at: time("2026-10-20T20:00:00Z"), day: date } } : undefined;
    }, send: async (_channel, n) => { messages.push(n.text); return "accepted"; } });
  let result = await poll(time("2026-10-20T21:00:00Z"), false);
  expect(result.pendingCloses).toEqual([{ symbol: "FICY", day: "2026-10-20" }]);
  result = await poll(time("2026-10-21T05:00:00Z"), false); expect(result.pendingCloses).toHaveLength(1); expect(messages).toHaveLength(0);
  result = await poll(time("2026-10-22T05:00:00Z"), true); expect(result.pendingCloses).toHaveLength(0);
  expect(messages).toHaveLength(2); expect(messages[0]).toContain("closed on Oct 20 at 99"); expect(messages[1]).toContain("The close confirms it");
  await poll(time("2026-10-22T05:05:00Z"), true); expect(messages).toHaveLength(2); expect(dates).toEqual(["2026-10-20", "2026-10-20"]);
}));

test("late percentage close preserves its own previous-close reference, and late held names the date", () => {
  const l = level({ basis: "close", op: "dropPct", level: 3 }), state = newLevelState(); observe(l, state, 96, time(), { previous: 100 });
  const result = observe(l, state, 80, time("2026-10-21T05:00:00Z"), { at: -1, previous: 80, closes: [{ price: 99, at: time("2026-10-20T20:00:00Z"), day: "2026-10-20" }] });
  expect(result[0]!.kind).toBe("held"); expect(result[0]!.text).toContain("closed on Oct 20 at 99, down 1% on the day");
  const recovered = newLevelState(); observe(l, recovered, 96, time(), { previous: 100 });
  expect(observe(l, recovered, 101, time("2026-10-21T05:00:00Z"), { at: -1, closes: [{ price: 101, at: time("2026-10-20T20:00:00Z"), day: "2026-10-20" }] })[0]!.text).toContain("up 1% on the day");
});

test("historical Yahoo candle is tied to the requested day, never today's regular close", () => {
  const now = time("2026-10-21T15:00:00Z"), payload = yahoo("FICY", now, 80), p = payload.chart.result[0]!;
  p.timestamp = [time("2026-10-20T19:55:00Z") / 1000] as never; p.indicators.quote[0]!.close = [99] as never;
  expect(yahooLevelQuote(payload, "FICY", now, "2026-10-20")?.close).toMatchObject({ day: "2026-10-20", price: 99 });
  expect(yahooLevelQuote(payload, "FICY", now)?.close).toBeUndefined();
});

test("accepted notice without reply link remains visible in status and never dispatches again", () => fixture(async (root) => {
  seedLevels(root, [level()]); let calls = 0;
  const poll = () => runLevelPoll({ root, now: time(), signal: new AbortController().signal, quote: async () => ({ price: 99, at: time() }),
    send: async channel => { calls++; return channel === "telegram" ? "accepted_without_reply_link" : "accepted"; } });
  const result = await poll(); expect(result.delivery[0]!.channels.telegram).toBe("accepted_without_reply_link"); expect(result.delivery[0]!.reason).toContain("reply may not reach the lead");
  await poll(); expect(calls).toBe(2);
}));

const delivered = (state: ReturnType<typeof newLevelState>) => { for (const n of state.notices) n.channels = { telegram: "accepted", lead: "accepted" }; };

for (const symbol of ["FICY", "ZZZZ-USD"]) test(`a crossing while armed is used up and never carried into the next day (${symbol})`, () => {
  for (const op of ["below", "above"] as const) {
    const l = level({ symbol, op }), beyond = op === "below" ? 99 : 101, back = op === "below" ? 101 : 99;
    const once = newLevelState();
    expect(observe(l, once, beyond)).toHaveLength(1);
    expect(observe(l, once, beyond, time("2026-10-21T15:00:00Z"))).toHaveLength(0);
    const s = newLevelState();
    expect(observe(l, s, beyond)).toHaveLength(1);
    observe(l, s, back, time("2026-10-20T15:05:00Z")); expect(s.levels[bookLevelKey(l)]!.armed).toBe(true);
    expect(observe(l, s, beyond, time("2026-10-20T15:10:00Z"))).toHaveLength(0);
    expect(s.levels[bookLevelKey(l)]!.armed).toBe(false);
    expect(observe(l, s, beyond, time("2026-10-21T15:00:00Z"))).toHaveLength(0);
    observe(l, s, back, time("2026-10-21T15:05:00Z"));
    expect(observe(l, s, beyond, time("2026-10-21T15:10:00Z"))).toHaveLength(1);
  }
});

test("a note edit keeps the crossing unless the old touch never reached the lead; a re-added row starts afresh", () => {
  const l = level(), key = bookLevelKey(l), edited = { ...l, note: "Edited line" };
  const s = newLevelState(); observe(l, s, 99); delivered(s);
  const first = s.levels[key]!.generation;
  expect(observe(edited, s, 99, time("2026-10-20T15:05:00Z"))).toHaveLength(0);
  expect(s.levels[key]!.generation).not.toBe(first);
  expect(observe(edited, s, 99, time("2026-10-21T15:00:00Z"))).toHaveLength(0);
  const pending = newLevelState(); observe(l, pending, 99);
  const again = observe(edited, pending, 99, time("2026-10-20T15:05:00Z"));
  expect(again).toHaveLength(1); expect(again[0]!.text).toStartWith("Edited line:");
  const readded = newLevelState(); observe(l, readded, 99); delivered(readded);
  evaluateBookLevels([], {}, readded, time("2026-10-20T15:05:00Z"));
  expect(observe(l, readded, 99, time("2026-10-20T15:10:00Z"))).toHaveLength(1);
  expect(observe(l, readded, 99, time("2026-10-20T15:15:00Z"))).toHaveLength(0);
  expect(observe(l, readded, 99, time("2026-10-21T15:00:00Z"))).toHaveLength(0);
});

test("a memory saved by the earlier version keeps its generation, and phone does not change the key", () => {
  const l = level(), key = '["FICY","below",100,"touch",null]';
  expect(bookLevelKey(l)).toBe(key); expect(bookLevelKey({ ...l, phone: false })).toBe(key);
  const s = newLevelState();
  s.levels[key] = { revision: '["Ficy sell line",["portfolio.md"]]', generation: "saved-generation", active: true, armed: false, lastTouchDay: "2026-10-19", warnings: [], closes: [] };
  expect(observe(l, s, 99)).toHaveLength(0);
  expect(s.levels[key]!.generation).toBe("saved-generation");
});

test("a lead-only row reaches only the lead, previews nothing for the phone and stays out of delivery problems", () => fixture(async (root) => {
  const rows = [level({ note: "Watch line", phone: false }), level({ symbol: "FICX", basis: "close", note: "Watch line", phone: false })];
  seedLevels(root, rows);
  const sent: string[] = [];
  const poll = (dryRun = false) => runLevelPoll({ root, now: time(), dryRun, signal: new AbortController().signal, quote: async () => ({ price: 99, at: time() }),
    send: async (channel, n) => { sent.push(`${channel} ${n.symbol}`); return n.symbol === "FICX" ? "failed" : "accepted"; } });
  expect((await poll(true)).telegramPreview).toEqual([]); expect(sent).toEqual([]);
  const status = await poll();
  expect(sent.sort()).toEqual(["lead FICX", "lead FICY"]);
  const notices = readLevelState(root).notices;
  expect(notices.map(n => [n.symbol, n.kind, n.phone, n.channels])).toEqual([
    ["FICY", "touch", false, { telegram: "suppressed", lead: "accepted" }], ["FICX", "warning", false, { telegram: "suppressed", lead: "failed" }]]);
  expect(status.delivery.map(d => d.id)).toEqual([notices[1]!.id]);
}));

test("flipping a fired row to lead-only and back while beyond its line rings nothing", () => {
  const l = level(), key = bookLevelKey(l), s = newLevelState(); observe(l, s, 99); delivered(s);
  const first = s.levels[key]!.generation;
  expect(observe({ ...l, phone: false }, s, 99, time("2026-10-20T15:05:00Z"))).toHaveLength(0);
  expect(s.levels[key]!.generation).not.toBe(first);
  expect(observe(l, s, 99, time("2026-10-20T15:10:00Z"))).toHaveLength(0);
  expect(observe({ ...l, phone: false }, s, 99, time("2026-10-21T15:00:00Z"))).toHaveLength(0);
  expect(observe(l, s, 99, time("2026-10-21T15:05:00Z"))).toHaveLength(0);
});

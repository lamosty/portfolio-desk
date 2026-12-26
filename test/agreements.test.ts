import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bookLevelKey, type SourcedLevel } from "../src/agreement-types";
import {
  readLevelState,
} from "../src/level-watch";
import {
  AGREEMENTS_ACTIVATE_JOURNAL,
  AGREEMENTS_FILE,
  AGREEMENTS_LOCK_FILE,
  AGREEMENTS_MAX_BYTES,
  AGREEMENTS_PENDING_FILE,
  AGREEMENTS_ROLLBACK_JOURNAL,
  AgreementsAssentError,
  AgreementsBusyError,
  AgreementsCeilingError,
  AgreementsConflictError,
  AgreementsRecoveryError,
  AgreementsTransitionPendingError,
  activePolicyLines,
  agreementsLevelsLoader,
  checkAgreementsReleaseGate,
  emptyAgreementsStore,
  initAgreements,
  readAgreements,
  readAgreementsHistory,
  recoverAgreements,
  withAgreementsLock,
  writeAgreements,
  agreementLevelId,
  type AgreementsStore,
} from "../src/agreements";
import { runAgreementsCli } from "../scripts/agreements-write";
import { runLevelWatches } from "../scripts/level-watch";
import { loadSymbolBookContext } from "../src/store-readers";

const NOW = "2028-06-15T15:00:00.000Z";
const time = (s: string) => Date.parse(s);
/** A level under the id the store's write tool requires: the one built from its fields. */
const canonical = <T extends AgreementsStore["levels"][number]>(l: T): T => ({ ...l, id: agreementLevelId(l) });

function withTemp(fn: (root: string) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "desk-agree-"));
  const run = async () => {
    try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
  };
  return run();
}

const PAUSE_WORDS = "Hold the synthetic fund top-ups until further notice.";

function baseStore(): AgreementsStore {
  return {
    ...emptyAgreementsStore(NOW),
    pots: [{ pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 }],
    bets: [{ id: "fic-makers", name: "Fic makers", tag: "owner", symbols: ["FICX", "FICY"], capPct: 35, mode: "new-money-only" }],
    labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold for 3y thesis" }],
    levels: [{ id: "lvl-ficx", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 100, basis: "touch", note: "Fictex watch below 100", until: "2028-12-31" }],
    events: [{ id: "ev-reg", tag: "desk", type: "sec_registration", company: "Ficcorp", note: "Watch Form S-1", until: "2028-12-31" }],
    plan: [{ id: "step-1", tag: "owner", title: "Trim Fictex on bounce", date: "2028-06-01", condition: "Close above 130 for two consecutive sessions", state: "waiting", agreed: "2028-06-01" }],
    stress: [{ subject: "FICX", tag: "desk", class: "stock", symbols: ["FICX"], note: "Watch funding risk", until: "2028-12-31T00:00:00Z" }],
    fundMap: [{ symbol: "FICETF", currency: "EUR", tag: "desk", name: "Fic Global Index", split: { USD: 70, EUR: 30 }, source: "https://example.invalid/factsheet", read: "2028-06-01" }],
    standingPlanOverrides: [{ planId: "fic-weekly", tag: "owner", status: "paused", since: "2028-06-03", words: PAUSE_WORDS, source: "chat 2028-06-03" }],
    rules: [
      { id: "rule-switch", tag: "owner", kind: "switch_action", date: "2028-06-01", summary: "Five invented gauges: alpha, beta, gamma, delta, epsilon. Two of five red pauses new buys in the synthetic fund FUNDX; no automatic sale." },
      { id: "rule-synthetic-cap", tag: "owner", kind: "new_money_cap", date: "2028-06-04", symbols: ["FICX", "FICY"], summary: "Invented basket accepts at most three new tokens." },
      { id: "rule-synthetic-cash", tag: "owner", kind: "cash_cap", date: "2028-06-01", summary: "Keep two imaginary credits available." },
      { id: "rule-synthetic-policy", tag: "owner", kind: "owner_policy", date: "2028-06-01", summary: "Review the synthetic fund when gauge alpha changes." },
    ],
  };
}

async function runWatcher(root: string, at = NOW, price?: number, quoted?: string[]) {
  const prevData = process.env.DESK_DATA_DIR, prevOml = process.env.OML_DIR;
  process.env.DESK_DATA_DIR = root; process.env.OML_DIR = join(root, "source");
  try {
    const now = time(at);
    return await runLevelWatches({
      root, now, clock: () => now, signal: new AbortController().signal,
      quote: async (sym, _now, _signal, _clock, closeDay) => {
        quoted?.push(sym);
        return sym === "FICX" && !closeDay && price !== undefined ? { price, at: now, previous: 120 } : undefined;
      },
      daily: async () => undefined, heldSymbols: () => new Set(["FICX"]),
      lead: "test-lead", adapter: "/nonexistent-adapter",
    }, (() => { throw new Error("nothing may be sent in this test"); }) as never);
  } finally {
    if (prevData === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = prevData;
    if (prevOml === undefined) delete process.env.OML_DIR; else process.env.OML_DIR = prevOml;
  }
}

test("CAS, owner assent guard, history chain, activePolicyLines and release gate enforce invariants", () => withTemp((root) => {
  const rev1 = initAgreements(root, baseStore(), { actor: "test", source: "bootstrap 2028-06-15", ownerWords: "Confirmed initial rules", now: NOW });
  expect(rev1.revision).toBe(1);
  expect(checkAgreementsReleaseGate(root).ok).toBe(true);

  const lines = activePolicyLines(rev1).join("\n");
  expect(lines).toContain("Plan fic-weekly paused since 2028-06-03");
  expect(lines).toContain("Two of five red pauses new buys");
  expect(lines).toContain("Fic makers: 35% cap (new-money-only)");

  expect(() => writeAgreements(root, s => ({ ...s, stress: [] }), {
    expectedRevision: 0, actor: "desk", op: "remove", id: "FICX", now: NOW,
  })).toThrow(AgreementsConflictError);

  const rev2 = writeAgreements(root, s => ({
    ...s,
    stress: [{ subject: "FICY", tag: "desk", class: "stock", symbols: ["FICY"], note: "Desk stress note", until: "2028-12-31T00:00:00Z" }],
  }), { expectedRevision: 1, actor: "desk", op: "replace", id: "stress", now: NOW });
  expect(rev2.revision).toBe(2);

  expect(() => writeAgreements(root, s => ({
    ...s,
    levels: [canonical({ ...s.levels[0]!, level: 95 })],
  }), { expectedRevision: 2, actor: "desk", op: "replace", id: "lvl-ficx", now: NOW })).toThrow(AgreementsAssentError);

  const rev3 = writeAgreements(root, s => ({
    ...s,
    levels: [canonical({ ...s.levels[0]!, level: 95 })],
  }), { expectedRevision: 2, actor: "lead", op: "replace", id: "lvl-ficx", ownerWords: "Move Fictex alert to 95", source: "chat 2028-06-15", now: NOW });
  expect(rev3.revision).toBe(3);
  expect(readAgreementsHistory(root)).toHaveLength(3);
  expect(checkAgreementsReleaseGate(root).ok).toBe(true);
}));

test("apply refuses a level added or changed under an id not built from its fields, and duplicate ids and watcher keys", () => withTemp((root) => {
  initAgreements(root, baseStore(), { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });
  const words = { actor: "lead", ownerWords: "Invented words", source: "chat 2028-06-15" };
  const apply = (op: string, id: string, levels: (s: AgreementsStore) => AgreementsStore["levels"]) => {
    const cur = readAgreements(root);
    if (!cur.ok) throw new Error(cur.error);
    return runAgreementsCli(["apply", "--root", root], JSON.stringify({ expectedRevision: cur.data.revision, op, id, ...words, next: { ...cur.data, levels: levels(cur.data) } }));
  };
  const old = baseStore().levels[0]!;
  const ficw = { id: "lvl-ficw", tag: "owner" as const, kind: "alert" as const, symbol: "FICW", op: "below" as const, level: 60, basis: "close" as const, note: "Invented FICW watch" };
  expect(() => apply("add", "lvl-ficw", s => [...s.levels, ficw])).toThrow(/Level "lvl-ficw" must carry the id built from its fields: \["FICW","below",60,"close",null\]/);
  expect(() => apply("replace", old.id, () => [{ ...old, level: 95 }])).toThrow(/must carry the id built from its fields/);
  expect(() => apply("renew", old.id, () => [{ ...old, until: "2029-06-30" }])).toThrow(/must carry the id built from its fields/);
  // The same id twice, and the same watcher key under two ids, are refused by the store itself.
  expect(() => apply("add", "dup", s => [...s.levels, canonical(ficw), { ...canonical(ficw), level: 61 }])).toThrow(/Duplicate levels id/);
  expect(() => apply("add", "dup", () => [canonical(old), { ...old, note: "Same line again" }])).toThrow(/Duplicate levels watcher key/);
  expect(readAgreements(root)).toMatchObject({ ok: true, data: { revision: 1 } });
  // Under its canonical id the line is written; a level left as it was keeps its old id.
  expect(apply("add", "ficw", s => [...s.levels, canonical(ficw)])).toBe(0);
  expect(apply("renew", old.id, s => s.levels.map(l => l.id === old.id ? canonical({ ...l, until: "2029-06-30" }) : l))).toBe(0);
  const after = readAgreements(root);
  if (!after.ok) throw new Error(after.error);
  expect(after.data.levels.map(l => l.id).sort()).toEqual([agreementLevelId(ficw), agreementLevelId({ ...old, until: "2029-06-30" })].sort());
}));

test("agreementLevelId cuts a long watcher key with a digest at the id's limit", () => {
  const long = { symbol: "FICX", op: "below" as const, level: 100, basis: "touch" as const, note: "n", until: "2028-12-31" };
  expect(agreementLevelId(long)).toBe(bookLevelKey(long));
  const huge = { ...long, symbol: "F".repeat(110) };
  const id = agreementLevelId(huge);
  expect(id).toHaveLength(117);
  expect(id.startsWith(bookLevelKey(huge).slice(0, 100) + "#")).toBe(true);
});

test("runtime reader, loader and recovery reject silent content tampering and duplicate watcher keys", () => withTemp((root) => {
  initAgreements(root, baseStore(), { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });

  expect(() => writeAgreements(root, s => ({
    ...s,
    levels: [
      { id: "lvl-ficx-a", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 100, basis: "touch", note: "First watch", until: "2028-12-31" },
      { id: "lvl-ficx-b", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 100, basis: "touch", note: "Competing watch", until: "2028-12-31" },
    ],
  }), { expectedRevision: 1, actor: "lead", op: "add", id: "lvl-ficx-b", ownerWords: "Add duplicate", source: "chat 2028-06-15", now: NOW })).toThrow(/watcher key/i);

  const storePath = join(root, AGREEMENTS_FILE);
  const tampered = JSON.parse(readFileSync(storePath, "utf8")) as AgreementsStore;
  tampered.levels = [];
  writeFileSync(storePath, JSON.stringify(tampered) + "\n", "utf8");

  expect(readAgreements(root).ok).toBe(false);
  expect(agreementsLevelsLoader(root)().ok).toBe(false);
  expect(() => recoverAgreements(root)).toThrow(AgreementsRecoveryError);
  expect(checkAgreementsReleaseGate(root).ok).toBe(false);
}));

test("OS flock releases automatically on real child SIGKILL and serializes competing processes", () => withTemp(async (root) => {
  initAgreements(root, baseStore(), { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });

  const holderScript = `
    import { withAgreementsLock } from ${JSON.stringify(join(process.cwd(), "src/agreements.ts"))};
    withAgreementsLock(${JSON.stringify(root)}, () => {
      console.log("LOCK_READY");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    }, 2000);
  `;
  const holder = Bun.spawn(["bun", "-e", holderScript], { stdout: "pipe", stderr: "pipe" });
  const chunk = await holder.stdout.getReader().read();
  expect(new TextDecoder().decode(chunk.value)).toContain("LOCK_READY");
  expect(() => withAgreementsLock(root, () => "nope", 60)).toThrow(AgreementsBusyError);

  holder.kill("SIGKILL");
  await holder.exited;

  const rev2 = writeAgreements(root, s => ({ ...s, stress: [] }), {
    expectedRevision: 1, actor: "desk", op: "remove", id: "FICX", now: NOW,
  });
  expect(rev2.revision).toBe(2);

  const racerScript = (idx: number) => `
    import { writeAgreements } from ${JSON.stringify(join(process.cwd(), "src/agreements.ts"))};
    try {
      const res = writeAgreements(${JSON.stringify(root)}, s => ({
        ...s,
        stress: [{ subject: "RACE${idx}", tag: "desk", class: "stock", symbols: ["FICX"], note: "Racer ${idx}", until: "2028-12-31T00:00:00Z" }],
      }), { expectedRevision: 2, actor: "racer-${idx}", op: "add", id: "race-${idx}", now: ${JSON.stringify(NOW)} });
      console.log("OK:" + res.revision);
    } catch (e) {
      console.log("ERR:" + (e instanceof Error ? e.constructor.name : String(e)));
    }
  `;
  const [p1, p2] = [
    Bun.spawn(["bun", "-e", racerScript(1)], { stdout: "pipe", stderr: "pipe" }),
    Bun.spawn(["bun", "-e", racerScript(2)], { stdout: "pipe", stderr: "pipe" }),
  ];
  const [out1, out2] = await Promise.all([new Response(p1.stdout).text(), new Response(p2.stdout).text()]);
  await Promise.all([p1.exited, p2.exited]);
  const results = [out1.trim(), out2.trim()];
  expect(results.filter(r => r === "OK:3")).toHaveLength(1);
  expect(results.filter(r => r.startsWith("ERR:AgreementsConflictError") || r.startsWith("ERR:AgreementsBusyError"))).toHaveLength(1);
  expect(checkAgreementsReleaseGate(root).ok).toBe(true);

  const badRoot = join(root, "bad-lock-root");
  mkdirSync(badRoot);
  symlinkSync(join(root, AGREEMENTS_FILE), join(badRoot, AGREEMENTS_LOCK_FILE));
  expect(() => withAgreementsLock(badRoot, () => true, 50)).toThrow(AgreementsRecoveryError);
}));

test("crash recovery handles orphan pending, torn uncommitted history tail, and committed roll-forward", () => withTemp((root) => {
  initAgreements(root, baseStore(), { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });

  expect(() => writeAgreements(root, s => ({ ...s, stress: [] }), {
    expectedRevision: 1, actor: "desk", op: "remove", id: "FICX", now: NOW, crashAfter: "pending",
  })).toThrow(/pending/i);
  expect(existsSync(join(root, AGREEMENTS_PENDING_FILE))).toBe(true);
  expect(recoverAgreements(root)).toEqual({ action: "discarded-orphan", revision: 1 });

  expect(() => writeAgreements(root, s => ({ ...s, stress: [] }), {
    expectedRevision: 1, actor: "desk", op: "remove", id: "FICX", now: NOW, crashAfter: "torn-history",
  })).toThrow(/mid-history/i);
  expect(readAgreements(root).ok).toBe(false);
  expect(agreementsLevelsLoader(root)().ok).toBe(false);
  expect(recoverAgreements(root)).toEqual({ action: "repaired-torn-history", revision: 1 });
  expect(readAgreements(root)).toMatchObject({ ok: true, data: { revision: 1 } });

  expect(() => writeAgreements(root, s => ({ ...s, stress: [] }), {
    expectedRevision: 1, actor: "desk", op: "remove", id: "FICX", now: NOW, crashAfter: "history",
  })).toThrow(/history/i);
  expect(readAgreements(root).ok).toBe(false);
  expect(recoverAgreements(root)).toEqual({ action: "rolled-forward", revision: 2 });
  expect(readAgreements(root)).toMatchObject({ ok: true, data: { revision: 2, stress: [] } });
  expect(checkAgreementsReleaseGate(root).ok).toBe(true);
}));

test("leftover legacy transition journals fail closed in read, write, recovery and CLI apply", () => withTemp((root) => {
  initAgreements(root, baseStore(), { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });
  const storeBefore = readFileSync(join(root, AGREEMENTS_FILE), "utf8");
  for (const journal of [AGREEMENTS_ROLLBACK_JOURNAL, AGREEMENTS_ACTIVATE_JOURNAL]) {
    writeFileSync(join(root, journal), JSON.stringify({ version: 1 }));
    expect(readAgreements(root).ok).toBe(false);
    expect(agreementsLevelsLoader(root)().ok).toBe(false);
    expect(() => recoverAgreements(root)).toThrow(AgreementsTransitionPendingError);
    expect(() => writeAgreements(root, c => ({ ...c, stress: [] }), { expectedRevision: 1, actor: "desk", op: "remove", id: "blocked", now: NOW })).toThrow(AgreementsTransitionPendingError);
    expect(() => runAgreementsCli(["apply", "--root", root], JSON.stringify({
      expectedRevision: 1, actor: "cli", op: "remove", id: "blocked-cli", next: { ...JSON.parse(storeBefore), stress: [] },
    }))).toThrow(AgreementsTransitionPendingError);
    expect(checkAgreementsReleaseGate(root).ok).toBe(false);
    rmSync(join(root, journal));
  }
  expect(readAgreements(root).ok).toBe(true);
}));

test("a level changed through writeAgreements changes what the watcher evaluates, and corrupt agreements.json fails closed", () => withTemp(async (root) => {
  initAgreements(root, baseStore(), { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });
  const first = await runWatcher(root, NOW, 102);
  expect(first.status.evaluated).toBe(true);
  expect(first.status.levels).toBe(1);
  expect(readLevelState(root).notices).toHaveLength(0);

  const cur = readAgreements(root);
  if (!cur.ok) throw new Error(cur.error);
  const id = cur.data.levels[0]!.id;
  writeAgreements(root, s => ({ ...s, levels: s.levels.map(l => (l.id === id ? canonical({ ...l, level: 105 }) : l)) }), {
    expectedRevision: cur.data.revision, actor: "desk", op: "replace", id, ownerWords: "Move the Fictex watch to 105.", source: "chat", now: NOW,
  });
  const second = await runWatcher(root, NOW, 102);
  expect(second.status.evaluated).toBe(true);
  const raisedKey = bookLevelKey({ symbol: "FICX", op: "below", level: 105, basis: "touch", note: "Fictex watch below 100", until: "2028-12-31", sources: [AGREEMENTS_FILE] } as SourcedLevel);
  expect(readLevelState(root).notices.map(n => n.levelKey)).toEqual([raisedKey]);

  writeFileSync(join(root, AGREEMENTS_FILE), "{ not json");
  const corrupt = await runWatcher(root, NOW, 98);
  expect(corrupt.status.evaluated).toBe(false);
  expect(corrupt.status.levels).toBe(0);
  expect(corrupt.status.errors.some(e => e.path === AGREEMENTS_FILE)).toBe(true);
}));

// The agreements store keeps expired alarm lines and done plan steps as records: the watcher skips a line past its
// end date, and the symbol tool hides it as the projection's alarms do.
test("expired alarm lines and done plan steps stay records: the watcher skips an expired line and the symbol tool hides it", () => withTemp(async (root) => {
  const s = baseStore();
  const expiredFice = { id: "lvl-fice-old", tag: "owner" as const, kind: "alert" as const, symbol: "FICE", op: "below" as const, level: 20, basis: "touch" as const, note: "Expired Ficecho line", until: "2028-05-01" };
  // An expired line on the same symbol as the live one, which today's price would cross.
  const expiredFicx = { ...expiredFice, id: "lvl-ficx-old", symbol: "FICX", level: 105, note: "Expired Fictex line" };
  initAgreements(root, {
    ...s,
    levels: [...s.levels, expiredFice, expiredFicx],
    plan: [...s.plan, { id: "step-done", tag: "owner", title: "Done invented step", date: "2028-05-01", condition: "Already done", state: "done", agreed: "2028-04-20" }],
  }, { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });
  const quoted: string[] = [];
  const run = await runWatcher(root, NOW, 95, quoted);
  expect(run.status.evaluated).toBe(true);
  expect(run.status.levels).toBe(1);
  expect(quoted).toContain("FICX");
  expect(quoted).not.toContain("FICE");
  const notices = readLevelState(root).notices;
  expect(notices.filter(n => n.symbol === "FICE")).toEqual([]);
  expect(notices.filter(n => n.levelKey === bookLevelKey(expiredFicx))).toEqual([]);
  expect(notices.filter(n => n.levelKey === bookLevelKey(s.levels[0]!)).length).toBeGreaterThan(0);
  const ficx = loadSymbolBookContext("FICX", root, undefined, NOW);
  expect(ficx.source === "projection" ? ficx.levels.map(l => l.cond) : undefined).toEqual(["below 100 (touch)"]);
  const fice = loadSymbolBookContext("FICE", root, undefined, NOW);
  expect(fice.source === "projection" ? fice.levels : undefined).toEqual([]);
  const stored = readAgreements(root);
  expect(stored.ok && stored.data.plan.find(p => p.id === "step-done")?.state).toBe("done");
}));

test("24 KB byte ceiling (including trailing newline), CLI entry point and retired Book commands work end to end", () => withTemp((root) => {
  initAgreements(root, baseStore(), { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: NOW });
  const hugeRules = Array.from({ length: 80 }, (_, i) => ({
    id: `r-${i}`, tag: "desk" as const, kind: "owner_policy" as const, date: "2028-06-01",
    summary: `Rule ${i} `.padEnd(350, "x"),
  }));
  expect(() => writeAgreements(root, s => ({ ...s, rules: hugeRules }), {
    expectedRevision: 1, actor: "desk", op: "add", id: "huge", now: NOW,
  })).toThrow(AgreementsCeilingError);
  expect(Buffer.byteLength(readFileSync(join(root, AGREEMENTS_FILE), "utf8"), "utf8")).toBeLessThanOrEqual(AGREEMENTS_MAX_BYTES);

  const cur = readAgreements(root);
  expect(cur.ok).toBe(true);
  if (!cur.ok) return;
  const code = runAgreementsCli(["apply", "--root", root], JSON.stringify({
    expectedRevision: 1, actor: "cli", op: "remove", id: "stress",
    next: { ...cur.data, stress: [] },
  }));
  expect(code).toBe(0);
  expect(runAgreementsCli(["check-gate", "--root", root])).toBe(0);
  expect(runAgreementsCli(["stage", "--root", root])).toBe(2);
  expect(runAgreementsCli(["activate", "--root", root])).toBe(2);
  expect(runAgreementsCli(["rollback", "--root", root])).toBe(2);
}));

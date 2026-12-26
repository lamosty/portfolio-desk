import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point ambient DESK_DATA_DIR at a SEPARATE decoy directory to prove --root isolation!
const AMBIENT_ROOT = mkdtempSync(join(tmpdir(), "oml-p5-ambient-"));
const prevDeskData = process.env.DESK_DATA_DIR;
const prevOmlDir = process.env.OML_DIR;
process.env.DESK_DATA_DIR = AMBIENT_ROOT;
process.env.OML_DIR = AMBIENT_ROOT;

import { AGREEMENTS_FILE, emptyAgreementsStore, initAgreements, readAgreements, recoverAgreements, writeAgreements } from "../src/agreements";
import { bookLevelKey } from "../src/agreement-types";
import { readBookState } from "../src/book-state";
import { lastAccountReading } from "../src/data/account-readings";
import { parseFlexAssignments, parseFlexBookDetails } from "../src/data/flex";
import { writeDeskView } from "../src/desk-view";
import { legacyBookRevision, newLevelState, saveLevelJson } from "../src/level-watch";
import { emptyOldCoinState, saveOldCoinState } from "../src/old-coin-watch";
import { isProjectionPaired, readProjection } from "../src/projection";
import { RESULTS_REFRESH_STATUS, type ResultsRefreshStatus } from "../src/results-dates-refresh";
import { rebuildStateFromDisk } from "../src/state-rebuild";
import { runBuildStateCli } from "../scripts/build-state";

const NOW = "2028-06-15T15:00:00.000Z";
const ACCT = "SYNTH-ACCT-1";
const ACCT_KEY = createHash("sha256").update(ACCT).digest("hex");

// Populate AMBIENT_ROOT with decoy data that MUST NEVER bleed into targetRoot!
mkdirSync(join(AMBIENT_ROOT, "flex"), { recursive: true });
mkdirSync(join(AMBIENT_ROOT, "wealth"), { recursive: true });
mkdirSync(join(AMBIENT_ROOT, "cache", "earnings"), { recursive: true });
writeFileSync(join(AMBIENT_ROOT, "wealth", "2028-05-01.json"), JSON.stringify({
  date: "2028-05-01", observedAt: "2028-05-01T21:00:00Z", valuationDate: "2028-05-01",
  source: "flex_eod", accountKey: ACCT_KEY, currency: "EUR", nav: 9_999_999, flows: [],
}));
writeFileSync(join(AMBIENT_ROOT, "cache", "earnings", "FICX.json"), JSON.stringify({
  fetchedAt: "2028-06-15T12:00:00Z",
  rows: [{ reportDate: "2028-06-25", fiscal: "2028Q2", reportTime: "after market close" }],
}));

afterAll(() => {
  if (prevDeskData === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = prevDeskData;
  if (prevOmlDir === undefined) delete process.env.OML_DIR; else process.env.OML_DIR = prevOmlDir;
  rmSync(AMBIENT_ROOT, { recursive: true, force: true });
});

function withTarget(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "oml-p5-target-"));
  try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

function makeFlexXml(opts: { navCash?: number; settledCash?: string; fxUsd?: string; asOf?: string } = {}) {
  const asOf = opts.asOf ?? "20280614";
  const settledAttr = opts.settledCash !== undefined ? ` endingSettledCash="${opts.settledCash}"` : "";
  const fxAttr = opts.fxUsd !== undefined ? ` fxRateToBase="${opts.fxUsd}"` : ` fxRateToBase="0.9"`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="${ACCT}" fromDate="${asOf}" toDate="${asOf}" whenGenerated="20280614;220000" currency="EUR">
      <AccountInformation accountId="${ACCT}" currency="EUR"/>
      <CashReport>
        <CashReportCurrency currency="BASE_SUMMARY" endingCash="${opts.navCash ?? 14000}" toDate="${asOf}"/>
        <CashReportCurrency currency="EUR" endingCash="5000"${settledAttr} fxRateToBase="1" toDate="${asOf}"/>
        <CashReportCurrency currency="USD" endingCash="10000"${settledAttr}${fxAttr} toDate="${asOf}"/>
      </CashReport>
      <OpenPositions>
        <OpenPosition levelOfDetail="SUMMARY" symbol="FICX" assetCategory="STK" currency="USD"${fxAttr} position="100" markPrice="100" positionValue="10000" positionValueInBase="9000"/>
        <OpenPosition levelOfDetail="LOT" symbol="FICX" assetCategory="STK" currency="USD"${fxAttr} position="100" openDateTime="20270110" holdingPeriodDateTime="20270110" costBasisMoney="8000" costBasisMoneyInBase="7200" fifoPnlUnrealized="2000" fifoPnlUnrealizedInBase="1800"/>
      </OpenPositions>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`;
}

function seedTarget(root: string) {
  initAgreements(root, {
    ...emptyAgreementsStore(NOW),
    pots: [{ pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 }],
    bets: [{ id: "tech", name: "Fic makers", tag: "owner", symbols: ["FICX"], capPct: 35 }],
    labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold core" }],
    levels: [
      { id: "lvl-pending", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 90, basis: "close", note: "Pending close alarm", until: "2028-12-31" },
      { id: "lvl-done", tag: "owner", kind: "alert", symbol: "FICX", op: "above", level: 130, basis: "close", note: "Completed close alarm", until: "2028-12-31" },
    ],
  }, { actor: "test", source: "init", ownerWords: "Init target", now: NOW });

  writeDeskView(root, {
    version: 1,
    updatedAt: NOW,
    view: { asOf: "2028-06-14", risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Grow > 20%" }],
    signs: [{ id: "s1", on: true, summary: "Watch credit", symbols: ["FICX"], updatedAt: "2028-06-14" }],
    outside: [],
  });

  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), makeFlexXml({ settledCash: "5000" }));

  // Newer live reading on 2028-06-15 with a covered fill (MUST stay in recent[]!) & native restingOrder orderId!
  mkdirSync(join(root, "account-readings"), { recursive: true });
  writeFileSync(join(root, "account-readings", "2028-06-15T14-30-00.000Z.json"), JSON.stringify({
    account: ACCT,
    fetchedAt: "2028-06-15T14:30:00.000Z",
    accounts: 1,
    baseCurrency: "EUR",
    netLiquidation: 25_000,
    totalCash: 14_000,
    cashByCurrency: { EUR: 5_000, USD: 10_000 },
    excessLiquidity: 12_000,
    fx: { USD: 0.9 },
    positions: [{ symbol: "FICX", secType: "STK", currency: "USD", quantity: 100, marketPrice: 120, marketValue: 12_000, avgCost: 80, unrealizedPnl: 4_000 }],
    restingOrders: {
      coverage: "complete",
      asOf: "2028-06-15T14:30:00.000Z",
      orders: [{
        symbol: "FICX", secType: "STK", currency: "USD", exchange: "SMART",
        side: "BUY", quantity: 5, orderType: "LMT", limit: 95, stop: null,
        timeInForce: "DAY", goodTill: null, status: "Submitted", filledQuantity: 0,
      }],
    },
    fills: [{ execId: "EX-LIVE-1", conId: 551, time: "2028-06-15T14:15:00Z", symbol: "FICX", underlying: "FICX", secType: "STK", side: "SLD", quantity: 10, price: 118, currency: "USD" }],
  }));

  // Real WealthPoint schema (nav, accountKey, currency) — NOT ambient 9,999,999!
  mkdirSync(join(root, "wealth"), { recursive: true });
  writeFileSync(join(root, "wealth", "2028-05-01.json"), JSON.stringify({
    date: "2028-05-01", observedAt: "2028-05-01T21:00:00Z", valuationDate: "2028-05-01",
    source: "flex_eod", accountKey: ACCT_KEY, currency: "EUR", nav: 30_000, flows: [],
  }));
  writeFileSync(join(root, "wealth", "2028-06-14.json"), JSON.stringify({
    date: "2028-06-14", observedAt: "2028-06-14T21:00:00Z", valuationDate: "2028-06-14",
    source: "flex_eod", accountKey: ACCT_KEY, currency: "EUR", nav: 24_000, flows: [],
  }));

  // Real earnings cache in TARGET_ROOT (2028-07-18, different from ambient 2028-06-25!)
  mkdirSync(join(root, "cache", "earnings"), { recursive: true });
  writeFileSync(join(root, "cache", "earnings", "FICX.json"), JSON.stringify({
    fetchedAt: "2028-06-15T11:00:00Z",
    rows: [{ reportDate: "2028-07-18", fiscal: "2028Q2", reportTime: "after market close" }],
  }));

  // Real logs/btc-band-rule-status.json with status="error" (MUST NOT become "active"!)
  mkdirSync(join(root, "logs"), { recursive: true });
  writeFileSync(join(root, "logs", "btc-band-rule-status.json"), JSON.stringify({
    checkedAt: "2028-06-15T06:00:00Z", status: "error", message: "Band fit input missing",
  }));

  // Real results-watch/state.json with filing.publishedAt (NOT published!)
  mkdirSync(join(root, "results-watch"), { recursive: true });
  writeFileSync(join(root, "results-watch", "state.json"), JSON.stringify({
    version: 1,
    filings: {
      "0000000001-28-000001": {
        name: { symbol: "FICX", date: "2028-06-15", why: ["holding"] },
        filing: { accession: "0000000001-28-000001", form: "8-K", headline: "FICX Q2 earnings release", publishedAt: "2028-06-15T13:00:00Z" },
        status: "accepted", attempts: 1, outcomes: [],
      },
    },
  }));

  // Real level-watch-state.json: lvl-pending has closeChecks; lvl-done has ONLY completed closes (NOT pending!)
  const pendingKey = bookLevelKey({ symbol: "FICX", op: "below", level: 90, basis: "close", note: "Watch 90", until: "2028-12-31" });
  const doneKey = bookLevelKey({ symbol: "FICX", op: "above", level: 130, basis: "close", note: "Watch 130", until: "2028-12-31" });
  const lw = newLevelState();
  lw.levels[pendingKey] = {
    revision: legacyBookRevision({ note: "Pending close alarm", sources: ["agreements.json"] }),
    generation: "g-pend", active: true, armed: true, warnings: ["2028-06-14"], closes: [],
    closeChecks: { "2028-06-14": { previous: 95 } },
  };
  lw.levels[doneKey] = {
    revision: legacyBookRevision({ note: "Completed close alarm", sources: ["agreements.json"] }),
    generation: "g-done", active: true, armed: true, warnings: ["2028-06-13"], closes: ["2028-06-13"],
  };
  saveLevelJson(root, "level-watch-state.json", lw);
  saveLevelJson(root, "level-watch-status.json", { asOf: "2028-06-15T14:55:00Z", inWindow: true, levels: 2, errors: [] });

  seedOldCoin(root, "2028-06-15T14:50:00.000Z", 900_000);
}

// Both go through the job's own writer or file name and type, so a renamed file or field fails here.
function seedOldCoin(root: string, lastSuccessAt: string, lastHeight: number) {
  saveOldCoinState(root, { ...emptyOldCoinState(NOW), lastSuccessAt, lastHeight });
}
function seedResultsRefresh(root: string, finishedAt: string) {
  mkdirSync(join(root, "logs"), { recursive: true });
  const status: ResultsRefreshStatus = { finishedAt, symbols: 2, failed: 0, credits: 2, errors: [] };
  writeFileSync(join(root, RESULTS_REFRESH_STATUS), JSON.stringify(status));
}

test("the old-coin watch and the results-date refresh are read from the files their jobs write", () => withTarget((root) => {
  seedTarget(root);
  writeDeskView(root, {
    version: 1, updatedAt: NOW,
    view: { asOf: "2028-06-14", risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [], signs: [],
    outside: [{ id: "peer-results", kind: "results", title: "Invented peer results", symbols: ["FICPEER"], date: "2028-07-20", bears: ["FICX"], source: "https://example.com/ir", read: "2028-06-14" }],
  });
  const at = (now = NOW) => {
    const res = rebuildStateFromDisk(root, { now, trigger: "test" });
    if (!res.ok) throw new Error(res.error);
    return { status: res.status, stale: res.projection.meta.stale.join("\n"), oldCoin: res.projection.plans.find(p => p.id === "old-coin-watch") };
  };

  // Earnings cache is four hours old; the results-date refresh itself last finished two days ago.
  seedResultsRefresh(root, "2028-06-13T05:30:00.000Z");
  const first = at();
  expect(first.stale).not.toContain("old-coin-watch");
  expect(first.oldCoin).toEqual({ id: "old-coin-watch", status: "active", detail: "height 900000", asOf: "2028-06-15T14:50:00.000Z" });
  expect(first.stale).toContain("outside results refresh stale");
  seedResultsRefresh(root, "2028-06-15T05:30:00.000Z");
  expect(at().stale).not.toContain("outside results refresh stale");

  // The watch saves after every lookup, so a save alone leaves the cached copy; its 30-minute limit renews the row.
  seedOldCoin(root, "2028-06-15T14:59:00.000Z", 900_001);
  expect(at()).toMatchObject({ status: "fresh", oldCoin: { detail: "height 900000" } });
  expect(at("2028-06-15T15:20:00.000Z")).toMatchObject({ status: "rebuilt", oldCoin: { detail: "height 900001" } });
  expect(at("2028-06-15T15:29:30.000Z").stale).toContain("old-coin-watch stale (>30m)");

  // A stale or error line is looked at again within 30 minutes, with no other source changed.
  writeFileSync(join(root, "old-coin-watch.json"), "{");
  expect(at("2028-06-15T16:00:00.000Z")).toMatchObject({ status: "rebuilt", oldCoin: { status: "error" } });
  seedOldCoin(root, "2028-06-15T16:25:00.000Z", 900_002);
  const recovered = at("2028-06-15T16:30:00.000Z");
  expect(recovered).toMatchObject({ status: "rebuilt", oldCoin: { status: "active", detail: "height 900002" } });
  expect(recovered.stale).not.toContain("old-coin-watch");
}));

// Root isolation, real writer schemas, dynamic invalidation, partial publication recovery!
test("R2/R3/R4/R6/R7/R8: rebuild isolates --root from ambient data, reads real writer schemas, invalidates on notes/older wealth, and recovers partial publication", () => withTarget((root) => {
  seedTarget(root);
  const res = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.status).toBe("rebuilt");

  // ZERO bleed from AMBIENT_ROOT (wealth high is 30,000 -> -16.67%, NOT ambient 9,999,999; earnings is 2028-07-18, NOT ambient 2028-06-25!)
  expect(res.bookState.survival.highDate).toBe("2028-05-01");
  expect(res.bookState.survival.ddFromHighPct).toBeCloseTo(-16.67, 1);
  const ficxPos = res.projection.positions.find(p => typeof p !== "string" && p.sym === "FICX");
  expect(typeof ficxPos !== "string" && ficxPos?.ev).toBe("2028-07-18");

  // Covered live-reading fill stays in recent[]; restingOrder uses deterministic content key (never ord:0)!
  expect(res.projection.recent.some(r => r.kind === "fill" && r.text.includes("SELL 10 FICX"))).toBe(true);
  expect(res.bookState.restingOrders[0]!.orderId).toMatch(/^ord:[0-9a-f]{16}$/);
  expect(res.bookState.restingOrders[0]!.orderId).not.toBe("ord:0");

  // Live reading settledCash stays null (never fabricated min(ending, oldSettled)!)
  expect(res.bookState.account.unsettledCashBase).toBeNull();

  // Missing trades-latest.xml keeps ytdTaxableRealizedBase: null & tax.status: "unproven" (never 0!)
  expect(res.bookState.tax.ytdTaxableRealizedBase).toBeNull();
  expect(res.bookState.tax.status).toBe("unproven");

  // Real writer schemas!
  // - results-watch filing.publishedAt surfaces in recent[]!
  expect(res.projection.recent.some(r => r.kind === "filing" && r.text.includes("FICX Q2 earnings release"))).toBe(true);
  // - logs/btc-band-rule-status.json error -> status "error" (NEVER "active"!)
  expect(res.projection.plans.find(p => p.id === "btc-band")?.status).toBe("error");
  expect(res.projection.meta.stale.some(s => /btc-band error/i.test(s))).toBe(true);
  // - level-watch closeChecks -> pendingClose: true ONLY on lvl-pending, NOT on completed lvl-done!
  const pendAlarm = res.projection.alarms.find(a => a.cond.includes("90"));
  const doneAlarm = res.projection.alarms.find(a => a.cond.includes("130"));
  expect(pendAlarm?.pendingClose).toBe(true);
  expect(doneAlarm?.pendingClose).toBeUndefined();

  // Fast-path cache hit when nothing changed!
  const hit = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(hit.ok && hit.status === "fresh").toBe(true);

  // Adding a new note (including a non-results SC 13D filing!) invalidates cache & surfaces in recent[]!
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "2028-06-15-filing.md"), `---\ncreatedAt: 2028-06-15T14:40:00Z\nheadline: SC 13D activist stake filed in FICX\nsymbols:\n  - FICX\nholdingFiling: true\n---\nBody\n`);
  // A material note without an SEC form stays with whats_new.notes and never becomes a projection row.
  writeFileSync(join(root, "notes", "2028-06-15-guidance.md"), `---\ncreatedAt: 2028-06-15T14:45:00Z\nheadline: FICX guidance cut after the call\nsymbols:\n  - FICX\nmaterial: true\nbookImpact: "needs-you"\n---\nBody\n`);
  const afterNote = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterNote.ok && afterNote.status === "rebuilt").toBe(true);
  if (afterNote.ok) {
    // The SC 13D note is one filing row, not also a note row.
    expect(afterNote.projection.recent.filter(r => r.text.includes("SC 13D")).map(r => r.kind)).toEqual(["filing"]);
    expect(afterNote.projection.recent.some(r => r.text.includes("guidance cut"))).toBe(false);
    expect(afterNote.projection.recent.every(r => r.kind === "fill" || r.kind === "filing")).toBe(true);
  }

  // Revisions of one note fold to the latest, as readNotes does: one run, job and title is one row. The higher revision
  // wins even when written earlier; a revision that drops the form drops the row; another title in the run stays.
  const RUN = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const revNote = (file: string, at: string, title: string, revision: number, headline: string) => writeFileSync(join(root, "notes", file),
    `---\ntitle: ${JSON.stringify(title)}\ncreatedAt: ${at}\nsource: background\njob: "why-read"\nrunId: ${JSON.stringify(RUN)}\nrevision: ${revision}\nheadline: ${JSON.stringify(headline)}\nsymbols:\n  - FICX\n---\nBody\n`);
  revNote("2028-06-15-why-a-r1.md", "2028-06-15T14:50:00Z", "Why FICX moved", 1, "8-K: FICX finance chief leaves (first read)");
  revNote("2028-06-15-why-a-r2.md", "2028-06-15T14:48:00Z", "Why FICX moved", 2, "8-K: FICX finance chief leaves");
  revNote("2028-06-15-why-b-r1.md", "2028-06-15T14:51:00Z", "Why FICX fell", 1, "8-K: FICX supplier warning");
  revNote("2028-06-15-why-b-r2.md", "2028-06-15T14:52:00Z", "Why FICX fell", 2, "FICX supplier warning was a rumour");
  revNote("2028-06-15-why-c-r1.md", "2028-06-15T14:53:00Z", "Why FICX peer moved", 1, "8-K: FICX peer buyback");
  const afterRevisions = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterRevisions.ok && afterRevisions.status === "rebuilt").toBe(true);
  if (afterRevisions.ok) {
    // Filing rows read "<form>: <headline>", and these headlines start with the form too.
    const fromNotes = afterRevisions.projection.recent.filter(r => r.kind === "filing" && r.text.startsWith("8-K: 8-K:"));
    expect(fromNotes.map(r => r.text).sort()).toEqual(["8-K: 8-K: FICX finance chief leaves", "8-K: 8-K: FICX peer buyback"]);
    expect(afterRevisions.projection.recent.some(r => r.text.includes("supplier"))).toBe(false);
  }

  // Editing an OLDER wealth file invalidates cache & updates high-water drawdown!
  writeFileSync(join(root, "wealth", "2028-05-01.json"), JSON.stringify({
    date: "2028-05-01", observedAt: "2028-05-01T21:00:00Z", valuationDate: "2028-05-01",
    source: "flex_eod", accountKey: ACCT_KEY, currency: "EUR", nav: 50_000, flows: [],
  }));
  const afterWealth = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterWealth.ok && afterWealth.status === "rebuilt").toBe(true);
  if (afterWealth.ok) expect(afterWealth.bookState.survival.ddFromHighPct).toBe(-50);

  // The agreements store is a stamped input: a store-only change rebuilds, and a corrupted store is never served from cache.
  const rev = readAgreements(root);
  if (!rev.ok) throw new Error(rev.error);
  writeAgreements(root, s => ({ ...s, pots: s.pots.map(p => p.pot === "play" ? { ...p, capPct: 7 } : p) }),
    { expectedRevision: rev.data.revision, actor: "test", op: "replace", id: "play", source: "invented fixture", ownerWords: "Invented cap change", now: NOW });
  const afterStore = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterStore.ok && afterStore.status === "rebuilt").toBe(true);
  if (afterStore.ok) expect(afterStore.projection.playPot.cap).toBe(7);
  const storePath = join(root, AGREEMENTS_FILE), goodStore = readFileSync(storePath, "utf8");
  writeFileSync(storePath, goodStore.slice(0, Math.floor(goodStore.length / 2)));
  const afterCorrupt = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterCorrupt.ok && afterCorrupt.status === "fresh").toBe(false);
  writeFileSync(storePath, goodStore);

  // Interrupted ordinary writes, from the shared list of agreement files: a write that stopped after its pending
  // file rebuilds and keeps the committed store, and one that stopped after its history append refuses as the
  // readers do, never "fresh" from the earlier projection.
  expect(rebuildStateFromDisk(root, { now: NOW, trigger: "test" }).ok).toBe(true);
  const crashWrite = (capPct: number, crashAfter: "pending" | "history") => {
    const r = readAgreements(root);
    if (!r.ok) throw new Error(r.error);
    expect(() => writeAgreements(root, s => ({ ...s, pots: s.pots.map(p => p.pot === "play" ? { ...p, capPct } : p) }),
      { expectedRevision: r.data.revision, actor: "test", op: "replace", id: "play", source: "invented fixture", ownerWords: "Invented cap change", now: NOW, crashAfter })).toThrow(/Simulated crash/);
  };
  crashWrite(6, "pending");
  const afterPending = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterPending.ok && afterPending.status === "rebuilt").toBe(true);
  if (afterPending.ok) expect(afterPending.projection.playPot.cap).toBe(7);
  crashWrite(5, "history");
  expect(readAgreements(root).ok).toBe(false);
  const afterHistory = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterHistory.ok).toBe(false);
  if (!afterHistory.ok) expect(afterHistory.error).toMatch(/does not match history/);
  recoverAgreements(root);
  const afterRecovery = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterRecovery.ok && afterRecovery.status === "rebuilt").toBe(true);
  if (afterRecovery.ok) expect(afterRecovery.projection.playPot.cap).toBe(5);

  // Partial publication (book-state written, crash before projection written) MUST NOT fast-path!
  writeFileSync(join(root, "notes", "2028-06-15-note2.md"), `---\ncreatedAt: 2028-06-15T14:45:00Z\nheadline: Material thesis update\nsymbols:\n  - FICX\nbookImpact: plan\n---\nBody\n`);
  const crashed = rebuildStateFromDisk(root, { now: NOW, trigger: "test", crashAfterBookWrite: true });
  expect(crashed.ok).toBe(false);
  const bAfterCrash = readBookState(root), pAfterCrash = readProjection(root, Date.parse(NOW));
  expect(bAfterCrash.ok && pAfterCrash.ok && isProjectionPaired(pAfterCrash.data, bAfterCrash.data)).toBe(false);
  expect(runBuildStateCli(["check", "--root", root, "--now", NOW])).toBe(2);

  // Next rebuild sees unpaired buildId and rebuilds cleanly!
  const recovered = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(recovered.ok && recovered.status === "rebuilt").toBe(true);
  const bRec = readBookState(root), pRec = readProjection(root, Date.parse(NOW));
  expect(bRec.ok && pRec.ok && isProjectionPaired(pRec.data, bRec.data)).toBe(true);
  expect(runBuildStateCli(["check", "--root", root, "--now", NOW])).toBe(0);
}));

// Corrupt level-watch-state, invalid Flex XML, missing account sources, gated corrupt-reading warnings!
test("R1/R6/R7/R8: invalid Flex/absent account mark unavailable, corrupt level-watch sets armed=null, and pre-activation reading warnings stay gated", () => withTarget((root) => {
  // Without agreements.json, rebuild refuses cleanly without writing generated files!
  expect(rebuildStateFromDisk(root, { now: NOW }).status).toBe("no-agreements");

  // Corrupt account reading: silent without warnOnCorrupt (pre-activation), loud with warnOnCorrupt!
  mkdirSync(join(root, "account-readings"), { recursive: true });
  writeFileSync(join(root, "account-readings", "2028-06-15T14-00-00.000Z.json"), "{corrupt");
  const preWarnings: string[] = [];
  lastAccountReading(ACCT, preWarnings, { dataDir: root, nowMs: Date.parse(NOW) });
  expect(preWarnings).toEqual([]);
  const postWarnings: string[] = [];
  lastAccountReading(ACCT, postWarnings, { dataDir: root, warnOnCorrupt: true, nowMs: Date.parse(NOW) });
  expect(postWarnings.some(w => /corrupt/i.test(w))).toBe(true);

  // parseFlexBookDetails rejects incomplete XML and never invents FX=1 or settledCash!
  expect(parseFlexBookDetails("<broken").valid).toBe(false);
  const noFxXml = makeFlexXml({ fxUsd: "" }).replace(` fxRateToBase=""`, "");
  const parsedNoFx = parseFlexBookDetails(noFxXml);
  expect(parsedNoFx.valid).toBe(true);
  expect(parsedNoFx.cashByCurrency.find(c => c.currency === "USD")?.fxToBase).toBeNull();
  expect(parsedNoFx.cashByCurrency.find(c => c.currency === "EUR")?.settledCash).toBeNull();

  // Empty account (no valid Flex, no valid reading) + corrupt level-watch-state.json!
  initAgreements(root, {
    ...emptyAgreementsStore(NOW),
    levels: [{ id: "lvl-1", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 90, basis: "touch", note: "Watch 90", until: "2028-12-31" }],
  }, { actor: "test", source: "init", ownerWords: "Init empty", now: NOW });
  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), "<invalid xml");
  writeFileSync(join(root, "level-watch-state.json"), "{corrupt");

  const res = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.bookState.account.status).toBe("unavailable");
  expect(res.bookState.account.navBase).toBeNull();
  expect(res.bookState.tax.status).toBe("unproven");
  expect(res.projection.account.status).toBe("unavailable");
  // Corrupt level-watch-state MUST NOT default armed to true!
  expect(res.projection.alarms[0]!.armed).toBeNull();
  expect(res.projection.meta.stale.some(s => /alarms unavailable/i.test(s))).toBe(true);
}));

// Configured standing plan in target root (zero bleed from ambient), bar-edit invalidates cache,
// real "bought" status translated, stale plan bars stay stale alongside a fresh live reading, and broken config errors loudly.
test("R2/R8 v3: standing-plan rebuild isolates target root, invalidates cache on bar edit, translates bought, and dates plan evidence separately from fresh live reading", () => withTarget((root) => {
  seedTarget(root);
  const makeBars = (lastDayOffset: number, falling: boolean) => {
    const endMs = Date.parse("2028-06-14T12:00:00Z") - lastDayOffset * 86_400_000;
    const rows = Array.from({ length: 75 }, (_, i) => {
      const close = falling ? 300 - i * 2 : 100 + i * 2;
      const date = new Date(endMs - (74 - i) * 86_400_000).toISOString().slice(0, 10);
      return {
        date, open: close, high: close, low: close, close, volume: 1000, complete: true,
        provenance: { source: "test", fetchedAt: `${date}T22:00:00.000Z`, adjustment: "split", currency: "EUR", session: "regular" },
      };
    });
    return JSON.stringify({ meta: { source: "test" }, series: { TRADES: rows } });
  };
  const planCfg = JSON.stringify([{
    name: "Fic Weekly", planId: "fic-weekly", confirmedOn: "2028-05-01",
    currency: "EUR", timeZone: "Europe/Berlin", weekStartDay: 1, firstWeek: "2028-06-12",
    weeklyBaseAmount: 350, doneBand: [85, 115], averageBars: 20, rankBars: 40,
    scoreSymbol: "FICETF", instruments: [{ symbol: "FICETF", currency: "EUR", conId: 77001 }],
    table: [{ min: 0, max: 50, multiplier: 2 }, { min: 50, max: 100.0000001, multiplier: 0.5 }],
  }]);

  // Seed conflicting decoy standing plan & bars in AMBIENT_ROOT (rising bars -> 0.5x = 175 EUR, NO purchase!)
  mkdirSync(join(AMBIENT_ROOT, "market-history"), { recursive: true });
  writeFileSync(join(AMBIENT_ROOT, "standing-plans.json"), planCfg);
  writeFileSync(join(AMBIENT_ROOT, "market-history", "ficetf.json"), makeBars(0, false));
  writeFileSync(join(AMBIENT_ROOT, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;140000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/><Trades/>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  // Seed TARGET root with falling bars (2x = 700 EUR) through 2028-06-14 AND a completed 700 EUR purchase on 2028-06-13!
  mkdirSync(join(root, "market-history"), { recursive: true });
  writeFileSync(join(root, "standing-plans.json"), planCfg);
  writeFileSync(join(root, "market-history", "ficetf.json"), makeBars(0, true));
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;140000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <Trades>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICETF" assetCategory="STK" currency="EUR" buySell="BUY" quantity="7" tradePrice="100" tradeMoney="700" netCash="-700" fxRateToBase="1" tradeDate="20280613" dateTime="20280613;100000" ibExecID="SP-BUY-1" conid="77001"/>
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  const first = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const planRow = first.projection.plans.find(p => p.id === "fic-weekly");
  expect(planRow?.status).toBe("bought");
  expect(planRow?.detail).toContain("700 EUR");
  expect(first.projection.meta.stale.some(s => /standing-plans/i.test(s))).toBe(false);

  // Cache hit before bar edit
  expect(rebuildStateFromDisk(root, { now: NOW, trigger: "test" }).status).toBe("fresh");

  // Edit target bar file so latest bar is 10 days old (2028-06-04), while live account reading is STILL fresh (2028-06-15T14:30Z)!
  writeFileSync(join(root, "market-history", "ficetf.json"), makeBars(10, true));
  const afterBarEdit = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterBarEdit.ok && afterBarEdit.status === "rebuilt").toBe(true);
  if (afterBarEdit.ok) {
    // Fresh live reading MUST NOT mask stale standing-plan bar evidence!
    expect(afterBarEdit.projection.meta.stale.some(s => /standing-plans stale/i.test(s))).toBe(true);
  }

  // Corrupt standing-plans.json MUST surface standing-plans error rather than silently dropping to []!
  writeFileSync(join(root, "standing-plans.json"), "{corrupt");
  const afterCorrupt = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterCorrupt.ok && afterCorrupt.status === "rebuilt").toBe(true);
  if (afterCorrupt.ok) {
    expect(afterCorrupt.projection.meta.stale.some(s => /standing-plans error/i.test(s))).toBe(true);
  }

  // Clean up ambient decoy plan files so other tests are unaffected
  rmSync(join(AMBIENT_ROOT, "standing-plans.json"), { force: true });
  rmSync(join(AMBIENT_ROOT, "market-history"), { recursive: true, force: true });
  rmSync(join(AMBIENT_ROOT, "flex", "trades-latest.xml"), { force: true });
}));

// Compact openDateTime="20270110;123000", real CLOSED_LOT (opened + realizedBase, no double FX), and partial-year trades -> unproven!
test("R7 v3: compact openDateTime parses cleanly, real CLOSED_LOT nonzero gain sums once in base currency, and partial-year coverage stays unproven", () => withTarget((root) => {
  seedTarget(root);
  // Use compact openDateTime="20270110;123000" in latest.xml!
  writeFileSync(join(root, "flex", "latest.xml"), makeFlexXml({ settledCash: "5000" }).replace(`openDateTime="20270110"`, `openDateTime="20270110;123000"`));

  // Full YTD trades-latest.xml with a real short-held CLOSED_LOT gain (1000 USD * 0.9 = 900 EUR)!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;140000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <Trades>
      <Trade accountId="${ACCT}" levelOfDetail="CLOSED_LOT" openCloseIndicator="C" symbol="FICOLD" assetCategory="STK" currency="USD" buySell="SELL" quantity="-50" tradePrice="100" tradeDate="20280410" openDateTime="20280115;100000" cost="4000" fifoPnlRealized="1000" fxRateToBase="0.9"/>
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  const fullYtd = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(fullYtd.ok).toBe(true);
  if (!fullYtd.ok) return;
  const lot = fullYtd.bookState.positions.find(p => p.symbol === "FICX")!.lots[0]!;
  expect(lot.openDate).toBe("2027-01-10");
  expect(lot.proven).toBe(true);
  expect(fullYtd.bookState.tax.status).toBe("ok");
  expect(fullYtd.bookState.tax.ytdTaxableRealizedBase).toBe(900);

  // Partial-year trades-latest.xml (starts 2028-03-01, missing Jan–Feb!) MUST NOT certify 0 taxable gain!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280301" toDate="20280615" whenGenerated="20280615;140000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/><Trades/>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  const partial = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(partial.ok).toBe(true);
  if (!partial.ok) return;
  expect(partial.bookState.tax.ytdTaxableRealizedBase).toBeNull();
  expect(partial.bookState.tax.status).toBe("unproven");
}));

// Real XML option fill (multiplier 100), bust reversal, EAE+codeA OPT/STK assignment replay from trades-latest.xml,
// discretionary same-day trade preserved, and missing foreign position FX stays visible (NOT hidden as stub!).
test("R4/R5/R6 v3: Flex option fill, bust reversal, EAE+codeA assignment replay from trades-latest.xml, and unvalued foreign holding visibility", () => withTarget((root) => {
  initAgreements(root, {
    ...emptyAgreementsStore(NOW),
    labels: [
      { symbol: "FICX", tag: "owner", label: "core", call: "Hold core" },
      { symbol: "FICJPY", tag: "owner", label: "core", call: "Hold foreign" },
    ],
  }, { actor: "test", source: "init", ownerWords: "Init R4/R5/R6", now: NOW });
  writeDeskView(root, {
    version: 1, updatedAt: NOW,
    view: { asOf: "2028-06-14", risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [], signs: [], outside: [],
  });

  // Statement on 2028-06-14: FICX (100 sh), FICJPY (500 sh, NO FX -> valueBase: null!), short -2 puts on FICNEW @ 40.
  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280614" toDate="20280614" whenGenerated="20280614;220000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <EquitySummaryInBase><EquitySummaryByReportDateInBase reportDate="20280614" total="50000" cash="14000"/></EquitySummaryInBase>
    <CashReport>
      <CashReportCurrency currency="BASE_SUMMARY" endingCash="14000" toDate="20280614"/>
      <CashReportCurrency currency="EUR" endingCash="5000" endingSettledCash="5000" fxRateToBase="1" toDate="20280614"/>
      <CashReportCurrency currency="USD" endingCash="10000" endingSettledCash="10000" fxRateToBase="0.9" toDate="20280614"/>
    </CashReport>
    <OpenPositions>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICX" assetCategory="STK" currency="USD" fxRateToBase="0.9" position="100" markPrice="100" positionValue="10000" positionValueInBase="9000"/>
      <OpenPosition levelOfDetail="LOT" symbol="FICX" assetCategory="STK" currency="USD" fxRateToBase="0.9" position="100" openDateTime="20270110;120000" costBasisMoney="8000" costBasisMoneyInBase="7200" fifoPnlUnrealized="2000" fifoPnlUnrealizedInBase="1800"/>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICJPY" assetCategory="STK" currency="JPY" position="500" markPrice="3000" positionValue="1500000"/>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICNEW 20280618 P40" underlyingSymbol="FICNEW" assetCategory="OPT" putCall="P" strike="40" expiry="20280618" multiplier="100" currency="USD" fxRateToBase="0.9" position="-2" markPrice="2" positionValue="-400" positionValueInBase="-360" underlyingPrice="42"/>
    </OpenPositions>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  // Post-statement trades-latest.xml on 2028-06-15:
  // 1) Uncovered option BUY (1x FICX 20280721 C110 @ $2, mult 100 -> -$200 USD, +1 option, FICX stock stays 100!)
  // 2) Duplicate OptionEAE (commissionsAndTax="0", proceeds="0") + OPT code="A" + STK code="A" for 1-contract assignment of FICNEW P40 (-$4000 USD, +100 FICNEW, option -2 -> -1)
  // 3) Same-day unrelated discretionary BUY 100 FICNEW @ $41 (-$4100 USD, +100 FICNEW -> total 200 FICNEW!)
  const makeTrades = (extraTrade = "") => `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <OptionEAE transactionType="Assignment" symbol="FICNEW 20280618 P40" underlyingSymbol="FICNEW" putCall="P" strike="40" expiry="20280618" multiplier="100" quantity="1" date="20280615" dateTime="20280615;143500" currency="USD" fxRateToBase="0.9" proceeds="0" commissionsAndTax="0" transactionID="EAE-99"/>
    <Trades>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICX 20280721 C110" underlyingSymbol="FICX" assetCategory="OPT" putCall="C" strike="110" expiry="20280721" multiplier="100" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="1" tradePrice="2" tradeDate="20280615" dateTime="20280615;103000" ibExecID="OPT-BUY-DISK"/>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW 20280618 P40" underlyingSymbol="FICNEW" assetCategory="OPT" putCall="P" strike="40" expiry="20280618" multiplier="100" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="1" tradePrice="0" tradeDate="20280615" dateTime="20280615;143500" notes="A" ibExecID="OPT-A-DISK"/>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW" assetCategory="STK" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="100" tradePrice="40" proceeds="-4000" tradeDate="20280615" dateTime="20280615;143600" notes="A" ibExecID="STK-A-DISK"/>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW" assetCategory="STK" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="100" tradePrice="41" proceeds="-4100" tradeDate="20280615" dateTime="20280615;130000" ibExecID="DISC-DISK-1"/>
      ${extraTrade}
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`;
  writeFileSync(join(root, "flex", "trades-latest.xml"), makeTrades());
  seedOldCoin(root, "2028-06-15T14:50:00.000Z", 900_000);

  const res = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(res.ok).toBe(true);
  if (!res.ok) return;

  // FICX stock stays 100 shares; option added with qty 1 & mult 100!
  expect(res.bookState.positions.find(p => p.symbol === "FICX")!.qty).toBe(100);
  expect(res.bookState.options.find(o => o.contract === "FICX 20280721 C110")?.qty).toBe(1);

  // Short put reduced ONCE (-2 -> -1); FICNEW has 200 shares (100 assigned + 100 discretionary)!
  expect(res.bookState.options.find(o => o.contract === "FICNEW 20280618 P40")?.qty).toBe(-1);
  expect(res.bookState.positions.find(p => p.symbol === "FICNEW")!.qty).toBe(200);
  // USD cash = 10,000 - 200 (option) - 4,000 (assignment, NOT $0 from commissionsAndTax!) - 4,100 (discretionary) = 1,700!
  expect(res.bookState.account.cashByCurrency.find(c => c.currency === "USD")!.endingCash).toBe(1_700);

  // FICJPY missing FX stays visible (NOT hidden as stub!), valueBase null, wt null, valuationUnavailable true!
  const jpy = res.bookState.positions.find(p => p.symbol === "FICJPY")!;
  expect(jpy.isStub).toBe(false);
  expect(jpy.valueBase).toBeNull();
  expect(jpy.valuationStatus).toBe("unavailable");
  expect(res.projection.stubs.n).toBe(0);
  const projJpy = res.projection.positions.find(p => typeof p !== "string" && p.sym === "FICJPY");
  expect(projJpy && typeof projJpy !== "string" && projJpy.wt === null && projJpy.valuationUnavailable === true).toBe(true);

  // Flex bust (notes="Ca", origExecID="OPT-BUY-DISK") reverses the option fill and restores $200 cash!
  writeFileSync(join(root, "flex", "trades-latest.xml"), makeTrades(
    `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICX 20280721 C110" underlyingSymbol="FICX" assetCategory="OPT" putCall="C" strike="110" expiry="20280721" multiplier="100" currency="USD" fxRateToBase="0.9" buySell="SELL" quantity="1" tradePrice="2" tradeDate="20280615" dateTime="20280615;103500" notes="Ca" origExecID="OPT-BUY-DISK" ibExecID="OPT-BUY-BUST"/>`,
  ));
  const afterBust = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterBust.ok).toBe(true);
  if (!afterBust.ok) return;
  expect(afterBust.bookState.options.find(o => o.contract === "FICX 20280721 C110")).toBeUndefined();
  expect(afterBust.bookState.account.cashByCurrency.find(c => c.currency === "USD")!.endingCash).toBe(1_900);

  // Tampering book-state.json by deleting account.cashByCurrency (while keeping buildId & sourceDigest intact)
  // MUST fail readBookState and force a full rebuild (never taking the fast path)!
  const tampered = structuredClone(afterBust.bookState) as Record<string, unknown>;
  delete (tampered.account as Record<string, unknown>).cashByCurrency;
  writeFileSync(join(root, "book-state.json"), JSON.stringify(tampered) + "\n");
  const afterTamper = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(afterTamper.ok && afterTamper.status === "rebuilt").toBe(true);

  // Unmatched STK code="A" trade with NO matching EAE or OPT code="A" row stays unproven (never guesses contract=symbol)!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144500" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <Trades>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICX" assetCategory="STK" currency="USD" fxRateToBase="0.9" buySell="SELL" quantity="100" tradePrice="110" proceeds="11000" tradeDate="20280615" dateTime="20280615;144000" notes="A" ibExecID="STK-UNLINKED-A"/>
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const unlinked = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(unlinked.ok).toBe(true);
  if (!unlinked.ok) return;
  expect(unlinked.bookState.positions.find(p => p.symbol === "FICX")!.reconciliation).toBe("unproven");
}));

// Real Flex XML option sign reversals (long-to-short, short-to-long, and reversing bust) keep signed valueBase & valuationStatus.
test("R4 v4: Flex option sign reversals (long-to-short, short-to-long, and reversing bust) preserve signed mark value", () => withTarget((root) => {
  initAgreements(root, {
    ...emptyAgreementsStore(NOW),
    labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold core" }],
  }, { actor: "test", source: "init", ownerWords: "Init R4 v4", now: NOW });
  writeDeskView(root, {
    version: 1, updatedAt: NOW,
    view: { asOf: "2028-06-14", risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [], signs: [], outside: [],
  });
  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280614" toDate="20280614" whenGenerated="20280614;220000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <EquitySummaryInBase><EquitySummaryByReportDateInBase reportDate="20280614" total="50000" cash="10000"/></EquitySummaryInBase>
    <CashReport>
      <CashReportCurrency currency="BASE_SUMMARY" endingCash="10000" toDate="20280614"/>
      <CashReportCurrency currency="EUR" endingCash="10000" endingSettledCash="10000" fxRateToBase="1" toDate="20280614"/>
    </CashReport>
    <OpenPositions>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICX" assetCategory="STK" currency="EUR" fxRateToBase="1" position="100" markPrice="100" positionValue="10000" positionValueInBase="10000"/>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICX 20280721 C110" underlyingSymbol="FICX" assetCategory="OPT" putCall="C" strike="110" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" position="1" markPrice="2" positionValue="200" positionValueInBase="200" underlyingPrice="100"/>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICX 20280721 P90" underlyingSymbol="FICX" assetCategory="OPT" putCall="P" strike="90" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" position="-1" markPrice="2" positionValue="-200" positionValueInBase="-200" underlyingPrice="100"/>
    </OpenPositions>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  const writeTrades = (extra = "") => writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <Trades>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICX 20280721 C110" underlyingSymbol="FICX" assetCategory="OPT" putCall="C" strike="110" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" buySell="SELL" quantity="2" tradePrice="2" tradeDate="20280615" dateTime="20280615;103000" ibExecID="REV-CALL-1"/>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICX 20280721 P90" underlyingSymbol="FICX" assetCategory="OPT" putCall="P" strike="90" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" buySell="BUY" quantity="2" tradePrice="2" tradeDate="20280615" dateTime="20280615;103100" ibExecID="REV-PUT-1"/>
      ${extra}
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  writeTrades();
  const flipped = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(flipped.ok).toBe(true);
  if (!flipped.ok) return;
  const flippedCall = flipped.bookState.options.find(o => o.contract === "FICX 20280721 C110")!;
  const flippedPut = flipped.bookState.options.find(o => o.contract === "FICX 20280721 P90")!;
  expect(flippedCall.qty).toBe(-1);
  expect(flippedCall.valueBase).toBe(-200);
  expect(flippedCall.valuationStatus).toBe("ok");
  expect(flippedPut.qty).toBe(1);
  expect(flippedPut.valueBase).toBe(200);
  expect(flippedPut.valuationStatus).toBe("ok");

  // Reversing bust on REV-CALL-1 flips -1 back to +1 with +200 signed valueBase!
  writeTrades(`<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICX 20280721 C110" underlyingSymbol="FICX" assetCategory="OPT" putCall="C" strike="110" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" buySell="BUY" quantity="2" tradePrice="2" tradeDate="20280615" dateTime="20280615;103500" notes="Ca" origExecID="REV-CALL-1" ibExecID="REV-CALL-BUST"/>`);
  const busted = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(busted.ok).toBe(true);
  if (!busted.ok) return;
  const restoredCall = busted.bookState.options.find(o => o.contract === "FICX 20280721 C110")!;
  expect(restoredCall.qty).toBe(1);
  expect(restoredCall.valueBase).toBe(200);
  expect(restoredCall.valuationStatus).toBe("ok");
}));

// A fill price away from the mark (rescale uses the retained signed mark, not the fill), a correction that
// crosses zero twice (reversal of the original, then the corrected fill), and an option whose mark cannot be proved.
test("R4 v5: reversing correction rescales the signed retained mark, and an unprovable mark is explicitly unvalued", () => withTarget((root) => {
  initAgreements(root, {
    ...emptyAgreementsStore(NOW),
    labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold core" }],
  }, { actor: "test", source: "init", ownerWords: "Init R4 v5", now: NOW });
  writeDeskView(root, {
    version: 1, updatedAt: NOW,
    view: { asOf: "2028-06-14", risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [], signs: [], outside: [],
  });
  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280614" toDate="20280614" whenGenerated="20280614;220000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <EquitySummaryInBase><EquitySummaryByReportDateInBase reportDate="20280614" total="50000" cash="10000"/></EquitySummaryInBase>
    <CashReport>
      <CashReportCurrency currency="BASE_SUMMARY" endingCash="10000" toDate="20280614"/>
      <CashReportCurrency currency="EUR" endingCash="10000" endingSettledCash="10000" fxRateToBase="1" toDate="20280614"/>
    </CashReport>
    <OpenPositions>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICX" assetCategory="STK" currency="EUR" fxRateToBase="1" position="100" markPrice="100" positionValue="10000" positionValueInBase="10000"/>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICX 20280721 C110" underlyingSymbol="FICX" assetCategory="OPT" putCall="C" strike="110" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" position="1" markPrice="2" positionValue="200" positionValueInBase="200" underlyingPrice="100"/>
    </OpenPositions>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const opt = (contract: string, putCall: string, strike: string, rest: string) =>
    `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="${contract}" underlyingSymbol="FICX" assetCategory="OPT" putCall="${putCall}" strike="${strike}" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" tradeDate="20280615" ${rest}/>`;
  const writeTrades = (rows: string[]) => writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <Trades>
      ${rows.join("\n      ")}
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const sell3 = opt("FICX 20280721 C110", "C", "110", `buySell="SELL" quantity="3" tradePrice="5" dateTime="20280615;103000" ibExecID="COR-CALL-1"`);

  // +1 long, SELL 3 at 5 while the mark is 2: -2 short, valued at the retained mark (-400), not at the fill (-1000).
  writeTrades([sell3]);
  const short = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(short.ok).toBe(true);
  if (!short.ok) return;
  const shortCall = short.bookState.options.find(o => o.contract === "FICX 20280721 C110")!;
  expect(shortCall.qty).toBe(-2);
  expect(shortCall.valueBase).toBe(-400);
  expect(shortCall.valuationStatus).toBe("ok");

  // The correction reverses SELL 3 (-2 back to +1) and applies the corrected SELL 2 (+1 to -1): signed -200.
  // An option bought at a price of zero with no mark of its own stays explicitly unvalued, never 0 or a guess.
  writeTrades([
    sell3,
    opt("FICX 20280721 C110", "C", "110", `buySell="SELL" quantity="2" tradePrice="5" dateTime="20280615;104000" notes="Co" origExecID="COR-CALL-1" ibExecID="COR-CALL-2"`),
    opt("FICX 20280721 C120", "C", "120", `buySell="BUY" quantity="1" tradePrice="0" dateTime="20280615;105000" ibExecID="NOMARK-1"`),
  ]);
  const corrected = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(corrected.ok).toBe(true);
  if (!corrected.ok) return;
  const correctedCall = corrected.bookState.options.find(o => o.contract === "FICX 20280721 C110")!;
  expect(correctedCall.qty).toBe(-1);
  expect(correctedCall.valueBase).toBe(-200);
  expect(correctedCall.valuationStatus).toBe("ok");
  const unmarked = corrected.bookState.options.find(o => o.contract === "FICX 20280721 C120")!;
  expect(unmarked.qty).toBe(1);
  expect(unmarked.valueBase).toBeNull();
  expect(unmarked.valuationStatus).toBe("unavailable");
}));

// Two equal-sized distinct assignments on the same day (with duplicate EAE + OPT code="A" + STK code="A" in BOTH orders),
// plus ambiguous unlinked multi-assignment mismatch -> reconciliation "unproven".
test("R5 v4: Flex parses two equal-sized distinct same-day assignments strictly 1-to-1 in both row orders and flags ambiguous unlinked pairs unproven", () => withTarget((root) => {
  initAgreements(root, {
    ...emptyAgreementsStore(NOW),
    labels: [{ symbol: "FICNEW", tag: "owner", label: "core", call: "Hold" }],
  }, { actor: "test", source: "init", ownerWords: "Init R5 v4", now: NOW });
  writeDeskView(root, {
    version: 1, updatedAt: NOW,
    view: { asOf: "2028-06-14", risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [], signs: [], outside: [],
  });
  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280614" toDate="20280614" whenGenerated="20280614;220000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <EquitySummaryInBase><EquitySummaryByReportDateInBase reportDate="20280614" total="50000" cash="20000"/></EquitySummaryInBase>
    <CashReport>
      <CashReportCurrency currency="BASE_SUMMARY" endingCash="20000" toDate="20280614"/>
      <CashReportCurrency currency="USD" endingCash="20000" endingSettledCash="20000" fxRateToBase="0.9" toDate="20280614"/>
    </CashReport>
    <OpenPositions>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICNEW 20280618 P50" underlyingSymbol="FICNEW" assetCategory="OPT" putCall="P" strike="50" expiry="20280618" multiplier="100" currency="USD" fxRateToBase="0.9" position="-3" markPrice="2" positionValue="-600" positionValueInBase="-540" underlyingPrice="48"/>
    </OpenPositions>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  const eae1 = `<OptionEAE transactionType="Assignment" symbol="FICNEW 20280618 P50" underlyingSymbol="FICNEW" putCall="P" strike="50" expiry="20280618" multiplier="100" quantity="1" date="20280615" dateTime="20280615;143000" currency="USD" fxRateToBase="0.9" proceeds="0" commissionsAndTax="0" transactionID="EAE-A1"/>`;
  const eae2 = `<OptionEAE transactionType="Assignment" symbol="FICNEW 20280618 P50" underlyingSymbol="FICNEW" putCall="P" strike="50" expiry="20280618" multiplier="100" quantity="1" date="20280615" dateTime="20280615;143100" currency="USD" fxRateToBase="0.9" proceeds="0" commissionsAndTax="0" transactionID="EAE-A2"/>`;
  const opt1 = `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW 20280618 P50" underlyingSymbol="FICNEW" assetCategory="OPT" putCall="P" strike="50" expiry="20280618" multiplier="100" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="1" tradePrice="0" tradeDate="20280615" dateTime="20280615;143000" notes="A" ibExecID="OPT-A1"/>`;
  const opt2 = `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW 20280618 P50" underlyingSymbol="FICNEW" assetCategory="OPT" putCall="P" strike="50" expiry="20280618" multiplier="100" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="1" tradePrice="0" tradeDate="20280615" dateTime="20280615;143100" notes="A" ibExecID="OPT-A2"/>`;
  const stk1 = `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW" assetCategory="STK" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="100" tradePrice="50" proceeds="-5000" tradeDate="20280615" dateTime="20280615;143001" notes="A" ibExecID="STK-A1"/>`;
  const stk2 = `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW" assetCategory="STK" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="100" tradePrice="50" proceeds="-5000" tradeDate="20280615" dateTime="20280615;143101" notes="A" ibExecID="STK-A2"/>`;

  // Order 1: EAE1, EAE2, OPT1, OPT2, STK1, STK2
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    ${eae1}${eae2}
    <Trades>${opt1}${opt2}${stk1}${stk2}</Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const order1 = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(order1.ok).toBe(true);
  if (!order1.ok) return;
  expect(order1.bookState.options.find(o => o.contract === "FICNEW 20280618 P50")?.qty).toBe(-1);
  expect(order1.bookState.positions.find(p => p.symbol === "FICNEW")?.qty).toBe(200);
  expect(order1.bookState.positions.find(p => p.symbol === "FICNEW")?.reconciliation).toBe("ok");
  expect(order1.bookState.account.cashByCurrency.find(c => c.currency === "USD")?.endingCash).toBe(10_000);

  // Order 2: Reversed trade arrival order (STK2, OPT2, STK1, OPT1) with EAE2, EAE1 -> identical exact result!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144100" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    ${eae2}${eae1}
    <Trades>${stk2}${opt2}${stk1}${opt1}</Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const order2 = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(order2.ok).toBe(true);
  if (!order2.ok) return;
  expect(order2.bookState.options.find(o => o.contract === "FICNEW 20280618 P50")?.qty).toBe(-1);
  expect(order2.bookState.positions.find(p => p.symbol === "FICNEW")?.qty).toBe(200);
  expect(order2.bookState.positions.find(p => p.symbol === "FICNEW")?.reconciliation).toBe("ok");
  expect(order2.bookState.account.cashByCurrency.find(c => c.currency === "USD")?.endingCash).toBe(10_000);

  // Ambiguous unlinked multi-assignment mismatch (2 EAE + 1 STK, no OPT link) -> MUST flag FICNEW unproven!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144200" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    ${eae1}${eae2}
    <Trades>${stk1}</Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const ambig = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(ambig.ok).toBe(true);
  if (!ambig.ok) return;
  expect(ambig.bookState.positions.find(p => p.symbol === "FICNEW")?.reconciliation).toBe("unproven");
}));

// The parser's sorted fallback paired equal legs by index, so the untimed assignment took the 10:01 share
// leg's time. With no unique pairing the rows stay unproven, keep only their own times, and match in both orders.
test("R5 v5: Flex leaves an ambiguous equal-term assignment group unproven without borrowing a share leg's time, in both row orders", () => {
  const eaeTimed = `<OptionEAE transactionType="Assignment" symbol="FICNEW 20280618 P50" underlyingSymbol="FICNEW" putCall="P" strike="50" expiry="20280618" multiplier="100" quantity="1" date="20280615" dateTime="20280615;100000" currency="USD" fxRateToBase="0.9" proceeds="0" commissionsAndTax="0" transactionID="EAE-T"/>`;
  const eaeUntimed = `<OptionEAE transactionType="Assignment" symbol="FICNEW 20280618 P50" underlyingSymbol="FICNEW" putCall="P" strike="50" expiry="20280618" multiplier="100" quantity="1" date="20280615" currency="USD" fxRateToBase="0.9" proceeds="0" commissionsAndTax="0" transactionID="EAE-U"/>`;
  const stkEarly = `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW" assetCategory="STK" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="100" tradePrice="50" proceeds="-5000" tradeDate="20280615" dateTime="20280615;070000" notes="A" ibExecID="STK-0700"/>`;
  const stkLate = `<Trade accountId="${ACCT}" levelOfDetail="EXECUTION" symbol="FICNEW" assetCategory="STK" currency="USD" fxRateToBase="0.9" buySell="BUY" quantity="100" tradePrice="50" proceeds="-5000" tradeDate="20280615" dateTime="20280615;100100" notes="A" ibExecID="STK-1001"/>`;
  const parse = (body: string) => parseFlexAssignments(body, "2028-06-15", "EUR", new Map([["EUR", 1], ["USD", 0.9]]))
    .filter(a => a.underlying === "FICNEW").sort((a, b) => a.id.localeCompare(b.id));
  const first = parse(`${eaeTimed}${eaeUntimed}<Trades>${stkEarly}${stkLate}</Trades>`);
  const second = parse(`${eaeUntimed}${eaeTimed}<Trades>${stkLate}${stkEarly}</Trades>`);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  const shareTimes = new Set(first.filter(a => a.sourceKind === "stk-code-a").map(a => a.effectiveAt));
  expect(shareTimes.size).toBe(2);
  const untimed = first.find(a => a.id === "EAE-U")!;
  const timed = first.find(a => a.id === "EAE-T")!;
  expect(untimed.effectiveAt).toBeUndefined();
  expect(shareTimes.has(timed.effectiveAt)).toBe(false);
  expect(untimed.linkedExecId).toBeUndefined();
  expect(timed.linkedExecId).toBeUndefined();
  expect(first.every(a => a.proven === false)).toBe(true);
});

// Unvalued foreign holding in play pot & bet propagates unavailable status to playPot, bets, expCcyComplete, and equities stress!
test("R6 v4: unvalued foreign trade holding propagates unavailable state to playPot, bets, expCcyComplete, and stress", () => withTarget((root) => {
  initAgreements(root, {
    ...emptyAgreementsStore(NOW),
    pots: [
      { pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 },
    ],
    labels: [
      { symbol: "FICX", tag: "owner", label: "core", call: "Hold core" },
      { symbol: "FICJPY", tag: "owner", label: "trade", call: "Play foreign" },
    ],
    bets: [
      { id: "intl", name: "International", tag: "owner", symbols: ["FICJPY"], capPct: 15 },
    ],
  }, { actor: "test", source: "init", ownerWords: "Init R6 v4", now: NOW });
  writeDeskView(root, {
    version: 1, updatedAt: NOW,
    view: { asOf: "2028-06-14", risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [], signs: [], outside: [],
  });
  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280614" toDate="20280614" whenGenerated="20280614;220000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <EquitySummaryInBase><EquitySummaryByReportDateInBase reportDate="20280614" total="50000" cash="10000"/></EquitySummaryInBase>
    <CashReport>
      <CashReportCurrency currency="BASE_SUMMARY" endingCash="10000" toDate="20280614"/>
      <CashReportCurrency currency="EUR" endingCash="10000" endingSettledCash="10000" fxRateToBase="1" toDate="20280614"/>
    </CashReport>
    <OpenPositions>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICX" assetCategory="STK" currency="USD" fxRateToBase="0.9" position="100" markPrice="100" positionValue="10000" positionValueInBase="9000"/>
      <OpenPosition levelOfDetail="SUMMARY" symbol="FICJPY" assetCategory="STK" currency="JPY" position="500" markPrice="3000" positionValue="1500000"/>
    </OpenPositions>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);

  const res = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.bookState.account.expCcyComplete).toBe(false);
  expect(res.bookState.account.unvaluedPositions).toBe(1);
  const intlBet = res.projection.bets.find(b => b.id === "intl")!;
  expect(intlBet.wt).toBeNull();
  expect(intlBet.valuationUnavailable).toBe(true);
  expect(res.projection.playPot.status).toBe("unavailable");
  expect(res.projection.playPot.used).toBeNull();
  expect(res.projection.playPot.room).toBeNull();
  expect(res.projection.playPot.reason).toContain("FICJPY");
  expect(res.projection.account.expCcyComplete).toBe(false);
  expect(res.projection.account.unvaluedPositions).toBe(1);
  const eqStress = res.bookState.survival.stress.find(s => /equities -20%/i.test(s.label))!;
  expect(eqStress.impactPctNav).toBeNull();
  expect(eqStress.status).toBe("unavailable");

  // v5: the stored files a reader sees name the missing holding in the partial currency exposure and the stress row.
  const storedBook = readBookState(root), storedProj = readProjection(root, Date.parse(NOW));
  expect(storedBook.ok && storedProj.ok).toBe(true);
  if (!storedBook.ok || !storedProj.ok) return;
  expect(storedBook.data.account.unvaluedSymbols).toEqual(["FICJPY"]);
  expect(storedBook.data.survival.stress.find(s => /equities -20%/i.test(s.label))?.unvaluedSymbols).toEqual(["FICJPY"]);
  expect(storedProj.data.account.unvaluedSymbols).toEqual(["FICJPY"]);
  expect(storedProj.data.survival.stress.find(s => /equities -20%/i.test(s.label))?.unvaluedSymbols).toEqual(["FICJPY"]);
}));

// Missing tail (Jan 1..Jan 31 on a June book) and missing CLOSED_LOT detail on a YTD closing execution both stay unproven!
test("R7 v4: YTD tax rejects missing-tail coverage and closing executions without complete CLOSED_LOT detail", () => withTarget((root) => {
  seedTarget(root);
  // 1) Missing tail: starts 2028-01-01 but ends 2028-01-31 on a 2028-06-14/15 book -> MUST stay unproven!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280131" whenGenerated="20280131;220000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/><Trades/>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const missingTail = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(missingTail.ok).toBe(true);
  if (!missingTail.ok) return;
  expect(missingTail.bookState.tax.ytdTaxableRealizedBase).toBeNull();
  expect(missingTail.bookState.tax.status).toBe("unproven");

  // 2) Full Jan 1..Jun 15 window WITH a YTD closing execution (openCloseIndicator="C") and NO CLOSED_LOT rows -> MUST stay unproven!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144000" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <Trades>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" openCloseIndicator="C" symbol="FICOLD" assetCategory="STK" currency="USD" buySell="SELL" quantity="-50" tradePrice="100" tradeDate="20280410" dateTime="20280410;150000" fifoPnlRealized="1000" fxRateToBase="0.9" ibExecID="CLOSE-NO-LOT"/>
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const missingLots = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(missingLots.ok).toBe(true);
  if (!missingLots.ok) return;
  expect(missingLots.bookState.tax.ytdTaxableRealizedBase).toBeNull();
  expect(missingLots.bookState.tax.status).toBe("unproven");

  // 3) Same full window WITH matching EXECUTION + CLOSED_LOT rows -> proven ok with 900 EUR!
  writeFileSync(join(root, "flex", "trades-latest.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF"><FlexStatements count="1">
  <FlexStatement accountId="${ACCT}" fromDate="20280101" toDate="20280615" whenGenerated="20280615;144500" currency="EUR">
    <AccountInformation accountId="${ACCT}" currency="EUR"/>
    <Trades>
      <Trade accountId="${ACCT}" levelOfDetail="EXECUTION" openCloseIndicator="C" symbol="FICOLD" assetCategory="STK" currency="USD" buySell="SELL" quantity="-50" tradePrice="100" tradeDate="20280410" dateTime="20280410;150000" fifoPnlRealized="1000" fxRateToBase="0.9" ibExecID="CLOSE-WITH-LOT"/>
      <Trade accountId="${ACCT}" levelOfDetail="CLOSED_LOT" openCloseIndicator="C" symbol="FICOLD" assetCategory="STK" currency="USD" buySell="SELL" quantity="-50" tradePrice="100" tradeDate="20280410" dateTime="20280410;150000" openDateTime="20280115;100000" cost="4000" fifoPnlRealized="1000" fxRateToBase="0.9"/>
    </Trades>
  </FlexStatement>
</FlexStatements></FlexQueryResponse>`);
  const matchedLots = rebuildStateFromDisk(root, { now: NOW, trigger: "test" });
  expect(matchedLots.ok).toBe(true);
  if (!matchedLots.ok) return;
  expect(matchedLots.bookState.tax.status).toBe("ok");
  expect(matchedLots.bookState.tax.ytdTaxableRealizedBase).toBe(900);
}));

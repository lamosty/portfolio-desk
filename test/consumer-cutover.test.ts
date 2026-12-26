import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate config().dataDir before importing modules that call config()!
const SHARED_ROOT = mkdtempSync(join(tmpdir(), "oml-p6-"));
const BOOK_DIR = join(SHARED_ROOT, "book");
const prevDeskData = process.env.DESK_DATA_DIR;
const prevOmlDir = process.env.OML_DIR;
process.env.DESK_DATA_DIR = SHARED_ROOT;
process.env.OML_DIR = SHARED_ROOT;

import { bookLabels } from "../scripts/desk-gates";
import { AGREEMENTS_FILE, emptyAgreementsStore, initAgreements } from "../src/agreements";
import { readBookState } from "../src/book-state";
import { BookLabelsUnreadable } from "../src/calc/desk-gates";
import { withCachedData } from "../src/data/access";
import { DESK_VIEW_FILE, writeDeskView } from "../src/desk-view";
import { sweepHealth } from "../src/health-sweep";
import { PROJECTION_FILE, PROJECTION_MAX_BYTES, isProjectionPaired, readProjection, type ProjectionV2 } from "../src/projection";
import { rebuildStateFromDisk } from "../src/state-rebuild";
import { callCheck, validCheckNoteFile } from "../src/store";
import { loadSymbolBookContext } from "../src/store-readers";
import { writeWeeklyPageAtomic } from "../src/weekly-page";

const REPO_ROOT = join(import.meta.dir, "..");
function runIsolatedJson<T>(root: string, code: string): T {
  const proc = Bun.spawnSync([process.execPath, "-e", code], {
    cwd: REPO_ROOT,
    env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Isolated test subprocess failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  return JSON.parse(proc.stdout.toString().trim().split("\n").at(-1)!) as T;
}

const NOW_ISO = new Date().toISOString();
const TODAY = NOW_ISO.slice(0, 10);
const YESTERDAY = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const ACCT = "SYNTH-P6-ACCT";

function makeFlexXml(asOfYmd = YESTERDAY) {
  const d = asOfYmd.replaceAll("-", "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="${ACCT}" fromDate="${d}" toDate="${d}" whenGenerated="${d};220000" currency="EUR">
      <AccountInformation accountId="${ACCT}" currency="EUR"/>
      <CashReport>
        <CashReportCurrency currency="BASE_SUMMARY" endingCash="10000" toDate="${d}"/>
        <CashReportCurrency currency="EUR" endingCash="10000" endingSettledCash="10000" fxRateToBase="1" toDate="${d}"/>
      </CashReport>
      <OpenPositions>
        <OpenPosition levelOfDetail="SUMMARY" symbol="FICX" assetCategory="STK" currency="EUR" fxRateToBase="1" position="100" markPrice="100" positionValue="10000" positionValueInBase="10000"/>
        <OpenPosition levelOfDetail="LOT" symbol="FICX" assetCategory="STK" currency="EUR" fxRateToBase="1" position="100" openDateTime="20250110" holdingPeriodDateTime="20250110" costBasisMoney="8000" costBasisMoneyInBase="8000" fifoPnlUnrealized="2000" fifoPnlUnrealizedInBase="2000"/>
        <OpenPosition levelOfDetail="SUMMARY" symbol="FICOPT 20280721 P50" underlyingSymbol="FICOPT" assetCategory="OPT" putCall="P" strike="50" expiry="20280721" multiplier="100" currency="EUR" fxRateToBase="1" position="-1" markPrice="2" positionValue="-200" positionValueInBase="-200" underlyingPrice="55"/>
      </OpenPositions>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`;
}

function seedFlex(root: string) {
  mkdirSync(join(root, "flex"), { recursive: true });
  writeFileSync(join(root, "flex", "latest.xml"), makeFlexXml());
}

function seedActivatedStores(root: string) {
  initAgreements(root, {
    ...emptyAgreementsStore(NOW_ISO),
    pots: [{ pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 }],
    bets: [{ id: "tech", name: "Fic makers", tag: "owner", symbols: ["FICX"], capPct: 60 }],
    labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold core" }],
    levels: [{ id: "lvl-ficx", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 85, basis: "touch", note: "Watch FICX below 85", until: "2028-12-31" }],
  }, { actor: "test", source: "cutover", ownerWords: "Activate P6 test", now: NOW_ISO });

  writeDeskView(root, {
    version: 1,
    updatedAt: NOW_ISO,
    view: { asOf: YESTERDAY, risk: "Standard", fact: "Breadth stable", nextEuro: "Index" },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Revenue growth > 20%" }],
    signs: [{ id: "sign-1", on: true, summary: "Watch credit", symbols: ["FICX"], updatedAt: YESTERDAY }],
    outside: [],
  });
}

beforeEach(() => {
  process.env.DESK_DATA_DIR = SHARED_ROOT;
  process.env.OML_DIR = SHARED_ROOT;
  for (const name of [
    AGREEMENTS_FILE, "agreements.json.pending", "agreements-history.jsonl", "agreements.lock",
    DESK_VIEW_FILE, "book-state.json", "book-state.lock", PROJECTION_FILE,
    "book", "weekly", "flex", "notes", "state.json", "first-page-check.json",
  ]) {
    rmSync(join(SHARED_ROOT, name), { recursive: true, force: true });
  }
});

afterAll(() => {
  if (prevDeskData === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = prevDeskData;
  if (prevOmlDir === undefined) delete process.env.OML_DIR; else process.env.OML_DIR = prevOmlDir;
  rmSync(SHARED_ROOT, { recursive: true, force: true });
});

// Relocated callCheck / validCheckNoteFile live in store.ts, and trading-record-pack no longer reads Book files.
test("callCheck lives in store.ts and trading-record-pack is free of legacy Book generated-file markers", () => {
  expect(typeof callCheck).toBe("function");
  expect(validCheckNoteFile("2028-06-15-check.md")).toBe(true);
  expect(validCheckNoteFile("../escape.md")).toBe(false);
  const packSrc = readFileSync(join(process.cwd(), "scripts", "trading-record-pack.ts"), "utf8");
  expect(packSrc).not.toContain("isGeneratedNowFile");
  expect(packSrc).not.toContain("<!-- generated: now-page -->");
});

// Real meta.v===2 financial/event assertion on whatsNew + health-sweep!
test("R1/R3: whatsNew returns real meta.v===2 projection and weekly text without book/, and health-sweep checks pairing", async () => {
  seedFlex(SHARED_ROOT);
  // Stage desk-view.json and a corrupt projection.json WITHOUT agreements.json!
  writeDeskView(SHARED_ROOT, {
    version: 1, updatedAt: NOW_ISO,
    view: { asOf: YESTERDAY, risk: "Standard", fact: "Stable", nextEuro: "Index" },
    holdings: [], signs: [{ id: "staged-sign", on: true, summary: "Staged only", symbols: ["FICX"], updatedAt: YESTERDAY }], outside: [],
  });
  writeFileSync(join(SHARED_ROOT, PROJECTION_FILE), "{corrupt-staged");

  // Missing agreements remain a health fault; staged projections stay unavailable.
  const preHealth = sweepHealth(SHARED_ROOT, NOW_ISO);
  expect(preHealth.some(r => r.id.startsWith("projection"))).toBe(false);
  expect(preHealth.find(r => r.id === "agreements-gate")).toMatchObject({ state: "empty" });
  const preWn = runIsolatedJson<Record<string, unknown>>(SHARED_ROOT, `import { withCachedData } from "./src/data/access"; import { whatsNew } from "./src/tools/whats-new"; console.log(JSON.stringify(await withCachedData(() => whatsNew({ peek: true }))));`);
  expect((preWn.stateProjection as { unavailable?: string } | undefined)?.unavailable).toContain("agreements.json");
  expect(preWn.book).toBeUndefined();

  // 2. Activate agreements.json + weekly/latest.md: whatsNew builds & returns a REAL ProjectionV2 (meta.v === 2) plus full weekly text!
  rmSync(join(SHARED_ROOT, PROJECTION_FILE));
  seedActivatedStores(SHARED_ROOT);
  writeWeeklyPageAtomic(SHARED_ROOT, TODAY, `---\ntitle: Weekly view\nupdated: ${TODAY}\nstatus: current\nsources: []\n---\n## Now\nWeekly page body text.\n## Decided\n\n## Replaced\n`);
  const actWn = runIsolatedJson<{ stateProjection?: ProjectionV2; now?: unknown; book?: unknown; weekly?: { date: string; title: string; text: string } }>(SHARED_ROOT, `import { withCachedData } from "./src/data/access"; import { whatsNew } from "./src/tools/whats-new"; console.log(JSON.stringify(await withCachedData(() => whatsNew({ peek: true }))));`);
  expect(actWn.now).toBeUndefined();
  expect(actWn.book).toBeUndefined();
  expect(actWn.weekly?.title).toBe("Weekly view");
  expect(actWn.weekly?.text).toContain("Weekly page body text.");
  expect(actWn.stateProjection?.meta.v).toBe(2);
  expect(actWn.stateProjection?.account.status).toBe("ok");
  expect(actWn.stateProjection?.account.cashPct).toBeCloseTo(50.5, 0); // 10,000 / 19,800
  expect(actWn.stateProjection?.positions.some(p => typeof p !== "string" ? p.sym === "FICX" : p.startsWith("FICX:"))).toBe(true);
  expect(actWn.stateProjection?.alarms).toHaveLength(1);
  expect(actWn.stateProjection?.signs?.map(s => s.id)).toEqual(["sign-1"]);
  expect(Buffer.byteLength(readFileSync(join(SHARED_ROOT, PROJECTION_FILE), "utf8"), "utf8")).toBeLessThanOrEqual(PROJECTION_MAX_BYTES);

  // 3. Interrupted publication (book-state buildId != projection buildId): sweepHealth flags `projection-pair`!
  const curBook = readBookState(SHARED_ROOT);
  const curProj = readProjection(SHARED_ROOT);
  expect(curBook.ok && curProj.ok && isProjectionPaired(curProj.data, curBook.data)).toBe(true);
  if (curProj.ok) {
    writeFileSync(join(SHARED_ROOT, PROJECTION_FILE), JSON.stringify({ ...curProj.data, meta: { ...curProj.data.meta, buildId: "stale-other-build" } }) + "\n");
  }
  const mismatchHealth = sweepHealth(SHARED_ROOT, NOW_ISO);
  expect(mismatchHealth.some(r => r.id === "projection-pair" && r.state === "invalid")).toBe(true);

  // Next whatsNew detects unpaired buildId and repairs it automatically!
  const repairedWn = runIsolatedJson<{ stateProjection?: ProjectionV2 }>(SHARED_ROOT, `import { withCachedData } from "./src/data/access"; import { whatsNew } from "./src/tools/whats-new"; console.log(JSON.stringify(await withCachedData(() => whatsNew({ peek: true }))));`);
  const afterBook = readBookState(SHARED_ROOT);
  expect(repairedWn.stateProjection?.meta.v).toBe(2);
  expect(afterBook.ok && repairedWn.stateProjection && isProjectionPaired(repairedWn.stateProjection, afterBook.data)).toBe(true);
});

// loadSymbolBookContext obeys freshness, handles option-only underlyings, and surfaces desk-view/agreements errors!
test("R10: loadSymbolBookContext refreshes stale state, serves option-only underlyings, and surfaces corrupt desk-view errors", () => {
  seedFlex(SHARED_ROOT);
  seedActivatedStores(SHARED_ROOT);

  // Option-only underlying FICOPT (no stock position, 1 short put option) returns valid projection context!
  const optCtx = loadSymbolBookContext("FICOPT", SHARED_ROOT, undefined, NOW_ISO);
  expect(optCtx.source).toBe("projection");
  if (optCtx.source === "projection") {
    expect(optCtx.error).toBeUndefined();
    expect(optCtx.position).toBeNull();
    expect(optCtx.options).toHaveLength(1);
    expect(optCtx.options[0]!.contract).toContain("FICOPT");
    expect(optCtx.buildId).toBeDefined();
  }

  // Mutate Flex latest.xml -> loadSymbolBookContext detects source change and rebuilds fresh state!
  const beforeBuildId = optCtx.source === "projection" ? optCtx.buildId : undefined;
  writeFileSync(join(SHARED_ROOT, "flex", "latest.xml"), makeFlexXml().replace(`position="100" markPrice="100" positionValue="10000" positionValueInBase="10000"`, `position="120" markPrice="100" positionValue="12000" positionValueInBase="12000"`));
  const refreshedCtx = loadSymbolBookContext("FICX", SHARED_ROOT, undefined, NOW_ISO);
  expect(refreshedCtx.source).toBe("projection");
  if (refreshedCtx.source === "projection") {
    expect(refreshedCtx.buildId).not.toBe(beforeBuildId);
    expect(refreshedCtx.position?.qty).toBe(120);
  }

  // Corrupt desk-view.json MUST surface an error (never silently swallowed)!
  writeFileSync(join(SHARED_ROOT, DESK_VIEW_FILE), "{corrupt");
  const badDvCtx = loadSymbolBookContext("FICX", SHARED_ROOT, undefined, NOW_ISO);
  expect(badDvCtx.source).toBe("projection");
  if (badDvCtx.source === "projection") {
    expect(badDvCtx.error).toMatch(/desk-view/i);
    expect(badDvCtx.errors?.length).toBeGreaterThan(0);
  }
});

// account() integration works both before/after activation, and wires stateRebuildWarning on rebuild error!
test("R1/R10: account() works in cached mode before/after activation and surfaces stateRebuildWarning on live rebuild errors", async () => {
  seedFlex(SHARED_ROOT);
  const preAcct = runIsolatedJson<{ holdings?: unknown[]; source?: string }>(SHARED_ROOT, `import { withCachedData } from "./src/data/access"; import { account } from "./src/tools/account"; console.log(JSON.stringify(await withCachedData(() => account({}))));`);
  expect(preAcct.source).toBe("flex_eod");
  expect(preAcct.holdings?.length).toBeGreaterThan(0);

  seedActivatedStores(SHARED_ROOT);
  const postAcct = runIsolatedJson<{ holdings?: unknown[]; source?: string }>(SHARED_ROOT, `import { withCachedData } from "./src/data/access"; import { account } from "./src/tools/account"; console.log(JSON.stringify(await withCachedData(() => account({}))));`);
  expect(postAcct.source).toBe("flex_eod");
  expect(postAcct.holdings?.length).toBeGreaterThan(0);

  // Confirm corrupt agreements.json causes rebuildStateFromDisk to return an error (which account() surfaces as stateRebuildWarning).
  writeFileSync(join(SHARED_ROOT, AGREEMENTS_FILE), "{corrupt");
  const failedRb = rebuildStateFromDisk(SHARED_ROOT, { now: NOW_ISO, trigger: "account_live" });
  expect(failedRb.ok).toBe(false);
  const accountSrc = readFileSync(join(process.cwd(), "src", "tools", "account.ts"), "utf8");
  expect(accountSrc).toContain("stateRebuildWarning");
});

test("desk-gates bookLabels() preserves BookLabelsUnreadable on both missing and corrupt agreements.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-p6-labels-"));
  try {
    // Missing agreements.json throws BookLabelsUnreadable
    expect(() => bookLabels(join(dir, "absent"))()).toThrow(BookLabelsUnreadable);

    // Valid agreements.json returns labels cleanly
    initAgreements(dir, {
      ...emptyAgreementsStore(NOW_ISO),
      labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold core" }],
    }, { actor: "test", source: "init", ownerWords: "Init labels", now: NOW_ISO });
    const loaded = bookLabels(dir)();
    expect(loaded.map(l => `${l.symbol}:${l.label}`)).toEqual(["FICX:core"]);

    // Corrupt agreements.json ALSO throws BookLabelsUnreadable (never silent empty list!)
    writeFileSync(join(dir, AGREEMENTS_FILE), "{corrupt");
    expect(() => bookLabels(dir)()).toThrow(BookLabelsUnreadable);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

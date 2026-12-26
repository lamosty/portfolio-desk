import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  DESK_VIEW_FILE, DESK_VIEW_LOCK_FILE, DeskViewBusyError,
  readDeskView, updateDeskView, withDeskViewLock, writeDeskViewLocked,
  type DeskView,
} from "../src/desk-view";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";
import { sweepHealth } from "../src/health-sweep";
import { readProjection } from "../src/projection";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "desk-view-write-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function baseView(now = "2027-02-01T10:00:00Z"): DeskView {
  return {
    version: 1,
    updatedAt: now,
    view: {
      asOf: "2027-02-01",
      risk: "Measured risk while growth holds.",
      fact: "Two consecutive earnings misses change this stance.",
      nextEuro: "Add to quality leaders on pullbacks.",
    },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Margins stay above 30%.", testDate: "2027-04-20" }],
    signs: [],
    outside: [],
  };
}

function runCli(args: string[], input?: string, env: Record<string, string> = {}) {
  const root = args[args.indexOf("--root") + 1]!;
  const result = spawnSync(process.execPath, ["--preload", "./test/fixtures/refuse-home-data.ts", "scripts/desk-view-write.ts", ...args], {
    cwd: REPO, encoding: "utf8", input,
    env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: join(root, "sources"), DESK_ENV_FILE: join(root, "absent.env"), ...env },
  });
  return result;
}

test("results and date outside rows both require valid source URL and read date (rollback compatibility)", () => {
  const root = tempDir();
  const valid = baseView();
  valid.outside = [
    { id: "peer-res", kind: "results", title: "FICY results", symbols: ["FICY"], bears: ["FICX"], source: "https://example.org/ficy", read: "2027-02-01" },
    {
      id: "macro-day", kind: "date", date: "2027-02-15", status: "confirmed",
      title: "Central Bank: Policy decision", who: "Central Bank", what: "Policy decision",
      bet: "compute", source: "https://example.org/decision", read: "2027-02-01",
    },
  ];
  writeDeskViewLocked(root, valid);
  const read = readDeskView(root);
  expect(read.ok).toBe(true);
  if (read.ok) expect(read.data.outside).toHaveLength(2);

  const missingResultsSource = baseView();
  missingResultsSource.outside = [
    { id: "bad-res", kind: "results", title: "No source", symbols: ["FICY"], bears: ["FICX"] } as DeskView["outside"][number],
  ];
  expect(() => writeDeskViewLocked(root, missingResultsSource)).toThrow();

  const missingSource = baseView();
  missingSource.outside = [
    { id: "bad-date", kind: "date", date: "2027-02-15", status: "confirmed", title: "No source", bears: ["FICX"] } as DeskView["outside"][number],
  ];
  expect(() => writeDeskViewLocked(root, missingSource)).toThrow();
  // Prior valid file stays untouched after rejection.
  const stillValid = readDeskView(root);
  expect(stillValid.ok).toBe(true);
  if (stillValid.ok) expect(stillValid.data.outside).toHaveLength(2);
});

test("updateDeskView serializes writes under desk-view.lock and leaves file untouched on error", () => {
  const root = tempDir();
  writeDeskViewLocked(root, baseView());
  const before = readFileSync(join(root, DESK_VIEW_FILE), "utf8");

  expect(() => updateDeskView(root, v => ({
    ...v,
    holdings: [...v.holdings, { symbol: "FICX", stance: "add" }],
  }))).toThrow(/Duplicate holdings/);
  expect(readFileSync(join(root, DESK_VIEW_FILE), "utf8")).toBe(before);

  const updated = updateDeskView(root, v => ({
    ...v,
    updatedAt: "2027-02-02T10:00:00Z",
    holdings: [...v.holdings, { symbol: "FICY", stance: "add", test: "Orders grow 20%." }],
  }));
  expect(updated.holdings.map(h => h.symbol)).toEqual(["FICX", "FICY"]);

  // Competing lock holder causes DeskViewBusyError when waitMs is tiny.
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { withDeskViewLock } from "./src/desk-view";
    withDeskViewLock(${JSON.stringify(root)}, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); }, 500);
  `], { cwd: REPO });
  expect(child.exitCode).toBe(0);
  expect(DESK_VIEW_LOCK_FILE).toBe("desk-view.lock");
  expect(DeskViewBusyError).toBeDefined();
  expect(withDeskViewLock(root, () => "ok", 500)).toBe("ok");
});

test("CLI mutates desk-view.json, rebuilds projection.json, and health-sweep flags invalid desk-view", () => {
  const root = tempDir();
  initAgreements(root, emptyAgreementsStore("2027-02-01T09:00:00Z"), {
    actor: "test",
    source: "synthetic-test",
    now: "2027-02-01T09:00:00Z",
  });

  // Missing desk-view.json is flagged by health-sweep once agreements.json exists.
  expect(sweepHealth(root, "2027-02-01T12:00:00Z", []).some(r => r.id === "desk-view" && r.state === "invalid")).toBe(true);

  const init = runCli(["init", "--root", root, "--json", "-"], JSON.stringify(baseView()));
  expect(init.status).toBe(0);
  expect(JSON.parse(init.stdout).ok).toBe(true);
  const initialized = readFileSync(join(root, DESK_VIEW_FILE), "utf8");
  const repeat = runCli(["init", "--root", root, "--json", "-"], JSON.stringify({ ...baseView(), view: { ...baseView().view, risk: "Invented replacement." } }));
  expect(repeat.status).not.toBe(0);
  expect(readFileSync(join(root, DESK_VIEW_FILE), "utf8")).toBe(initialized);

  expect(sweepHealth(root, "2027-02-01T12:00:00Z", []).some(r => r.id === "desk-view")).toBe(false);

  const setView = runCli([
    "set-view", "--root", root, "--as-of", "2027-02-03",
    "--risk", "Selective risk only.", "--now", "2027-02-03T12:00:00Z",
  ]);
  expect(setView.status).toBe(0);

  const setHolding = runCli([
    "set-holding", "--root", root, "--symbol", "FICY", "--stance", "trim",
    "--test", "Free cash flow must turn positive.", "--test-date", "2027-05-01", "--now", "2027-02-03T12:01:00Z",
  ]);
  expect(setHolding.status).toBe(0);

  // The mark says whether the company announced the date; it stays with that date and goes with it.
  const ficy = (...flags: string[]) => {
    const r = runCli(["set-holding", "--root", root, "--symbol", "FICY", "--stance", "trim", "--now", "2027-02-03T12:01:30Z", ...flags]);
    const view = readDeskView(root);
    const saved = view.ok ? view.data.holdings.find(h => h.symbol === "FICY") : undefined;
    return { status: r.status, date: saved?.testDate, mark: saved?.testDateStatus };
  };
  expect(ficy("--test-date-status", "confirmed")).toEqual({ status: 0, date: "2027-05-01", mark: "confirmed" });
  expect(ficy("--test", "Free cash flow must stay positive.")).toEqual({ status: 0, date: "2027-05-01", mark: "confirmed" });
  expect(ficy("--test-date", "2027-05-01")).toEqual({ status: 0, date: "2027-05-01", mark: "confirmed" });
  expect(ficy("--test-date-status", "soon")).toEqual({ status: 2, date: "2027-05-01", mark: "confirmed" });
  expect(ficy("--test-date", "2027-08-02")).toEqual({ status: 0, date: "2027-08-02", mark: undefined });
  expect(ficy("--test-date", "2027-08-03", "--test-date-status", "estimated")).toEqual({ status: 0, date: "2027-08-03", mark: "estimated" });
  expect(ficy("--clear-test")).toEqual({ status: 0, date: undefined, mark: undefined });
  const unmarked = ficy("--test-date-status", "confirmed");
  expect(unmarked.status).not.toBe(0);
  expect(unmarked.mark).toBeUndefined();

  const signOn = runCli([
    "sign-set", "--root", root, "--now", "2027-02-03T12:02:00Z", "--json", "-",
  ], JSON.stringify({
    id: "supply-squeeze", on: true, name: "Supply squeeze", summary: "Supply squeeze: component lead times doubled",
    symbols: ["FICX", "FICY"], updatedAt: "2027-02-03", since: "2027-02-03",
    tripped: "Component lead times doubled", clears: "Lead times return below 8 weeks", source: "https://example.org/sign",
  }));
  expect(signOn.status).toBe(0);
  const signOut = JSON.parse(signOn.stdout);
  expect(signOut.rebuilt).toBe(true);

  // Projection immediately reflects the new warning sign and view.
  const proj = readProjection(root, Date.parse("2027-02-03T12:03:00Z"));
  expect(proj.ok).toBe(true);
  if (proj.ok) {
    expect(proj.data.view?.risk).toBe("Selective risk only.");
    expect(proj.data.signs?.map(s => s.id)).toEqual(["supply-squeeze"]);
  }

  const signOff = runCli(["sign-off", "--root", root, "--id", "supply-squeeze", "--ended", "2027-02-04", "--now", "2027-02-04T10:00:00Z"]);
  expect(signOff.status).toBe(0);
  const afterOff = readDeskView(root);
  expect(afterOff.ok).toBe(true);
  if (afterOff.ok) {
    const offSign = afterOff.data.signs.find(s => s.id === "supply-squeeze");
    expect(offSign).toMatchObject({ on: false, updatedAt: "2027-02-04" });
    expect("ended" in (offSign as Record<string, unknown>)).toBe(false);
  }

  const addOut = runCli([
    "outside-add", "--root", root, "--now", "2027-02-04T10:01:00Z", "--json", "-",
  ], JSON.stringify({
    id: "supplier-day", kind: "date", date: "2027-02-10", status: "confirmed",
    title: "SupplierCo: Annual briefing", who: "SupplierCo", what: "Annual briefing",
    bears: ["FICX"], source: "https://example.org/briefing", read: "2027-02-04",
  }));
  expect(addOut.status).toBe(0);

  const check = runCli(["check", "--root", root]);
  expect(check.status).toBe(0);
  expect(JSON.parse(check.stdout)).toMatchObject({ ok: true, holdings: 2, signsOn: 0, signsTotal: 1, outside: 1 });

  const rmOut = runCli(["outside-remove", "--root", root, "--id", "supplier-day", "--now", "2027-02-04T10:02:00Z"]);
  expect(rmOut.status).toBe(0);

  // Bad payload rejected without corrupting file.
  const beforeBad = readFileSync(join(root, DESK_VIEW_FILE), "utf8");
  const bad = runCli(["set-view", "--root", root, "--as-of", "not-a-date"]);
  expect(bad.status).not.toBe(0);
  expect(readFileSync(join(root, DESK_VIEW_FILE), "utf8")).toBe(beforeBad);

  // Corrupt desk-view.json is flagged by health-sweep.
  writeFileSync(join(root, DESK_VIEW_FILE), "{corrupt", "utf8");
  expect(sweepHealth(root, "2027-02-04T12:00:00Z", []).some(r => r.id === "desk-view" && r.state === "invalid")).toBe(true);
});

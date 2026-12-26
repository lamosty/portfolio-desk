import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { EarningsRow } from "../src/data/marketdata";
import { writeDeskView } from "../src/desk-view";
import { RESULTS_REFRESH_STATUS, refreshResultsDates, resultsRefreshSymbols } from "../src/results-dates-refresh";

const baseDeskView = { version: 1 as const, updatedAt: "2031-03-02T12:00:00Z", view: { asOf: "2031-03-02", risk: "Hold", fact: "Calm", nextEuro: "Index" }, holdings: [], signs: [] };

test("the refresh reads held US shares and desk-view linked companies once each", () => {
  const root = mkdtempSync(join(tmpdir(), "results-refresh-"));
  try {
    writeDeskView(root, {
      ...baseDeskView,
      outside: [{ kind: "results", id: "chain", title: "Linked results", symbols: ["FICY", "FICX", "FIC.Q"], bears: ["FICX"], source: "https://example.com/chain", read: "2031-03-01" }],
    });
    expect(resultsRefreshSymbols(root, () => ["ficx", "FICZ", "FICZ", "FICW.L"])).toEqual(["FICX", "FICY", "FICZ"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a refresh counts symbols, failures and credits and saves a private status file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "results-refresh-"));
  const asked: string[] = [];
  try {
    const status = await refreshResultsDates(dir, ["FICX", "FICY", "FICZ"], async (symbol, opts) => {
      asked.push(symbol);
      expect(opts.refresh).toBe(true);
      if (symbol === "FICY") throw new Error("provider refused");
      opts.onCredits(1);
      if (symbol === "FICZ") return [{ reportDate: "2031-03-10", fiscal: "Q1 2031", providerUnavailable: "quota" } as EarningsRow];
      return [{ reportDate: "2031-03-10", fiscal: "Q1 2031" }];
    }, () => "2031-03-02T06:00:00.000Z");
    const expected = { finishedAt: "2031-03-02T06:00:00.000Z", symbols: 3, failed: 2, credits: 2, errors: ["FICY: provider refused", "FICZ: quota"] };
    expect(asked).toEqual(["FICX", "FICY", "FICZ"]);
    expect(status).toEqual(expected);
    const file = join(dir, RESULTS_REFRESH_STATUS);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(expected);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the script's dry run prints a count only and reads nothing from the provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "results-refresh-"));
  try {
    writeDeskView(dir, {
      ...baseDeskView,
      outside: [{ kind: "results", id: "chain", title: "Linked results", symbols: ["FICY", "FICQ"], bet: "Fictional chips", source: "https://example.com/chain", read: "2031-03-01" }],
    });
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "scripts", "refresh-results-dates.ts"), "--dry-run"], {
      env: { ...process.env, DESK_DATA_DIR: dir, MARKETDATA_TOKEN: "" }, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(0);
    const out = run.stdout.toString();
    expect(JSON.parse(out)).toEqual({ dryRun: true, symbols: 2 });
    expect(out).not.toContain("FIC");
    const bad = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "scripts", "refresh-results-dates.ts"), "--symbols"], {
      env: { ...process.env, DESK_DATA_DIR: dir }, stdout: "pipe", stderr: "pipe" });
    expect(bad.exitCode).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

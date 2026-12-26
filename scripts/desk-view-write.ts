#!/usr/bin/env bun
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "../src/config";
import {
  deskViewOutsideSchema, deskViewResultSchema, deskViewSchema, deskViewSignSchema,
  readDeskView, removeDeskViewHolding, removeDeskViewOutside, setDeskViewResult,
  setDeskViewStance, turnOffDeskViewSign, updateDeskView, upsertDeskViewHolding,
  upsertDeskViewOutside, upsertDeskViewSign, writeDeskViewLocked,
} from "../src/desk-view";
import { deskViewMigrateInputSchema, migrateBookToDeskView } from "../src/desk-view-migrate";
import { isCoreActivated } from "../src/store-readers";
import { rebuildStateFromDisk } from "../src/state-rebuild";
import { safeRoot } from "../src/idea-journal";

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function readJsonInput(pathOrDash: string): unknown {
  const raw = pathOrDash === "-" ? readFileSync(0, "utf8") : readFileSync(pathOrDash, "utf8");
  return JSON.parse(raw);
}

function maybeRebuild(root: string, now: string): { rebuilt: boolean; rebuildError?: string } {
  if (!isCoreActivated(root)) return { rebuilt: false };
  const res = rebuildStateFromDisk(root, { trigger: "desk-view", now });
  return res.ok ? { rebuilt: true } : { rebuilt: false, rebuildError: res.error };
}

function usage(): never {
  console.error(
    "Usage: bun scripts/desk-view-write.ts <show|check|init|migrate|set-view|set-holding|remove-holding|sign-set|sign-off|outside-add|outside-remove|set-result> [--root <dir>] ...",
  );
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") usage();

  const selectedRoot = flagValue(args, "--root");
  if (selectedRoot) {
    config(safeRoot(resolve(selectedRoot))); // Refuse an incompatible cached root before any mutation.
    process.env.DESK_DATA_DIR = resolve(selectedRoot);
  }
  const root = selectedRoot ? resolve(selectedRoot) : config().dataDir;
  const now = flagValue(args, "--now") ?? new Date().toISOString();

  if (cmd === "show") {
    const res = readDeskView(root);
    if (!res.ok) { console.error(res.error); process.exit(1); }
    console.log(JSON.stringify(res.data, null, 2));
    return;
  }

  if (cmd === "check") {
    const res = readDeskView(root);
    if (!res.ok) {
      console.log(JSON.stringify({ ok: false, error: res.error }, null, 2));
      process.exit(1);
    }
    const dv = res.data;
    console.log(JSON.stringify({
      ok: true,
      updatedAt: dv.updatedAt,
      asOf: dv.view.asOf,
      holdings: dv.holdings.length,
      signsOn: dv.signs.filter(s => s.on).length,
      signsTotal: dv.signs.length,
      outside: dv.outside.length,
      hasResult: Boolean(dv.result),
    }, null, 2));
    return;
  }

  if (cmd === "migrate") {
    const bookDir = flagValue(args, "--from-book");
    if (!bookDir) { console.error("migrate needs --from-book <bookDir>"); process.exit(2); }
    const dryRun = args.includes("--dry-run");
    const seedWeekly = !args.includes("--no-weekly");
    const inputPath = flagValue(args, "--input");
    let input;
    if (inputPath) {
      if (inputPath !== "-") {
        const st = lstatSync(inputPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          console.error("--input must be a regular file; symlinks refused.");
          process.exit(2);
        }
      }
      input = deskViewMigrateInputSchema.parse(readJsonInput(inputPath));
    }
    const viewOverrides = {
      ...(flagValue(args, "--as-of") ? { asOf: flagValue(args, "--as-of") } : {}),
      ...(flagValue(args, "--risk") ? { risk: flagValue(args, "--risk") } : {}),
      ...(flagValue(args, "--fact") ? { fact: flagValue(args, "--fact") } : {}),
      ...(flagValue(args, "--next-euro") ? { nextEuro: flagValue(args, "--next-euro") } : {}),
    };
    const res = migrateBookToDeskView({ bookDir, root, now, dryRun, seedWeekly, viewOverrides, input });
    if (!res.ok) {
      console.error(JSON.stringify({ ok: false, coverage: res.coverage }, null, 2));
      process.exit(1);
    }
    const rb = dryRun ? { rebuilt: false } : maybeRebuild(root, now);
    console.log(JSON.stringify({
      ok: true,
      dryRun: res.dryRun,
      weeklySeeded: res.weeklySeeded,
      coverage: res.coverage,
      deskView: res.deskView,
      ...rb,
    }, null, 2));
    return;
  }

  if (cmd === "init") {
    const jsonArg = flagValue(args, "--json");
    if (!jsonArg) { console.error("init needs --json <file|->"); process.exit(2); }
    const payload = deskViewSchema.parse(readJsonInput(jsonArg));
    const saved = writeDeskViewLocked(root, payload);
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "set-view") {
    const asOf = flagValue(args, "--as-of");
    const risk = flagValue(args, "--risk");
    const fact = flagValue(args, "--fact");
    const nextEuro = flagValue(args, "--next-euro");
    if (!asOf && !risk && !fact && !nextEuro) {
      console.error("set-view needs at least one of --as-of, --risk, --fact, --next-euro");
      process.exit(2);
    }
    const saved = updateDeskView(root, cur => setDeskViewStance(cur, { asOf, risk, fact, nextEuro }, now));
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, view: saved.view, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "set-holding") {
    const symbol = flagValue(args, "--symbol");
    const stance = flagValue(args, "--stance") as "hold" | "add" | "trim" | undefined;
    const testText = flagValue(args, "--test");
    const testDate = flagValue(args, "--test-date");
    const dateMark = flagValue(args, "--test-date-status") as "confirmed" | "estimated" | undefined;
    const clearTest = args.includes("--clear-test");
    if (!symbol || !stance) { console.error("set-holding needs --symbol <SYM> --stance <hold|add|trim>"); process.exit(2); }
    if (dateMark !== undefined && dateMark !== "confirmed" && dateMark !== "estimated") { console.error("--test-date-status must be confirmed or estimated"); process.exit(2); }
    const saved = updateDeskView(root, cur => {
      const prev = cur.holdings.find(h => h.symbol === symbol.toUpperCase());
      return upsertDeskViewHolding(cur, {
        symbol: symbol.toUpperCase(),
        stance,
        ...(clearTest ? {} : testText !== undefined ? { test: testText } : prev?.test ? { test: prev.test } : {}),
        ...(clearTest ? {} : testDate !== undefined ? { testDate } : prev?.testDate ? { testDate: prev.testDate } : {}),
        // A mark belongs to its date: a new date without a mark starts unmarked.
        ...(clearTest ? {} : dateMark !== undefined ? { testDateStatus: dateMark }
          : prev?.testDateStatus && (testDate === undefined || testDate === prev.testDate) ? { testDateStatus: prev.testDateStatus } : {}),
      }, now);
    });
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, holdings: saved.holdings.length, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "remove-holding") {
    const symbol = flagValue(args, "--symbol");
    if (!symbol) { console.error("remove-holding needs --symbol <SYM>"); process.exit(2); }
    const saved = updateDeskView(root, cur => removeDeskViewHolding(cur, symbol, now));
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, holdings: saved.holdings.length, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "sign-set") {
    const jsonArg = flagValue(args, "--json");
    if (!jsonArg) { console.error("sign-set needs --json <file|->"); process.exit(2); }
    const sign = deskViewSignSchema.parse(readJsonInput(jsonArg));
    const saved = updateDeskView(root, cur => upsertDeskViewSign(cur, sign, now));
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, signId: sign.id, on: sign.on, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "sign-off") {
    const id = flagValue(args, "--id");
    const ended = flagValue(args, "--ended") ?? now.slice(0, 10);
    if (!id) { console.error("sign-off needs --id <id>"); process.exit(2); }
    const saved = updateDeskView(root, cur => turnOffDeskViewSign(cur, id, ended, now));
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, signId: id, on: false, ended, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "outside-add") {
    const jsonArg = flagValue(args, "--json");
    if (!jsonArg) { console.error("outside-add needs --json <file|->"); process.exit(2); }
    const entry = deskViewOutsideSchema.parse(readJsonInput(jsonArg));
    const saved = updateDeskView(root, cur => upsertDeskViewOutside(cur, entry, now));
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, outsideId: entry.id, outside: saved.outside.length, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "outside-remove") {
    const id = flagValue(args, "--id");
    if (!id) { console.error("outside-remove needs --id <id>"); process.exit(2); }
    const saved = updateDeskView(root, cur => removeDeskViewOutside(cur, id, now));
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, removedId: id, outside: saved.outside.length, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  if (cmd === "set-result") {
    const jsonArg = flagValue(args, "--json");
    if (!jsonArg) { console.error("set-result needs --json <file|->"); process.exit(2); }
    const result = deskViewResultSchema.parse(readJsonInput(jsonArg));
    const saved = updateDeskView(root, cur => setDeskViewResult(cur, result, now));
    const rb = maybeRebuild(root, now);
    console.log(JSON.stringify({ ok: true, result: saved.result, updatedAt: saved.updatedAt, ...rb }));
    return;
  }

  usage();
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

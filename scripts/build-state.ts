#!/usr/bin/env bun
/** CLI for rebuilding and inspecting book-state.json / projection.json freshness and Layer 1 position detail. */
import { config } from "../src/config";
import { readBookDetail, readBookState } from "../src/book-state";
import { isProjectionPaired, readProjection } from "../src/projection";
import { rebuildStateFromDisk } from "../src/state-rebuild";

function flagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

export function runBuildStateCli(args = process.argv.slice(2)): number {
  const cmd = args[0];
  const root = flagValue(args, "--root") ?? config().dataDir;
  const nowArg = flagValue(args, "--now");
  const nowMs = nowArg ? Date.parse(nowArg) : Date.now();
  if (cmd === "rebuild") {
    const force = args.includes("--force");
    const trigger = flagValue(args, "--trigger") ?? "cli";
    const res = rebuildStateFromDisk(root, { ...(nowArg ? { now: nowArg } : {}), force, trigger });
    if (!res.ok) { console.log(JSON.stringify(res)); return res.status === "no-agreements" ? 0 : 1; }
    console.log(JSON.stringify({
      ok: true, status: res.status, bytes: res.bytes,
      buildId: res.bookState.buildId, validUntil: res.projection.meta.validUntil,
      stale: res.projection.meta.stale, warnings: res.projection.meta.warnings,
    }));
    return 0;
  }
  if (cmd === "check") {
    const res = readProjection(root, nowMs);
    if (!res.ok) { console.log(JSON.stringify(res)); return 1; }
    const book = readBookState(root);
    const paired = book.ok ? isProjectionPaired(res.data, book.data) : false;
    console.log(JSON.stringify({
      ok: true, fresh: res.fresh && paired, paired,
      validUntil: res.data.meta.validUntil, validUntilReason: res.data.meta.validUntilReason,
      overflow: res.data.meta.overflow, stale: res.data.meta.stale, warnings: res.data.meta.warnings,
    }));
    return res.fresh && paired ? 0 : 2;
  }
  if (cmd === "detail") {
    const sym = args[1];
    if (!sym) { console.error("Usage: bun scripts/build-state.ts detail <SYMBOL> [--root <dir>]"); return 2; }
    const res = readBookDetail(root, sym);
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }
  if (cmd === "state") {
    const res = readBookState(root);
    console.log(JSON.stringify(res.ok ? { ok: true, buildId: res.data.buildId, builtAt: res.data.builtAt, positions: res.data.positions.length, tax: res.data.tax, warnings: res.data.warnings } : res));
    return res.ok ? 0 : 1;
  }
  console.error("Usage: bun scripts/build-state.ts <rebuild|check|detail|state> [--root <dir>] [--now <ISO>]");
  return 2;
}

if (import.meta.main) {
  try { process.exitCode = runBuildStateCli(); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
}

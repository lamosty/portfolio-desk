#!/usr/bin/env bun
/** Single constrained CLI entry point for agreements.json reads, recovery, release-gate checks, and locked CAS writes. */
import { readFileSync } from "node:fs";
import { config } from "../src/config";
import {
  checkAgreementsReleaseGate,
  readAgreements,
  recoverAgreements,
  writeAgreements,
  type AgreementOp,
  type AgreementsStore,
} from "../src/agreements";

function flagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

export function runAgreementsCli(args = process.argv.slice(2), stdinText?: string): number {
  const command = args[0];
  const root = flagValue(args, "--root") ?? config().dataDir;
  if (command === "read") {
    const res = readAgreements(root);
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }
  if (command === "recover") {
    console.log(JSON.stringify(recoverAgreements(root), null, 2));
    return 0;
  }
  if (command === "check-gate") {
    const gate = checkAgreementsReleaseGate(root);
    console.log(JSON.stringify(gate, null, 2));
    return gate.ok ? 0 : 1;
  }
  if (command === "apply") {
    const raw = stdinText ?? readFileSync(0, "utf8");
    const req = JSON.parse(raw) as {
      expectedRevision: number; actor: string; op: AgreementOp; id: string;
      ownerWords?: string; source?: string; next: AgreementsStore;
    };
    const updated = writeAgreements(root, () => req.next, {
      expectedRevision: req.expectedRevision, actor: req.actor, op: req.op, id: req.id,
      ownerWords: req.ownerWords, source: req.source,
    });
    console.log(JSON.stringify({ ok: true, revision: updated.revision, updatedAt: updated.updatedAt }));
    return 0;
  }
  console.error("Usage: bun scripts/agreements-write.ts <read|recover|check-gate|apply> [--root <dir>]");
  return 2;
}

if (import.meta.main) {
  try { process.exitCode = runAgreementsCli(); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
}

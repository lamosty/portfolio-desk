import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { listedUnitRatio } from "./whole-field-primary";
export type ShareUnitEvidence = {
  version: 1; cik: string; ordinaryPerListedUnit: number; periodEnd: string;
  publishedOn: string; source: string; statement: string; recordedAt: string;
};
const dir = () => join(config().dataDir, "cache", "whole-field", "unit-evidence");
const file = (cik: string) => join(dir(), `${cik}.json`);
const civilDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
/** Import a statement actually read in a dated issuer report. The parser derives
 * the ratio from its words; callers cannot supply an inferred numeric factor. */
export function recordShareUnitEvidence(args: { cik: string; periodEnd: string; publishedOn: string; source: string; statement: string }) {
  const ratio = listedUnitRatio(args.statement), source = new URL(args.source);
  // Keep static public issuer links, never a signed URL carrying credentials.
  if (!/^\d{10}$/.test(args.cik) || !civilDate(args.periodEnd) || !civilDate(args.publishedOn) || args.publishedOn < args.periodEnd
    || source.protocol !== "https:" || source.username || source.password || source.search || source.hash || !ratio || args.statement.length > 1000)
    throw new Error("Invalid dated issuer unit evidence");
  const result: ShareUnitEvidence = { version: 1, ...args, ordinaryPerListedUnit: ratio, recordedAt: new Date().toISOString() };
  const target = file(args.cik), temp = `${target}.${process.pid}.tmp`;
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  writeFileSync(temp, JSON.stringify(result), { mode: 0o600 }); renameSync(temp, target);
  return result;
}
export function shareUnitEvidence(cik: string, asOf: string): ShareUnitEvidence | undefined {
  if (!/^\d{10}$/.test(cik) || !existsSync(file(cik))) return;
  try {
    const d = JSON.parse(readFileSync(file(cik), "utf8")) as ShareUnitEvidence;
    if (d.version === 1 && d.cik === cik && d.periodEnd <= asOf && d.publishedOn <= asOf && d.ordinaryPerListedUnit === listedUnitRatio(d.statement)) return d;
  } catch { /* Invalid evidence cannot establish a conversion. */ }
}

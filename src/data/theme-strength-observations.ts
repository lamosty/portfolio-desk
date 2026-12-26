import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../config";
import type { ThemeStrengthSnapshot } from "../calc/theme-strength";
import { settledUSSessionDate } from "./volume";

export type ThemeStrengthObservation = { version: 1; observedAt: string; snapshot: ThemeStrengthSnapshot };
const date = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const directory = (dataDir: string) => join(dataDir, "theme-strength", "observations");
/** Live capture must not report success for a coherent but stale replay date. */
export function requireCurrentThemeSnapshot(snapshot: Pick<ThemeStrengthSnapshot, "asOfDate" | "settledThrough">) {
  if (!snapshot.asOfDate || snapshot.asOfDate !== snapshot.settledThrough) throw new Error("Theme snapshot is behind the settled session.");
}
function privateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const s = lstatSync(path);
  if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) throw new Error("Theme observations require an owner-only directory without symlinks.");
}
function read(file: string): ThemeStrengthObservation {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    // A publisher can still hold its temporary hard link at this instant. The
    // complete bytes were fsynced before the exclusive final link was created.
    if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0 || s.size > 32 * 1024 * 1024) throw new Error();
    const row = JSON.parse(readFileSync(fd, "utf8")) as ThemeStrengthObservation;
    if (row.version !== 1 || !date(row.snapshot?.asOfDate) || typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt))
      || !row.snapshot.method?.version || !Array.isArray(row.snapshot.comparisonCohort) || !Array.isArray(row.snapshot.baskets)) throw new Error();
    return row;
  } catch { throw new Error("Saved theme observation is invalid; history was not replaced."); }
  finally { closeSync(fd); }
}

/** One atomic first observation per settled session. Hard-link publication is
 * exclusive across processes; rename would silently replace an earlier capture.
 * A rerun returns the original even when bars or membership have since changed. */
export function saveThemeStrengthObservation(snapshot: ThemeStrengthSnapshot, args: { dataDir?: string; observedAt?: string } = {}) {
  const dataDir = args.dataDir ?? config().dataDir, observedAt = args.observedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(observedAt)) || !date(snapshot.asOfDate) || snapshot.asOfDate > settledUSSessionDate(observedAt) || snapshot.coverage.observedSymbols < 1)
    throw new Error("A real verified settled session is required for a theme observation.");
  privateDirectory(join(dataDir, "theme-strength")); privateDirectory(directory(dataDir));
  const file = join(directory(dataDir), `${snapshot.asOfDate}.json`), temp = join(directory(dataDir), `.${randomUUID()}.tmp`);
  const observation: ThemeStrengthObservation = { version: 1, observedAt, snapshot };
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, JSON.stringify(observation) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  let status: "saved" | "already_observed" = "saved";
  try {
    try { linkSync(temp, file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; status = "already_observed"; }
  } finally { unlinkSync(temp); }
  const dirfd = openSync(directory(dataDir), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
  const retained = read(file);
  if (retained.snapshot.asOfDate !== snapshot.asOfDate) throw new Error("Theme observation session mismatch; history was not replaced.");
  return { status, file, observation: retained };
}

/** Storage primitive for the next read-path unit; no projection, capture or fetch. */
export function readThemeStrengthObservations(dataDir = config().dataDir): ThemeStrengthObservation[] {
  let files: string[];
  try {
    const s = lstatSync(directory(dataDir));
    if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) throw new Error("Theme observation directory is invalid.");
    files = readdirSync(directory(dataDir));
  } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  return files.filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().map(f => {
    const row = read(join(directory(dataDir), f));
    if (`${row.snapshot.asOfDate}.json` !== f) throw new Error("Theme observation session mismatch.");
    return row;
  });
}

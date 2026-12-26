import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { config } from "./config";

export const DEFAULT_ARCHIVE_NAME = "book-2026-12";
export const ARCHIVE_MANIFEST_FILE = ".book-archive-manifest.json";
const SAFE_ARCHIVE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export type ArchiveModeEntry = {
  rel: string;
  kind: "dir" | "file";
  mode: number;
};

export type BookArchiveManifest = {
  version: 1;
  archivedAt: string;
  entries: ArchiveModeEntry[];
};

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
}

function assertNotSymlinkIfPresent(p: string, label: string): Stats | null {
  const st = lstatOrNull(p);
  if (st && st.isSymbolicLink()) {
    throw new Error(`Refused: ${label} (${p}) must not be a symlink.`);
  }
  return st;
}

function assertExpectedAncestors(path: string) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split("/")) {
    current = join(current, part);
    if (!lstatOrNull(current)) break;
    if (realpathSync(current) !== current || lstatSync(current).isSymbolicLink()) {
      throw new Error("Refused: archive paths must not use ancestor aliases or symlinks.");
    }
  }
}

function assertOwnedFile(st: Stats, path: string) {
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid?.() || st.nlink !== 1) {
    throw new Error(`Refused: ${path} must be an owned single-link regular file.`);
  }
}

export type ResolvedArchivePaths = {
  dataRoot: string;
  bookPath: string;
  archiveRoot: string;
  archivePath: string;
};

/**
 * Strictly confines Book archive and restore paths to <data>/book and direct children of <data>/archive.
 * The data folder comes from config() like every other script, so DESK_DATA_DIR keeps a run on a
 * copy away from the live Book. Reading the home folder here would let such a run move the live one.
 */
export function resolveBookArchivePaths(opts: {
  dataDir?: string;
  book?: string;
  archive?: string;
  name?: string;
} = {}): ResolvedArchivePaths {
  const rawData = resolve(opts.dataDir ?? config().dataDir);
  assertExpectedAncestors(rawData);
  const parentDir = dirname(rawData);
  if (!lstatOrNull(parentDir)) throw new Error(`Refused: ${parentDir} is unavailable.`);
  const dataRoot = rawData;
  const dataStat = assertNotSymlinkIfPresent(dataRoot, "data directory");
  if (!dataStat || !dataStat.isDirectory()) {
    throw new Error(`Refused: ${dataRoot} must be an existing directory.`);
  }
  const realDataRoot = realpathSync(dataRoot);
  if (realDataRoot !== dataRoot) throw new Error("Refused: data directory path escaped its parent.");

  const allowedBook = join(dataRoot, "book");
  const allowedArchiveRoot = join(dataRoot, "archive");

  const bookPath = opts.book ? resolve(opts.book) : allowedBook;
  if (bookPath !== allowedBook) {
    throw new Error(`Refused: book path must be exactly ${allowedBook} (got ${bookPath}).`);
  }
  assertNotSymlinkIfPresent(bookPath, "book directory");

  let archivePath: string;
  if (opts.archive) {
    if (opts.name) throw new Error("Refused: specify either --archive or --name, not both.");
    archivePath = resolve(opts.archive);
  } else {
    const name = opts.name ?? DEFAULT_ARCHIVE_NAME;
    if (!SAFE_ARCHIVE_NAME.test(name)) {
      throw new Error(`Refused: invalid archive name "${name}".`);
    }
    archivePath = join(allowedArchiveRoot, name);
  }

  const parent = dirname(archivePath);
  const leaf = basename(archivePath);
  if (parent !== allowedArchiveRoot || !SAFE_ARCHIVE_NAME.test(leaf)) {
    throw new Error(`Refused: archive path must be a direct child of ${allowedArchiveRoot} (got ${archivePath}).`);
  }
  assertNotSymlinkIfPresent(allowedArchiveRoot, "archive root");
  assertNotSymlinkIfPresent(archivePath, "archive target");
  for (const path of [bookPath, allowedArchiveRoot, archivePath]) assertExpectedAncestors(path);

  return { dataRoot, bookPath, archiveRoot: allowedArchiveRoot, archivePath };
}

/** Recursively inspects the entire tree via lstat before any mutation. Refuses any symlink or non-regular entry. */
function preflightTree(rootDir: string, opts: { allowManifest?: boolean } = {}): ArchiveModeEntry[] {
  const rootStat = lstatOrNull(rootDir);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Refused: ${rootDir} is not a regular directory.`);
  }
  const entries: ArchiveModeEntry[] = [{ rel: ".", kind: "dir", mode: rootStat.mode & 0o7777 }];
  const walk = (relDir: string) => {
    const fullDir = relDir === "." ? rootDir : join(rootDir, relDir);
    let names: string[];
    try {
      names = readdirSync(fullDir).sort((a, b) => a.localeCompare(b));
    } catch {
      throw new Error(`Refused: directory ${relDir} (${fullDir}) could not be read.`);
    }
    for (const name of names) {
      const rel = relDir === "." ? name : `${relDir}/${name}`;
      const full = join(fullDir, name);
      const st = lstatOrNull(full);
      if (!st) throw new Error(`Refused: entry ${rel} (${full}) vanished during preflight.`);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused: symlink inside tree at ${rel} (${full}).`);
      }
      if (!st.isDirectory()) assertOwnedFile(st, full);
      if (rel === ARCHIVE_MANIFEST_FILE) {
        if (!opts.allowManifest) {
          throw new Error(`Refused: reserved manifest name ${ARCHIVE_MANIFEST_FILE} already exists inside source book.`);
        }
        if (!st.isFile()) throw new Error(`Refused: ${ARCHIVE_MANIFEST_FILE} must be a regular file.`);
        continue;
      }
      if (st.isDirectory()) {
        entries.push({ rel, kind: "dir", mode: st.mode & 0o7777 });
        walk(rel);
      } else if (st.isFile()) {
        entries.push({ rel, kind: "file", mode: st.mode & 0o7777 });
      } else {
        throw new Error(`Refused: non-regular entry at ${rel} (${full}).`);
      }
    }
  };
  walk(".");
  return entries;
}

function parseManifest(raw: string): BookArchiveManifest {
  const parsed = JSON.parse(raw) as Partial<BookArchiveManifest>;
  if (!parsed || parsed.version !== 1 || typeof parsed.archivedAt !== "string" || !Array.isArray(parsed.entries)) {
    throw new Error("Invalid archive mode manifest.");
  }
  for (const e of parsed.entries) {
    if (
      !e || typeof e !== "object"
      || typeof e.rel !== "string" || !e.rel
      || (e.kind !== "dir" && e.kind !== "file")
      || typeof e.mode !== "number" || !Number.isInteger(e.mode) || e.mode < 0 || e.mode > 0o7777
    ) {
      throw new Error("Invalid entry in archive mode manifest.");
    }
    if (e.rel !== "." && (e.rel.startsWith("/") || e.rel.split("/").some(seg => seg === "" || seg === "." || seg === ".."))) {
      throw new Error(`Unsafe relative path "${e.rel}" in archive mode manifest.`);
    }
  }
  return parsed as BookArchiveManifest;
}

export function readArchiveManifest(archivePath: string): BookArchiveManifest | null {
  const manifestPath = join(archivePath, ARCHIVE_MANIFEST_FILE);
  const st = lstatOrNull(manifestPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    return parseManifest(readFileSync(manifestPath, "utf8"));
  } catch {
    return null;
  }
}

function depthOf(rel: string): number {
  return rel === "." ? 0 : rel.split("/").length;
}

function writeManifestFile(archivePath: string, manifest: BookArchiveManifest) {
  const manifestPath = join(archivePath, ARCHIVE_MANIFEST_FILE);
  const fd = openSync(manifestPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) {
      throw new Error("Archive manifest is not an owned regular file.");
    }
    writeFileSync(fd, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Moves everything in <data>/book into <data>/archive/<name> read-only, dropping nothing and saving exact modes. */
export function archiveBook(opts: { dataDir?: string; book?: string; archive?: string; name?: string; now?: string } = {}) {
  const { bookPath, archiveRoot, archivePath } = resolveBookArchivePaths(opts);

  // Full lstat preflight BEFORE any rename, mkdir, write or chmod.
  const srcStat = lstatOrNull(bookPath);
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Refused: source book directory does not exist at ${bookPath}.`);
  }
  if (lstatOrNull(archivePath) !== null) {
    throw new Error(`Refused: archive destination already exists at ${archivePath}.`);
  }
  const archiveRootStat = lstatOrNull(archiveRoot);
  if (archiveRootStat && (archiveRootStat.isSymbolicLink() || !archiveRootStat.isDirectory())) {
    throw new Error(`Refused: ${archiveRoot} is not a directory.`);
  }
  const entries = preflightTree(bookPath, { allowManifest: false });

  if (!archiveRootStat) mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
  renameSync(bookPath, archivePath);

  const rootEntry = entries.find(e => e.rel === ".")!;
  if ((rootEntry.mode & 0o300) !== 0o300) {
    chmodSync(archivePath, rootEntry.mode | 0o300);
  }
  const archivedAt = opts.now ?? new Date().toISOString();
  writeManifestFile(archivePath, { version: 1, archivedAt, entries });

  // Strip write bits bottom-up: files first (including manifest), then deepest directories first, root last.
  const files = entries.filter(e => e.kind === "file");
  const dirs = entries.filter(e => e.kind === "dir").sort((a, b) => depthOf(b.rel) - depthOf(a.rel));
  for (const f of files) {
    chmodSync(join(archivePath, f.rel), f.mode & ~0o222);
  }
  chmodSync(join(archivePath, ARCHIVE_MANIFEST_FILE), 0o400);
  for (const d of dirs) {
    const full = d.rel === "." ? archivePath : join(archivePath, d.rel);
    chmodSync(full, d.mode & ~0o222);
  }

  return {
    ok: true as const,
    action: "archive" as const,
    from: bookPath,
    to: archivePath,
    archivedAt,
    files: files.length,
    directories: dirs.length,
  };
}

/** Reverses archiveBook: restores exact original modes from manifest, moves archive back to book/, and puts weekly/latest.md into book/weekly.md if present. */
export function restoreBook(opts: { dataDir?: string; book?: string; archive?: string; name?: string } = {}) {
  const { dataRoot, bookPath, archivePath } = resolveBookArchivePaths(opts);

  // Full lstat preflight BEFORE any rename, unlink or chmod.
  const archStat = lstatOrNull(archivePath);
  if (!archStat || archStat.isSymbolicLink() || !archStat.isDirectory()) {
    throw new Error(`Refused: archive directory does not exist at ${archivePath}.`);
  }
  if (lstatOrNull(bookPath) !== null) {
    throw new Error(`Refused: live book directory already exists at ${bookPath}.`);
  }
  const currentEntries = preflightTree(archivePath, { allowManifest: true });

  const manifestPath = join(archivePath, ARCHIVE_MANIFEST_FILE);
  const manifestStat = lstatOrNull(manifestPath);
  if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(`Refused: archive mode manifest (${ARCHIVE_MANIFEST_FILE}) is missing or invalid.`);
  }
  const manifest = parseManifest(readFileSync(manifestPath, "utf8"));
  const modeByRel = new Map<string, ArchiveModeEntry>(manifest.entries.map(e => [e.rel, e]));
  for (const cur of currentEntries) {
    const saved = modeByRel.get(cur.rel);
    if (!saved || saved.kind !== cur.kind) {
      throw new Error(`Refused: archive entry "${cur.rel}" does not match mode manifest.`);
    }
  }

  // Preflight weekly/ directory, weekly/latest.md, and archived weekly.md destination BEFORE any chmod, unlink or rename.
  const weeklyDirPath = join(dataRoot, "weekly");
  const weeklyDirStat = lstatOrNull(weeklyDirPath);
  let latestWeeklyRaw: string | undefined;
  if (weeklyDirStat) {
    if (weeklyDirStat.isSymbolicLink() || !weeklyDirStat.isDirectory()) {
      throw new Error(`Refused: weekly directory (${weeklyDirPath}) must be a regular directory; symlinks refused.`);
    }
    if (realpathSync(weeklyDirPath) !== weeklyDirPath) {
      throw new Error(`Refused: weekly directory (${weeklyDirPath}) escaped data root.`);
    }
    const latestWeeklyPath = join(weeklyDirPath, "latest.md");
    const weeklyStat = lstatOrNull(latestWeeklyPath);
    if (weeklyStat) {
      assertOwnedFile(weeklyStat, latestWeeklyPath);
      if (weeklyStat.isSymbolicLink() || !weeklyStat.isFile()) {
        throw new Error(`Refused: weekly/latest.md (${latestWeeklyPath}) must be a regular file; symlinks refused.`);
      }
      if (realpathSync(latestWeeklyPath) !== latestWeeklyPath) {
        throw new Error(`Refused: weekly/latest.md (${latestWeeklyPath}) escaped weekly directory.`);
      }
      const archivedWeeklyEntry = currentEntries.find(e => e.rel === "weekly.md");
      const archivedWeeklyPath = join(archivePath, "weekly.md");
      const archivedWeeklyStat = lstatOrNull(archivedWeeklyPath);
      if (
        (archivedWeeklyEntry && archivedWeeklyEntry.kind !== "file")
        || (archivedWeeklyStat && (archivedWeeklyStat.isSymbolicLink() || !archivedWeeklyStat.isFile()))
      ) {
        throw new Error(`Refused: archived weekly.md (${archivedWeeklyPath}) is not a regular file.`);
      }
      const fd = openSync(latestWeeklyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const fs = fstatSync(fd);
        assertOwnedFile(fs, latestWeeklyPath);
        latestWeeklyRaw = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
    }
  }

  // Temporarily enable owner rwx on directories top-down so manifest removal, rename and file restoration succeed.
  const dirsTopDown = currentEntries.filter(e => e.kind === "dir").sort((a, b) => depthOf(a.rel) - depthOf(b.rel));
  for (const d of dirsTopDown) {
    const full = d.rel === "." ? archivePath : join(archivePath, d.rel);
    chmodSync(full, d.mode | 0o300);
  }
  unlinkSync(manifestPath);
  renameSync(archivePath, bookPath);

  let weeklyRestored = false;
  if (latestWeeklyRaw !== undefined) {
    const bookWeeklyPath = join(bookPath, "weekly.md");
    const tmp = join(bookPath, `.weekly.${process.pid}.${crypto.randomUUID()}.tmp`);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      assertOwnedFile(fstatSync(fd), tmp);
      writeFileSync(fd, latestWeeklyRaw, "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, bookWeeklyPath);
    const dfd = openSync(bookPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
    weeklyRestored = true;
  }

  // Restore exact original modes: files first, then directories deepest-first (root last).
  const files = currentEntries.filter(e => e.kind === "file");
  for (const f of files) {
    chmodSync(join(bookPath, f.rel), modeByRel.get(f.rel)!.mode);
  }
  const dirsBottomUp = [...dirsTopDown].reverse();
  for (const d of dirsBottomUp) {
    const full = d.rel === "." ? bookPath : join(bookPath, d.rel);
    chmodSync(full, modeByRel.get(d.rel)!.mode);
  }

  return {
    ok: true as const,
    action: "restore" as const,
    from: archivePath,
    to: bookPath,
    files: files.length,
    directories: dirsBottomUp.length,
    weeklyRestored,
  };
}

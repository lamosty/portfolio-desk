import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { join, sep } from "node:path";
import { ARCHIVE_MANIFEST_FILE, DEFAULT_ARCHIVE_NAME, readArchiveManifest } from "./book-archive";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const GENERATED_NOW_HEADER = /^\uFEFF?Generated (\S+) from ((?:account reading|end-of-day statement) \S+); edits are overwritten\./;

export type ArchivedBookLocation = {
  archiveDir: string;
  archivedOn: string;
  notice: string;
};

export type ArchivedChapterSummary = {
  path: string;
  title: string;
  updated: string;
  archivedOn: string;
  notice: string;
};

export type ArchivedChapter = ArchivedChapterSummary & {
  now: string;
  body: string;
};

// The site's date form ("9 Dec"), not the stored ISO day; the date is a calendar day, so read it in UTC.
const noticeDay = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? date : new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(d);
};
export const archiveNotice = (date: string) => `Archived on ${noticeDay(date)}; no longer updated.`;

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return null;
  }
}

function isConfinedWithin(parentReal: string, childReal: string): boolean {
  return childReal === parentReal || childReal.startsWith(parentReal.endsWith(sep) ? parentReal : `${parentReal}${sep}`);
}

/** Discovers the archived Book under <dataDir>/archive/ strictly read-only, refusing symlinks and escapes. */
export function findArchivedBook(dataDir: string): ArchivedBookLocation | null {
  let realData: string;
  try {
    const ds = lstatOrNull(dataDir);
    if (!ds || ds.isSymbolicLink() || !ds.isDirectory()) return null;
    realData = realpathSync(dataDir);
  } catch {
    return null;
  }

  const archiveRoot = join(realData, "archive");
  const rootStat = lstatOrNull(archiveRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  let realArchiveRoot: string;
  try {
    realArchiveRoot = realpathSync(archiveRoot);
  } catch {
    return null;
  }
  if (!isConfinedWithin(realData, realArchiveRoot)) return null;

  let names: string[];
  try {
    names = readdirSync(realArchiveRoot).sort((a, b) => a.localeCompare(b));
  } catch {
    return null;
  }

  const candidates = names.filter(n => /^book(?:[-_].+)?$/i.test(n));
  const ordered = candidates.includes(DEFAULT_ARCHIVE_NAME)
    ? [DEFAULT_ARCHIVE_NAME, ...candidates.filter(n => n !== DEFAULT_ARCHIVE_NAME).reverse()]
    : [...candidates].reverse();

  for (const name of ordered) {
    const full = join(realArchiveRoot, name);
    const st = lstatOrNull(full);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    let realDir: string;
    try {
      realDir = realpathSync(full);
    } catch {
      continue;
    }
    if (!isConfinedWithin(realArchiveRoot, realDir) || realDir === realArchiveRoot) continue;
    const manifest = readArchiveManifest(realDir);
    const manifestDate = manifest?.archivedAt?.slice(0, 10);
    const archivedOn = manifestDate && DATE_RE.test(manifestDate)
      ? manifestDate
      : st.mtime.toISOString().slice(0, 10);
    return { archiveDir: realDir, archivedOn, notice: archiveNotice(archivedOn) };
  }
  return null;
}

function parseArchivedMarkdown(relPath: string, raw: string): { title: string; updated: string; status: string; now: string; body: string } | null {
  if (relPath === "now.md" && GENERATED_NOW_HEADER.test(raw)) return null;
  const fmMatch = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) return null;
  const fm = fmMatch[1]!;
  const getFm = (key: string) => {
    const m = fm.match(new RegExp(`^${key}:[ \\t]*(.+)$`, "m"));
    if (!m) return "";
    const val = m[1]!.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try { return JSON.parse(val); } catch { return val.slice(1, -1); }
    }
    return val;
  };
  const title = getFm("title") || relPath.replace(/\.md$/i, "");
  const updated = getFm("updated");
  const status = getFm("status") || "current";
  const body = raw.slice(fmMatch[0].length).trim();
  const nowStart = body.match(/^#{1,2}[ \t]+Now[ \t]*$/m);
  let now = body;
  if (nowStart && nowStart.index !== undefined) {
    const afterNow = body.slice(nowStart.index + nowStart[0].length).replace(/^\r?\n/, "");
    const nextSec = afterNow.match(/^#{1,2}[ \t]+(Decided|Replaced)\b/m);
    now = (nextSec && nextSec.index !== undefined ? afterNow.slice(0, nextSec.index) : afterNow).trim();
  }
  return { title, updated, status, now, body };
}

/** Confines a relative chapter path strictly inside archiveDir, rejecting traversal, symlinks and non-regular files. */
function resolveConfinedChapter(archiveDir: string, relInput: string): { ok: true; rel: string; full: string } | { ok: false; error: string } {
  const cleaned = relInput.trim().replace(/^archive\//, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\\") || cleaned.includes("\0")) {
    return { ok: false, error: "Unsafe archived chapter path refused." };
  }
  const parts = cleaned.split("/");
  if (parts.some(seg => !seg || seg === "." || seg === "..")) {
    return { ok: false, error: "Path traversal outside archive root refused." };
  }
  if (!/\.md$/i.test(parts.at(-1)!)) {
    return { ok: false, error: "Only Markdown chapters may be read from the archive." };
  }
  if (cleaned === ARCHIVE_MANIFEST_FILE) {
    return { ok: false, error: "Archive manifest is not a readable chapter." };
  }

  let cur = archiveDir;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    const st = lstatOrNull(cur);
    if (!st) return { ok: false, error: "Archived chapter not found." };
    if (st.isSymbolicLink()) return { ok: false, error: "Symlink inside archive refused." };
    const isLast = i === parts.length - 1;
    if (isLast ? !st.isFile() : !st.isDirectory()) {
      return { ok: false, error: "Archived chapter path is not a regular file." };
    }
  }
  let realFull: string;
  try {
    realFull = realpathSync(cur);
  } catch {
    return { ok: false, error: "Archived chapter could not be resolved." };
  }
  if (!isConfinedWithin(archiveDir, realFull) || realFull === archiveDir) {
    return { ok: false, error: "Archived chapter escaped archive root." };
  }
  return { ok: true, rel: cleaned, full: realFull };
}

/** Lists readable archived Book chapters (excluding weekly.md and generated now.md), refusing symlinks. */
export function listArchivedChapters(dataDir: string): { archivedOn: string; notice: string; chapters: ArchivedChapterSummary[] } | null {
  const loc = findArchivedBook(dataDir);
  if (!loc) return null;
  const chapters: ArchivedChapterSummary[] = [];

  const walk = (relDir: string) => {
    const fullDir = relDir ? join(loc.archiveDir, relDir) : loc.archiveDir;
    let names: string[];
    try {
      names = readdirSync(fullDir).sort((a, b) => a.localeCompare(b));
    } catch {
      return;
    }
    for (const name of names) {
      const rel = relDir ? `${relDir}/${name}` : name;
      if (rel === ARCHIVE_MANIFEST_FILE || rel === "weekly.md") continue;
      const full = join(fullDir, name);
      const st = lstatOrNull(full);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(rel);
        continue;
      }
      if (!st.isFile() || !/\.md$/i.test(name)) continue;
      let raw: string;
      try {
        raw = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const parsed = parseArchivedMarkdown(rel, raw);
      if (!parsed || parsed.status === "archived" || parsed.status === "replaced") continue;
      chapters.push({
        path: rel,
        title: parsed.title,
        updated: parsed.updated || loc.archivedOn,
        archivedOn: loc.archivedOn,
        notice: loc.notice,
      });
    }
  };
  walk("");
  chapters.sort((a, b) => {
    const aDepth = a.path.includes("/") ? 1 : 0;
    const bDepth = b.path.includes("/") ? 1 : 0;
    return aDepth - bDepth || a.path.localeCompare(b.path);
  });
  return { archivedOn: loc.archivedOn, notice: loc.notice, chapters };
}

/** Reads a single archived Book chapter read-only, strictly confined inside the archive root with symlinks refused. */
export function readArchivedChapter(
  dataDir: string,
  relPath: string,
): { ok: true; chapter: ArchivedChapter } | { ok: false; error: string } {
  const loc = findArchivedBook(dataDir);
  if (!loc) return { ok: false, error: "No archived Book found." };
  const resolved = resolveConfinedChapter(loc.archiveDir, relPath);
  if (!resolved.ok) return resolved;
  let raw: string;
  try {
    raw = readFileSync(resolved.full, "utf8");
  } catch {
    return { ok: false, error: "Archived chapter could not be read." };
  }
  const parsed = parseArchivedMarkdown(resolved.rel, raw);
  if (!parsed) return { ok: false, error: "Archived chapter is not a valid Book chapter." };
  return {
    ok: true,
    chapter: {
      path: resolved.rel,
      title: parsed.title,
      updated: parsed.updated || loc.archivedOn,
      archivedOn: loc.archivedOn,
      notice: loc.notice,
      now: parsed.now,
      body: parsed.body,
    },
  };
}

export function readArchivedCompanyChapter(dataDir: string, symbol: string): ArchivedChapter | null {
  const sym = symbol.toUpperCase();
  if (!/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/.test(sym)) return null;
  const res = readArchivedChapter(dataDir, `names/${sym}.md`);
  return res.ok ? res.chapter : null;
}

export function readArchivedPeopleChapter(dataDir: string): ArchivedChapter | null {
  const direct = readArchivedChapter(dataDir, "people.md");
  if (direct.ok) return direct.chapter;
  const listed = listArchivedChapters(dataDir);
  const match = listed?.chapters.find(c => /people/i.test(c.path));
  if (!match) return null;
  const res = readArchivedChapter(dataDir, match.path);
  return res.ok ? res.chapter : null;
}

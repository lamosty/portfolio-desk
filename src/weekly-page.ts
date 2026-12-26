import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownedText, safeRoot } from "./idea-journal";

export const WEEKLY_DIR = "weekly";
export const WEEKLY_LATEST_FILE = "latest.md";

export type MarkdownHeading = { title: string; level: number; start: number; end: number };

/** ATX and setext heading scanner that skips fenced code blocks. */
export function markdownHeadings(body: string): MarkdownHeading[] {
  const result: MarkdownHeading[] = [];
  let offset = 0, fence: { character: string; length: number } | undefined;
  let previous: { line: string; start: number } | undefined;
  for (const raw of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, ""), start = offset;
    offset += raw.length;
    if (fence) {
      const close = line.match(/^ {0,3}(`+|~+)[ \t]*$/)?.[1];
      if (close?.[0] === fence.character && close.length >= fence.length) fence = undefined;
      previous = undefined;
      continue;
    }
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (opening && (opening[1]![0] !== "`" || !opening[2]!.includes("`"))) {
      fence = { character: opening[1]![0]!, length: opening[1]!.length };
      previous = undefined;
      continue;
    }
    const atx = line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/);
    if (atx) {
      result.push({ title: (atx[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim(), level: atx[1]!.length, start, end: offset });
      previous = undefined;
      continue;
    }
    const setext = line.match(/^ {0,3}(=+|-+)[ \t]*$/);
    if (setext && previous) {
      result.push({ title: previous.line.trim(), level: setext[1]![0] === "=" ? 1 : 2, start: previous.start, end: offset });
      previous = undefined;
      continue;
    }
    const plain = line.trim() && !/^(?: {4}|\t| {0,3}(?:[>*+-][ \t]|\d+[.)][ \t]))/.test(line);
    previous = plain ? { line: previous ? `${previous.line}\n${line}` : line, start: previous?.start ?? start } : undefined;
  }
  return result;
}

export type WeeklyPageDocument = {
  title: string;
  date: string;
  status: string;
  sources: string[];
  now: string;
  decided: string;
  replaced: string;
  text: string;
  path: string;
};

export function parseWeeklyDocument(raw: string, path = `${WEEKLY_DIR}/${WEEKLY_LATEST_FILE}`): WeeklyPageDocument | { unavailable: string } {
  const front = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!front) return { unavailable: "Missing YAML front matter." };
  let value: unknown;
  try { value = Bun.YAML.parse(front[1]!); }
  catch { return { unavailable: "Invalid YAML front matter." }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { unavailable: "Invalid weekly page metadata." };
  const m = value as Record<string, unknown>;
  if (![m.title, m.updated, m.status].every(v => typeof v === "string" && v.trim())
    || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(m.updated as string) || !Number.isFinite(Date.parse(m.updated as string))
    || !Array.isArray(m.sources) || !m.sources.every(v => typeof v === "string")) {
    return { unavailable: "Invalid weekly page metadata." };
  }
  const datePart = (m.updated as string).slice(0, 10);
  if (new Date(`${datePart}T00:00:00Z`).toISOString().slice(0, 10) !== datePart) {
    return { unavailable: "Invalid weekly page date." };
  }
  const body = raw.slice(front[0].length), hs = markdownHeadings(body);
  if (["Now", "Decided", "Replaced"].some(title => hs.filter(h => h.title === title).length !== 1)) {
    return { unavailable: "Expected one Now, Decided and Replaced heading." };
  }
  const sliceSec = (name: string) => {
    const start = hs.find(h => h.title === name)!;
    const end = hs.find(h => h.start > start.start && h.level <= start.level)?.start ?? body.length;
    return body.slice(start.end, end).trim();
  };
  return {
    title: (m.title as string).trim(),
    date: datePart,
    status: (m.status as string).trim(),
    sources: m.sources as string[],
    now: sliceSec("Now"),
    decided: sliceSec("Decided"),
    replaced: sliceSec("Replaced"),
    text: raw,
    path,
  };
}

/** Reads `<dataDir>/weekly/latest.md` safely (returns null if absent, `{ unavailable }` if corrupt or unsafe). */
export function readWeeklyPage(dataDir: string): WeeklyPageDocument | { unavailable: string } | null {
  try {
    const root = safeRoot(dataDir);
    const weeklyDir = join(root, WEEKLY_DIR);
    if (!existsSync(weeklyDir)) return null;
    if (lstatSync(weeklyDir).isSymbolicLink() || !lstatSync(weeklyDir).isDirectory()) {
      return { unavailable: "weekly directory must be a regular directory." };
    }
    const latest = join(weeklyDir, WEEKLY_LATEST_FILE);
    if (!existsSync(latest)) return null;
    const raw = ownedText(latest);
    return parseWeeklyDocument(raw, `${WEEKLY_DIR}/${WEEKLY_LATEST_FILE}`);
  } catch (e) {
    return { unavailable: e instanceof Error ? e.message : "Weekly page could not be read." };
  }
}

function writeOwnedTextAtomic(dir: string, filename: string, content: string) {
  const target = join(dir, filename);
  const tmp = join(dir, `.${filename}.${process.pid}.${crypto.randomUUID()}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) throw new Error("Temp file is not an owned regular file.");
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, target);
  const dfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

/** Atomically writes `<dataDir>/weekly/<date>.md` and `<dataDir>/weekly/latest.md` (0600, O_NOFOLLOW). */
export function writeWeeklyPageAtomic(dataDir: string, date: string, content: string): string {
  const root = safeRoot(dataDir);
  const weeklyDir = join(root, WEEKLY_DIR);
  mkdirSync(weeklyDir, { recursive: true, mode: 0o700 });
  if (lstatSync(weeklyDir).isSymbolicLink() || !lstatSync(weeklyDir).isDirectory()) {
    throw new Error("weekly directory must be a regular directory.");
  }
  writeOwnedTextAtomic(weeklyDir, `${date}.md`, content);
  writeOwnedTextAtomic(weeklyDir, WEEKLY_LATEST_FILE, content);
  return join(weeklyDir, WEEKLY_LATEST_FILE);
}

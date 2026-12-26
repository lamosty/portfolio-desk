import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  deskViewSchema, writeDeskViewLocked,
  type DeskView, type DeskViewHolding, type DeskViewOutside, type DeskViewResult, type DeskViewSign,
} from "./desk-view";
import type { BookLabel, BookOutside, BookSign } from "./agreement-types";
import { safeRoot } from "./idea-journal";
import { markdownHeadings, type MarkdownHeading } from "./weekly-page";

const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEADING_RE = /^#{1,6}(?:\s|$)/;

const isHeadingLine = (s: string) => HEADING_RE.test(s.trim());

const validDateSchema = z.string().regex(DATE_RE).refine(s => {
  try { return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s; } catch { return false; }
}, "Invalid calendar date");
const symbolSchema = z.string().regex(SYMBOL_RE);
const nonHeadingLine = (max: number) => z.string().min(1).max(max).refine(
  s => !/[\r\n]/.test(s) && !isHeadingLine(s) && !!s.trim(),
  "Must be one non-heading line",
);

export const deskViewMigrateInputSchema = z.object({
  skipChapters: z.record(z.string().min(1), nonHeadingLine(240)).optional(),
  view: z.object({
    asOf: validDateSchema.optional(),
    risk: nonHeadingLine(200).optional(),
    fact: nonHeadingLine(260).optional(),
    nextEuro: nonHeadingLine(200).optional(),
  }).strict().optional(),
  holdings: z.record(symbolSchema, z.object({
    stance: z.enum(["hold", "add", "trim"]).optional(),
    test: nonHeadingLine(260).nullable().optional(),
    testDate: validDateSchema.nullable().optional(),
  }).strict()).optional(),
  signs: z.record(z.string().min(1).max(64), z.object({
    summary: nonHeadingLine(240).optional(),
    name: nonHeadingLine(120).optional(),
    tripped: nonHeadingLine(260).optional(),
    clears: nonHeadingLine(260).optional(),
    source: nonHeadingLine(260).optional(),
  }).strict()).optional(),
  outside: z.record(z.string().min(1).max(96), z.object({
    title: nonHeadingLine(180).optional(),
    who: nonHeadingLine(120).optional(),
    what: nonHeadingLine(200).optional(),
    bet: nonHeadingLine(64).optional(),
    source: z.string().url().optional(),
    read: validDateSchema.optional(),
  }).strict()).optional(),
}).strict();

export type DeskViewMigrateInput = z.infer<typeof deskViewMigrateInputSchema>;

function isValidDate(v: unknown): v is string {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === v;
}

function isWebUrl(v: unknown, max = 2000): v is string {
  if (typeof v !== "string" || !v.trim() || v.length > max || /\s/.test(v)) return false;
  try { return ["http:", "https:"].includes(new URL(v).protocol); } catch { return false; }
}

function isLineText(v: unknown, max = 500): v is string {
  return typeof v === "string" && !!v.trim() && v.length <= max && !/[\r\n]/.test(v);
}

function cleanOneLine(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function clipOneLine(text: string, max: number): string {
  const clean = cleanOneLine(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function firstSentence(text: string): string {
  const clean = cleanOneLine(text);
  if (!clean) return "";
  const m = clean.match(/^(.+?[.!?])(?:\s|$)/);
  return m ? m[1]!.trim() : clean;
}

type ChapterDoc = {
  path: string;
  title: string;
  updated: string;
  status: string;
  sources: string[];
  now: string;
  raw: string;
};

function parseFrontmatterSources(fm: string): string[] {
  const urls: string[] = [];
  const inline = fm.match(/^sources:[ \t]*\[([^\]]*)\][ \t]*$/m);
  if (inline) {
    for (const part of inline[1]!.split(",")) {
      const clean = part.trim().replace(/^["']|["']$/g, "");
      if (clean) urls.push(clean);
    }
    return urls;
  }
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^sources:[ \t]*$/.test(lines[i]!)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const item = lines[j]!.match(/^[ \t]+-[ \t]+(.+)$/);
      if (!item) break;
      const clean = item[1]!.trim().replace(/^["']|["']$/g, "");
      if (clean) urls.push(clean);
    }
    break;
  }
  return urls;
}

const GENERATED_NOW_HEADER = /^\uFEFF?Generated (\S+) from ((?:account reading|end-of-day statement) \S+); edits are overwritten\./;

function parseChapter(relPath: string, raw: string): ChapterDoc | { path: string; error: string } {
  if (relPath === "now.md") {
    const m = GENERATED_NOW_HEADER.exec(raw);
    if (m && Number.isFinite(Date.parse(m[1]!))) return { path: relPath, error: "generated-now-page" };
  }
  const fmMatch = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) return { path: relPath, error: "Missing YAML front matter" };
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
  const title = getFm("title");
  const updated = getFm("updated");
  const status = getFm("status") || "current";
  const sources = parseFrontmatterSources(fm);
  const body = raw.slice(fmMatch[0].length);
  const headings = markdownHeadings(body);
  const nowStart = headings.find(h => h.level <= 2 && h.title === "Now");
  if (!nowStart) return { path: relPath, error: "Missing Now section" };
  const nextSec = headings.find(h => h.start >= nowStart.end && h.level <= 2 && /^(Decided|Replaced)\b/.test(h.title));
  const now = body.slice(nowStart.end, nextSec?.start).trim();
  return { path: relPath, title, updated, status, sources, now, raw };
}

function extractFences(body: string, kind: string): { blocks: { block: number; content: string }[]; errors: string[] } {
  const blocks: { block: number; content: string }[] = [], errors: string[] = [];
  let fence: string | undefined, capture = false, lines: string[] = [], block = 0;
  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) {
        if (capture) blocks.push({ block, content: lines.join("\n") });
        fence = undefined; capture = false; lines = [];
      } else if (capture) lines.push(line);
    } else {
      const start = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      if (start) {
        fence = start[1]!;
        capture = start[2]!.trim() === kind;
        if (capture) block++;
      }
    }
  }
  if (capture) errors.push(`Unclosed ${kind} block #${block}.`);
  return { blocks, errors };
}

function stripFences(body: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
    } else {
      const start = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      if (start) fence = start[1]!;
      else out.push(line);
    }
  }
  return out.join("\n");
}

function extractSubSection(body: string, heading: string): string {
  const headings = markdownHeadings(body), found = headings.find(h => h.level === 3 && h.title.toLowerCase() === heading.toLowerCase());
  if (!found) return "";
  const next = headings.find(h => h.start >= found.end && h.level <= found.level);
  return body.slice(found.end, next?.start).trim();
}

/** This denominator walks raw chapters independently of the extractor's selected documents and sections. */
function chapterCoverageInventory(dir: string): Array<{ path: string; headings: MarkdownHeading[]; skipReason?: string }> {
  const rows: Array<{ path: string; headings: MarkdownHeading[]; skipReason?: string }> = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const raw = readFileSync(join(dir, path), "utf8");
        const front = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
        const status = front?.[1]?.match(/^status:[ \t]*(archived|replaced)[ \t]*$/m)?.[1];
        const skipReason = status ? `Historical ${status} chapter.` : path === "now.md" && GENERATED_NOW_HEADER.test(raw) ? "Generated account page." : undefined;
        rows.push({ path, headings: markdownHeadings(front ? raw.slice(front[0].length) : raw), ...(skipReason ? { skipReason } : {}) });
      }
    }
  };
  walk("");
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

export type BookDeskViewInventory = {
  bookDir: string;
  chapterInventory: ReturnType<typeof chapterCoverageInventory>;
  mappedChapters: string[];
  hasWeekly: boolean;
  weeklyUpdated?: string;
  weeklyRaw?: string;
  hasMarket: boolean;
  marketUpdated?: string;
  viewAvailable: boolean;
  signs: BookSign[];
  outside: BookOutside[];
  outsideEvidence: Record<string, { source?: string; read?: string; chapter: string }>;
  labels: BookLabel[];
  companyChapters: Array<{ symbol: string; path: string; raw: string; updated: string; now: string; hasExplicitTest: boolean }>;
  weeklyDoc?: ChapterDoc;
  marketDoc?: ChapterDoc;
  portfolioDoc?: ChapterDoc;
  parseErrors: string[];
};

const canonicalRow = (row: Record<string, unknown>) =>
  JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));

function validateSignRow(raw: unknown): BookSign | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const allowed = ["id", "name", "state", "since", "ended", "symbols", "tripped", "source", "clears"];
  if (Object.keys(v).some(k => !allowed.includes(k))) return null;
  if (typeof v.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v.id)) return null;
  if (!isLineText(v.name, 120) || !isValidDate(v.since)) return null;
  if (v.state === "on") { if (v.ended !== undefined) return null; }
  else if (v.state === "off") { if (!isValidDate(v.ended) || v.ended < v.since) return null; }
  else return null;
  if (!Array.isArray(v.symbols) || v.symbols.length < 1 || v.symbols.length > 60
    || !v.symbols.every(s => typeof s === "string" && SYMBOL_RE.test(s))
    || new Set(v.symbols).size !== v.symbols.length) return null;
  if (!isLineText(v.tripped, 300) || !isWebUrl(v.source, 500) || !isLineText(v.clears, 300)) return null;
  return v as unknown as BookSign;
}

function validateOutsideRow(raw: unknown): BookOutside | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v.id)) return null;
  const symList = (x: unknown, min: number, max: number): x is string[] => Array.isArray(x) && x.length >= min && x.length <= max
    && x.every(s => typeof s === "string" && SYMBOL_RE.test(s)) && new Set(x).size === x.length;
  const hasBears = v.bears !== undefined && symList(v.bears, 1, 40);
  const bearsValid = v.bears === undefined || symList(v.bears, 0, 40);
  const hasBet = v.bet !== undefined && isLineText(v.bet, 80);
  const betValid = v.bet === undefined || hasBet;
  if (!bearsValid || !betValid || (!hasBears && !hasBet)) return null;

  if (v.kind === "results") {
    const allowed = ["kind", "id", "symbols", "bears", "bet", "source", "read"];
    if (Object.keys(v).some(k => !allowed.includes(k)) || !symList(v.symbols, 1, 40)) return null;
    if (v.source !== undefined && !isWebUrl(v.source, 2000)) return null;
    if (v.read !== undefined && !isValidDate(v.read)) return null;
    return v as unknown as BookOutside;
  }
  if (v.kind !== "date") return null;
  const allowed = ["kind", "id", "date", "status", "from", "to", "who", "what", "bears", "bet", "source", "read"];
  if (Object.keys(v).some(k => !allowed.includes(k))) return null;
  const when = v.date !== undefined
    ? isValidDate(v.date) && (v.status === "confirmed" || v.status === "expected") && v.from === undefined && v.to === undefined
    : isValidDate(v.from) && isValidDate(v.to) && v.to >= v.from && v.status === undefined;
  if (!when || !isLineText(v.who, 120) || !isLineText(v.what, 200) || !isWebUrl(v.source, 2000) || !isValidDate(v.read)) return null;
  return v as unknown as BookOutside;
}

function validateLabelRow(raw: unknown): BookLabel | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const allowed = ["symbol", "label", "call"];
  if (Object.keys(v).some(k => !allowed.includes(k))) return null;
  if (typeof v.symbol !== "string" || !SYMBOL_RE.test(v.symbol)) return null;
  if (typeof v.label !== "string" || !["core", "conviction", "new-money", "trade", "cash"].includes(v.label)) return null;
  if (!isLineText(v.call, 500)) return null;
  return v as unknown as BookLabel;
}

/** Recursively walks the Book directory, refusing symlinks and unreadable dirs. */
export function readBookDeskViewInventory(bookDir: string): BookDeskViewInventory {
  const dir = safeRoot(bookDir);
  const parseErrors: string[] = [];
  const chapters: ChapterDoc[] = [];

  try {
    const rootStat = lstatSync(dir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      parseErrors.push(".: Book folder is not a regular directory; symlinks refused.");
    } else {
      const walk = (relDir: string) => {
        const target = relDir ? join(dir, relDir) : dir;
        let entries;
        try {
          entries = readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
          parseErrors.push(`${relDir || "."}: chapter directory could not be examined.`);
          return;
        }
        for (const entry of entries) {
          const child = relDir ? `${relDir}/${entry.name}` : entry.name;
          const full = join(target, entry.name);
          let st;
          try {
            st = lstatSync(full);
          } catch {
            parseErrors.push(`${child}: entry could not be examined.`);
            continue;
          }
          if (st.isSymbolicLink()) {
            parseErrors.push(`${child}: symlink path refused.`);
            continue;
          }
          if (st.isDirectory()) {
            walk(child);
            continue;
          }
          if (!/\.md$/i.test(entry.name)) continue;
          if (!st.isFile()) {
            parseErrors.push(`${child}: non-regular file refused.`);
            continue;
          }
          let raw: string;
          try {
            raw = readFileSync(full, "utf8");
          } catch {
            parseErrors.push(`${child}: chapter file could not be read.`);
            continue;
          }
          const parsed = parseChapter(child, raw);
          if ("error" in parsed) {
            if (parsed.error !== "generated-now-page") parseErrors.push(`${child}: ${parsed.error}`);
            continue;
          }
          if (parsed.status === "archived" || parsed.status === "replaced") continue;
          chapters.push(parsed);
        }
      };
      walk("");
    }
  } catch {
    parseErrors.push(".: Book folder could not be examined.");
  }

  const signMap = new Map<string, BookSign>();
  const outsideMap = new Map<string, BookOutside>();
  const outsideEvidence: Record<string, { source?: string; read?: string; chapter: string }> = {};
  const labelMap = new Map<string, BookLabel>();

  for (const ch of chapters) {
    // signs
    const sf = extractFences(ch.now, "signs");
    for (const e of sf.errors) parseErrors.push(`${ch.path}: ${e}`);
    for (const b of sf.blocks) {
      try {
        const arr: unknown = JSON.parse(b.content);
        if (!Array.isArray(arr)) throw new Error("signs block must be a JSON array");
        for (const item of arr) {
          const row = validateSignRow(item);
          if (!row) { parseErrors.push(`${ch.path}: invalid signs entry in block #${b.block}`); continue; }
          const prev = signMap.get(row.id);
          if (prev && canonicalRow(prev as unknown as Record<string, unknown>) !== canonicalRow(row as unknown as Record<string, unknown>)) {
            parseErrors.push(`${ch.path}: conflicting signs entry for id "${row.id}"`);
          } else signMap.set(row.id, row);
        }
      } catch (e) {
        parseErrors.push(`${ch.path}: invalid signs block #${b.block}: ${e instanceof Error ? e.message : "parse error"}`);
      }
    }

    // outside
    const of = extractFences(ch.now, "outside");
    for (const e of of.errors) parseErrors.push(`${ch.path}: ${e}`);
    for (const b of of.blocks) {
      try {
        const arr: unknown = JSON.parse(b.content);
        if (!Array.isArray(arr)) throw new Error("outside block must be a JSON array");
        for (const item of arr) {
          const row = validateOutsideRow(item);
          if (!row) { parseErrors.push(`${ch.path}: invalid outside entry in block #${b.block}`); continue; }
          const prev = outsideMap.get(row.id);
          if (prev && canonicalRow(prev as unknown as Record<string, unknown>) !== canonicalRow(row as unknown as Record<string, unknown>)) {
            parseErrors.push(`${ch.path}: conflicting outside entry for id "${row.id}"`);
          } else {
            outsideMap.set(row.id, row);
            const rawObj = item as Record<string, unknown>;
            const evSource = isWebUrl(rawObj.source, 2000) ? rawObj.source : ch.sources.find(u => isWebUrl(u, 2000));
            const evRead = isValidDate(rawObj.read) ? rawObj.read : isValidDate(ch.updated) ? ch.updated : undefined;
            const prevEv = outsideEvidence[row.id];
            outsideEvidence[row.id] = {
              source: prevEv?.source ?? evSource,
              read: prevEv?.read ?? evRead,
              chapter: prevEv?.chapter ?? ch.path,
            };
          }
        }
      } catch (e) {
        parseErrors.push(`${ch.path}: invalid outside block #${b.block}: ${e instanceof Error ? e.message : "parse error"}`);
      }
    }

    // labels
    const lf = extractFences(ch.now, "labels");
    for (const e of lf.errors) parseErrors.push(`${ch.path}: ${e}`);
    for (const b of lf.blocks) {
      try {
        const arr: unknown = JSON.parse(b.content);
        if (!Array.isArray(arr)) throw new Error("labels block must be a JSON array");
        for (const item of arr) {
          const row = validateLabelRow(item);
          if (!row) { parseErrors.push(`${ch.path}: invalid labels entry in block #${b.block}`); continue; }
          const prev = labelMap.get(row.symbol);
          if (prev && canonicalRow(prev as unknown as Record<string, unknown>) !== canonicalRow(row as unknown as Record<string, unknown>)) {
            parseErrors.push(`${ch.path}: conflicting labels entry for symbol "${row.symbol}"`);
          } else labelMap.set(row.symbol, row);
        }
      } catch (e) {
        parseErrors.push(`${ch.path}: invalid labels block #${b.block}: ${e instanceof Error ? e.message : "parse error"}`);
      }
    }
  }

  const weeklyDoc = chapters.find(c => c.path === "weekly.md");
  const marketDoc = chapters.find(c => c.path === "market.md");
  const portfolioDoc = chapters.find(c => c.path === "portfolio.md");
  const companyChapters = chapters
    .filter(c => c.path.startsWith("names/"))
    .map(c => {
      const sym = basename(c.path, ".md").toUpperCase();
      const extracted = extractLabeledBusinessTest(c.now);
      return { symbol: sym, path: c.path, raw: c.raw, updated: c.updated, now: c.now, hasExplicitTest: Boolean(extracted.test) };
    })
    .filter(c => SYMBOL_RE.test(c.symbol));

  let chapterInventory: ReturnType<typeof chapterCoverageInventory> = [];
  try { chapterInventory = chapterCoverageInventory(dir); }
  catch { parseErrors.push("Complete chapter coverage inventory could not be read."); }

  return {
    bookDir: dir,
    chapterInventory,
    mappedChapters: [...new Set([
      ...[weeklyDoc, marketDoc, portfolioDoc].flatMap(c => c ? [c.path] : []),
      ...companyChapters.map(c => c.path),
      ...chapters.filter(c => ["signs", "outside", "labels"].some(kind => extractFences(c.now, kind).blocks.length > 0)).map(c => c.path),
    ])],
    hasWeekly: Boolean(weeklyDoc),
    weeklyUpdated: weeklyDoc?.updated,
    weeklyRaw: weeklyDoc?.raw,
    hasMarket: Boolean(marketDoc),
    marketUpdated: marketDoc?.updated,
    viewAvailable: Boolean(weeklyDoc || marketDoc),
    signs: [...signMap.values()],
    outside: [...outsideMap.values()],
    outsideEvidence,
    labels: [...labelMap.values()],
    companyChapters,
    weeklyDoc,
    marketDoc,
    portfolioDoc,
    parseErrors,
  };
}

function extractLabeledLine(text: string, patterns: RegExp[]): string {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const pat of patterns) {
    for (const raw of lines) {
      if (isHeadingLine(raw)) continue;
      const stripped = raw.replace(/^(?:[-•]\s+|\*\s+)/, "");
      const m = stripped.match(pat);
      const val = m?.[1]?.trim() ?? "";
      if (val && !isHeadingLine(val)) return cleanOneLine(val);
    }
  }
  return "";
}

function extractLabeledSubSectionBody(plain: string, headingRe: RegExp): string {
  const lines = plain.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!headingRe.test(lines[i]!.trim())) continue;
    const collected: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!.trim();
      if (HEADING_RE.test(line)) break;
      if (!line || /^[-*_]{3,}$/.test(line) || /^\|[\s:-]+\|$/.test(line)) continue;
      const stripped = cleanOneLine(line.replace(/^(?:[-•]\s+|\*\s+)/, ""));
      if (stripped && !isHeadingLine(stripped)) collected.push(stripped);
    }
    if (collected.length) return collected.join(" ");
  }
  return "";
}

function inferViewStrict(
  inv: BookDeskViewInventory,
  overrides: Partial<DeskView["view"]>,
): { view: DeskView["view"]; errors: string[] } {
  const errors: string[] = [];
  const weeklyNow = inv.weeklyDoc ? stripFences(inv.weeklyDoc.now) : "";
  const marketNow = inv.marketDoc ? stripFences(inv.marketDoc.now) : "";
  const stanceSec = extractSubSection(weeklyNow, "Stance");

  const asOf = overrides.asOf
    ?? (isValidDate(inv.weeklyUpdated) ? inv.weeklyUpdated
      : isValidDate(inv.marketUpdated) ? inv.marketUpdated : "");
  if (!isValidDate(asOf)) {
    errors.push('View field "asOf": missing valid date in Book (supply via --input).');
  }

  const riskRaw = overrides.risk
    || extractLabeledLine(stanceSec, [/^(?:\*\*)?(?:risk|stance|posture|how much risk(?:\s+to carry)?)(?:\*\*)?\s*:\s*(.+)$/i])
    || extractLabeledLine(marketNow, [/^(?:\*\*)?(?:risk|stance|posture)(?:\*\*)?\s*:\s*(.+)$/i]);
  if (!riskRaw || isHeadingLine(riskRaw)) {
    errors.push('View field "risk": missing explicit labelled risk/stance line in Book (supply via --input).');
  } else if (riskRaw.length > 200) {
    errors.push(`View field "risk": exceeds 200-character limit (${riskRaw.length} chars; supply via --input).`);
  }

  const factRaw = overrides.fact
    || extractLabeledLine(stanceSec, [/^(?:\*\*)?(?:what (?:would )?changes? (?:that|this|it)|change(?:s)? (?:that|this|it)|falsifier|what (?:would )?breaks? it)(?:\*\*)?\s*:\s*(.+)$/i])
    || extractLabeledSubSectionBody(weeklyNow, /^#{3,6}[ \t]+(?:what (?:would )?changes? (?:that|this|it)|what could break it|falsifier)[ \t]*:?[ \t]*$/i)
    || extractLabeledSubSectionBody(marketNow, /^#{3,6}[ \t]+(?:what could break it|what (?:would )?changes? (?:that|this|it)|falsifier)[ \t]*:?[ \t]*$/i);
  if (!factRaw || isHeadingLine(factRaw)) {
    errors.push('View field "fact": missing explicit "What would change that" / falsifier line in Book (supply via --input).');
  } else if (factRaw.length > 260) {
    errors.push(`View field "fact": exceeds 260-character limit (${factRaw.length} chars; supply via --input).`);
  }

  const nextEuroRaw = overrides.nextEuro
    || extractLabeledLine(stanceSec, [/^(?:\*\*)?(?:next euro|next money|deploy|cash plan|new money|priority)(?:\*\*)?\s*:\s*(.+)$/i])
    || extractLabeledSubSectionBody(weeklyNow, /^#{3,6}[ \t]+(?:next euro|next money|cash plan)[ \t]*:?[ \t]*$/i);
  if (!nextEuroRaw || isHeadingLine(nextEuroRaw)) {
    errors.push('View field "nextEuro": missing explicit "Next euro" line in Book (supply via --input).');
  } else if (nextEuroRaw.length > 200) {
    errors.push(`View field "nextEuro": exceeds 200-character limit (${nextEuroRaw.length} chars; supply via --input).`);
  }

  return {
    view: {
      asOf: isValidDate(asOf) ? asOf : "",
      risk: riskRaw,
      fact: factRaw,
      nextEuro: nextEuroRaw,
    },
    errors,
  };
}

function parseWeeklySwapStances(weeklyNow: string): Map<string, "add" | "trim"> {
  const out = new Map<string, "add" | "trim">();
  const swaps = extractSubSection(weeklyNow, "Swaps");
  if (!swaps) return out;
  for (const line of swaps.split(/\r?\n/)) {
    if (!line.trim().startsWith("|") || /^\|[\s:-]+\|/.test(line.trim())) continue;
    const cells = line.split("|").map(c => cleanOneLine(c)).filter(Boolean);
    if (cells.length < 2) continue;
    const action = cells[0]!.toLowerCase();
    const symMatch = cells[1]!.match(/\b([A-Z]{1,6}(?:[.-][A-Z0-9]{1,3})?)\b/);
    if (!symMatch) continue;
    const sym = symMatch[1]!;
    if (/^(trim|sell|cut|reduce)\b/.test(action)) out.set(sym, "trim");
    else if (/^(add|buy)\b/.test(action)) out.set(sym, "add");
  }
  return out;
}

function inferStance(explicitText: string, callText: string, swapStance?: "add" | "trim"): "hold" | "add" | "trim" {
  const cleanExplicit = cleanOneLine(explicitText).toLowerCase();
  if (/^\b(trim|sell|cut|reduce)\b/.test(cleanExplicit)) return "trim";
  if (/^\b(add|buy)\b/.test(cleanExplicit)) return "add";
  if (/^\b(hold|keep)\b/.test(cleanExplicit)) return "hold";
  if (swapStance) return swapStance;
  const cleanCall = cleanOneLine(callText).toLowerCase();
  if (/^(?:trim|sell|cut|reduce)\b/.test(cleanCall)) return "trim";
  if (/^(?:add|buy)\b/.test(cleanCall)) return "add";
  return "hold";
}

/** Extracts a company's business test ONLY from an explicit labelled line or subsection — never from a heading or generic call. */
export function extractLabeledBusinessTest(chapterNow: string | undefined): { test?: string; testDate?: string } {
  const plain = chapterNow ? stripFences(chapterNow) : "";
  if (!plain) return {};

  const inlineTest = extractLabeledLine(plain, [
    /^\*\*(?:the test now|business test|next test)\s*:?\*\*\s*:?\s*(.+)$/i,
    /^(?:the test now|business test|next test)\s*:\s*(.+)$/i,
  ]);
  const sectionTest = inlineTest || extractLabeledSubSectionBody(
    plain,
    /^#{3,6}[ \t]+(?:the\s+test\s+now|business\s+test|next\s+test)[ \t]*:?[ \t]*$/i,
  );

  const chosen = cleanOneLine(sectionTest);
  if (!chosen || isHeadingLine(chosen)) return {};
  const dateMatch = chosen.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const testDate = dateMatch && isValidDate(dateMatch[1]) ? dateMatch[1] : undefined;
  return { test: chosen, ...(testDate ? { testDate } : {}) };
}

function inferWeeklyResult(inv: BookDeskViewInventory): DeskViewResult | undefined {
  if (!inv.weeklyDoc || !isValidDate(inv.weeklyDoc.updated)) return undefined;
  const resSec = extractSubSection(stripFences(inv.weeklyDoc.now), "Result");
  if (!resSec) return undefined;
  const rows = resSec.split(/\r?\n/).filter(l => l.trim().startsWith("|") && !/^\|[\s:-]+\|/.test(l.trim()));
  const parsePct = (s: string | undefined): number | undefined => {
    if (!s) return undefined;
    const m = s.replace(/−/g, "-").match(/([+-]?\d+(?:\.\d+)?)\s*%/);
    return m ? Number(m[1]) : undefined;
  };
  let weekPct: number | undefined, ytdPct: number | undefined;
  let sp500WeekPct: number | undefined, sp500YtdPct: number | undefined;
  let ndxWeekPct: number | undefined, ndxYtdPct: number | undefined;
  for (const row of rows) {
    const cells = row.split("|").map(c => cleanOneLine(c)).filter(Boolean);
    if (cells.length < 3) continue;
    const name = cells[0]!.toLowerCase();
    const w = parsePct(cells[1]), y = parsePct(cells[2]);
    if (w === undefined || y === undefined) continue;
    if (/\b(portfolio|account|you|your)\b/.test(name)) { weekPct = w; ytdPct = y; }
    else if (/\b(s&p|spy|sp500)\b/.test(name)) { sp500WeekPct = w; sp500YtdPct = y; }
    else if (/\b(nasdaq|ndx|qqq)\b/.test(name)) { ndxWeekPct = w; ndxYtdPct = y; }
  }
  if ([weekPct, ytdPct, sp500WeekPct, sp500YtdPct, ndxWeekPct, ndxYtdPct].every(n => typeof n === "number" && Number.isFinite(n))) {
    return {
      asOf: inv.weeklyDoc.updated,
      weekPct: weekPct!, ytdPct: ytdPct!,
      sp500WeekPct: sp500WeekPct!, sp500YtdPct: sp500YtdPct!,
      ndxWeekPct: ndxWeekPct!, ndxYtdPct: ndxYtdPct!,
    };
  }
  return undefined;
}

export type DeskViewCoverageReport = {
  chapters: Array<{ path: string; headings: MarkdownHeading[]; mapped: boolean; skipReason?: string }>;
  ok: boolean;
  digest: string;
  view: { expected: boolean; present: boolean; asOf?: string };
  holdings: { expectedSymbols: string[]; migratedSymbols: string[]; missingSymbols: string[]; missingTests: string[] };
  signs: { expectedIds: string[]; expectedOnIds: string[]; migratedIds: string[]; migratedOnIds: string[]; missingIds: string[]; wrongStateIds: string[]; symbolMismatches: string[] };
  outside: { expectedIds: string[]; migratedIds: string[]; missingIds: string[]; fieldMismatches: string[] };
  parseErrors: string[];
  errors: string[];
};

/** Manifest-style coverage verification: refuses if ANY Book view, holding, business test, ON sign, or outside row is missing. */
export function verifyDeskViewBookCoverage(
  inv: BookDeskViewInventory,
  candidate: DeskView,
  explicitNoTestSymbols?: Set<string>,
  inputBets?: Record<string, string>,
  skipChapters: Record<string, string> = {},
): DeskViewCoverageReport {
  const errors: string[] = [...inv.parseErrors];
  const companySources = new Map<string, BookDeskViewInventory["companyChapters"]>();
  for (const chapter of inv.companyChapters) {
    const sources = companySources.get(chapter.symbol) ?? [];
    sources.push(chapter);
    companySources.set(chapter.symbol, sources);
  }
  for (const [symbol, sources] of companySources) {
    const versions = new Set(sources.map(c => c.raw.replaceAll("\r\n", "\n").trim()));
    if (versions.size > 1) {
      errors.push(`Conflicting company chapters for "${symbol}": ${sources.map(c => `"${c.path}"`).join(", ")}.`);
    }
  }
  for (const chapter of inv.chapterInventory) {
    if (!chapter.skipReason && !skipChapters[chapter.path] && !inv.mappedChapters.includes(chapter.path)) {
      errors.push(`Chapter "${chapter.path}" has no migration mapping or explicit skip reason.`);
    }
  }
  for (const path of Object.keys(skipChapters)) {
    if (!inv.chapterInventory.some(c => c.path === path)) errors.push(`Skipped chapter "${path}" does not exist.`);
  }

  const parsed = deskViewSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) errors.push(`schema(${issue.path.join(".")}): ${issue.message}`);
  }

  // 1. View coverage
  const viewPresent = Boolean(
    candidate.view?.asOf
    && candidate.view?.risk && !isHeadingLine(candidate.view.risk)
    && candidate.view?.fact && !isHeadingLine(candidate.view.fact)
    && candidate.view?.nextEuro && !isHeadingLine(candidate.view.nextEuro),
  );
  if (inv.viewAvailable && !viewPresent) errors.push("Book has a standing view (weekly.md/market.md) but candidate.view is incomplete.");
  if (inv.weeklyUpdated && isValidDate(inv.weeklyUpdated) && candidate.view?.asOf && candidate.view.asOf < inv.weeklyUpdated) {
    errors.push(`candidate.view.asOf (${candidate.view.asOf}) is older than weekly.md updated (${inv.weeklyUpdated}).`);
  }

  // 2. Holdings & business tests coverage
  const labelBySym = new Map(inv.labels.map(l => [l.symbol, l]));
  const chapterBySym = new Map(inv.companyChapters.map(c => [c.symbol, c]));
  const expectedSymbols = [...new Set([...inv.labels.map(l => l.symbol), ...inv.companyChapters.map(c => c.symbol)])].sort();
  const candHoldBySym = new Map(candidate.holdings.map(h => [h.symbol, h]));
  const missingSymbols = expectedSymbols.filter(s => !candHoldBySym.has(s));
  for (const s of missingSymbols) errors.push(`Holding "${s}" from Book is missing from desk-view.json.`);

  const missingTests: string[] = [];
  for (const s of expectedSymbols) {
    const ch = chapterBySym.get(s), lbl = labelBySym.get(s), h = candHoldBySym.get(s);
    if (!h) continue;
    if (h.test && isHeadingLine(h.test)) {
      missingTests.push(s);
      errors.push(`Holding "${s}" field "test" is a Markdown heading ("${h.test}"), not a business test.`);
      continue;
    }
    const explicitlyOmitted = explicitNoTestSymbols?.has(s) ?? false;
    const expectsTest = !explicitlyOmitted && Boolean(ch || (lbl && lbl.label !== "cash"));
    if (expectsTest && !h.test?.trim()) {
      missingTests.push(s);
      errors.push(`Holding "${s}" field "test": missing business test in desk-view.json.`);
    }
  }

  // 3. Signs coverage (every ON sign must be ON with identical symbols; every Book sign must be present)
  const expectedIds = inv.signs.map(s => s.id).sort();
  const expectedOnIds = inv.signs.filter(s => s.state === "on").map(s => s.id).sort();
  const candSignById = new Map(candidate.signs.map(s => [s.id, s]));
  const missingSignIds: string[] = [], wrongStateIds: string[] = [], symbolMismatches: string[] = [];
  for (const s of inv.signs) {
    const c = candSignById.get(s.id);
    if (!c) {
      missingSignIds.push(s.id);
      errors.push(`Warning sign "${s.id}" (state=${s.state}) from Book is missing from desk-view.json.`);
      continue;
    }
    const wantOn = s.state === "on";
    if (c.on !== wantOn) {
      wrongStateIds.push(s.id);
      errors.push(`Warning sign "${s.id}" state mismatch: Book is ${s.state}, desk-view has on=${c.on}.`);
    }
    if (JSON.stringify([...c.symbols].sort()) !== JSON.stringify([...s.symbols].sort())) {
      symbolMismatches.push(s.id);
      errors.push(`Warning sign "${s.id}" symbols mismatch between Book and desk-view.`);
    }
  }

  // 4. Outside calendar coverage (every Book outside row must exist with matching kind/date/window/symbols/bears/bet)
  const expectedOutIds = inv.outside.map(o => o.id).sort();
  const candOutById = new Map(candidate.outside.map(o => [o.id, o]));
  const missingOutIds: string[] = [], fieldMismatches: string[] = [];
  for (const o of inv.outside) {
    const c = candOutById.get(o.id);
    if (!c) {
      missingOutIds.push(o.id);
      errors.push(`Outside calendar row "${o.id}" from Book is missing from desk-view.json.`);
      continue;
    }
    const sameBears = JSON.stringify([...(o.bears ?? [])].sort()) === JSON.stringify([...(c.bears ?? [])].sort());
    // A bet supplied through --input (the extractor asks for one over 64 characters) replaces the Book's text.
    const sameBet = (inputBets?.[o.id] ?? o.bet ?? "") === (c.bet ?? "");
    let sameWhen = false;
    if (o.kind === "results") {
      sameWhen = c.kind === "results" && JSON.stringify([...o.symbols].sort()) === JSON.stringify([...(c.symbols ?? [])].sort());
    } else if (o.date) {
      sameWhen = c.kind !== "results" && c.date === o.date;
    } else {
      sameWhen = c.kind !== "results" && c.from === o.from && c.to === o.to;
    }
    if (!sameBears || !sameBet || !sameWhen) {
      fieldMismatches.push(o.id);
      errors.push(`Outside calendar row "${o.id}" does not match Book dates/symbols/bears/bet.`);
    }
  }

  const digest = createHash("sha256").update(JSON.stringify({
    view: candidate.view, holdings: candidate.holdings, signs: candidate.signs, outside: candidate.outside,
  })).digest("hex").slice(0, 16);

  return {
    ok: errors.length === 0,
    chapters: inv.chapterInventory.map(c => ({ ...c, mapped: inv.mappedChapters.includes(c.path), ...(skipChapters[c.path] ? { skipReason: skipChapters[c.path] } : {}) })),
    digest,
    view: { expected: inv.viewAvailable, present: viewPresent, asOf: candidate.view?.asOf },
    holdings: {
      expectedSymbols,
      migratedSymbols: candidate.holdings.map(h => h.symbol).sort(),
      missingSymbols,
      missingTests,
    },
    signs: {
      expectedIds,
      expectedOnIds,
      migratedIds: candidate.signs.map(s => s.id).sort(),
      migratedOnIds: candidate.signs.filter(s => s.on).map(s => s.id).sort(),
      missingIds: missingSignIds,
      wrongStateIds,
      symbolMismatches,
    },
    outside: {
      expectedIds: expectedOutIds,
      migratedIds: candidate.outside.map(o => o.id).sort(),
      missingIds: missingOutIds,
      fieldMismatches,
    },
    parseErrors: inv.parseErrors,
    errors,
  };
}

export type MigrateDeskViewOptions = {
  now?: string;
  viewOverrides?: Partial<DeskView["view"]>;
  input?: DeskViewMigrateInput;
};

export function buildDeskViewFromBook(
  bookDir: string,
  opts: MigrateDeskViewOptions = {},
): { ok: true; deskView: DeskView; coverage: DeskViewCoverageReport; weeklyRaw?: string; weeklyDate?: string }
  | { ok: false; coverage: DeskViewCoverageReport; deskView?: DeskView } {
  const now = opts.now ?? new Date().toISOString();
  const input = opts.input ? deskViewMigrateInputSchema.parse(opts.input) : undefined;
  const inv = readBookDeskViewInventory(bookDir);
  const extractionErrors: string[] = [];

  const mergedViewOverrides: Partial<DeskView["view"]> = {
    ...(input?.view ?? {}),
    ...(opts.viewOverrides ?? {}),
  };
  const { view, errors: viewErrors } = inferViewStrict(inv, mergedViewOverrides);
  extractionErrors.push(...viewErrors);

  const swapStances = inv.weeklyDoc ? parseWeeklySwapStances(stripFences(inv.weeklyDoc.now)) : new Map<string, "add" | "trim">();
  const labelBySym = new Map(inv.labels.map(l => [l.symbol, l]));
  const chapterBySym = new Map(inv.companyChapters.map(c => [c.symbol, c]));
  const allSyms = [...new Set([...inv.labels.map(l => l.symbol), ...inv.companyChapters.map(c => c.symbol)])].sort();
  const explicitNoTestSymbols = new Set<string>();

  const holdings: DeskViewHolding[] = allSyms.map(symbol => {
    const ch = chapterBySym.get(symbol);
    const lbl = labelBySym.get(symbol);
    const inH = input?.holdings?.[symbol];
    const plain = ch ? stripFences(ch.now) : "";
    const explicitStance = plain ? extractLabeledLine(plain, [/^(?:\*\*)?stance(?:\*\*)?\s*:\s*(.+)$/i]) : "";
    const callText = plain
      ? extractLabeledLine(plain, [/^\*\*the call(?:\s*\([^)]*\))?\s*:?\*\*\s*:?\s*(.+)$/i, /^the call\s*:\s*(.+)$/i]) || (lbl?.call ?? "")
      : (lbl?.call ?? "");
    const stance = inH?.stance ?? inferStance(explicitStance, callText, swapStances.get(symbol));

    let test: string | undefined;
    let testDate: string | undefined;
    if (inH && inH.test === null) {
      explicitNoTestSymbols.add(symbol);
    } else if (typeof inH?.test === "string") {
      test = inH.test;
      if (inH.testDate === null) {
        testDate = undefined;
      } else if (inH.testDate !== undefined) {
        testDate = inH.testDate;
      } else {
        const m = inH.test.match(/\b(\d{4}-\d{2}-\d{2})\b/);
        testDate = m && isValidDate(m[1]) ? m[1] : undefined;
      }
    } else {
      const extracted = extractLabeledBusinessTest(ch?.now);
      if (!extracted.test) {
        if (lbl?.label === "cash") {
          explicitNoTestSymbols.add(symbol);
        } else {
          extractionErrors.push(`Holding "${symbol}" field "test": missing labelled business test section in Book (supply via --input).`);
        }
      } else if (extracted.test.length > 260) {
        extractionErrors.push(`Holding "${symbol}" field "test": exceeds 260-character limit (${extracted.test.length} chars; supply via --input).`);
      } else {
        test = extracted.test;
        testDate = inH?.testDate === null ? undefined : (inH?.testDate ?? extracted.testDate);
      }
    }

    return {
      symbol,
      stance,
      ...(test ? { test } : {}),
      ...(testDate ? { testDate } : {}),
    };
  });

  const signs: DeskViewSign[] = [];
  for (const s of inv.signs) {
    const inS = input?.signs?.[s.id];
    const name = inS?.name ?? s.name;
    const tripped = inS?.tripped ?? s.tripped;
    const clears = inS?.clears ?? s.clears;
    const source = inS?.source ?? s.source;
    const summary = inS?.summary ?? clipOneLine(`${name}: ${tripped}`, 240);

    let signBad = false;
    if (name.length > 120) { extractionErrors.push(`Sign "${s.id}" field "name": exceeds 120-character limit (supply via --input).`); signBad = true; }
    if (tripped.length > 260) { extractionErrors.push(`Sign "${s.id}" field "tripped": exceeds 260-character limit (${tripped.length} chars; supply via --input).`); signBad = true; }
    if (clears.length > 260) { extractionErrors.push(`Sign "${s.id}" field "clears": exceeds 260-character limit (${clears.length} chars; supply via --input).`); signBad = true; }
    if (source.length > 260) { extractionErrors.push(`Sign "${s.id}" field "source": exceeds 260-character limit (${source.length} chars; supply via --input).`); signBad = true; }
    if (signBad) continue;

    signs.push({
      id: s.id,
      on: s.state === "on",
      summary,
      symbols: [...s.symbols],
      updatedAt: s.ended ?? s.since,
      name,
      since: s.since,
      tripped,
      clears,
      source,
    });
  }

  const outside: DeskViewOutside[] = [];
  for (const o of inv.outside) {
    const inO = input?.outside?.[o.id];
    const bet = inO?.bet ?? o.bet;
    if (bet && bet.length > 64) {
      extractionErrors.push(`Outside row "${o.id}" field "bet": exceeds 64-character limit (supply via --input).`);
      continue;
    }
    if (o.bears && o.bears.length > 20) {
      extractionErrors.push(`Outside row "${o.id}" field "bears": exceeds 20-symbol limit.`);
      continue;
    }
    if (o.kind === "results") {
      if (o.symbols.length > 30) {
        extractionErrors.push(`Outside results row "${o.id}" field "symbols": exceeds 30-symbol limit.`);
        continue;
      }
      const ev = inv.outsideEvidence[o.id];
      const source = inO?.source ?? ev?.source;
      const read = inO?.read ?? ev?.read;
      if (!source || !read) {
        const missing = [!source ? "source URL" : "", !read ? "read date" : ""].filter(Boolean).join(" and ");
        extractionErrors.push(`Outside results row "${o.id}" (${ev?.chapter ?? "unknown"}): missing evidence ${missing} (supply via --input).`);
        continue;
      }
      outside.push({
        id: o.id,
        kind: "results",
        title: inO?.title ?? clipOneLine(`${o.symbols.join(", ")} results`, 180),
        symbols: [...o.symbols],
        ...(o.bears?.length ? { bears: [...o.bears] } : {}),
        ...(bet ? { bet } : {}),
        source,
        read,
      });
    } else if (o.date) {
      const who = inO?.who ?? o.who;
      const what = inO?.what ?? o.what;
      outside.push({
        id: o.id,
        kind: "date",
        date: o.date,
        status: o.status ?? "expected",
        title: inO?.title ?? clipOneLine(`${who}: ${what}`, 180),
        who,
        what,
        ...(o.bears?.length ? { bears: [...o.bears] } : {}),
        ...(bet ? { bet } : {}),
        source: inO?.source ?? o.source,
        read: inO?.read ?? o.read,
      });
    } else {
      const who = inO?.who ?? o.who;
      const what = inO?.what ?? o.what;
      outside.push({
        id: o.id,
        kind: "date",
        from: o.from,
        to: o.to,
        status: "window",
        title: inO?.title ?? clipOneLine(`${who}: ${what}`, 180),
        who,
        what,
        ...(o.bears?.length ? { bears: [...o.bears] } : {}),
        ...(bet ? { bet } : {}),
        source: inO?.source ?? o.source,
        read: inO?.read ?? o.read,
      });
    }
  }

  const result = inferWeeklyResult(inv);
  const candidate: DeskView = {
    version: 1,
    updatedAt: now,
    view,
    holdings,
    signs,
    outside,
    ...(result ? { result } : {}),
  };

  const inputBets = Object.fromEntries(Object.entries(input?.outside ?? {}).flatMap(([id, o]) => o.bet ? [[id, o.bet]] : []));
  const coverage = verifyDeskViewBookCoverage(inv, candidate, explicitNoTestSymbols, inputBets, input?.skipChapters);
  if (extractionErrors.length) {
    coverage.errors = [...new Set([...extractionErrors, ...coverage.errors])];
    coverage.ok = false;
  }
  if (!coverage.ok) return { ok: false, coverage, deskView: candidate };
  const parsed = deskViewSchema.safeParse(candidate);
  if (!parsed.success) {
    coverage.errors.push(...parsed.error.issues.map(i => `Schema violation at ${i.path.join(".") || "(root)"}: ${i.message}`));
    coverage.ok = false;
    return { ok: false, coverage, deskView: candidate };
  }
  return {
    ok: true,
    deskView: parsed.data,
    coverage,
    ...(inv.weeklyRaw ? { weeklyRaw: inv.weeklyRaw, weeklyDate: inv.weeklyUpdated } : {}),
  };
}

function writeOwnedFileAtomic(dir: string, filename: string, content: string) {
  preflightWeeklyDestination(dir, [filename]);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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

/** Check the complete destination before either the store or weekly page is changed. */
function preflightWeeklyDestination(dir: string, filenames: string[]) {
  safeRoot(join(dir, ".."));
  try { safeRoot(dir); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  for (const filename of filenames) {
    try {
      const st = lstatSync(join(dir, filename));
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.uid !== process.getuid?.()) {
        throw new Error("Weekly destination must be an owned single-link regular file.");
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}

export function migrateBookToDeskView(opts: {
  bookDir: string;
  root: string;
  now?: string;
  dryRun?: boolean;
  seedWeekly?: boolean;
  viewOverrides?: Partial<DeskView["view"]>;
  input?: DeskViewMigrateInput;
}) {
  const built = buildDeskViewFromBook(opts.bookDir, { now: opts.now, viewOverrides: opts.viewOverrides, input: opts.input });
  if (!built.ok) {
    return { ok: false as const, coverage: built.coverage, deskView: built.deskView };
  }
  if (opts.dryRun) {
    return {
      ok: true as const,
      dryRun: true,
      coverage: built.coverage,
      deskView: built.deskView,
      weeklySeeded: false,
    };
  }
  if (opts.seedWeekly !== false && built.weeklyRaw) {
    preflightWeeklyDestination(join(safeRoot(opts.root), "weekly"), [
      "latest.md", ...(built.weeklyDate && isValidDate(built.weeklyDate) ? [`${built.weeklyDate}.md`] : []),
    ]);
  }
  const saved = writeDeskViewLocked(opts.root, built.deskView);
  let weeklySeeded = false;
  if (opts.seedWeekly !== false && built.weeklyRaw) {
    const weeklyDir = join(safeRoot(opts.root), "weekly");
    const latestPath = join(weeklyDir, "latest.md");
    if (!existsSync(latestPath)) {
      writeOwnedFileAtomic(weeklyDir, "latest.md", built.weeklyRaw);
      if (built.weeklyDate && isValidDate(built.weeklyDate)) {
        const datedName = `${built.weeklyDate}.md`;
        if (!existsSync(join(weeklyDir, datedName))) {
          writeOwnedFileAtomic(weeklyDir, datedName, built.weeklyRaw);
        }
      }
      weeklySeeded = true;
    }
  }
  return {
    ok: true as const,
    dryRun: false,
    coverage: built.coverage,
    deskView: saved,
    weeklySeeded,
  };
}

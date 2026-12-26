import { readFileSync } from "node:fs";
import {
  DESK_VIEW_FILE, DeskViewBusyError, readDeskView, withDeskViewLock, writeDeskView,
  type DeskViewOutside, type DeskViewSign,
} from "./desk-view";
import { isCoreActivated } from "./store-readers";
import { rebuildStateFromDisk } from "./state-rebuild";
import { markdownHeadings } from "./weekly-page";

/** The Angles run's one state change besides the weekly page: from the judge's final note it may
 *  turn a warning sign on and add outside-calendar records into desk-view.json, never the reverse.
 *  Turning a sign off, changing its symbols, and changing or removing a calendar record stay with the lead. */

const SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isValidDate = (v: unknown): v is string => {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === v;
};
const isLineText = (v: unknown, max = 500): v is string =>
  typeof v === "string" && !!v.trim() && v.length <= max && !/[\r\n]/.test(v);
const isWebUrl = (v: unknown, max = 500): v is string => {
  if (!isLineText(v, max) || /\s/.test(v)) return false;
  try { return ["http:", "https:"].includes(new URL(v).protocol); } catch { return false; }
};
const clipLine = (s: string, max: number) => s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`;

type JudgeSign = {
  id: string; name: string; state: "on" | "off"; since: string; ended?: string;
  symbols: string[]; tripped: string; source: string; clears: string;
};
type JudgeOutsideDate = {
  kind: "date"; id: string; date?: string; status?: "confirmed" | "expected"; from?: string; to?: string;
  who: string; what: string; bears?: string[]; bet?: string; source: string; read: string;
};
type JudgeOutsideResults = {
  kind: "results"; id: string; symbols: string[]; bears?: string[]; bet?: string; source?: string; read?: string;
};
type JudgeOutside = JudgeOutsideDate | JudgeOutsideResults;

function extractKindBlocks(section: string, kind: "signs" | "outside"): { blocks: string[]; unclosed: boolean } {
  const blocks: string[] = [];
  let fence: string | undefined, capture = false, lines: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) {
        if (capture) blocks.push(lines.join("\n"));
        fence = undefined; capture = false; lines = [];
      } else if (capture) lines.push(line);
    } else {
      const start = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      if (start) { fence = start[1]!; capture = start[2]!.trim() === kind; }
    }
  }
  return { blocks, unclosed: capture };
}

function parseJudgeSigns(section: string): { rows: JudgeSign[]; invalid: boolean } {
  const { blocks, unclosed } = extractKindBlocks(section, "signs");
  if (unclosed) return { rows: [], invalid: true };
  const rows: JudgeSign[] = [];
  for (const raw of blocks) {
    try {
      const arr: unknown = JSON.parse(raw);
      if (!Array.isArray(arr) || arr.length > 100) return { rows: [], invalid: true };
      for (const item of arr) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return { rows: [], invalid: true };
        const v = item as Record<string, unknown>;
        const allowed = ["id", "name", "state", "since", "ended", "symbols", "tripped", "source", "clears"];
        if (Object.keys(v).some(k => !allowed.includes(k))) return { rows: [], invalid: true };
        if (typeof v.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v.id)) return { rows: [], invalid: true };
        if (!isLineText(v.name, 120) || !isValidDate(v.since)) return { rows: [], invalid: true };
        if (v.state === "on") { if (v.ended !== undefined) return { rows: [], invalid: true }; }
        else if (v.state === "off") { if (!isValidDate(v.ended) || v.ended < v.since) return { rows: [], invalid: true }; }
        else return { rows: [], invalid: true };
        if (!Array.isArray(v.symbols) || v.symbols.length < 1 || v.symbols.length > 60
          || !v.symbols.every(s => typeof s === "string" && SYMBOL_RE.test(s))
          || new Set(v.symbols).size !== v.symbols.length) return { rows: [], invalid: true };
        if (!isLineText(v.tripped, 260) || !isWebUrl(v.source, 260) || !isLineText(v.clears, 260)) return { rows: [], invalid: true };
        rows.push(v as unknown as JudgeSign);
      }
    } catch { return { rows: [], invalid: true }; }
  }
  return { rows, invalid: false };
}

function parseJudgeOutside(section: string): { rows: JudgeOutside[]; invalid: boolean } {
  const { blocks, unclosed } = extractKindBlocks(section, "outside");
  if (unclosed) return { rows: [], invalid: true };
  const symList = (x: unknown, min: number, max: number): x is string[] => Array.isArray(x) && x.length >= min && x.length <= max
    && x.every(s => typeof s === "string" && SYMBOL_RE.test(s)) && new Set(x).size === x.length;
  const rows: JudgeOutside[] = [];
  for (const raw of blocks) {
    try {
      const arr: unknown = JSON.parse(raw);
      if (!Array.isArray(arr) || arr.length > 100) return { rows: [], invalid: true };
      for (const item of arr) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return { rows: [], invalid: true };
        const v = item as Record<string, unknown>;
        if (typeof v.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v.id)) return { rows: [], invalid: true };
        const hasBears = v.bears !== undefined && symList(v.bears, 1, 20);
        const bearsValid = v.bears === undefined || symList(v.bears, 0, 20);
        const hasBet = v.bet !== undefined && isLineText(v.bet, 64);
        const betValid = v.bet === undefined || hasBet;
        if (!bearsValid || !betValid || (!hasBears && !hasBet)) return { rows: [], invalid: true };
        if (v.kind === "results") {
          const allowed = ["kind", "id", "symbols", "bears", "bet", "source", "read"];
          if (Object.keys(v).some(k => !allowed.includes(k)) || !symList(v.symbols, 1, 30)) return { rows: [], invalid: true };
          if (v.source !== undefined && !isWebUrl(v.source, 2000)) return { rows: [], invalid: true };
          if (v.read !== undefined && !isValidDate(v.read)) return { rows: [], invalid: true };
          rows.push(v as unknown as JudgeOutsideResults);
        } else if (v.kind === "date") {
          const allowed = ["kind", "id", "date", "status", "from", "to", "who", "what", "bears", "bet", "source", "read"];
          if (Object.keys(v).some(k => !allowed.includes(k))) return { rows: [], invalid: true };
          const when = v.date !== undefined
            ? isValidDate(v.date) && (v.status === "confirmed" || v.status === "expected") && v.from === undefined && v.to === undefined
            : isValidDate(v.from) && isValidDate(v.to) && v.to >= v.from && v.status === undefined;
          if (!when || !isLineText(v.who, 120) || !isLineText(v.what, 200) || !isWebUrl(v.source, 2000) || !isValidDate(v.read)) {
            return { rows: [], invalid: true };
          }
          rows.push(v as unknown as JudgeOutsideDate);
        } else return { rows: [], invalid: true };
      }
    } catch { return { rows: [], invalid: true }; }
  }
  return { rows, invalid: false };
}

function outsideRowFromJudge(row: JudgeOutside): { ok: true; row: DeskViewOutside } | { ok: false; reason: string } {
  if (row.kind === "results") {
    if (!row.source || !row.read) {
      return { ok: false, reason: "results rows require a valid source URL and read date." };
    }
    return {
      ok: true,
      row: {
        id: row.id,
        kind: "results",
        title: clipLine(`${row.symbols.join(", ")} results`, 180),
        symbols: [...row.symbols],
        ...(row.bears?.length ? { bears: [...row.bears] } : {}),
        ...(row.bet ? { bet: row.bet } : {}),
        source: row.source,
        read: row.read,
      },
    };
  }
  if (row.date) {
    return {
      ok: true,
      row: {
        id: row.id,
        kind: "date",
        date: row.date,
        status: row.status ?? "expected",
        title: clipLine(`${row.who}: ${row.what}`, 180),
        who: clipLine(row.who, 120),
        what: clipLine(row.what, 200),
        ...(row.bears?.length ? { bears: [...row.bears] } : {}),
        ...(row.bet ? { bet: row.bet } : {}),
        source: row.source,
        read: row.read,
      },
    };
  }
  return {
    ok: true,
    row: {
      id: row.id,
      kind: "date",
      from: row.from,
      to: row.to,
      status: "window",
      title: clipLine(`${row.who}: ${row.what}`, 180),
      who: clipLine(row.who, 120),
      what: clipLine(row.what, 200),
      ...(row.bears?.length ? { bears: [...row.bears] } : {}),
      ...(row.bet ? { bet: row.bet } : {}),
      source: row.source,
      read: row.read,
    },
  };
}

function sameOutsideContent(a: DeskViewOutside, b: DeskViewOutside): boolean {
  const norm = (o: DeskViewOutside) => JSON.stringify({
    id: o.id,
    kind: o.kind ?? "date",
    date: o.date ?? null,
    from: o.from ?? null,
    to: o.to ?? null,
    status: o.status ?? null,
    who: o.who ?? null,
    what: o.what ?? null,
    symbols: [...(o.symbols ?? (o.symbol ? [o.symbol] : []))].sort(),
    bears: [...(o.bears ?? [])].sort(),
    bet: o.bet ?? null,
    source: o.source ?? null,
    read: o.read ?? null,
  });
  return norm(a) === norm(b);
}

/** Applies the `## Desk view changes` (or legacy `## Book changes`) section of the judge's final note to desk-view.json. Never throws. */
export function applyDeskViewChanges(
  dataDir: string,
  finalNote: string,
  opts: { lockTimeoutMs?: number; now?: string } = {},
): { applied: string[]; refused: string[] } {
  const applied: string[] = [], refused: string[] = [];
  let wrote = false;
  const now = opts.now ?? new Date().toISOString();

  try {
    withDeskViewLock(dataDir, () => {
      const body = readFileSync(finalNote, "utf8").replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, "");
      const headings = markdownHeadings(body);
      const head = headings.find(h => h.level === 2 && ["desk view changes", "book changes"].includes(h.title.toLowerCase()));
      if (!head) return;
      const section = body.slice(head.end, headings.find(h => h.start > head.start && h.level <= 2)?.start ?? body.length);

      const signsParsed = parseJudgeSigns(section);
      const outsideParsed = parseJudgeOutside(section);
      if (!signsParsed.invalid && !outsideParsed.invalid && !signsParsed.rows.length && !outsideParsed.rows.length) return;

      const cur = readDeskView(dataDir);
      if (!cur.ok) {
        refused.push(`No desk-view changes were applied: ${DESK_VIEW_FILE} could not be read (${cur.error}).`);
        return;
      }

      const nextSigns: DeskViewSign[] = structuredClone(cur.data.signs);
      const nextOutside: DeskViewOutside[] = structuredClone(cur.data.outside);
      let changed = false;

      if (signsParsed.invalid) {
        refused.push("No warning sign was applied: the judge's signs block fails validation.");
      } else {
        const seen = new Set<string>();
        for (const row of signsParsed.rows) {
          const name = `Sign ${row.id}`;
          if (seen.has(row.id)) { refused.push(`${name} was not applied: the judge named it twice.`); continue; }
          seen.add(row.id);
          if (row.state !== "on") {
            refused.push(`${name} was not applied: the run never turns a sign off; that stays with the lead.`);
            continue;
          }
          const idx = nextSigns.findIndex(s => s.id === row.id);
          if (idx < 0) {
            nextSigns.push({
              id: row.id,
              on: true,
              name: clipLine(row.name, 120),
              summary: clipLine(`${row.name}: ${row.tripped}`, 240),
              symbols: [...row.symbols],
              updatedAt: row.since,
              since: row.since,
              tripped: clipLine(row.tripped, 260),
              clears: clipLine(row.clears, 260),
              source: row.source,
            });
            applied.push(`${name} was added to ${DESK_VIEW_FILE}.`);
            changed = true;
            continue;
          }
          const existing = nextSigns[idx]!;
          const added = row.symbols.filter(s => !existing.symbols.includes(s));
          const dropped = existing.symbols.filter(s => !row.symbols.includes(s));
          const diff = [added.length ? `not added: ${added.join(", ")}` : "", dropped.length ? `not removed: ${dropped.join(", ")}` : ""].filter(Boolean).join("; ");
          const symbolsLine = `${name}: the judge's symbols differ from ${DESK_VIEW_FILE}, and changing a sign's symbols stays with the lead (${diff}).`;
          if (existing.on) {
            if (diff) refused.push(symbolsLine);
            continue;
          }
          nextSigns[idx] = {
            ...existing,
            on: true,
            summary: clipLine(`${existing.name ?? row.name}: ${row.tripped}`, 240),
            updatedAt: row.since,
            since: row.since,
            tripped: clipLine(row.tripped, 260),
            clears: clipLine(row.clears, 260),
            source: row.source,
          };
          applied.push(`${name} was turned on in ${DESK_VIEW_FILE}.`);
          changed = true;
          if (diff) refused.push(symbolsLine);
        }
      }

      if (outsideParsed.invalid) {
        refused.push("No calendar record was applied: the judge's outside block fails validation.");
      } else {
        const seen = new Set<string>();
        for (const row of outsideParsed.rows) {
          const name = `Calendar record ${row.id}`;
          if (seen.has(row.id)) { refused.push(`${name} was not applied: the judge named it twice.`); continue; }
          seen.add(row.id);
          const built = outsideRowFromJudge(row);
          if (!built.ok) {
            refused.push(`${name} was not applied: ${built.reason}`);
            continue;
          }
          const candidate = built.row;
          const existing = nextOutside.find(o => o.id === row.id);
          if (!existing) {
            nextOutside.push(candidate);
            applied.push(`${name} was added to ${DESK_VIEW_FILE}.`);
            changed = true;
          } else if (!sameOutsideContent(existing, candidate)) {
            refused.push(`${name} was not applied: changing a calendar record stays with the lead.`);
          }
        }
      }

      if (changed) {
        writeDeskView(dataDir, { ...cur.data, updatedAt: now, signs: nextSigns, outside: nextOutside });
        wrote = true;
      }
    }, opts.lockTimeoutMs ?? 3000);

    if (wrote && isCoreActivated(dataDir)) {
      rebuildStateFromDisk(dataDir, { trigger: "angles-apply", now });
    }
  } catch (e) {
    if (e instanceof DeskViewBusyError) {
      refused.push(`Desk view is busy: ${e.message}`);
    } else {
      refused.push("The desk-view changes stopped on an unexpected error; desk-view.json was left as it was.");
    }
  }
  return { applied, refused };
}

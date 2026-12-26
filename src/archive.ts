import { existsSync, readFileSync, statSync, realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { config } from "./config";
import { historyBars } from "./data/bars";
import { grade, isOptionIdea, resolvePendingEntries, summarize, type Graded } from "./grade";
import { isIntent, linkIdeas, originOf, retainGradeHistory, type Idea } from "./store";

export type ArchiveItem = {
  kind: string;
  kinds?: string[];
  path: string;
  sha256: string;
  archivedSha256?: string;
  createdTime: string;
  createdTimeBasis?: string;
  sourceRunCopy: string;
  engine?: string | null;
  model?: string | null;
  symbols: string[];
  noteMetadata?: { title?: string };
  loggedFields?: Idea & { persona?: string };
  persona?: string;
  recordContext?: string;
  dependencyOnly?: boolean;
  sources?: { path?: string; sourceRunCopy: string; engine?: string | null; model?: string | null }[];
};

export type ArchiveSearch = { query?: string; symbol?: string; kind?: string; since?: string; until?: string; model?: string; limit?: number };

function readIndex() {
  const file = join(config().archiveDir, "index.jsonl");
  if (!existsSync(file)) return { file, missing: true, items: [] as ArchiveItem[] };
  const items = readFileSync(file, "utf8").split("\n").filter((s) => s.trim()).map((line, i) => {
    const row = JSON.parse(line) as ArchiveItem;
    if (!row || typeof row.kind !== "string" || typeof row.path !== "string" || typeof row.sha256 !== "string"
      || typeof row.createdTime !== "string" || typeof row.sourceRunCopy !== "string" || !Array.isArray(row.symbols)) {
      throw new Error(`Archive index row ${i + 1} is invalid; repair index.jsonl before reading it.`);
    }
    return row;
  });
  // The index is content-addressed, but hand-built imports can contain duplicate rows.
  return { file, missing: false, items: [...new Map(items.map((i) => [i.sha256, i])).values()] };
}

const author = (i: ArchiveItem) => (typeof i.loggedFields?.model === "string" ? i.loggedFields.model.trim() : "")
  || (i.engine ? `${i.engine} / ${i.model || "unknown"}` : i.model || "unknown");
const authors = (i: ArchiveItem) => [...new Set([author(i), ...(i.sources ?? []).filter((s) => s.engine || s.model)
  .map((s) => s.engine ? `${s.engine} / ${s.model || "unknown"}` : s.model!)])];
function bound(value: string | undefined, end = false): number | undefined {
  if (!value) return undefined;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const n = Date.parse(day ? `${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z` : value);
  if (!Number.isFinite(n) || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)
    || day && new Date(n).toISOString().slice(0, 10) !== value) throw new Error("Archive dates must be ISO timestamps or YYYY-MM-DD.");
  return n;
}
function matches(i: ArchiveItem, args: ArchiveSearch) {
  const since = bound(args.since), until = bound(args.until, true), date = Date.parse(i.createdTime);
  return (!args.kind || (i.kinds ?? [i.kind]).includes(args.kind))
    && (!args.symbol || i.symbols.includes(args.symbol.toUpperCase()))
    && (!args.model || authors(i).some((m) => m.toLowerCase().includes(args.model!.toLowerCase())))
    && (since === undefined || date >= since) && (until === undefined || date <= until);
}

/** The archive stays read-only; paths expose complete evidence instead of returning huge bodies. */
export function searchArchive(args: ArchiveSearch) {
  const index = readIndex(), query = args.query?.toLowerCase();
  // Validate even an empty archive, rather than quietly ignoring an invalid date filter.
  if (args.since && args.until && bound(args.since)! > bound(args.until, true)!) throw new Error("since must be at or before until.");
  bound(args.since); bound(args.until, true);
  let unreadable = 0;
  const matchesFound = index.items.filter((i) => matches(i, args)).flatMap((i) => {
    // Index membership names an archived snapshot, not permission to follow a replaced
    // symlink or expose new bytes written over that object after indexing.
    try {
      const root = realpathSync(config().archiveDir);
      if (!resolve(i.path).startsWith(root + sep) || !realpathSync(i.path).startsWith(root + sep)) throw new Error("Outside archive");
    } catch { unreadable++; return []; }
    const title = i.noteMetadata?.title || (i.loggedFields ? `${i.loggedFields.symbol}: ${i.loggedFields.action}` : basename(i.path));
    const metadata = `${title}\n${JSON.stringify(i)}`;
    let text = i.loggedFields?.thesis ?? "";
    if (query || i.kind === "note" || i.kind === "eval_answer" || i.kind === "proof_report") {
      try {
        if (statSync(i.path).isFile() && !/\.(png|pdf)$/i.test(i.path)) {
          const bytes = readFileSync(i.path);
          if (createHash("sha256").update(bytes).digest("hex") !== (i.archivedSha256 ?? i.sha256)) throw new Error("Changed archive object");
          text = bytes.toString("utf8");
        }
      } catch { unreadable++; return []; }
    }
    if (query && !metadata.toLowerCase().includes(query) && !text.toLowerCase().includes(query)) return [];
    const at = query ? Math.max(0, text.toLowerCase().indexOf(query) - 120) : 0;
    return [{ kind: i.kind, kinds: i.kinds ?? [i.kind], title, createdAt: i.createdTime, createdTimeBasis: i.createdTimeBasis,
      model: author(i), authors: authors(i), engine: i.engine ?? null, symbols: i.symbols, path: i.path, sourceRunCopy: i.sourceRunCopy,
      excerpt: text.slice(at, at + 500), excerptClipped: at > 0 || text.length > 500,
      ...((i.kinds ?? [i.kind]).includes("idea") ? { dependencyOnly: i.dependencyOnly ?? false,
        recordContext: fixture(i) ? "proof fixture" : i.recordContext || "paper idea; research status not confirmed" } : {}) }];
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.path.localeCompare(b.path));
  const results = matchesFound.slice(0, args.limit ?? 5);
  return { source: "archive" as const, index: index.file, missing: index.missing, total: matchesFound.length, returned: results.length,
    omitted: matchesFound.length - results.length, unreadable, results,
    note: "Content-deduplicated archive, separate from live notes. Excerpts are limited to 500 characters; open path for complete evidence. Unrecorded model/persona/time provenance stays unknown. Unreadable paths cannot be searched by body text." };
}

type PaperGrade = Graded & { loggedId: string; persona: string; archivePath: string; sourceRunCopy: string };
function fixture(i: ArchiveItem) {
  return i.recordContext === "proof fixture" || ["smoke", "entry-proof", "measurement"].includes(originOf(i.loggedFields ?? {}))
    || /smoke|integration proof|no\s+llm|synthetic|fixture/i.test(author(i));
}
function validIdea(i: Idea | undefined): i is Idea {
  return !!i && typeof i.id === "string" && !!i.id && typeof i.createdAt === "string" && Number.isFinite(Date.parse(i.createdAt))
    && typeof i.symbol === "string" && !!i.symbol && typeof i.action === "string" && typeof i.thesis === "string"
    && (i.source === "interactive" || i.source === "background") && (i.direction === "long" || i.direction === "short")
    && Number.isFinite(i.horizonDays) && i.horizonDays > 0 && (i.model === undefined || typeof i.model === "string");
}

export function archiveScoreboard(args: { limit?: number; origin?: string; model?: string; persona?: string }) {
  const index = readIndex(), excluded = { fixtures: 0, unauthored: 0, incomplete: 0, contextOnly: 0 };
  const papers = index.items.filter((i) => (i.kinds ?? [i.kind]).includes("idea")).filter((i) => {
    if (fixture(i)) { excluded.fixtures++; return false; }
    if (i.dependencyOnly) { excluded.contextOnly++; return false; }
    if (author(i) === "unknown") { excluded.unauthored++; return false; }
    if (!validIdea(i.loggedFields)) { excluded.incomplete++; return false; }
    return true;
  }).sort((a, b) => a.loggedFields!.createdAt.localeCompare(b.loggedFields!.createdAt) || a.sha256.localeCompare(b.sha256));
  const rootsOf = (item: ArchiveItem) => new Set([item.sourceRunCopy, ...(item.sources ?? []).map((s) => s.sourceRunCopy)]);
  const overlaps = (a: ArchiveItem, b: ArchiveItem) => [...rootsOf(a)].some((s) => rootsOf(b).has(s));
  // Explicit dependencies settle ties in timestamps; index row order is not logging order.
  // Parents copied from the live baseline are context, not new authored paper calls. Their
  // complete chain still participates in linking, conditional fills and horizon decisions.
  const context = [...papers, ...index.items.filter((i) => i.dependencyOnly && !fixture(i) && validIdea(i.loggedFields))];
  const remaining = [...context], ordered: ArchiveItem[] = [];
  while (remaining.length) {
    const n = remaining.findIndex((i) => !i.loggedFields!.amends || !remaining.some((p) => p.loggedFields!.id === i.loggedFields!.amends && overlaps(i, p)));
    ordered.push(remaining.splice(n < 0 ? 0 : n, 1)[0]!);
  }
  const identities: { item: ArchiveItem; idea: Idea; unresolved?: string }[] = [];
  for (const item of ordered) {
    const logged = item.loggedFields!;
    // Run-local IDs may collide across copied experiments. Join amendments only where recorded
    // provenance overlaps, and use content hashes as independent grading/history identities.
    const previous = logged.amends ? identities.filter((p) => !p.unresolved && p.item.loggedFields!.id === logged.amends
      && overlaps(item, p.item) && p.idea.createdAt <= logged.createdAt) : [];
    const idea: Idea = { ...logged, id: item.sha256, model: author(item), rootId: undefined };
    let unresolved: string | undefined;
    if (logged.amends) {
      if (previous.length === 1) Object.assign(idea, linkIdeas([...identities.filter((p) => !p.unresolved).map((p) => p.idea), { ...idea, amends: previous[0]!.idea.id }]).at(-1));
      else { idea.amends = `unresolved:${logged.amends}`; unresolved = "Archive amendment target is missing or ambiguous; excluded from independent returns."; }
    }
    identities.push({ item, idea, unresolved });
  }
  const series = new Map<string, ReturnType<typeof historyBars>>();
  const local = (s: string) => {
    if (!series.has(s)) series.set(s, historyBars(s));
    return series.get(s)!;
  };
  const graded: PaperGrade[] = identities.map(({ item, idea, unresolved }) => {
    let result: Graded;
    try {
      const evidence = retainGradeHistory(idea, local(idea.symbol), local(config().benchmark), "archive");
      const end = evidence.gap?.after;
      result = grade(idea, (s) => (s === config().benchmark ? evidence.benchmark : evidence.stock).filter((b) => !end || b.date <= end));
      if (evidence.gap && !result.pendingEntry && result.option?.status !== "settled") result = { ...result, nowPct: undefined, nowVsBenchPct: undefined, ungraded: `${evidence.gap.reason}; retained diagnostics through ${end}` };
    } catch {
      result = { id: idea.id, symbol: idea.symbol, action: idea.action, source: idea.source, origin: originOf(idea), model: idea.model,
        createdAt: idea.createdAt, kind: isIntent(idea) ? "intent" : isOptionIdea(idea) ? "option" : "stock", amends: idea.amends, rootId: idea.rootId, sessions: 0, checkpoints: {}, ungraded: "Archive grading evidence unavailable; no return inferred." };
    }
    if (unresolved) result = { ...result, checkpoints: {}, nowPct: undefined, nowVsBenchPct: undefined, ungraded: unresolved };
    return { ...result, loggedId: item.loggedFields!.id, persona: item.loggedFields!.persona || item.persona || "unknown", archivePath: item.path, sourceRunCopy: item.sourceRunCopy };
  });
  const resolved = resolvePendingEntries(graded) as PaperGrade[];
  const paperIds = new Set(papers.map((i) => i.sha256));
  const shown = resolved.filter((g) => paperIds.has(g.id) && (!args.origin || g.origin === originOf({ origin: args.origin }))
    && (!args.model || g.model?.toLowerCase().includes(args.model.toLowerCase())) && (!args.persona || g.persona === args.persona));
  // Compute persona rows with the same summary implementation and globally resolved amendments.
  const byPersona = summarize(shown.map((g) => ({ ...g, origin: g.persona })), resolved).byOrigin;
  const summary = { ...summarize(shown, resolved), byPersona };
  const recent = shown.slice(-(args.limit ?? 10)).reverse();
  const ungradedReasons: Record<string, number> = {};
  for (const g of shown) if (g.ungraded) ungradedReasons[g.ungraded] = (ungradedReasons[g.ungraded] ?? 0) + 1;
  return { source: "archive" as const, paper: true, index: index.file, missing: index.missing, benchmark: config().benchmark || null,
    eligible: papers.length, excluded, ungradedReasons, summary, recent, omitted: shown.length - recent.length,
    method: "Archived authored paper ideas only; no live ideas, trading matches or account returns. Same grade/summarize code as live scoreboard: prospective common-close share entries, conditional fills, explicit amendments and option expiry payoff. History is retained under dataDir/grades/archive, keyed by archive content hash. Fixtures, missing authorship and incomplete logged records are excluded with counts. Baseline amendment ancestors are contextOnly: used for linking and grading, excluded from authored paper counts; their authorship is never inferred from descendants. Unknown persona stays unknown; no persona is inferred from model. Excerpts/full logged fields remain available through read_notes source=archive or archivePath. No market edge can be inferred from a fresh or small sample." };
}

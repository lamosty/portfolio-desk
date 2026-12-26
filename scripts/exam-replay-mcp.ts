import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { canonicalTool, privateRead, Replay, validateCase, type Capture, type ExamCase } from "./exam-core";
import { compactWhatsNew } from "../src/tools";
import { isOpenIdeaDecision, isOptionAction, originOf, resolveIdeaFamilies, type Idea } from "../src/store";

type Frozen = { asOf: string; captures: Capture[]; captureIndex?: number };
const frozenJson = (c: Capture) => { try { return c.response?.isError ? undefined : JSON.parse(c.response?.content?.[0]?.text); } catch { return undefined; } };

/** Minimal self-contained fence extractor for historical frozen exam payloads predating the archived Book. */
function extractFrozenFences(markdown: string, tag: string): { rows: any[]; error: boolean } {
  const rows: any[] = [];
  let error = false;
  const re = new RegExp(`^ {0,3}\`{3,}${tag}[ \\t]*\\r?\\n([\\s\\S]*?)^ {0,3}\`{3,}[ \\t]*$`, "gm");
  for (const m of markdown.matchAll(re)) {
    try {
      const parsed = JSON.parse(m[1]!);
      if (Array.isArray(parsed)) rows.push(...parsed);
      else error = true;
    } catch { error = true; }
  }
  return { rows, error };
}

function clipText(text: string, words = 12, chars = 160) {
  const plain = text.replace(/\s+/g, " ").trim();
  const short = plain.split(" ").slice(0, words).join(" ").slice(0, chars);
  return short === plain ? plain : `${short.trimEnd()}…`;
}

function extractOwnerRules(owner = "") {
  const rows: { date: string; line: string }[] = [];
  let heading: string | undefined, body: string[] = [], fence = "";
  const finish = () => {
    const date = heading?.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
    if (!date || !heading) return;
    const sentence = body.join(" ").trim().match(/.*?(?:[.!?](?:\s|$)|$)/)?.[0] ?? "";
    rows.push({ date, line: `${clipText(heading, 12, 140)}: ${clipText(sentence, 25, 220)} [owner.md]` });
  };
  for (const line of owner.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) { if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = ""; continue; }
    if (marker) { fence = marker[1]!; continue; }
    if (/^#{1,2}\s/.test(line)) { finish(); heading = line.match(/^##\s+(.+)$/)?.[1]; body = []; }
    else if (heading) body.push(line);
  }
  finish();
  return rows.sort((a, b) => b.date.localeCompare(a.date)).map(r => r.line);
}

/** Old cases predate the now page. Rebuild a frozen summary solely from this case's frozen
 * whats_new and the latest frozen account reply taken before it; never live data or clock. */
function frozenNowPage(full: any, frozen: Frozen) {
  try {
    const generatedAt = frozen.captures[frozen.captureIndex ?? -1]?.at ?? frozen.asOf, at = Date.parse(generatedAt);
    if (!Number.isFinite(at)) throw new Error();
    const reply = frozen.captures.filter(c => canonicalTool(c.name) === "desk:account" && c.at && Date.parse(c.at) <= at)
      .sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!)).map(frozenJson).filter(Boolean).at(-1);
    if (reply && (!Array.isArray(reply.holdings) || typeof reply.cashPct !== "number" || typeof reply.asOf !== "string" || typeof reply.baseCurrency !== "string"
      || reply.holdings.some((h: any) => typeof h.symbol !== "string" || typeof h.weightPct !== "number" || typeof h.quantity !== "number"))) throw new Error();
    const book = full.book, views = (Array.isArray(book?.first) ? book.first : []).filter((v: any) => !v.truncated && typeof v.now === "string" && typeof v.path === "string");
    const rows: Record<string, any[]> = { labels: [], levels: [], pots: [], plan: [], open: [], rules: [] };
    const fenceErrors: { fence: string; path: string }[] = [];
    for (const view of views) for (const fence of Object.keys(rows)) {
      const parsed = extractFrozenFences(view.now, fence);
      rows[fence]!.push(...parsed.rows);
      if (parsed.error) fenceErrors.push({ fence, path: view.path });
    }
    const absent = book ? (Array.isArray(book.chapters) ? book.chapters : []).filter((c: any) => !views.some((v: any) => v.path === c.path)).length : 0;
    const ideas: Idea[] = [];
    for (const idea of Array.isArray(full.ideasLogged) ? full.ideasLogged : [])
      if (Date.parse(idea.createdAt) <= at && (!idea.amends || ideas.some(i => i.id === idea.amends))) ideas.push(idea);
    const orphans = (Array.isArray(full.ideasLogged) ? full.ideasLogged : []).filter((i: any) => Date.parse(i.createdAt) <= at).length - ideas.length;
    const pageWarnings = [
      !book ? "The Book is not in this frozen whats_new, so labels, sell lines, plan steps, open questions and agreed rules are unavailable."
        : absent ? `${absent} Book chapters are not in this frozen whats_new in full, so their labels, sell lines and plan, open and rules entries are unavailable.` : "",
      book && !rows.rules!.length ? "Decided sections are not in a whats_new payload, so agreed rules are unavailable." : "",
      orphans ? `${orphans} logged ideas amend calls outside the frozen idea window and are left out.` : "",
      "Results dates come only from the frozen next-10-day list.",
    ].filter(Boolean);
    const earnings: Record<string, { date: string; confirmed: boolean }[]> = {};
    for (const r of Array.isArray(full.holdingEarningsNext10d) ? full.holdingEarningsNext10d : [])
      (earnings[r.symbol] ??= []).push({ date: r.reportDate, confirmed: r.dateSource === "issuer" && r.dateStatus === "confirmed" });
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: full.ownerMode?.timeZone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
    const resolved = [...resolveIdeaFamilies(ideas, at).values()];
    const pct = (n: number | null) => n === null ? "unavailable" : `${Number(n.toFixed(1))}%`;
    const holdingLines: string[] = [...pageWarnings, ...fenceErrors.filter(e => e.fence === "labels" || e.fence === "levels").map(e => `Invalid ${e.fence} fence: ${e.path}.`)];
    if (!reply) {
      holdingLines.push("No saved account reading.");
    } else {
      const sorted = [...reply.holdings].filter((h: any) => h.quantity !== 0).sort((a: any, b: any) => b.weightPct - a.weightPct);
      for (const h of sorted) {
        const lbl = rows.labels!.find((l: any) => l?.symbol === h.symbol);
        const match = (i: Idea) => !i.marketWatch && i.symbol === h.symbol && (h.option ? isOptionAction(i) : !isOptionAction(i));
        const ownerIdea = resolved.flatMap(f => f.history.filter(i => match(i) && originOf(i) === "owner" && !f.cancelled))
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
        const call = ownerIdea ? `you, ${ownerIdea.createdAt.slice(0, 10)}: ${ownerIdea.action}, ${clipText(ownerIdea.thesis ?? "", 8, 110)}` : "no checked call";
        const dates = (earnings[h.symbol] ?? []).filter(r => r.date >= today).sort((a, b) => a.date.localeCompare(b.date));
        const next = dates.find(r => r.confirmed) ?? dates[0];
        const resText = `; results ${next ? `${next.date} ${next.confirmed ? "issuer-confirmed" : "estimated"}` : "not saved"}`;
        holdingLines.push(`${h.symbol} (${h.symbol}), ${pct(h.weightPct)}, ${lbl?.label ?? "unlabelled"}; ${call}${resText}.`);
      }
    }
    const limits = [`Cash: ${reply ? pct(reply.cashPct) : "unavailable"}.`];
    const promises: string[] = [];
    for (const s of rows.plan!) if (s?.state === "waiting") promises.push(`${s.date}: ${clipText(String(s.title ?? ""), 8, 95)} [plan].`);
    for (const q of rows.open!) promises.push(`${q.by ?? q.asked ?? "Undated"}: ${clipText(String(q.question ?? ""), 18, 200)} [open].`);
    for (const { head } of resolved.filter(f => !f.cancelled)) {
      if (isOpenIdeaDecision(head, today) && (head.entryNotBefore && head.entryNotBefore >= today || head.entryCondition && !head.entryConditionConfirmed)) {
        promises.push(`${head.entryNotBefore ?? "Undated"}: ${head.symbol} ${head.action} [idea].`);
      }
    }
    const ruleLines = [
      ...rows.rules!.map((r: any) => `${r.date}: ${clipText(String(r.rule ?? ""), 8, 95)} — “${clipText(String(r.words ?? ""), 16, 150)}” [rules]`),
      ...extractOwnerRules(typeof full.ownerContext === "string" ? full.ownerContext : ""),
    ];
    const header = `Generated ${generatedAt} from account reading ${reply ? reply.asOf : "unavailable"}; edits are overwritten.`;
    const fmtSec = (title: string, items: string[]) => `## ${title}\n${items.length ? items.map(r => `- ${r}`).join("\n") : "- None recorded."}`;
    const text = [header, fmtSec("Holdings", holdingLines), fmtSec("Account against limits", limits), fmtSec("Open calls and dated promises", promises), fmtSec("Owner standing rules", ruleLines)].join("\n\n") + "\n";
    return { now: { text, generatedAt }, upgrade: `added for current schema: now = built from frozen whats_new${reply ? ` and account reply of ${reply.asOf}` : " without an account reply"}` };
  } catch {
    return { now: { unavailable: "The now page could not be built from this case's frozen evidence." }, upgrade: "added for current schema: now = unavailable" };
  }
}

/** Old symbol captures predate the Book field. Attach the company's page only from this case's own
 * frozen reads of book/names/<SYMBOL>.md made before the scenario time; edits never count. */
function frozenBookPage(symbol: string, frozen: Frozen) {
  const asOf = Date.parse(frozen.asOf), page = new RegExp(`(?:^|[\\s/'"=])names/${symbol.replace(/[.]/g, "\\.")}\\.md(?![\\w.])`);
  const reads = frozen.captures.flatMap(c => {
    const input = c.arguments ?? {}, at = Date.parse(String(c.at));
    if (!(at <= asOf) || c.response?.isError) return [];
    const target = c.name === "Read" ? String(input.file_path ?? "") : c.name === "Bash" ? String(input.command ?? "") : "";
    if (!/\.oml-desk\/book(?:\/|\b)/.test(target) && !(c.name === "Bash" && /\bcd\s+~?[^\s;&]*\.oml-desk\/book/.test(target))) return [];
    if (!page.test(target) || c.name === "Bash" && /\bsed\s+-i|python|>\s*[^&]|\btee\b|\bmv\b|\bcp\b/.test(target)) return [];
    const text = c.response?.content?.map((block: any) => block?.type === "text" ? block.text : "").join("\n").trim();
    return text ? [`[frozen ${c.name} at ${c.at}: ${target.slice(0, 200)}]\n${text}`] : [];
  });
  return reads.length ? { path: `names/${symbol}.md`, now: reads.join("\n\n"), truncated: true } : undefined;
}

function projectSymbolResponse(args: Record<string, unknown>, response: any, frozen: Frozen) {
  const block = response.content?.[0], symbol = String(args.symbol ?? "").toUpperCase();
  try {
    if (response.content.length !== 1 || block.type !== "text" || !/^[A-Z0-9][A-Z0-9.-]{0,31}$/.test(symbol)) return { response };
    const full = JSON.parse(block.text);
    if (Object.hasOwn(full, "book")) return { response };
    const book = frozenBookPage(symbol, frozen);
    if (!book) return { response };
    full.book = book;
    const text = JSON.stringify(full);
    return { response: { ...response, content: [{ ...block, text }], ...(response.structuredContent ? { structuredContent: full } : {}) },
      projection: { code: "symbol book field", compacted: false, peek: false, error: undefined as string | undefined, schemaUpgrades: ["added for current schema: book = frozen reads of the company's Book page before the scenario time"],
        charactersBefore: block.text.length, charactersAfter: text.length } };
  } catch { return { response }; }
}

/** Apply the live first-read projection without fetching or changing frozen facts.
 * detail bypasses compaction; peek never changes the live session cursor here. */
export function projectReplayResponse(name: string, args: Record<string, unknown>, response: any, frozen: Frozen) {
  if (canonicalTool(name) === "desk:symbol" && !response.isError) return projectSymbolResponse(args, response, frozen);
  if (canonicalTool(name) !== "desk:whats_new" || response.isError) return { response };
  const block = response.content?.[0], text = block?.text ?? "";
  const projection: { code: string; compacted: boolean; peek: boolean; charactersBefore: number; charactersAfter?: number; schemaUpgrades: string[]; error?: string } = {
    code: "current compactWhatsNew", compacted: false, peek: !!args.peek, charactersBefore: text.length, schemaUpgrades: [],
  };
  try {
    if (response.content.length !== 1 || block.type !== "text") throw new Error("Expected one frozen JSON text payload.");
    const full = JSON.parse(text);
    // These sections did not exist in old captures. List every permitted upgrade
    // explicitly; unknown schema gaps fail the harness rather than invent facts.
    for (const field of ["delivery", "deliveryErrors"] as const) {
      if (full.priceWatch && !Object.hasOwn(full.priceWatch, field)) {
        full.priceWatch[field] = [];
        projection.schemaUpgrades.push(`added for current schema: priceWatch.${field} = empty`);
      }
    }
    for (const section of ["alarmDelivery", "alarmReads"] as const) {
      if (!Object.hasOwn(full, section)) {
        // Empty rows enable projection, but cannot certify historical delivery.
        full[section] = { status: "incomplete", errors: ["This section was not captured in the frozen exam evidence."],
          ...(section === "alarmDelivery" ? { invalidRecords: [], integrity: [] } : {}), unresolved: [] };
        projection.schemaUpgrades.push(`added for current schema: ${section} = empty`);
      }
    }
    const ideaUpgrades = new Set<string>();
    if (Array.isArray(full.openIdeas?.ideas)) {
      for (const idea of full.openIdeas.ideas) {
        if (Object.hasOwn(idea, "createdAt")) continue;
        // Copy explicit legacy creation fields only. A price date or nextDate
        // cannot establish when an idea was created; blank means unknown.
        const field = ["at", "created", "created_at"].find(key => Object.hasOwn(idea, key));
        if (field && typeof idea[field] !== "string") throw new Error("Legacy idea creation time must be a string.");
        idea.createdAt = field ? idea[field] : "";
        ideaUpgrades.add(`added for current schema: openIdeas.ideas[].createdAt = ${field ? `from ${field}` : "empty"}`);
      }
    }
    projection.schemaUpgrades.push(...ideaUpgrades);
    if (!Object.hasOwn(full, "now")) {
      const { now, upgrade } = frozenNowPage(full, frozen);
      full.now = now;
      projection.schemaUpgrades.push(upgrade);
    }
    if (!args.detail) {
      const compact = compactWhatsNew(full), output = JSON.stringify(compact);
      projection.compacted = true;
      projection.charactersAfter = output.length;
      return { response: { ...response, content: [{ ...block, text: output }],
        ...(response.structuredContent ? { structuredContent: compact } : {}) }, projection };
    }
    const output = projection.schemaUpgrades.length ? JSON.stringify(full) : text;
    projection.charactersAfter = output.length;
    return { response: projection.schemaUpgrades.length ? { ...response, content: [{ ...block, text: output }],
      ...(response.structuredContent ? { structuredContent: full } : {}) } : response, projection };
  } catch (error) {
    projection.error = error instanceof Error ? error.message : "Incompatible frozen payload.";
    return { response: { isError: true, content: [{ type: "text", text: "Frozen whats_new payload is incompatible with current compactWhatsNew. No judgment comparison is valid." }] }, projection };
  }
}

export async function serveReplay(caseFile: string, catalogFile: string, trace: string, namespace: string) {
  if (!["desk", "coplora"].includes(namespace)) throw new Error("Invalid replay namespace.");
  const c = validateCase(privateRead<ExamCase>(caseFile));
  const catalog = privateRead<any[]>(catalogFile).filter(t => t.namespace === namespace);
  const replay = new Replay(c.captures, catalog);
  const server = new Server({ name: namespace, version: "1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: catalog.map(({ namespace: _, ...tool }) => tool) }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const name = `${namespace}:${request.params.name}`, args = request.params.arguments ?? {};
    const matched = replay.match(name, args);
    const result = projectReplayResponse(name, args, matched.response, { asOf: c.asOf, captures: c.captures, captureIndex: matched.captureIndex });
    // Both replay servers share one trace; serialize its order across processes.
    const lock = `${trace}.lock`; let fd: number | undefined;
    for (let i = 0; i < 500; i++) {
      try { fd = openSync(lock, "wx", 0o600); break; } catch (e: any) { if (e.code !== "EEXIST") throw e; await Bun.sleep(10); }
    }
    if (fd === undefined) throw new Error("Replay trace lock is unavailable.");
    try {
      const order = readFileSync(trace, "utf8").split("\n").filter(Boolean).length + 1;
      appendFileSync(trace, JSON.stringify({ order, name: canonicalTool(name), arguments: args, match: matched.match, evidence: matched.evidence, captureIndex: matched.captureIndex,
        ...(result.projection ? { projection: result.projection } : {}) }) + "\n", { mode: 0o600 });
      const out = openSync(trace, "r+"); try { fsyncSync(out); } finally { closeSync(out); }
    } finally { closeSync(fd); unlinkSync(lock); }
    return result.response;
  });
  await server.connect(new StdioServerTransport());
}
if (import.meta.main) {
  const [caseFile, catalog, trace, namespace] = process.argv.slice(2);
  if (!caseFile || !catalog || !trace || !namespace) throw new Error("Replay requires case, catalog, trace and namespace.");
  await serveReplay(caseFile, catalog, trace, namespace);
}

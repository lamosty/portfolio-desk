import { createHash } from "node:crypto";
import { decodeJournal } from "./idea-journal";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArchiveItem } from "./archive";
import type { Idea } from "./store";

// Stable JSON keys make content dedup independent of append-log field order.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value)!;
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Incremental dependency ingest: preserves every existing index field and never writes a source log.
 * Call after selecting new ideas, before deleting their data copies. Ancestors bypass time/baseline
 * filters but are context only, so restoring them cannot manufacture new model-authored calls.
 */
export function ingestArchiveParents(archiveDir: string) {
  const indexPath = join(archiveDir, "index.jsonl"), before = readFileSync(indexPath, "utf8");
  const rows = before.split("\n").filter((s) => s.trim()).map((s) => JSON.parse(s) as ArchiveItem & Record<string, unknown>);
  const byContent = new Map(rows.filter((r) => r.loggedFields).map((r) => [canonical(r.loggedFields), r]));
  const issues: { sourceRunCopy: string; id: string; reason: string }[] = [];
  const logs = new Map<string, Map<string, Idea[]>>();
  let added = 0, aliasesAdded = 0, skippedNonLogAliases = 0;
  function sourceLog(root: string) {
    if (!logs.has(root)) {
      const file = join(root, "ideas.jsonl"), byId = new Map<string, Idea[]>();
      if (existsSync(file)) for (const idea of decodeJournal(readFileSync(file, "utf8")).ideas) {
        const values = byId.get(idea.id) ?? [];
        if (!values.some((v) => canonical(v) === canonical(idea))) values.push(idea);
        byId.set(idea.id, values);
      }
      logs.set(root, byId);
    }
    return logs.get(root)!;
  }
  // Walk independently per original data directory; run-local IDs are never global identifiers.
  for (const seed of [...rows]) {
    if (!seed.loggedFields?.id || !seed.loggedFields.amends) continue;
    for (const root of new Set([seed.sourceRunCopy, ...(seed.sources ?? []).map((s) => s.sourceRunCopy)])) {
      const aliases = (seed.sources ?? []).filter((s) => s.sourceRunCopy === root);
      // Proof summaries/blinded snapshots are evidence aliases, not the original data dir.
      // Do not search a grouped proof root for an unrelated ideas.jsonl with colliding IDs.
      if (aliases.length && aliases.every((s) => s.path && s.path !== join(root, "ideas.jsonl"))) {
        skippedNonLogAliases++; continue;
      }
      const log = sourceLog(root), visited = new Set([seed.loggedFields.id]);
      let id: string | undefined = seed.loggedFields.amends;
      while (id) {
        if (visited.has(id)) { issues.push({ sourceRunCopy: root, id, reason: "cyclic amendment chain" }); break; }
        visited.add(id);
        const candidates: Idea[] = log.get(id) ?? [];
        if (candidates.length !== 1) {
          issues.push({ sourceRunCopy: root, id, reason: candidates.length ? "ambiguous parent in source log" : "parent/source log missing" }); break;
        }
        const parent: Idea = candidates[0]!, content = canonical(parent), text = content + "\n";
        let row = byContent.get(content);
        const author = parent.model?.trim(), split = author?.indexOf("/") ?? -1;
        const engine = split < 0 ? null : author!.slice(0, split).trim();
        const model = split < 0 ? author || null : author!.slice(split + 1).trim();
        const alias = { path: join(root, "ideas.jsonl"), sourceRunCopy: root, kind: "idea", createdTime: parent.createdAt,
          createdTimeBasis: "logged createdAt", engine, model, metadataBasis: author ? "logged idea.model" : "unknown",
          archiveReason: "full amendment parent chain from the same data directory" };
        if (!row) {
          const sha256 = hash(text), path = join(archiveDir, "objects", sha256.slice(0, 2), sha256);
          mkdirSync(join(archiveDir, "objects", sha256.slice(0, 2)), { recursive: true, mode: 0o700 });
          if (existsSync(path)) {
            if (hash(readFileSync(path, "utf8")) !== sha256) throw new Error("Archive content hash mismatch; ingest stopped.");
          } else writeFileSync(path, text, { mode: 0o600, flag: "wx" });
          row = { kind: "idea", kinds: ["idea"], sha256, path, originalContentPath: path, bytes: Buffer.byteLength(text),
            createdTime: parent.createdAt, createdTimeBasis: "logged createdAt", sourceRunCopy: root, engine, model,
            symbols: [parent.symbol], loggedFields: parent, sources: [], paper: true, dependencyOnly: true,
            recordContext: "amendment ancestor; original baseline context, not an independent archived paper call" };
          rows.push(row); byContent.set(content, row); added++;
        }
        // Keep existing provenance, including declared author metadata and build classifications.
        if (!(row.sources ?? []).some((s) => s.sourceRunCopy === root && s.path === alias.path)) {
          row.sources = [...(row.sources ?? []), alias]; aliasesAdded++;
        }
        id = parent.amends;
      }
    }
  }
  if (added || aliasesAdded) {
    const temporary = `${indexPath}.${process.pid}.tmp`;
    writeFileSync(temporary, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, indexPath);
  }
  return { added, aliasesAdded, skippedNonLogAliases, issues: [...new Map(issues.map((i) => [JSON.stringify(i), i])).values()] };
}

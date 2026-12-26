import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ingestArchiveParents } from "../src/archive-ingest";
import { archiveFixture } from "./fixtures/archive";

test("dependency ingest restores the full original chain across the cutoff, dedups content and preserves run-local grading", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-archive-parent-test-"));
  const client = new Client({ name: "synthetic-parent-test", version: "1" });
  try {
    const { archive, rows } = archiveFixture(dir);
    const a = join(dir, "run-A"), b = join(dir, "run-B");
    for (const root of [a, b]) mkdirSync(root);
    for (const row of rows) row.sourceRunCopy = row.sourceRunCopy === "synthetic-run-B" ? b : a;
    const original = rows.find((r: any) => r.loggedFields?.id === "same-id" && r.sourceRunCopy === a)!;
    const parent = { ...(original.loggedFields as any) }; delete parent.model;
    const middle = { ...parent, id: "old-amendment", amends: "same-id", createdAt: "2026-09-02T12:00:00Z" };
    const child = rows.find((r: any) => r.loggedFields?.id === "stock-amendment")!;
    (child.loggedFields as any).amends = "old-amendment";
    child.sources = [{ sourceRunCopy: a, path: join(a, "ideas.jsonl") }, { sourceRunCopy: join(dir, "proof-root"), path: join(dir, "proof-root/report/ideas.json") }];
    const log = [parent, middle, ...rows.filter((r) => r !== original && r.sourceRunCopy === a && r.loggedFields).map((r) => r.loggedFields)];
    writeFileSync(join(a, "ideas.jsonl"), log.map((i) => JSON.stringify(i)).join("\n") + "\n");
    writeFileSync(join(b, "ideas.jsonl"), rows.filter((r) => r.sourceRunCopy === b && r.loggedFields).map((r) => JSON.stringify(r.loggedFields)).join("\n") + "\n");
    const path = join(archive, "index.jsonl");
    const retained = rows.filter((r) => r !== original);
    writeFileSync(path, retained.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const before = readFileSync(join(a, "ideas.jsonl"), "utf8");
    const result = ingestArchiveParents(archive);
    expect(result.added).toBe(2);
    expect(result.skippedNonLogAliases).toBe(1);
    expect(result.issues).toEqual([{ sourceRunCopy: a, id: "not-in-archive", reason: "parent/source log missing" }]);
    const after = readFileSync(path, "utf8");
    const imported = after.trim().split("\n").map((s) => JSON.parse(s));
    expect(imported.slice(0, retained.length).map(({ sources, ...r }) => r)).toEqual(JSON.parse(JSON.stringify(retained.map(({ sources, ...r }) => r))));
    expect(imported.find((r) => r.loggedFields?.id === "stock-amendment").sources).toEqual(child.sources);
    const ancestors = imported.filter((r) => r.dependencyOnly);
    expect(ancestors.map((r) => r.loggedFields.id)).toEqual(["old-amendment", "same-id"]);
    expect(ancestors.map((r) => r.model)).toEqual([null, null]);
    expect(ancestors.map((r) => r.sourceRunCopy)).toEqual([a, a]);
    expect(ancestors.map((r) => JSON.parse(readFileSync(r.path, "utf8")))).toEqual([middle, parent]);
    const repeated = ingestArchiveParents(archive);
    expect(repeated).toEqual({ added: 0, aliasesAdded: 0, skippedNonLogAliases: 1, issues: result.issues });
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readFileSync(join(a, "ideas.jsonl"), "utf8")).toBe(before);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, DESK_IBKR_CLIENT_ID: "98", IBKR_TWS_PORT: "1" }, stderr: "pipe" }));
    const response = await client.callTool({ name: "scoreboard", arguments: { source: "archive", limit: 20 } });
    expect(response.isError).toBeUndefined();
    const score = JSON.parse((response.content as { text: string }[])[0]!.text);
    expect(score.eligible).toBe(5);
    expect(score.excluded.contextOnly).toBe(2);
    const graded = score.recent.find((g: any) => g.loggedId === "stock-amendment");
    expect(graded.rootId).toBe(ancestors.find((r) => r.loggedFields.id === "same-id").sha256);
    expect(graded.nowPct).toBe(45.5);
    expect(graded.ungraded).toBeUndefined();
    expect(score.summary.byModel["Engine / Model A"].ideas).toBe(3);
    expect(score.summary.byModel["Engine / Model B"].ideas).toBe(2);
    expect(score.summary.byModel.unknown).toBeUndefined();
    expect(score.ungradedReasons["Archive amendment target is missing or ambiguous; excluded from independent returns."]).toBe(1);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test("dependency ingest reports missing, conflicting and cyclic source chains without borrowing another run's IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-archive-parent-test-"));
  try {
    const { archive, rows } = archiveFixture(dir), a = join(dir, "run-A"), b = join(dir, "run-B");
    mkdirSync(a); mkdirSync(b);
    const base = (rows.find((r: any) => r.loggedFields?.id === "same-id")!.loggedFields as any);
    const seeds = ["absent", "duplicate", "cycle"].map((id) => ({ ...rows[0], sha256: id, sourceRunCopy: a, loggedFields: { ...base, id: `seed-${id}`, amends: id } }));
    writeFileSync(join(archive, "index.jsonl"), seeds.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(a, "ideas.jsonl"), [{ ...base, id: "duplicate" }, { ...base, id: "duplicate", thesis: "Conflicting source evidence" }, { ...base, id: "cycle", amends: "seed-cycle" }].map((r) => JSON.stringify(r)).join("\n"));
    writeFileSync(join(b, "ideas.jsonl"), JSON.stringify({ ...base, id: "absent" }));
    const result = ingestArchiveParents(archive);
    expect(result.added).toBe(1);
    expect(result.issues.map((i) => i.reason)).toEqual(["parent/source log missing", "ambiguous parent in source log", "cyclic amendment chain"]);
    expect(result.issues.map((i) => i.sourceRunCopy)).toEqual([a, a, a]);
    const imported = readFileSync(join(archive, "index.jsonl"), "utf8").trim().split("\n").map((s) => JSON.parse(s));
    expect(imported.filter((r) => r.dependencyOnly).map((r) => r.loggedFields.id)).toEqual(["cycle"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

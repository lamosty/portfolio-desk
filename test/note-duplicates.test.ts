import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const root = join(import.meta.dir, ".."), body = "Synthetic research with an unchanged conclusion.";
const note = { title: "Synthetic research", body, job: "research", source: "background" };
function setup(background = true) {
  const dir = mkdtempSync(join(tmpdir(), "desk-note-duplicates-"));
  if (background) writeFileSync(join(dir, "baseline.json"), JSON.stringify({ runId: "00000000-0000-4000-8000-000000000001" }));
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SPY", marketdata: { dailyBudget: 0 } }));
  writeFileSync(join(dir, "clock.txt"), "2026-10-05T04:09:00Z");
  const idea = { createdAt: "2026-10-05T04:00:00Z", source: "background", symbol: "AAA", action: "wait", direction: "long", horizonDays: 30, thesis: "Synthetic research." };
  writeFileSync(join(dir, "ideas.jsonl"), ["one", "two"].map(id => JSON.stringify({ ...idea, id })).join("\n") + "\n");
  return dir;
}
async function connect(dir: string) {
  const client = new Client({ name: "note-duplicates", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/note-duplicates-probe.ts", dir], cwd: root,
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown>) {
  // Revision assertions need the complete metadata rather than a discovery excerpt.
  const result = await client.callTool({ name, arguments: name === "read_notes" ? { ...args, detail: true } : args });
  expect(result.isError).toBeFalsy();
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}
test("public owner instructions retain every timestamp: quiet, active, identical quiet again", async () => {
  const dir = setup(false), client = await connect(dir);
  try {
    const quiet = { title: "Owner mode: quiet until 2026-10-05", body: "Only tell me what needs me today.", source: "interactive", job: "interactive" };
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T06:00:00Z");
    const first = await call(client, "write_note", quiet);
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T07:00:00Z");
    await call(client, "write_note", { ...quiet, title: "Owner mode: active until 2026-10-05", body: "I want an intraday plan today." });
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T08:00:00Z");
    const last = await call(client, "write_note", quiet);
    expect(last.saved).not.toBe(first.saved);
    expect((await call(client, "whats_new", { peek: true })).ownerMode).toMatchObject({ mode: "quiet", until: "2026-10-05", note: { createdAt: "2026-10-05T08:00:00.000Z" } });
    expect((await call(client, "read_notes", { query: "Owner mode:" })).notes).toHaveLength(3);
    // Existing interactive copies must also remain distinct at read time.
    const raw = readFileSync(join(dir, "notes", first.saved), "utf8");
    writeFileSync(join(dir, "notes", "2026-10-05-08-30--existing-quiet.md"), raw.replace("2026-10-05T06:00:00.000Z", "2026-10-05T08:30:00.000Z"));
    expect((await call(client, "read_notes", { query: "Owner mode:" })).notes).toHaveLength(4);
    for (const input of [{ source: "interactive", job: "research" }, { source: "background" }, { source: "background", job: "interactive" }]) {
      const a = await call(client, "write_note", { title: "Synthetic owner decision", body: "Keep this decision dated separately.", ...input });
      const b = await call(client, "write_note", { title: "Synthetic owner decision", body: "Keep this decision dated separately.", ...input });
      expect(b.saved).not.toBe(a.saved);
    }
    expect((await call(client, "read_notes", { query: "Synthetic owner decision", limit: 20 })).notes).toHaveLength(6);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public duplicate saves update metadata across restart without rewriting a note; revised bodies replace the visible report within a run; different jobs stay separate", async () => {
  const dir = setup(); let client = await connect(dir);
  try {
    const first = await call(client, "write_note", { ...note, symbols: ["AAA"], sources: ["https://sources.example/one"], ideaIds: ["one"], model: "Fixture / first" });
    const file = join(dir, "notes", first.saved), original = readFileSync(file, "utf8");
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T04:11:00Z");
    expect(await call(client, "write_note", { ...note, symbols: ["BBB"], sources: ["https://sources.example/two"], ideaIds: ["two"], model: "Fixture / second" })).toEqual({ saved: first.saved, metadataUpdated: true });
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(readdirSync(join(dir, "notes")).filter(f => f.endsWith(".md"))).toEqual([first.saved]);
    await client.close(); client = await connect(dir);
    const rows = (await call(client, "read_notes", {})).notes;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ...note, file: first.saved, createdAt: "2026-10-05T04:09:00.000Z", symbols: ["AAA", "BBB"], sources: ["https://sources.example/one", "https://sources.example/two"], ideaIds: ["one", "two"], model: "Fixture / second", metadataUpdatedAt: "2026-10-05T04:11:00.000Z" });
    const second = await call(client, "write_note", { ...note, body: "Synthetic research with a different conclusion." });
    const third = await call(client, "write_note", { ...note, job: "postclose" });
    expect(second.saved).not.toBe(first.saved); expect(third.saved).not.toBe(second.saved);
    expect((await call(client, "read_notes", {})).notes).toHaveLength(2);
    expect((await call(client, "read_notes", { query: first.saved })).notes[0]).toMatchObject({ file: second.saved, body: "Synthetic research with a different conclusion.", previousFiles: [first.saved] });
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T22:01:00Z"); // The next Berlin day.
    expect((await call(client, "write_note", note)).saved).not.toBe(first.saved);
    expect((await call(client, "read_notes", {})).notes).toHaveLength(3);
    expect(readFileSync(file, "utf8")).toBe(original);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public readers hide existing exact duplicates, union their links and leave both original files intact", async () => {
  const dir = setup(), client = await connect(dir);
  try {
    const first = await call(client, "write_note", { ...note, ideaIds: ["one"] });
    const file = join(dir, "notes", first.saved), original = readFileSync(file, "utf8");
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T04:10:00Z");
    await call(client, "write_note", { ...note, model: "Fixture / earlier update" });
    const duplicate = original.replace("2026-10-05T04:09:00.000Z", "2026-10-05T04:11:00.000Z").replace('ideaIds: ["one"]', 'ideaIds: ["one","two"]').replace("source: background\n", 'source: background\nmodel: "Fixture / later writer"\n');
    const other = join(dir, "notes", "2026-10-05-04-11--synthetic-research.md");
    writeFileSync(other, duplicate);
    const rows = (await call(client, "read_notes", {})).notes;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ file: "2026-10-05-04-11--synthetic-research.md", body, createdAt: "2026-10-05T04:11:00.000Z", ideaIds: ["one", "two"], model: "Fixture / later writer", previousFiles: [first.saved] });
    expect(readFileSync(file, "utf8")).toBe(original); expect(readFileSync(other, "utf8")).toBe(duplicate);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public metadata updates stay draft-local until successful job publication and survive draft removal", async () => {
  const dir = setup(), draft = join(dir, "job-drafts", "synthetic");
  let client: Client | undefined = await connect(dir);
  const operation = (args: string[]) => {
    const result = Bun.spawnSync([process.execPath, "ops/job-run.ts", ...args], { cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "source"), DESK_IBKR_CLIENT_ID: "41" } });
    expect(result.stderr.toString()).toBe(""); expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  try {
    await client.close(); client = undefined;
    mkdirSync(join(dir, "job-drafts")); operation(["prepare", draft]);
    client = await connect(draft);
    const first = await call(client, "write_note", { ...note, ideaIds: ["one"] });
    const original = readFileSync(join(draft, "notes", first.saved), "utf8");
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T04:11:00Z");
    expect(await call(client, "write_note", { ...note, ideaIds: ["two"] })).toEqual({ saved: first.saved, metadataUpdated: true });
    await client.close(); client = await connect(dir);
    expect((await call(client, "read_notes", {})).notes).toEqual([]);
    await client.close(); client = undefined;
    expect(JSON.parse(operation(["publish", draft, dir]))).toEqual(["notes/" + first.saved]);
    expect(existsSync(draft)).toBe(false);
    client = await connect(dir);
    const rows = (await call(client, "read_notes", {})).notes;
    expect(rows).toHaveLength(1); expect(rows[0].ideaIds).toEqual(["one", "two"]);
    expect(readFileSync(join(dir, "notes", first.saved), "utf8")).toBe(original);
  } finally { await client?.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public background revisions use actual job-run identity, resolve earlier links, and preserve each file after publication", async () => {
  const dir = setup(), draft = join(dir, "job-drafts", "first"), secondDraft = join(dir, "job-drafts", "second");
  const operation = (args: string[]) => {
    const result = Bun.spawnSync([process.execPath, "ops/job-run.ts", ...args], { cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "source"), DESK_IBKR_CLIENT_ID: "41" } });
    expect(result.exitCode, result.stderr.toString()).toBe(0); return JSON.parse(result.stdout.toString() || "null");
  };
  const report = { ...note, title: "Post-close 2026-10-05", job: "postclose" };
  let client: Client | undefined;
  try {
    operation(["prepare", draft]);
    expect(JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8")).runId).toBe("00000000-0000-4000-8000-000000000001");
    client = await connect(draft); const saved: string[] = [], original = new Map<string, string>();
    for (const [minute, body] of [["09", "Initial synthetic call."], ["10", "Revised synthetic call."], ["11", "Further synthetic revision."], ["12", "Final synthetic call."]] as const) {
      writeFileSync(join(dir, "clock.txt"), `2026-10-05T04:${minute}:00Z`);
      const result = await call(client, "write_note", { ...report, body }); saved.push(result.saved); original.set(result.saved, readFileSync(join(draft, "notes", result.saved), "utf8"));
    }
    expect(readdirSync(join(draft, "notes")).filter(file => file.endsWith(".md"))).toHaveLength(4);
    expect((await call(client, "read_notes", { query: report.title })).notes).toHaveLength(1);
    expect((await call(client, "whats_new", { peek: true })).notes.map((n: any) => n.file)).toEqual([saved.at(-1)]);
    expect((await call(client, "read_notes", { query: saved.at(-1) })).notes[0].body).toBe("Final synthetic call.");
    await client.close(); client = undefined;
    expect(operation(["publish", draft, dir])).toEqual(["notes/" + saved[3]]); expect(existsSync(draft)).toBe(false);
    const commit: { notes: { file: string; hash: string }[] } = readFileSync(join(dir,"ideas.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line)).find(row=>row.journalKind==="publication_commit");
    expect(commit.notes.filter(n=>n.file.endsWith(".md")).map(n=>n.file).sort()).toEqual([...saved].sort());
    for (const published of commit.notes) expect(published.hash).toBe(createHash("sha256").update(readFileSync(join(dir,"notes",published.file))).digest("hex"));
    rmSync(join(dir, "baseline.json"));
    client = await connect(dir);
    await call(client, "write_note", { title: "Synthetic reference elsewhere", body: "A separate interactive note mentions notes/" + saved[0] + ".", source: "interactive", job: "interactive" });
    for (const file of saved) {
      expect(readFileSync(join(dir, "notes", file), "utf8")).toBe(original.get(file)!);
      expect((await call(client, "read_notes", { query: "notes/" + file })).notes).toMatchObject([{ file: saved[3], body: "Final synthetic call.", createdAt: "2026-10-05T04:12:00.000Z", previousFiles: saved.slice(0, 3) }]);
    }
    await client.close(); client = undefined;
    operation(["prepare", secondDraft]); client = await connect(secondDraft);
    writeFileSync(join(dir, "clock.txt"), "2026-10-05T04:15:00Z");
    const differentRun = await call(client, "write_note", { ...report, body: "Final synthetic call." });
    expect(differentRun.saved).not.toBe(saved[3]); expect(differentRun.metadataUpdated).toBeUndefined();
    expect((await call(client, "read_notes", { query: report.title })).notes).toHaveLength(2);
    await client.close(); client = undefined;
    expect(operation(["publish", secondDraft, dir])).toEqual(["notes/" + differentRun.saved]);
    client = await connect(dir);
    expect((await call(client, "read_notes", { query: report.title })).notes.map((n: any) => [n.createdAt, n.body])).toEqual([["2026-10-05T04:15:00.000Z", "Final synthetic call."], ["2026-10-05T04:12:00.000Z", "Final synthetic call."]]);
  } finally { await client?.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public legacy revision readers require a recorded run and never fold interactive decisions", async () => {
  const dir = setup(); rmSync(join(dir, "baseline.json"));
  const client = await connect(dir);
  try {
    const saved: string[] = [], report = { ...note, title: "Synthetic dated report", job: "postclose" };
    for (const [minute, body] of [["09", "Earlier synthetic report."], ["10", "Latest synthetic report."], ["11", "Latest synthetic report."]] as const) {
      writeFileSync(join(dir, "clock.txt"), `2026-10-05T04:${minute}:00Z`);
      saved.push((await call(client, "write_note", { ...report, body })).saved);
    }
    expect((await call(client, "read_notes", { query: report.title })).notes).toHaveLength(3); // Unknown run means separate notes, even identical bodies.
    const interactive = await call(client, "write_note", { ...report, source: "interactive", body: "Keep this interactive decision dated separately." });
    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(join(dir, "logs/runs.jsonl"), JSON.stringify({ job: "postclose", startedAt: "2026-10-05T04:08:00Z", endedAt: "2026-10-05T04:12:00Z", logFile: "synthetic.log", notePaths: [saved[0], saved[1], interactive.saved].map(file => "notes/" + file) }) + "\n");
    const rows = (await call(client, "read_notes", { query: report.title })).notes;
    expect(rows).toHaveLength(3);
    expect(rows.filter((n: any) => n.source === "background").map((n: any) => [n.file, n.body])).toEqual([[saved[2], "Latest synthetic report."], [saved[1], "Latest synthetic report."]]);
    expect((await call(client, "read_notes", { query: saved[0] })).notes[0]).toMatchObject({ file: saved[1], body: "Latest synthetic report.", previousFiles: [saved[0]] });
    expect((await call(client, "read_notes", { query: interactive.saved })).notes[0]).toMatchObject({ file: interactive.saved, source: "interactive", body: "Keep this interactive decision dated separately." });
    const invalidRun = readFileSync(join(dir, "notes", saved[2]!), "utf8").replace(JSON.stringify(report.title), JSON.stringify("Synthetic incomplete run identity")).replace("source: background\n", 'source: background\nrunId: "not-a-run"\n');
    for (const file of ["invalid-run-a.md", "invalid-run-b.md"]) writeFileSync(join(dir, "notes", file), invalidRun);
    const log = join(dir, "logs/runs.jsonl");
    writeFileSync(log, readFileSync(log, "utf8") + JSON.stringify({ job: "postclose", startedAt: "2026-10-05T04:08:00Z", endedAt: "2026-10-05T04:12:00Z", notePaths: ["notes/invalid-run-a.md", "notes/invalid-run-b.md"] }) + "\n");
    expect((await call(client, "read_notes", { query: "Synthetic incomplete run identity" })).notes).toHaveLength(2);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public background revisions remain ordered when saves share a timestamp, including reverting to an earlier body", async () => {
  const dir = setup(), client = await connect(dir);
  try {
    const first = await call(client, "write_note", { ...note, body: "Initial synthetic conclusion." });
    const second = await call(client, "write_note", { ...note, body: "Second synthetic conclusion." });
    const third = await call(client, "write_note", { ...note, body: "Third synthetic conclusion." });
    const fourth = await call(client, "write_note", { ...note, body: "Initial synthetic conclusion." });
    const rows = (await call(client, "read_notes", { query: note.title })).notes;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ file: fourth.saved, body: "Initial synthetic conclusion.", revision: 4, createdAt: "2026-10-05T04:09:00.000Z" });
    expect(rows[0].previousFiles.sort()).toEqual([first.saved, second.saved, third.saved].sort());
    expect((await call(client, "read_notes", { query: first.saved })).notes[0].file).toBe(fourth.saved);
    expect(readdirSync(join(dir, "notes")).filter(file => file.endsWith(".md"))).toHaveLength(4);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

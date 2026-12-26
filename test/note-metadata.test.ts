import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readBetCards } from "../src/site-data";
import { noteBodyLimit } from "../src/note-fields";
// @ts-expect-error Pure browser renderer has no build step.
import { betCardView } from "../web/js/site-view.js";

// Entirely synthetic data; exercise the MCP schemas as well as persistence and handoff.
async function withDesk(run: (client: Client, dir: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "desk-note-meta-"));
  const dir = join(root, "desk");
  mkdirSync(dir);
  const idea = { id: "local-idea-1", createdAt: "2026-01-01T00:00:00Z", symbol: "TEST", action: "wait", direction: "long", horizonDays: 30, thesis: "Synthetic research only.", source: "background" };
  writeFileSync(join(dir, "ideas.jsonl"), JSON.stringify(idea) + "\n");
  // An idea in a different directory must not satisfy the note's references.
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, "other", "ideas.jsonl"), JSON.stringify({ ...idea, id: "foreign-idea-1" }) + "\n");
  const client = new Client({ name: "note-metadata-test", version: "1.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: dir, IBKR_TWS_PORT: "1", DESK_IBKR_CLIENT_ID: "2" }, stderr: "pipe",
    }));
    await run(client, dir);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBeFalsy();
  return JSON.parse((result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!.text);
}

test("write_note stores optional attribution and idea links separately from prose; read_notes returns them and leaves legacy notes absent", async () => {
  await withDesk(async (client, dir) => {
    const saved = await call(client, "write_note", {
      title: "Synthetic decision", body: "Hold the synthetic instrument while research is unfinished.",
      model: "Codex / synthetic-model", job: "postclose", persona: 'Skeptic: "valuation"\npatient investor', ideaIds: ["local-idea-1"],
    });
    const front = readFileSync(join(dir, "notes", saved.saved), "utf8");
    expect(front).toContain('model: "Codex / synthetic-model"\n');
    expect(front).toContain('job: "postclose"\n');
    expect(front).toContain('persona: "Skeptic: \\"valuation\\"\\npatient investor"\n');
    expect(front).toContain('ideaIds: ["local-idea-1"]\n');
    const note = (await call(client, "read_notes", { query: "Synthetic decision" })).notes[0];
    expect(note).toMatchObject({ model: "Codex / synthetic-model", job: "postclose", persona: 'Skeptic: "valuation"\npatient investor', ideaIds: ["local-idea-1"], body: "Hold the synthetic instrument while research is unfinished." });
    writeFileSync(join(dir, "notes", "2020-01-01--legacy.md"), '---\ntitle: "Legacy research"\ncreatedAt: 2020-01-01T00:00:00Z\nsource: background\nsymbols: []\nsources: []\n---\nNo attribution was recorded.\n');
    const legacy = (await call(client, "read_notes", { query: "Legacy research" })).notes[0];
    for (const key of ["model", "job", "persona", "ideaIds", "betCardChoice"]) expect(Object.hasOwn(legacy, key)).toBe(false);
  });
}, 30000);

test("whats_new returns note metadata even when the report body is clipped and permits empty optional values", async () => {
  await withDesk(async (client) => {
    const body = "This is synthetic research. ".repeat(170).trim();
    await call(client, "write_note", { title: "Synthetic long report", body, source: "background", model: "Codex / synthetic-model", job: "persona", persona: "Countercase", ideaIds: ["local-idea-1"] });
    const handoff = await call(client, "whats_new", { peek: true, since: "2020-01-01T00:00:00Z" });
    expect(handoff.notes[0]).toMatchObject({ title: "Synthetic long report", source: "background", job: "persona" });
    const note = handoff.notes[0];
    expect(note.body).toBeUndefined();
    expect(handoff.projection.detail).toContain("read_notes(query=file)");
    const retrieved = (await call(client, "read_notes", { query: note.file })).notes[0];
    const attribution = { model: "Codex / synthetic-model", job: "persona", persona: "Countercase", ideaIds: ["local-idea-1"] };
    expect(retrieved).toMatchObject({ body, ...attribution });
    const detailed = await call(client, "whats_new", { peek: true, since: handoff.since, detail: true });
    expect(detailed.notes.find((n: { file: string }) => n.file === note.file)).toMatchObject({ body, ...attribution });
    await call(client, "write_note", { title: "Empty optional attribution", body: "This note has deliberately empty attribution.", model: "", job: "interactive", persona: "", ideaIds: [] });
    expect((await call(client, "read_notes", { query: "Empty optional attribution" })).notes[0]).toMatchObject({ model: "", job: "interactive", persona: "", ideaIds: [] });
  });
}, 30000);

test("write_note rejects unknown and foreign idea IDs plainly before writing a note", async () => {
  await withDesk(async (client) => {
    const result = await client.callTool({ name: "write_note", arguments: { title: "Invalid references", body: "This report must not be saved with invalid references.", ideaIds: ["local-idea-1", "foreign-idea-1", "missing-idea-2"] } });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toBe("Error: Unknown ideaIds: foreign-idea-1, missing-idea-2");
    expect(await call(client, "read_notes", {})).toEqual({ notes: [] });
  });
}, 30000);

test("note attribution accepts the actual angles job name", async () => {
  await withDesk(async (client) => {
    await call(client, "write_note", { title: "Synthetic angles", body: "The synthetic angle adds a useful comparison.", model: "Codex / synthetic-model", job: "angles", persona: "wildcard", ideaIds: ["local-idea-1"] });
    expect((await call(client, "read_notes", { query: "Synthetic angles" })).notes[0]).toMatchObject({ job: "angles", ideaIds: ["local-idea-1"], body: "The synthetic angle adds a useful comparison." });
  });
}, 30000);

test("interactive card choices preserve the owner's words and history, compose only in the reader, and render as statements", async () => {
  await withDesk(async (client, dir) => {
    const cardAt = "2026-10-20T18:00:00Z";
    const card = { status: "computed", symbol: "TEST", timestamp: cardAt, horizon: "2026-11-20", lean: { action: "dont-buy", reason: "Synthetic weak cash evidence." },
      marketOdds: { belowExitPct: 20, betweenPct: 50, aboveTargetPct: 30 } };
    const archive = JSON.stringify(card) + "\n"; writeFileSync(join(dir, "bet-cards.jsonl"), archive);
    const plain = readBetCards(dir).cards[0]!;
    expect(plain).not.toHaveProperty("ownerChoice");
    expect(String(betCardView(plain))).not.toMatch(/You said:|You did|undefined|NaN/);
    const betCardChoice = { cardAt, symbol: "TEST", choice: "bought", choiceAt: "2026-10-21T12:00:00Z" };
    const body = 'Owner: "I bought two Firvale shares after reviewing this card."';
    const first = await call(client, "write_note", { title: "Synthetic owner choice", body, source: "interactive", betCardChoice });
    const firstBytes = readFileSync(join(dir, "notes", first.saved), "utf8");
    expect(firstBytes).toContain(`betCardChoice: ${JSON.stringify(betCardChoice)}\n`);
    expect((await call(client, "read_notes", { query: first.saved })).notes[0]).toMatchObject({ body, betCardChoice });
    expect((await call(client, "whats_new", { peek: true, detail: true, since: "2020-01-01" })).notes[0]).toMatchObject({ body, betCardChoice });
    const bought = readBetCards(dir).cards[0]!;
    expect(bought).toMatchObject({ ownerChoice: { ...betCardChoice, basis: "owner-stated", noteFile: first.saved } });
    const rendered = String(betCardView(bought));
    expect(rendered).toContain("You said: Bought");
    expect(rendered).toContain("execution is confirmed separately in account fills");
    expect(rendered).not.toMatch(/You did|Owner agreed|confirmed purchase/i);
    const second = await call(client, "write_note", { title: "Synthetic owner choice", body: 'Owner: "I am leaving that card pending now."',
      betCardChoice: { ...betCardChoice, choice: "pending", choiceAt: "2026-10-21T12:05:00Z" } });
    // Recording an older statement later does not supersede the later choice time.
    await call(client, "write_note", { title: "Synthetic earlier statement", body: 'Owner: "Earlier I skipped it."',
      source: "interactive", betCardChoice: { ...betCardChoice, choice: "skipped", choiceAt: "2026-10-21T11:00:00Z" } });
    const composed = readBetCards(dir).cards[0]!;
    expect(composed).toMatchObject({ ownerChoice: { choice: "pending", noteFile: second.saved }, ownerChoiceHistory: [{ choice: "pending" }, { choice: "bought" }, { choice: "skipped" }] });
    expect(String(betCardView(composed))).toContain("You said: Pending");
    expect((await call(client, "read_notes", { query: first.saved })).notes[0].body).toBe(body);
    expect(readFileSync(join(dir, "notes", first.saved), "utf8")).toBe(firstBytes);
    expect(readFileSync(join(dir, "bet-cards.jsonl"), "utf8")).toBe(archive);
    const ideas = readFileSync(join(dir, "ideas.jsonl"), "utf8");
    expect(ideas).not.toMatch(/ownerAgreement|betCardChoice|orderIntent/);
  });
}, 30000);

test("card choices reject background, empty words, missing, ambiguous and incomplete archive references before saving", async () => {
  await withDesk(async (client, dir) => {
    const card = { status: "computed", symbol: "TEST", timestamp: "2026-10-20T18:00:00Z" };
    const input = { title: "Synthetic rejected choice", body: 'Owner: "I skipped this one."', source: "interactive",
      betCardChoice: { cardAt: card.timestamp, symbol: card.symbol, choice: "skipped", choiceAt: "2026-10-21T12:00:00Z" } };
    const reject = async (args: Record<string, unknown>, message: string) => {
      const result = await client.callTool({ name: "write_note", arguments: args });
      expect(result.isError).toBe(true);
      expect((result.content as { text: string }[])[0]!.text).toContain(`Bet card choice: ${message}`);
      expect((await call(client, "read_notes", {})).notes).toEqual([]);
    };
    await reject(input, "card not found");
    writeFileSync(join(dir, "bet-cards.jsonl"), JSON.stringify(card) + "\n");
    await reject({ ...input, source: "background", job: "research" }, "only interactive notes");
    await reject({ ...input, body: " ".repeat(12) }, "note body must carry the owner's words");
    await reject({ ...input, betCardChoice: { ...input.betCardChoice, symbol: "OTHER" } }, "card not found");
    await reject({ ...input, betCardChoice: { ...input.betCardChoice, cardAt: "2026-10-20T19:00:00Z" } }, "card not found");
    for (const value of [{ ...input.betCardChoice, choice: "agreed" }, { ...input.betCardChoice, choiceAt: "2026-10-21" }, { ...input.betCardChoice, ownerAgreement: true }]) {
      expect((await client.callTool({ name: "write_note", arguments: { ...input, betCardChoice: value } })).isError).toBe(true);
      expect((await call(client, "read_notes", {})).notes).toEqual([]);
    }
    writeFileSync(join(dir, "bet-cards.jsonl"), (JSON.stringify(card) + "\n").repeat(2));
    await reject(input, "ambiguous card reference");
    writeFileSync(join(dir, "bet-cards.jsonl"), JSON.stringify(card) + "\nmalformed tail");
    await reject(input, "archive incomplete or unreadable");
    writeFileSync(join(dir, "notes", "synthetic-background.md"), `---\ntitle: Synthetic background choice\ncreatedAt: 2026-10-21T12:00:00Z\nsource: background\nsymbols: []\nsources: []\nbetCardChoice: ${JSON.stringify(input.betCardChoice)}\n---\nThis background note cannot record owner authority.\n`);
    expect((await call(client, "read_notes", { query: "synthetic-background.md" })).notes[0]).not.toHaveProperty("betCardChoice");
  });
}, 30000);

test("optional site judgments round-trip through MCP, frontmatter, revisions and compact whats_new", async () => {
  await withDesk(async (client, dir) => {
    writeFileSync(join(dir, "baseline.json"), JSON.stringify({ runId: "00000000-0000-4000-8000-000000000001" }));
    const xItems = [{ handle: "@synthetic", record: "Record is unknown.", said: "Results could change the cash outlook.", verdict: "Wait for reported cash.", tag: "changes-nothing", symbol: "TEST" }];
    const input = { title: "Synthetic site judgments", body: "Results could change the cash outlook. ".repeat(100), source: "background", job: "xread", bookImpact: "none", headline: "The cash plan stays unchanged.", xItems };
    const saved = await call(client, "write_note", input);
    const original = readFileSync(join(dir, "notes", saved.saved), "utf8");
    expect(original).toContain('bookImpact: "none"\n');
    expect(original).toContain('headline: "The cash plan stays unchanged."\n');
    expect(original).toContain('xItems: [{"handle":"@synthetic"');
    expect((await call(client, "read_notes", { query: saved.saved })).notes[0]).toMatchObject({ bookImpact: "none", headline: input.headline, xItems });
    const updated = await call(client, "write_note", { ...input, bookImpact: "needs-you", headline: "Choose the next step.", xItems: [{ ...xItems[0], tag: "needs-you" }] });
    expect(updated).toMatchObject({ saved: saved.saved, metadataUpdated: true });
    expect(readFileSync(join(dir, "notes", saved.saved), "utf8")).toBe(original);
    expect((await call(client, "whats_new", { peek: true, since: "2020-01-01" })).notes[0]).toMatchObject({ bookImpact: "needs-you", headline: "Choose the next step.", xItemsCount: 1 });
    expect((await call(client, "whats_new", { peek: true, detail: true, since: "2020-01-01" })).notes[0]).toMatchObject({ bookImpact: "needs-you", xItems: [{ ...xItems[0], tag: "needs-you" }] });
    const cleared = await call(client, "write_note", { ...input, xItems: [] });
    expect((await call(client, "read_notes", { query: cleared.saved })).notes[0].xItems).toEqual([]);
    const legacy = await call(client, "write_note", { title: "Synthetic optional absence", body: "Research remains valid without site fields." });
    const absent = (await call(client, "read_notes", { query: legacy.saved })).notes[0];
    for (const field of ["bookImpact", "headline", "xItems"]) expect(absent).not.toHaveProperty(field);
    for (const invalid of [{ bookImpact: "trade" }, { headline: "Two\nlines" }, { xItems: [{ ...xItems[0], tag: "approved" }] }, { xItems: [{ ...xItems[0], handle: "not a handle" }] }]) {
      const result = await client.callTool({ name: "write_note", arguments: { title: "Invalid site fields", body: "This should not be saved.", ...invalid } });
      expect(result.isError).toBe(true);
    }
  });
}, 30000);

test("public notes round-trip 100000 characters and refuse oversized bodies with their size and limit", async () => {
  await withDesk(async (client, dir) => {
    const end = "END OF SYNTHETIC REPORT", body = "x".repeat(noteBodyLimit - end.length) + end;
    const descriptor = (await client.listTools()).tools.find(t => t.name === "write_note")!;
    expect(descriptor.inputSchema.properties?.body).toMatchObject({ minLength: 10, maxLength: noteBodyLimit });
    await call(client, "write_note", { title: "Synthetic full morning report", body, symbols: Array.from({ length: 20 }, (_, i) => `TEST${i}`), sources: Array.from({ length: 20 }, (_, i) => `https://sources.example/${i}`), source: "background", job: "premarket" });
    expect((await call(client, "read_notes", { query: "Synthetic full morning report", detail: true })).notes[0].body).toBe(body);
    const oversized = await client.callTool({ name: "write_note", arguments: { title: "Oversized synthetic note", body: body + "x" } });
    expect(oversized.isError).toBe(true);
    const error = (oversized.content as { text: string }[])[0]!.text;
    expect(error).toContain(String(noteBodyLimit + 1));
    expect(error).toContain(String(noteBodyLimit));
    expect((await call(client, "read_notes", { query: "Oversized synthetic note" })).notes).toEqual([]);
    for (const invalid of [{ symbols: Array(21).fill("TEST") }, { sources: Array(21).fill("https://sources.example/") }]) {
      expect((await client.callTool({ name: "write_note", arguments: { title: "Too much synthetic data", body: "Synthetic body.", ...invalid } })).isError).toBe(true);
    }
    await client.close();
    const child = Bun.spawn([process.execPath, "test/fixtures/note-length-web-probe.ts", dir], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: join(dir, ".."), DESK_IBKR_CLIENT_ID: "41" }, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text(), errors = await new Response(child.stderr).text();
    expect(errors).toBe(""); expect(await child.exited).toBe(0);
    expect(JSON.parse(output)).toEqual({ status: 200, length: noteBodyLimit, tail: "END OF SYNTHETIC REPORT", renderedTail: true });
  });
}, 30000);

test("multi-symbol ladder views persist and update metadata without changing the research body", async () => {
  await withDesk(async (client, dir) => {
    writeFileSync(join(dir, "baseline.json"), JSON.stringify({ runId: "00000000-0000-4000-8000-000000000001" }));
    const numeric = { symbol: "TEST", expectedReturnPct: 8, evidenceDate: "2031-01-01", horizon: "2032-01-01", lossAtExitPct: 20, lossKind: "scenario",
      returnParts: [{ label: "Synthetic growth", pct: 10, basis: "model" }, { label: "Downside case", pct: -2, basis: "scenario" }] };
    const cash = { ...numeric, symbol: "CASH", lossAtExitPct: 0, lossKind: "exit" };
    const draft = { title: "Synthetic combined check", body: "The same research checks two synthetic uses of capital.", source: "background", job: "results-check", symbols: ["TEST", "CASH"] };
    const saved = await call(client, "write_note", { ...draft, ladderView: [numeric, cash] });
    const original = readFileSync(join(dir, "notes", saved.saved), "utf8");
    expect((await call(client, "read_notes", { query: saved.saved })).notes[0]).toMatchObject({ body: draft.body, ladderView: [numeric, cash] });
    const withdrawn = { symbol: "TEST", status: "withdrawn", reason: "Synthetic forecast no longer supported" };
    const updated = await call(client, "write_note", { ...draft, ladderView: [withdrawn, cash] });
    expect(updated).toMatchObject({ saved: saved.saved, metadataUpdated: true });
    expect(readFileSync(join(dir, "notes", saved.saved), "utf8")).toBe(original);
    expect((await call(client, "read_notes", { query: saved.saved })).notes[0]).toMatchObject({ body: draft.body, ladderView: [withdrawn, cash] });
    for (const ladderView of [[], [numeric, numeric], Array.from({ length: 13 }, (_, i) => ({ ...numeric, symbol: `TEST${i}` }))]) {
      expect((await client.callTool({ name: "write_note", arguments: { title: "Rejected synthetic views", body: draft.body, ladderView } })).isError).toBe(true);
    }
    expect((await call(client, "read_notes", { query: "Rejected synthetic views" })).notes).toEqual([]);
  });
}, 30000);

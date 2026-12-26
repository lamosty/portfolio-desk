import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyAgreementsStore, initAgreements, writeAgreements, AGREEMENTS_FILE, AGREEMENTS_HISTORY_FILE, type AgreementsStore } from "../../src/agreements";
import { readEventState, runEventPoll } from "../../src/event-watch";
import { saveLevelJson } from "../../src/level-watch";
import { resetHttpFixture } from "./http-state";

const root = process.env.DESK_DATA_DIR!;
mkdirSync(process.env.DESK_HTTP_STATE_DIR!, { recursive: true });
const event = { id: "quillmark-registration", type: "sec_registration" as const, company: "Quillmark PBC", note: "Review the public filing.", until: "2027-12-31", tag: "desk" as const };
let rev = 0;
const writeEvents = (events: AgreementsStore["events"]) => {
  const stamped = events.map(e => ({ ...e, tag: (e.tag ?? "desk") as "desk" | "owner" }));
  if (rev === 0) {
    const store = emptyAgreementsStore("2026-10-24T09:00:00Z");
    store.events = stamped;
    initAgreements(root, store, { actor: "test", source: "probe", now: "2026-10-24T09:00:00Z" });
    rev = 1;
  } else {
    writeAgreements(root, cur => ({ ...cur, events: stamped }), {
      expectedRevision: rev, actor: "test", op: "replace", id: `ev-${rev}`, source: "probe", now: "2026-10-24T09:01:00Z",
    });
    rev++;
  }
};
void AGREEMENTS_FILE; void AGREEMENTS_HISTORY_FILE; void rmSync; void readFileSync; void writeFileSync;
const hit = (name = "Quillmark PBC", form = "S-1", filed = "2026-10-24") => ({ _source: {
  form, file_date: filed, display_names: [`${name} (SYNTH) (CIK 0000999999)`], ciks: ["0000999999"], adsh: "0000999999-26-000001",
} });
let hits = [hit()], failure = "", requests: { url: string; headers: Record<string, string> }[] = [];
const sent: string[] = [];
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, headers: Object.fromEntries(new Headers(init?.headers)) });
  assert.equal(new URL(url).origin, "https://efts.sec.gov");
  if (failure === "http") return new Response("Synthetic unavailable", { status: 503 });
  if (failure === "network") throw new Error("Synthetic network failure");
  if (failure === "json") return new Response("not json");
  if (failure === "shape") return Response.json({ hits: {} });
  if (failure === "timeout") return Response.json({ timed_out: true, hits: { hits: [] } });
  return Response.json({ hits: { hits } });
}, { preconnect() { throw new Error("No preconnect"); } }) as typeof fetch;
const start = Date.parse("2026-10-24T09:00:00Z");
const poll = (now = start, send = true) => runEventPoll({ root, now, signal: new AbortController().signal,
  send: async (channel, notice) => {
    assert.equal(channel, "lead"); assert.equal(notice.channels.telegram, "suppressed");
    assert.equal(readEventState(root).notices[0]!.channels.lead, "uncertain");
    if (!send) throw new Error("Synthetic unknown outcome");
    sent.push(notice.text); return "accepted";
  } });
writeEvents([event]);
const mode = process.argv[2];
if (mode === "match") {
  hits = [hit("QUILLMARK, PBC.")];
  assert.deepEqual((await poll()).errors, []);
  const text = `Quillmark PBC filed a public S-1 on EDGAR on 2026-10-24; the roadshow can start 15 days later at the earliest. https://www.sec.gov/Archives/edgar/data/999999/000099999926000001/0000999999-26-000001-index.html ${event.note}`;
  assert.deepEqual(sent, [text]);
  await poll();
  hits = [hit("Quillmark PBC", "S-1/A", "2026-10-25")];
  await poll(start + 864e5);
  writeEvents([]); await poll(start + 864e5);
  writeEvents([{ ...event, note: "A revised reason." }]); await poll(start + 864e5);
  assert.equal(sent.length, 1); assert.equal(readEventState(root).notices.length, 1);
  assert.equal(requests.length, 4);
  const query = new URL(requests[0]!.url).searchParams;
  assert.equal(query.get("q"), '"Quillmark PBC"'); assert.equal(query.get("forms"), "S-1,F-1,S-1/A,F-1/A");
  assert.equal(query.get("startdt"), "2026-10-24");
  // SEC_USER_AGENT also holds a synthetic person and private address; secFetch's
  // public-only identity must send the public contact and neither of those.
  for (const request of requests) {
    assert.equal(request.headers["user-agent"], "oml-desk/1.2 (private market research; research@example.test)");
    assert(!/private@private\.test|Synthetic Person/.test(JSON.stringify(request.headers)));
  }
} else if (mode === "exclude") {
  hits = [hit("Quillmark PBC Mar 2026 a Series of QMF LLC"), hit("Harbor Quillmark Series I a Series of Harbor Quillmark LLC"),
    hit("NV Quillmark LP"), hit("NORTHWIND FERRY CORP"), hit("Pastel Inc."), hit("Quillmark PBC", "S-1", "2026-10-23")];
  assert.deepEqual((await poll()).errors, []); assert.equal(sent.length, 0);
  assert.equal(readEventState(root).registrations![0]!.armed, "2026-10-24");
  // Removing the row and re-adding it must not move the first-armed cutoff.
  writeEvents([]); await poll(start + 864e5); writeEvents([event]);
  hits = [hit("Quillmark PBC", "F-1", "2026-10-24")];
  await poll(start + 2 * 864e5);
  assert.equal(sent.length, 1); assert(sent[0]!.includes("public F-1"));
} else if (mode === "failure") {
  for (failure of ["http", "network", "json", "shape", "timeout"]) {
    resetHttpFixture();
    const status = await poll(); assert.equal(status.errors.length, 1); assert.equal(sent.length, 0);
    assert.equal(JSON.parse(readFileSync(join(root, "event-watch-status.json"), "utf8")).errors.length, 1);
  }
  failure = "";
  for (const invalid of [{}, { ...hit()._source, adsh: "not-an-accession" }, { ...hit()._source, ciks: [] },
    { ...hit()._source, display_names: [123] }, { ...hit()._source, file_date: "2026-02-30" }]) {
    hits = [{ _source: invalid } as ReturnType<typeof hit>];
    assert.equal((await poll()).errors.length, 1); assert.equal(sent.length, 0);
  }
  hits = [hit()]; assert.deepEqual((await poll()).errors, []); assert.equal(sent.length, 1);
  assert.equal(readEventState(root).registrations![0]!.armed, "2026-10-24");
} else if (mode === "receipts") {
  await poll(start, false); await poll();
  assert.equal(sent.length, 0); assert.equal(readEventState(root).notices[0]!.channels.lead, "uncertain");
  const state = readEventState(root); state.notices[0]!.channels = { telegram: "pending", lead: "sending" };
  saveLevelJson(root, "event-watch-state.json", state); await poll();
  assert.equal(readEventState(root).notices[0]!.channels.telegram, "suppressed"); assert.equal(sent.length, 0);
} else if (mode === "corrupt") {
  writeFileSync(join(root, "event-watch-state.json"), JSON.stringify({ version: 1, notices: [], registrations: [{ id: event.id, company: event.company, armed: "bad" }] }));
  assert.equal((await poll()).errors.length, 1); assert.equal(requests.length, 0); assert.equal(sent.length, 0);
} else throw new Error("Unknown fixture mode");
console.log("ok");

import { filingUrl, secFetch } from "./data/sec";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { ownedText } from "./idea-journal";
import { localClock, saveLevelJson, type ChannelState } from "./level-watch";
import { loadEventsForWatch } from "./store-readers";
import type { SourcedEvent } from "./agreement-types";

type RegistrationFiling = { form: string; filed: string; accession: string; cik: string };
export type EventNotice = { id: string; triggerId: string; revision: string; title: string; text: string; channels: { telegram: ChannelState; lead: ChannelState };
  type: "sec_registration"; filing: RegistrationFiling };
export type EventState = { version: 1; notices: EventNotice[]; registrations?: { id: string; company: string; armed: string }[] };
const validDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const revision = ({ sources: _, ...event }: SourcedEvent) => JSON.stringify(event);
export const noticeId = (triggerId: string, title: string) => JSON.stringify([triggerId, title]);
export type { BookEvent, SourcedEvent } from "./agreement-types";

const registrationForms = ["S-1", "F-1", "S-1/A", "F-1/A"];
const normalizedCompany = (name: string) => name.replace(/[,.]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
const filerName = (display: string) => normalizedCompany(display.replace(/\s*\(CIK\s+\d+\)\s*$/i, "").replace(/\s*\([A-Z0-9. :/-]+\)\s*$/i, ""));
const validRegistration = (f: RegistrationFiling) => f && registrationForms.includes(f.form) && validDate(f.filed)
  && typeof f.accession === "string" && /^\d{10}-\d{2}-\d{6}$/.test(f.accession)
  && typeof f.cik === "string" && /^\d{1,10}$/.test(f.cik) && Number(f.cik) > 0;

/** Search mentions broadly, then require the actual filer, never an SPV or a quoted company. */
async function fetchRegistration(company: string, armed: string, day: string, signal: AbortSignal) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const url = new URL("https://efts.sec.gov/LATEST/search-index");
  url.searchParams.set("q", `"${company.replace(/["\\]/g, "\\$&")}"`);
  url.searchParams.set("forms", registrationForms.join(","));
  url.searchParams.set("dateRange", "custom"); url.searchParams.set("startdt", armed); url.searchParams.set("enddt", day);
  const response = await secFetch(url.href, { signal: bounded, deadline: Date.now() + 20_000, claim() {}, publicIdentityOnly: true });
  if (!response.ok) throw new Error("SEC search unavailable.");
  const data = await response.json(); bounded.throwIfAborted();
  if (!data || data.error || data.timed_out === true || !data.hits || !Array.isArray(data.hits.hits)) throw new Error("Invalid SEC search.");
  const filings: RegistrationFiling[] = [];
  for (const hit of data.hits.hits) {
    const s = hit?._source;
    if (!s || !registrationForms.includes(s.form) || !validDate(s.file_date)
      || !Array.isArray(s.display_names) || !s.display_names.length || !s.display_names.every((n: unknown) => typeof n === "string" && n.trim())
      || !Array.isArray(s.ciks) || s.ciks.length !== s.display_names.length
      || !s.ciks.every((c: unknown) => typeof c === "string" && /^\d{1,10}$/.test(c) && Number(c) > 0)
      || typeof s.adsh !== "string" || !/^\d{10}-\d{2}-\d{6}$/.test(s.adsh)) throw new Error("Invalid SEC search hit.");
    const index = s.display_names.findIndex((n: string) => filerName(n) === normalizedCompany(company));
    if (index < 0 || s.file_date < armed || s.file_date > day) continue;
    filings.push({ form: s.form, filed: s.file_date, accession: s.adsh, cik: s.ciks[index] });
  }
  return filings.sort((a, b) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession))[0];
}

export function readEventState(root: string): EventState {
  const path = join(root, "event-watch-state.json");
  try { lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, notices: [] }; throw e; }
  const state: EventState = JSON.parse(ownedText(path));
  const states: ChannelState[] = ["pending", "sending", "accepted", "accepted_without_reply_link", "failed", "uncertain", "suppressed"];
  if (!state || state.version !== 1 || !Array.isArray(state.notices)) throw new Error("Invalid event watcher state.");
  const ids = new Set<string>();
  if (state.registrations !== undefined) {
    if (!Array.isArray(state.registrations)) throw new Error("Invalid registration state.");
    const armedIds = new Set<string>();
    for (const r of state.registrations) {
      if (!r || typeof r.id !== "string" || !r.id.trim() || armedIds.has(r.id)
        || typeof r.company !== "string" || !r.company.trim() || r.company.length > 120 || !validDate(r.armed)) throw new Error("Invalid registration state.");
      armedIds.add(r.id);
    }
  }
  for (const n of state.notices) {
    if (!n || typeof n.triggerId !== "string" || !n.triggerId.trim() || typeof n.title !== "string" || !n.title.trim()
      || n.id !== noticeId(n.triggerId, n.title) || ids.has(n.id) || typeof n.revision !== "string"
      || typeof n.text !== "string" || !n.text.trim() || !n.channels || !states.includes(n.channels.telegram) || !states.includes(n.channels.lead)) throw new Error("Invalid event watcher notice.");
    if (n.type !== "sec_registration" || !validRegistration(n.filing)) throw new Error("Invalid registration notice.");
    ids.add(n.id);
    for (const channel of ["telegram", "lead"] as const) if (n.channels[channel] === "sending") n.channels[channel] = "uncertain";
  }
  return state;
}

export type EventPollOptions = {
  root: string; bookRoot?: string; now: number; signal: AbortSignal;
  send: (channel: "telegram" | "lead", notice: EventNotice, signal: AbortSignal) => Promise<"accepted" | "accepted_without_reply_link" | "failed" | "uncertain">;
};
export async function runEventPoll(o: EventPollOptions) {
  const loaded = loadEventsForWatch(undefined, o.root), day = localClock(o.now).day;
  const active = loaded.events.filter(e => day <= e.until);
  const status = { asOf: new Date(o.now).toISOString(), events: active.length, errors: loaded.errors,
    delivery: [] as { id: string; channels: EventNotice["channels"] }[] };
  const finish = () => { saveLevelJson(o.root, "event-watch-status.json", status); return status; };
  let state: EventState;
  try { state = readEventState(o.root); }
  catch { status.errors.push({ path: "event-watch-state.json", block: 0, message: "Event state unreadable or invalid; retained unchanged. No dispatch attempted." }); return finish(); }
  // Save crash-left sending as uncertain before any network operation; never replay it.
  // Events are research, outside the owner's agreed phone-notice routes. Retain
  // old receipts, and explicitly suppress pending Telegram work without faking delivery.
  for (const notice of state.notices) if (notice.channels.telegram === "pending") notice.channels.telegram = "suppressed";
  // Retain the first observed day across edits, removals and failed searches. EDGAR
  // exposes filing dates, not an intraday filing time, so this cutoff is date-based.
  for (const e of active) {
    state.registrations ??= [];
    if (!state.registrations.some(r => r.id === e.id)) state.registrations.push({ id: e.id, company: e.company, armed: day });
  }
  saveLevelJson(o.root, "event-watch-state.json", state);
  const deliveries = () => { status.delivery = state.notices.filter(n => Object.values(n.channels).some(s => s !== "accepted" && s !== "suppressed")).map(n => ({ id: n.id, channels: n.channels })); };
  const failedRegistrations = new Set<string>();
  for (const e of active) {
    try {
      const armed = state.registrations!.find(r => r.id === e.id)!.armed;
      const filing = await fetchRegistration(e.company, armed, day, o.signal);
      // The event, rather than accession or amendment, is the one-shot identity.
      if (!filing || state.notices.some(n => n.triggerId === e.id)) continue;
      const link = filingUrl(filing.cik, { ...filing, doc: `${filing.accession}-index.html` });
      state.notices.push({ id: noticeId(e.id, e.company), triggerId: e.id, revision: revision(e), title: e.company,
        type: "sec_registration", filing,
        text: `${e.company} filed a public ${filing.form} on EDGAR on ${filing.filed}; the roadshow can start 15 days later at the earliest. ${link} ${e.note}`.replace(/[\r\n]+/g, " "),
        channels: { telegram: "suppressed", lead: "pending" } });
    } catch {
      failedRegistrations.add(e.id);
      status.errors.push({ path: e.sources[0]!, block: 0, message: `SEC registration search for ${e.company} unreachable or unparseable; no dispatch attempted.` });
    }
  }
  saveLevelJson(o.root, "event-watch-state.json", state);
  for (const notice of state.notices) {
    if (o.signal.aborted) break;
    if (failedRegistrations.has(notice.triggerId)) continue;
    // A removal/edit during the fetch cancels dispatch, but never erases the sent pair.
    const current = loadEventsForWatch(undefined, o.root);
    for (const error of current.errors) if (!status.errors.some(e => JSON.stringify(e) === JSON.stringify(error))) status.errors.push(error);
    const e = current.events.find(e => e.id === notice.triggerId && day <= e.until && revision(e) === notice.revision);
    if (!e) continue;
    for (const channel of ["lead"] as const) {
      if (notice.channels[channel] !== "pending" || o.signal.aborted) continue;
      notice.channels[channel] = "sending"; saveLevelJson(o.root, "event-watch-state.json", state);
      try { notice.channels[channel] = await o.send(channel, notice, o.signal); } catch { notice.channels[channel] = "uncertain"; }
      saveLevelJson(o.root, "event-watch-state.json", state);
    }
  }
  deliveries(); return finish();
}

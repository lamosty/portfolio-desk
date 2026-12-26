// Forced-flow watch: after each US close, re-read new prospectuses for covered names and holdings' company filings, then
// tell the triage conversation (the lead when none is set) once when a dated event for a holding, a Favorite or a name
// with a recent desk idea (an index addition or removal, a fast entry, a lock-up release, a company-made share event)
// is 10 trading days out or less, or a company event dated only by its filing is at most 3 trading days old. Information for the lead's judgment only: nothing
// reaches the owner's phone, Telegram or the site from here. `--dry-run` prints the notice without sending or saving.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { addCalendarDays, dueNotices, noticeKey, noticeText, type FlowEvent, type Role } from "../src/calc/forced-flow";
import { flowCoverage, forcedFlowEvents, nyToday, scanListings } from "../src/data/forced-flow";
import { scanCompanyEvents } from "../src/data/company-events";
import { saveLevelJson } from "../src/level-watch";
import { notifyForcedFlowLead, notifyJobLead, watchTriageLink } from "../src/level-notify";

type Delivery = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
export type ForcedFlowWatchState = { version: 1; told: Record<string, string>; deliveries: Record<string, Delivery | "sending">; problemTold: boolean; lastRun?: string };
export type ForcedFlowWatchOptions = { root: string; today: string; now: string; signal: AbortSignal; dryRun?: boolean;
  refresh: (signal: AbortSignal) => Promise<{ errors: string[] }>; read: () => { events: FlowEvent[]; roles: Map<string, Role[]> };
  send: (text: string, signal: AbortSignal) => Promise<Delivery>; failure: (text: string, signal: AbortSignal) => Promise<Delivery> };

const STATE = "forced-flow-watch-state.json";
function readState(root: string): ForcedFlowWatchState {
  const path = join(root, STATE);
  if (!existsSync(path)) return { version: 1, told: {}, deliveries: {}, problemTold: false };
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (s?.version !== 1 || typeof s.told !== "object") throw new Error("Forced-flow watch state is unreadable.");
  return s;
}

export async function runForcedFlowWatch(o: ForcedFlowWatchOptions) {
  const state = readState(o.root), errors: string[] = [];
  let due: FlowEvent[] = [], text = "", delivery: Delivery | "none" = "none";
  try {
    // A failed prospectus read for one name never hides the dates already saved for the others.
    const scan = await o.refresh(o.signal).catch(e => ({ errors: [e instanceof Error ? e.message : "prospectus scan failed"] }));
    if (scan.errors.length) errors.push(`Filing scan: ${scan.errors.slice(0, 5).join("; ")}${scan.errors.length > 5 ? ` and ${scan.errors.length - 5} more` : ""}.`);
    const { events, roles } = o.read();
    due = dueNotices(events, o.today, roles, state.told);
    if (due.length) {
      text = noticeText(due, o.today, roles);
      if (o.dryRun) return { at: o.now, dryRun: true, due: due.map(e => e.id), text, errors };
      // Marked before sending: a run that dies mid-send never replays a notice the lead may already have.
      for (const e of due) { state.told[e.id] = noticeKey(e); state.deliveries[e.id] = "sending"; }
      saveLevelJson(o.root, STATE, state);
      delivery = await o.send(text, o.signal).catch((): Delivery => "uncertain");
      for (const e of due) state.deliveries[e.id] = delivery;
      if (delivery !== "accepted") errors.push(`The forced-flow notice for ${due.map(e => e.id).join(", ")} was ${delivery}; it will not be replayed.`);
    }
    if (!scan.errors.length) state.problemTold = false;
  } catch (e) { errors.push(e instanceof Error ? e.message : "Forced-flow watch failed."); }
  if (o.dryRun) return { at: o.now, dryRun: true, due: due.map(e => e.id), text, errors };
  // One job-problem notice per stretch of failures; the next clean run re-arms it.
  if (errors.length && !state.problemTold) {
    const told = await o.failure(`Forced-flow watch: ${errors.join(" ")}`, o.signal).catch((): Delivery => "uncertain");
    if (told !== "failed") state.problemTold = true;
  }
  // Forget events more than a month past so the state file stays small.
  const keep = addCalendarDays(o.today, -31);
  for (const [id, key] of Object.entries(state.told)) if (key.slice(0, 10) < keep) { delete state.told[id]; delete state.deliveries[id]; }
  state.lastRun = o.now;
  saveLevelJson(o.root, STATE, state);
  const status = { at: o.now, today: o.today, due: due.map(e => e.id), delivery, errors };
  saveLevelJson(o.root, "forced-flow-watch-status.json", status);
  return status;
}

if (import.meta.main) {
  const cfg = config(), today = nyToday(), signal = AbortSignal.timeout(8 * 60_000);
  const status = await runForcedFlowWatch({ root: cfg.dataDir, today, now: new Date().toISOString(), signal, dryRun: process.argv.includes("--dry-run"),
    // Both scans share the run's time; a failure in one never skips the other.
    refresh: async s => {
      const failed = (what: string) => (e: unknown) => ({ errors: [`${what}: ${e instanceof Error ? e.message : "failed"}`] });
      const listings = await scanListings(s, today).catch(failed("prospectus scan"));
      const company = await scanCompanyEvents(s, today).catch(failed("company-event scan"));
      return { errors: [...listings.errors, ...company.errors.map(e => `company events: ${e}`)] };
    },
    read: () => ({ events: forcedFlowEvents(today, addCalendarDays(today, 30)).events, roles: flowCoverage(today) }),
    send: (text, s) => notifyForcedFlowLead(watchTriageLink(cfg), text, s), failure: (text, s) => notifyJobLead(watchTriageLink(cfg), text, s) });
  console.log(JSON.stringify(status, null, 2));
  if (status.errors.length) process.exitCode = 1;
}

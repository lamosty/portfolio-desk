// VIX curve watch: after each US close, refresh the VIX, three-month VIX and fund closes from Yahoo and tell the triage
// conversation after a calm stretch. The configured delivery route can fall back to Telegram without a board.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ownTerms } from "../src/config";
import { refreshVixCurve, vixCurveWatchView } from "../src/data/vix-curve";
import { saveLevelJson } from "../src/level-watch";
import { notifyJobLead, notifyVixCurveLead, watchTriageLink } from "../src/level-notify";

type Delivery = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
type View = ReturnType<typeof vixCurveWatchView>;
export type VixCurveWatchState = { version: 1; told: Record<string, Delivery | "sending">; problemTold: boolean; lastRun?: string };
export type VixCurveWatchOptions = { yahooEnabled?: boolean; root: string; now: string; signal: AbortSignal;
  refresh: (signal: AbortSignal, now: string) => Promise<unknown>; view: () => View;
  send: (text: string, signal: AbortSignal) => Promise<Delivery>; failure: (text: string, signal: AbortSignal) => Promise<Delivery> };

const STATE = "vix-curve-watch-state.json";

function readState(root: string): VixCurveWatchState {
  const path = join(root, STATE);
  if (!existsSync(path)) return { version: 1, told: {}, problemTold: false };
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (s?.version !== 1 || typeof s.told !== "object") throw new Error("VIX curve watch state is unreadable.");
  return s;
}

export async function runVixCurveWatch(o: VixCurveWatchOptions) {
  // This whole watch depends on Yahoo. Preserve both the last attempted delivery
  // and its dated status when the source has been deliberately switched off.
  if (o.yahooEnabled === false)
    return { at: o.now, skipped: "Yahoo Finance is off. No VIX curve reading.", delivery: "none" as const, errors: [] as string[] };
  const state = readState(o.root), errors: string[] = [];
  let delivery: Delivery | "none" = "none", view: View | undefined;
  try {
    await o.refresh(o.signal, o.now);
    view = o.view();
    if ("unavailable" in view) throw new Error(view.unavailable);
    state.problemTold = false;
    const v = view;
    if (v.flip && !(v.date in state.told)) {
      // Marked before sending: a run that dies mid-send never replays a notice the lead may already have.
      state.told[v.date] = "sending"; saveLevelJson(o.root, STATE, state);
      delivery = await o.send(`${v.line} It closed at or below the three-month VIX for the ${v.calmBefore} sessions before.`, o.signal).catch((): Delivery => "uncertain");
      state.told[v.date] = delivery;
      if (delivery !== "accepted") errors.push(`The inversion notice for ${v.date} was ${delivery}; it will not be replayed.`);
    }
  } catch (e) { errors.push(e instanceof Error ? e.message : "VIX curve watch failed."); }
  // One job-problem notice per stretch of failures; the next clean run re-arms it.
  if (errors.length && !state.problemTold) {
    const told = await o.failure(`VIX curve watch: ${errors.join(" ")}`, o.signal).catch((): Delivery => "uncertain");
    if (told !== "failed") state.problemTold = true;
  }
  state.lastRun = o.now;
  saveLevelJson(o.root, STATE, state);
  const current = view && !("unavailable" in view) ? { date: view.date, state: view.state, ratio: view.ratio, since: view.since, sessions: view.sessions } : undefined;
  const status = { at: o.now, ...current, flip: !!(view && !("unavailable" in view) && view.flip), delivery, errors };
  saveLevelJson(o.root, "vix-curve-watch-status.json", status);
  return status;
}

if (import.meta.main) {
  const cfg = config();
  const status = await runVixCurveWatch({ yahooEnabled: ownTerms("yahoo"), root: cfg.dataDir, now: new Date().toISOString(), signal: AbortSignal.timeout(5 * 60_000),
    refresh: refreshVixCurve, view: vixCurveWatchView,
    send: (text, signal) => notifyVixCurveLead(watchTriageLink(cfg), text, signal), failure: (text, signal) => notifyJobLead(watchTriageLink(cfg), text, signal) });
  console.log(JSON.stringify(status));
  if (status.errors.length) process.exitCode = 1;
}

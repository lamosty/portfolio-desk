import { lstatSync } from "node:fs";
import { join } from "node:path";
import { breadthHistory, deskBreadthSource, MIN_BREADTH_COVERAGE } from "./calc/breadth";
import { withCachedData } from "./data/access";
import { settledUSSessionDate } from "./data/volume";
import { ownedText } from "./idea-journal";
import { inLevelWindow, saveLevelJson, type ChannelState } from "./level-watch";
import { matchingWaitingSteps, waitingStepDescription } from "./plan-step-trigger";
import { readWashoutSnapshot } from "./data/washout-snapshot";
import { loadPlanSteps } from "./store-readers";

export const BREADTH_EARLY = 33, BREADTH_ALERT = 30, BREADTH_REARM = 36;
const STATE = "breadth-watch-state.json", STATUS = "breadth-watch-status.json";
type Outcome = Exclude<ChannelState, "pending" | "suppressed">;
type Coverage = { covered: number; members: number; fraction: number };
export type BreadthAttempt = { kind: "early" | "alert"; channel: "lead" | "telegram"; at: string; day: string; reading: number; text: string; outcome: Outcome };
export type BreadthEpisode = { started: string; rearmed?: string; attempts: BreadthAttempt[] };
export type BreadthWatchState = { version: 1; lastEvaluatedDate: string | null; reading: number | null; coverage: Coverage | null; earlyArmed: boolean; alertArmed: boolean; episodes: BreadthEpisode[] };
export type BreadthWatchStatus = { checkedAt: string; day: string | null; reading: number | null; coverage: Coverage | null; status: "watching" | "early note sent" | "alert sent" | "not known"; error?: string };
const initial = (): BreadthWatchState => ({ version: 1, lastEvaluatedDate: null, reading: null, coverage: null, earlyArmed: true, alertArmed: true, episodes: [] });
const day = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v));
const percentage = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
const coverage = (v: any): v is Coverage => !!v && Number.isInteger(v.covered) && Number.isInteger(v.members) && v.covered >= 0 && v.members >= v.covered && Number.isFinite(v.fraction) && v.fraction >= 0 && v.fraction <= 1 && v.fraction === (v.members ? v.covered / v.members : 0);
const outcomes = new Set(["sending", "accepted", "accepted_without_reply_link", "failed", "uncertain"]);
const sent = (a: BreadthAttempt) => a.outcome === "accepted" || a.outcome === "accepted_without_reply_link";

/** Only a genuinely absent file starts armed. Permission errors, dangling links and invalid
 * records stop dispatch rather than erasing evidence of an earlier phone send. */
export function readBreadthState(root: string, recovered = () => {}) : BreadthWatchState {
  try { lstatSync(join(root, STATE)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return initial(); throw e; }
  const s = JSON.parse(ownedText(join(root, STATE))) as BreadthWatchState;
  if (!s || s.version !== 1 || typeof s.earlyArmed !== "boolean" || typeof s.alertArmed !== "boolean" || !Array.isArray(s.episodes)
    || !(s.lastEvaluatedDate === null && s.reading === null && s.coverage === null || day(s.lastEvaluatedDate) && percentage(s.reading) && coverage(s.coverage) && s.coverage.fraction >= .5 && s.coverage.covered > 0)) throw new Error("Invalid breadth state.");
  for (const e of s.episodes) {
    if (!e || !day(e.started) || e.rearmed !== undefined && !day(e.rearmed) || !Array.isArray(e.attempts)) throw new Error("Invalid breadth episode.");
    for (const a of e.attempts) {
      if (!a || !["early", "alert"].includes(a.kind) || !["lead", "telegram"].includes(a.channel) || a.kind === "early" && a.channel !== "lead" || !day(a.day) || !percentage(a.reading)
        || typeof a.at !== "string" || !Number.isFinite(Date.parse(a.at)) || typeof a.text !== "string" || !outcomes.has(a.outcome)) throw new Error("Invalid breadth attempt.");
      if (a.outcome === "sending") { a.outcome = "uncertain"; recovered(); }
    }
  }
  // Contradictory arm flags are also corruption; never trust a partial state as permission to send.
  const open = s.episodes.filter(e => !e.rearmed);
  if (open.length > 1 || open.some(e => e.attempts.some(a => a.kind === "early") === s.earlyArmed || e.attempts.some(a => a.kind === "alert") === s.alertArmed)
    || !open.length && (!s.earlyArmed || !s.alertArmed)
    || s.reading !== null && (s.reading <= BREADTH_EARLY && s.earlyArmed || s.reading <= BREADTH_ALERT && s.alertArmed || s.reading > BREADTH_REARM && open.length > 0)
    || s.lastEvaluatedDate === null && s.episodes.length > 0
    || s.episodes.some(e => e.started > s.lastEvaluatedDate! || e.rearmed && (e.rearmed <= e.started || e.rearmed > s.lastEvaluatedDate!)
      || !e.attempts.length || new Set(e.attempts.map(a => `${a.kind}:${a.channel}`)).size !== e.attempts.length
      || e.attempts.some(a => a.day < e.started || a.day > (e.rearmed ?? s.lastEvaluatedDate!)))) throw new Error("Invalid breadth arming state.");
  return s;
}

export const breadthCloseWords = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric" }).format(new Date(date + "T12:00:00Z"));
export function breadthReadingText(reading: number, date: string) {
  const points = Math.round((reading - BREADTH_ALERT) * 10) / 10;
  return `${Number(reading.toFixed(1))}% at the ${breadthCloseWords(date)} close, ${Math.abs(points)} points ${points < 0 ? "below" : "above"} the ${BREADTH_ALERT}% washout line`;
}
function statusFor(s: BreadthWatchState, checkedAt: string): BreadthWatchStatus {
  const attempts = s.episodes.find(e => !e.rearmed)?.attempts ?? [];
  return { checkedAt, day: s.lastEvaluatedDate, reading: s.reading, coverage: s.coverage,
    status: s.reading === null ? "not known" : attempts.some(a => a.kind === "alert" && a.channel === "telegram" && sent(a)) ? "alert sent" : attempts.some(a => a.kind === "early" && sent(a)) ? "early note sent" : "watching" };
}
export type BreadthPollOptions = { root: string; bookRoot?: string; now: number; signal: AbortSignal; dryRun?: boolean; source?: typeof deskBreadthSource;
  send: (channel: "lead" | "telegram", notice: { text: string }, signal: AbortSignal) => Promise<Exclude<Outcome, "sending">> };

export async function runBreadthPoll(o: BreadthPollOptions): Promise<BreadthWatchStatus> {
  const checkedAt = new Date(o.now).toISOString();
  let status: BreadthWatchStatus = { checkedAt, day: null, reading: null, coverage: null, status: "not known" };
  try {
    const plan = loadPlanSteps(undefined, o.root);
    if (plan.errors.length) {
      status.error = "Agreements unavailable; breadth was not evaluated and alarms remain armed.";
      if (!o.dryRun) saveLevelJson(o.root, STATUS, status);
      return status;
    }
    let recovered = false;
    const state = readBreadthState(o.root, () => { recovered = true; });
    if (recovered && !o.dryRun) saveLevelJson(o.root, STATE, state);
    status = statusFor(state, checkedAt);
    // Older accepted observations keep their send history but no longer certify
    // a representative reading. Recalculate that close without replaying sends.
    const underCovered = !!state.coverage && state.coverage.fraction < MIN_BREADTH_COVERAGE;
    if (underCovered) status = { ...status, reading: null, status: "not known" };
    if (!inLevelWindow(o.now)) return status;
    const source = withCachedData(() => (o.source ?? deskBreadthSource)());
    // The market tool retains its raw stored calendar; only the watcher excludes unsettled dates.
    const through = settledUSSessionDate(checkedAt), dates = source.dates.filter(date => date <= through);
    const latest = [...new Set(dates)].sort().at(-1);
    if (!latest) status = { checkedAt, day: null, reading: null, coverage: null, status: "not known" };
    else if (!state.lastEvaluatedDate || latest > state.lastEvaluatedDate || underCovered) {
      const result = withCachedData(() => breadthHistory(source.members, source.readHistories(), dates, 1, MIN_BREADTH_COVERAGE));
      const row = result.latest, covered = row?.above50dDenominator ?? 0, members = result.universeMembers;
      const currentCoverage = { covered, members, fraction: members ? covered / members : 0 };
      status = { checkedAt, day: latest, reading: row?.pctAbove50d ?? null, coverage: currentCoverage, status: "not known", ...(currentCoverage.fraction < MIN_BREADTH_COVERAGE ? { error: `Breadth covers ${covered} of ${members} stocks; at least ${MIN_BREADTH_COVERAGE * 100}% is required. No washout verdict.` } : {}) };
      // Insufficient data is not an observation or a reset. Retry the close if collection later repairs it.
      if (row?.pctAbove50d !== null && row?.pctAbove50d !== undefined) {
        state.lastEvaluatedDate = latest; state.reading = row.pctAbove50d; state.coverage = currentCoverage;
        if (state.reading > BREADTH_REARM) {
          const episode = state.episodes.find(e => !e.rearmed); if (episode) episode.rearmed = latest;
          state.earlyArmed = state.alertArmed = true;
        }
        const attempts: BreadthAttempt[] = [];
        const add = (kind: BreadthAttempt["kind"]) => {
          let episode = state.episodes.find(e => !e.rearmed);
          if (!episode) { episode = { started: latest, attempts: [] }; state.episodes.push(episode); }
          const reading = state.reading!;
          const text = kind === "alert" ? `${Number(reading.toFixed(1))}% of US stocks were above their 50-day average at the ${breadthCloseWords(latest)} close: check the washout plan.`
            : `${Number(reading.toFixed(1))}% of US stocks were above their 50-day average at the ${breadthCloseWords(latest)} close; washout alert at 30%.`;
          const attempt: BreadthAttempt = { kind, channel: kind === "early" ? "lead" : "telegram", at: checkedAt, day: latest, reading, text: `${text} Coverage: ${covered} of ${members} tracked stocks; minimum ${MIN_BREADTH_COVERAGE * 100}%.`, outcome: "sending" };
          episode.attempts.push(attempt); attempts.push(attempt);
          if (kind === "early") state.earlyArmed = false; else state.alertArmed = false;
        };
        if (state.earlyArmed && state.reading <= BREADTH_EARLY) add("early");
        if (state.alertArmed && state.reading <= BREADTH_ALERT) {
          add("alert");
          const steps = matchingWaitingSteps(plan.plan, { kind: "washout" });
          if (steps.length) {
            let snapshot: ReturnType<typeof readWashoutSnapshot>;
            try { snapshot = readWashoutSnapshot(o.root); } catch { /* Missing/broken cached prices are stated as unavailable. */ }
            const text = `Washout trigger: ${Number(state.reading.toFixed(1))}% at the ${latest} close, observed ${checkedAt}.\nWaiting Book steps:\n${steps.map(step => {
              const row = snapshot?.rows.find(row => row.symbol === step.symbol);
              return `${waitingStepDescription(step)}. Cached close: ${row ? `${row.close} on ${snapshot!.asOf}` : "unavailable"}.`;
            }).join("\n")}\nStart a check pair for each step in this lead conversation. Do not send a phone notification.`;
            const attempt: BreadthAttempt = { kind: "alert", channel: "lead", at: checkedAt, day: latest, reading: state.reading, text: `${text} Coverage: ${covered} of ${members} tracked stocks; minimum ${MIN_BREADTH_COVERAGE * 100}%.`, outcome: "sending" };
            state.episodes.find(e => !e.rearmed)!.attempts.push(attempt); attempts.push(attempt);
          }
        }
        if (!o.dryRun) {
          // The whole evaluated close, disarmed flags and every send intent are durable first.
          saveLevelJson(o.root, STATE, state);
          for (const attempt of attempts) {
            if (o.signal.aborted) { attempt.outcome = "failed"; saveLevelJson(o.root, STATE, state); continue; }
            try { attempt.outcome = await o.send(attempt.channel, { text: attempt.text }, o.signal); }
            catch { attempt.outcome = "uncertain"; }
            saveLevelJson(o.root, STATE, state);
          }
        }
        status = statusFor(state, checkedAt);
      }
    }
    // Retained interrupted sends were normalized to uncertain on read. Only new
    // dry-run intents still say sending; those never reached a transport.
    const troubled = state.episodes.flatMap(e => e.attempts).filter(a => !sent(a) && (!o.dryRun || a.outcome !== "sending"));
    if (troubled.length) status.error = "A washout notification failed or its delivery is uncertain. It will not be retried.";
  } catch {
    status = { checkedAt, day: null, reading: null, coverage: null, status: "not known", error: "Washout check failed; retained state must be checked. No uncertain alert will be replayed." };
  }
  if (!o.dryRun) saveLevelJson(o.root, STATUS, status);
  return status;
}

/** scripts/close-breadth.ts saves the reading it computes right after the US close here. It is
 * shown as the close reading only; the 07:00 poll stays the one place that arms and sends. */
export const BREADTH_CLOSE = "breadth-close-reading.json";
export type BreadthCloseReading = { checkedAt: string; day: string; reading: number | null; coverage: Coverage; verdict: "at the 07:00 poll"; note?: string };
function readCloseReading(root: string, after: string | null): BreadthCloseReading | undefined {
  try {
    const c = JSON.parse(ownedText(join(root, BREADTH_CLOSE))) as BreadthCloseReading;
    if (!c || !Number.isFinite(Date.parse(c.checkedAt)) || !day(c.day) || !(c.reading === null || percentage(c.reading)) || !coverage(c.coverage)
      || c.verdict !== "at the 07:00 poll" || c.note !== undefined && typeof c.note !== "string") return undefined;
    // Once the poll has evaluated that close, its own status is the reading.
    return !after || c.day > after ? c : undefined;
  } catch { return undefined; }
}

/** The site consumes the same validated state, with no provider calls or dispatch. */
export function readBreadthWatch(root: string): { status: BreadthWatchStatus | null; episodes: BreadthEpisode[]; close?: BreadthCloseReading } {
  try {
    const state = readBreadthState(root);
    let status: BreadthWatchStatus;
    try { status = JSON.parse(ownedText(join(root, STATUS))); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; const close = readCloseReading(root, null); return { status: null, episodes: state.episodes, ...(close ? { close } : {}) }; }
    if (!status || !Number.isFinite(Date.parse(status.checkedAt)) || !(status.day === null || day(status.day)) || !(status.reading === null || percentage(status.reading))
      || !(status.coverage === null || coverage(status.coverage)) || !["watching", "early note sent", "alert sent", "not known"].includes(status.status)) throw new Error();
    const close = readCloseReading(root, status.day);
    return { status, episodes: state.episodes, ...(close ? { close } : {}) };
  } catch { return { status: { checkedAt: "", day: null, reading: null, coverage: null, status: "not known", error: "Washout watcher state cannot be read. No alert will be replayed." }, episodes: [] }; }
}

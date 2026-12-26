#!/usr/bin/env bun
// Broker outage notice for the configured lead conversation, called by the broker watch every run.
// Why: a stopped gateway is easy to miss when the only signal is a passing agent message, and the
// desk then quietly works from statements for days. A gateway down for more than two hours on a
// weekday between 07:00 and 22:00 desk time opens one needs-you topic for the owner; an already
// open topic is left alone, and the topic is closed when the gateway is connected again.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { config, deskTimeZone } from "../src/config";
import { CoploraCallError, installedCoploraCall, parseTarget, type Target } from "../src/coplora-client";

const HOST = hostname().split(".")[0];
export const TOPIC_KEY = "ibkr-gateway-login";
export const TOPIC_TITLE = `Start IB Gateway on ${HOST} and log in`;
const DOWN_FOR = 2 * 3600_000;

export type BrokerStatus = "ok" | "not_running" | "disconnected" | "unreachable";
export type TopicState = { downSince: number | null; lastSeen: number | null; opened: boolean };
type Call = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<any>;

const EMPTY: TopicState = { downSince: null, lastSeen: null, opened: false };

function local(now: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(now)).map(p => [p.type, p.value]));
  return { weekday: parts.weekday!, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function inAskWindow(now: number) {
  const { weekday, minutes } = local(now);
  return !["Sat", "Sun"].includes(weekday) && minutes >= 7 * 60 && minutes < 22 * 60;
}

function when(at: number) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
}

function cause(status: Exclude<BrokerStatus, "ok">) {
  return status === "not_running" ? `IB Gateway isn't running on ${HOST}`
    : status === "disconnected" ? `IB Gateway on ${HOST} is logged out of Interactive Brokers`
    : `IB Gateway on ${HOST} is open but not answering`;
}

async function openTopic(lead: Target, call: Call, signal: AbortSignal): Promise<boolean> {
  try {
    const read = await call("topic", { ...lead, key: TOPIC_KEY }, signal);
    const topic = Array.isArray(read?.topics) ? read.topics.find((t: any) => t?.key === TOPIC_KEY) : undefined;
    if (!topic) throw new Error("Topic read returned no topic.");
    return topic.state !== "done";
  } catch (error) {
    if (error instanceof CoploraCallError && error.status === 404) return false;
    throw error;
  }
}

/** One watch reading. Returns the next state; board failures throw and leave the state unchanged. */
export async function brokerTopicStep(status: BrokerStatus, previous: TopicState, lead: Target, now: number, call: Call, signal: AbortSignal): Promise<{ state: TopicState; action: string }> {
  if (status === "ok") {
    if (previous.downSince === null && !previous.opened) return { state: { ...EMPTY, lastSeen: now }, action: "none" };
    if (!await openTopic(lead, call, signal)) return { state: { ...EMPTY, lastSeen: now }, action: "none" };
    await call("topic", { ...lead, key: TOPIC_KEY, title: TOPIC_TITLE, state: "done",
      note: `IB Gateway was connected again at ${when(now)}; live account, fills and option prices are back.` }, signal);
    return { state: { ...EMPTY, lastSeen: now }, action: "closed" };
  }
  // The outage starts at the first failed reading after the last good one. The watch runs only in
  // the day, so the overnight gap must not restart it; otherwise a gateway down for days would be
  // reported as down only since the first reading of the morning.
  const downSince = previous.downSince !== null && previous.downSince <= now ? previous.downSince : now;
  const state: TopicState = { downSince, lastSeen: now, opened: previous.opened };
  if (state.opened || now - downSince < DOWN_FOR || !inAskWindow(now)) return { state, action: "none" };
  if (await openTopic(lead, call, signal)) return { state: { ...state, opened: true }, action: "already-open" };
  await call("topic", { ...lead, key: TOPIC_KEY, title: TOPIC_TITLE, state: "needs-you", area: "OML desk", computer: true,
    answers: ["Done", "It didn't work"],
    note: `${cause(status)}, so the broker connection has been down since ${when(downSince)}. Until it's back, the desk works from the last statement and estimated option prices. On ${HOST}'s desktop, start IB Gateway and log in with IBKR Mobile approval. Afterwards, don't log in with the same username on your phone; that drops the gateway.` }, signal);
  return { state: { ...state, opened: true }, action: "opened" };
}

function readState(path: string): TopicState {
  if (!existsSync(path)) return { ...EMPTY };
  try {
    const s = JSON.parse(readFileSync(path, "utf8"));
    const n = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
    return { downSince: n(s.downSince), lastSeen: n(s.lastSeen), opened: s.opened === true };
  } catch { return { ...EMPTY }; }
}

if (import.meta.main) {
  const status = process.argv[2] as BrokerStatus;
  if (!["ok", "not_running", "disconnected", "unreachable"].includes(status)) {
    console.error("Use bun scripts/broker-topic.ts ok|not_running|disconnected|unreachable.");
    process.exit(2);
  }
  const path = process.env.BROKER_TOPIC_STATE ?? join(homedir(), ".oml-desk", "state", "broker-topic.json");
  const lead = parseTarget(config().lead);
  if (!lead) { console.error("Broker topic: no valid lead in desk.config.json."); process.exit(1); }
  try {
    const { state, action } = await brokerTopicStep(status, readState(path), lead, Date.now(), installedCoploraCall(), AbortSignal.timeout(40_000));
    writeFileSync(`${path}.tmp`, JSON.stringify(state) + "\n", { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    console.log(`broker topic: ${action}`);
  } catch (error) {
    console.error(`Broker topic failed: ${error instanceof CoploraCallError ? error.message : "unexpected error"}`);
    process.exit(1);
  }
}

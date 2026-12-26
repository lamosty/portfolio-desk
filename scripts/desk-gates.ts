#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BookLabelsUnreadable, inspectTranscript, replayTranscript, type GateMiss, type GateMode, type BookLabelLookup, type HoldingNameLookup } from "../src/calc/desk-gates";
import { loadLabelsForRead } from "../src/store-readers";
import { boardVariable, config } from "../src/config";
import { installedCoploraCall, type Conversation } from "../src/coplora-client";

type State = { prompt: string; blocks: number; gates?: GateMiss["gate"][]; reported?: boolean };
type SenderLookup = (prompt: string, signal: AbortSignal) => Promise<"agent" | "person" | undefined>;
const SENDER_TIMEOUT_MS = 1_500;
const sessionId = (value: unknown) => typeof value === "string" && /^[a-z0-9_-]{1,128}$/i.test(value) ? value : "unknown";

function appendMisses(dir: string, session: string, now: number, misses: readonly { gate: string; reason: string }[]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const time = new Date(now).toISOString();
  appendFileSync(join(dir, "misses.jsonl"), misses.map(miss => JSON.stringify({ session, time, ...miss }) + "\n").join(""), { mode: 0o600 });
}

function readState(file: string): State | undefined {
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    if (typeof state?.prompt !== "string" || ![1, 2].includes(state.blocks)) throw new Error("Invalid Stop state");
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function latestIncomingSender(conversation: Conversation, promptId: string, signal: AbortSignal,
  call = installedCoploraCall({ timeoutMs: SENDER_TIMEOUT_MS })) {
  const page = await call("read", { ...conversation, from: "user", kinds: ["text", "image"], last: 1, maxChars: 131_072 }, signal);
  const message = page?.items?.[0];
  // The board can lag behind Claude or show a queued message. Attribute only this turn.
  if (message?.kind !== "user" || (message.id !== promptId && message.delivery?.nativeId !== promptId)) return;
  if (message.automatic || message.agentTurn || message.senderKind || message.sender === "AI agent" || message.sender === "Coplora") return "agent";
  if (typeof message.sender === "string" && message.sender.trim()) return "person";
}

function lookupSender(prompt: string, signal: AbortSignal) {
  const host = boardVariable("HOST_ID");
  const identity = boardVariable("CONVERSATION_ID")?.replace(/^claude:/, "");
  const id = sessionId(identity);
  if (!host || !/^[\w-]+$/.test(host) || id === "unknown") return Promise.resolve(undefined);
  return latestIncomingSender({ host, engine: "claude", id }, prompt, signal);
}

async function senderForPrompt(prompt: string, lookup: SenderLookup) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<"timeout">(resolve => {
        timer = setTimeout(() => { resolve("timeout"); controller.abort(); }, SENDER_TIMEOUT_MS);
      }),
      lookup(prompt, controller.signal),
    ]);
  } catch {
    return "failed";
  } finally { clearTimeout(timer); }
}

/** The Book's labels (or agreements.json once activated), read once when the pick gate asks. An unreadable store throws
 *  BookLabelsUnreadable with the labels that were read, so the gate does not take a lost core label for a pot pick. */
export function bookLabels(root?: string): BookLabelLookup {
  let read: ReturnType<typeof loadLabelsForRead> | undefined;
  return () => {
    read ??= loadLabelsForRead(root);
    if (read.errors.length) throw new BookLabelsUnreadable(read.labels);
    return read.labels;
  };
}

/** Configured instrument names: the account gives tickers, while replies name the company. */
export function bookTitles(): HoldingNameLookup {
  return symbol => {
    if (!/^[A-Z0-9][A-Z0-9.-]{0,31}$/.test(symbol)) return undefined;
    return config().dailyPage?.instruments?.[symbol]?.name;
  };
}

/** Registered company names from the SEC ticker list the symbol tool caches: a reply may name a company that has no
 *  Book page. Read once; a missing or unreadable list names nothing. */
export function secNames(file = join(config().dataDir, "cache", "sec", "company_tickers.json")): HoldingNameLookup {
  let names: Map<string, string> | undefined;
  return symbol => {
    if (!names) {
      names = new Map();
      try {
        for (const row of Object.values(JSON.parse(JSON.parse(readFileSync(file, "utf8")).text) as Record<string, unknown>[]))
          if (typeof row?.ticker === "string" && typeof row.title === "string") names.set(row.ticker.toUpperCase(), row.title);
      } catch { /* no names */ }
    }
    return names.get(symbol);
  };
}

export async function runStop(input: string, options: { dataDir: string; gatesDir?: string; now: number; mode?: GateMode; buildLead?: string; lookupSender?: SenderLookup; holdingName?: HoldingNameLookup; companyName?: HoldingNameLookup; labels?: BookLabelLookup }) {
  const { now, mode } = options;
  if (mode === "background") return;
  const dir = options.gatesDir ?? join(options.dataDir, "gates");
  let session = "unknown";
  let inspected: ReturnType<typeof inspectTranscript>;
  try {
    const hook = JSON.parse(input);
    session = sessionId(hook.session_id);
    if (session === "unknown" || typeof hook.transcript_path !== "string" || !hook.transcript_path ||
        typeof hook.stop_hook_active !== "boolean") throw new Error("Invalid Stop input");
    inspected = inspectTranscript(readFileSync(hook.transcript_path, "utf8"), {
      mode, now, reply: typeof hook.last_assistant_message === "string" ? hook.last_assistant_message : undefined,
      holdingName: options.holdingName, companyName: options.companyName, labels: options.labels,
    });
    if (!inspected) throw new Error("Missing transcript prompt");
    if (!inspected.routed && options.buildLead?.endsWith("/claude/" + session)) return;
  } catch {
    appendMisses(dir, session, now, [{ gate: "transcript", reason: "Claude's Stop input or transcript was unreadable." }]);
    return;
  }
  if (!inspected?.misses.length) return;
  try {
    const file = join(dir, session + ".json");
    const state = readState(file);
    const previous = state?.prompt === inspected.prompt ? state : undefined;
    const count = previous?.blocks ?? 0;
    if (count >= 2) {
      if (!state?.reported) {
        appendMisses(dir, session, now, inspected.misses);
        writeFileSync(file, JSON.stringify({ ...previous, reported: true }), { mode: 0o600 });
      }
      return;
    }
    if (!inspected.routed) {
      const sender = await senderForPrompt(inspected.prompt, options.lookupSender ?? lookupSender);
      if (sender === "agent") return;
      if (sender !== "person") {
        const reason = sender === "timeout" ? "Coplora sender lookup timed out after 1.5 seconds."
          : sender === "failed" ? "Coplora sender lookup failed." : "Coplora could not identify the current prompt sender.";
        appendMisses(dir, session, now, [{ gate: "sender", reason }]);
        return;
      }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const gates = [...new Set([...(previous?.gates ?? []), ...inspected.misses.map(miss => miss.gate)])];
    writeFileSync(file, JSON.stringify({ prompt: inspected.prompt, blocks: count + 1, gates }), { mode: 0o600 });
    // All misses in one line: the loop guard allows only two blocks per prompt.
    return { decision: "block", reason: inspected.misses.map(miss => miss.reason).join(" ") };
  } catch {
    appendMisses(dir, session, now, [{ gate: "transcript", reason: "The desk gate could not record its Stop state." }, ...inspected.misses]);
  }
}

if (import.meta.main) {
  const [mode, path, agentPromptsFile] = process.argv.slice(2);
  if (mode === "--replay") {
    try {
      if (!path) throw new Error();
      const agentPrompts: unknown = agentPromptsFile ? JSON.parse(readFileSync(agentPromptsFile, "utf8")) : [];
      if (!Array.isArray(agentPrompts) || !agentPrompts.every(id => typeof id === "string")) throw new Error();
      const agents = new Set<string>(agentPrompts);
      console.log(JSON.stringify(replayTranscript(readFileSync(path, "utf8"), prompt => agents.has(prompt), { holdingName: bookTitles(), companyName: secNames(), labels: bookLabels() }), null, 2));
    } catch {
      console.error("The replay transcript could not be read.");
      process.exitCode = 1;
    }
  } else {
    try {
      const board = config().coplora;
      if (![process.env.DESK_COPLORA_URL ?? board?.url,
        process.env.DESK_COPLORA_ENTRY ?? board?.entry,
        process.env.DESK_COPLORA_KEY_FILE ?? board?.keyFile].every(value => value?.trim())) process.exit(0);
      const gatesDir = process.env.DESK_GATES_DIR;
      const { dataDir, buildLead } = gatesDir ? { dataDir: gatesDir, buildLead: undefined } : config();
      let holdingName: HoldingNameLookup | undefined;
      let companyName: HoldingNameLookup | undefined;
      let labels: BookLabelLookup | undefined;
      try { holdingName = bookTitles(); companyName = secNames(); labels = bookLabels(); } catch { /* no names or labels */ }
      const gateMode = process.env.DESK_GATES;
      const now = process.env.DESK_GATES_NOW === undefined ? Date.now() : Date.parse(process.env.DESK_GATES_NOW);
      if (!Number.isFinite(now)) throw new Error("Invalid Stop clock");
      const decision = await runStop(await Bun.stdin.text(), { dataDir, gatesDir, buildLead, now, holdingName, companyName, labels,
        mode: gateMode === "reply" || gateMode === "background" ? gateMode : undefined });
      if (decision) console.log(JSON.stringify(decision));
    } catch {
      console.error("The desk gate could not record a miss.");
      process.exitCode = 1;
    }
  }
}

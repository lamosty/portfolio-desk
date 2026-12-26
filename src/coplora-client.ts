import { basename, join, resolve } from "node:path";
import { config, ROOT } from "./config";
import type { EngineChoice } from "./telegram-routing";

// Destination conversations may use antigravity as well as the engines supported for starting jobs;
// the desk only starts conversations on the engines in EngineChoice.
export type Conversation = { host: string; engine: EngineChoice["engine"] | "antigravity"; id: string };
/** A board chat keeps its number when it moves to a fresh session; Coplora's send, read and topic take `chat` in place of host, engine and id. */
export type ChatTarget = { chat: number };
export type Target = Conversation | ChatTarget;
export type ConversationState = Conversation & { state: string };
export type AgentMessage = { id: string; at?: number; text: string };
export type CoploraClient = {
  start(input: EngineChoice & { name: string; text: string }, signal: AbortSignal): Promise<Conversation>;
  send(conversation: Target, text: string, signal: AbortSignal, flags?: { now?: boolean; report?: boolean }): Promise<void>;
  list(conversation: Conversation, signal: AbortSignal): Promise<ConversationState | undefined>;
  read(conversation: Conversation, signal: AbortSignal): Promise<AgentMessage[]>;
};
type Call = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<any>;
export class CoploraCallError extends Error {
  constructor(readonly reason: string, readonly status?: number, readonly conversationClosed = false) {
    super(`Coplora call failed: ${reason}`);
  }
}
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function setting(key: keyof NonNullable<ReturnType<typeof config>["coplora"]>, override?: string): string {
  const value = override ?? process.env[`DESK_COPLORA_${key.replace(/[A-Z]/g, c => `_${c}`).toUpperCase()}`] ?? config().coplora?.[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`Set coplora.${key} in the private desk.config.json before using Coplora.`);
  return value;
}
function boardOrigin() {
  try {
    const url = new URL(setting("url"));
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error();
    return url.origin;
  } catch { throw new Error("Set coplora.url to a board origin in the private desk.config.json before using Coplora."); }
}
export function conversationLink(c: Conversation) { return `${boardOrigin()}/hosts/${c.host}/${c.engine}/${c.id}`; }
export function parseConversation(link?: string): Conversation | undefined {
  if (!link) return;
  try {
    const u = new URL(link), m = u.pathname.match(/^\/hosts\/([a-zA-Z0-9_-]+)\/(claude|codex|opencode|antigravity)\/([^/]+)$/);
    if (u.origin !== boardOrigin() || u.search || u.hash || u.username || u.password || !m || !ID.test(m[3]!)) return;
    return { host: m[1]!, engine: m[2] as Conversation["engine"], id: m[3]! };
  } catch { return; }
}
/** A session link, or `<board>/chat/<n>` for a chat that outlives its sessions. Callers that need a
 *  real session id (list, read, start, the paste sweep) keep `parseConversation`. */
export function parseTarget(link?: string): Target | undefined {
  const conversation = parseConversation(link);
  if (conversation || !link) return conversation;
  try {
    const u = new URL(link), m = u.pathname.match(/^\/chat\/([1-9]\d{0,8})$/);
    if (u.origin !== boardOrigin() || u.search || u.hash || u.username || u.password || !m || link.includes("?") || link.includes("#")) return;
    return { chat: Number(m[1]) };
  } catch { return; }
}
export const isChatTarget = (t: Target): t is ChatTarget => "chat" in t;
export function targetLink(t: Target) { return isChatTarget(t) ? `${boardOrigin()}/chat/${t.chat}` : conversationLink(t); }

/** The open session a chat runs in now, from one project-wide `list`, which returns open sessions only.
 *  More than one row for the chat, a row that is not a valid session, or any error gives undefined:
 *  the caller then falls back to the chat link. The `project` filter takes a project name, while
 *  `coplora.folder` may be a path: as in the paste sweep, a path's last part is its project name. The
 *  name is not hard-coded, because the repository stays free of installation names; with no folder set
 *  the list runs board-wide, which still finds the chat because chat numbers are unique on a board. */
export async function currentChatSession(chat: number, call: Call, signal: AbortSignal): Promise<Conversation | undefined> {
  try {
    let folder: string | undefined;
    try { folder = setting("folder"); } catch { folder = undefined; }
    const project = folder ? basename(resolve(folder)) : undefined;
    const result = await call("list", { scope: "all", ...(project && /^[\w.-]+$/.test(project) ? { project } : {}), limit: 100 }, signal);
    const rows = Array.isArray(result?.sessions) ? result.sessions.filter((s: any) => s?.chat === chat) : [];
    if (rows.length !== 1) return;
    const { host, engine, id } = rows[0];
    if (typeof host !== "string" || !/^[a-zA-Z0-9_-]+$/.test(host) || !["claude", "codex", "opencode", "antigravity"].includes(engine)
      || typeof id !== "string" || !ID.test(id)) return;
    return { host, engine, id };
  } catch { return; }
}

/** Only the installed MCP client opens the key file. No credentials or raw errors
 * enter desk logs; each invocation carries one tools/call and bounded output. */
export function installedCoploraCall(options: { entry?: string; url?: string; keyFile?: string; host?: string; timeoutMs?: number; maxBytes?: number } = {}): Call {
  return async (name, args, inputSignal) => {
    const entry = setting("entry", options.entry), keyFile = setting("keyFile", options.keyFile);
    const url = setting("url", options.url), host = setting("host", options.host);
    const timeoutMs = options.timeoutMs ?? 15_000;
    const signal = AbortSignal.any([inputSignal, AbortSignal.timeout(timeoutMs)]);
    if (signal.aborted) throw new CoploraCallError("Request was cancelled.");
    const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), `${timeoutMs / 1000}s`, process.execPath, entry,
      "--url", url, "--key-file", keyFile, "--grant", "tools", "--host", host], {
      stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    const stop = () => child.kill("SIGTERM");
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
      child.stdin.end();
      const reader = child.stdout.getReader(), chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          bytes += value.length;
          if (bytes > (options.maxBytes ?? 2_000_000)) throw new CoploraCallError("Response exceeded the byte limit.");
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      const exit = await child.exited;
      if (signal.aborted || exit === 124) throw new CoploraCallError(inputSignal.aborted ? "Request was cancelled." : "Request timed out.");
      if (exit !== 0) throw new CoploraCallError(`MCP client exited with code ${exit}.`);
      const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean);
      if (lines.length !== 1) throw new Error();
      const response = JSON.parse(lines[0]!);
      if (response.jsonrpc !== "2.0" || response.id !== 1) throw new Error();
      if (response.error) {
        const code = response.error.code;
        throw new CoploraCallError(Number.isInteger(code) ? `MCP returned JSON-RPC error ${code}.` : "MCP returned a JSON-RPC error.");
      }
      if (response.result?.isError) {
        const problem = response.result.structuredContent;
        const status = Number.isInteger(problem?.status) && problem.status >= 400 && problem.status <= 599 ? problem.status as number : undefined;
        const detail = problem?.error ?? response.result.content?.[0]?.text;
        const closed = name === "read" && typeof detail === "string"
          && /\b(?:closed|ended) (?:chat|conversation|session)\b|\b(?:chat|conversation|session) (?:is|was|has been) (?:already )?(?:closed|ended)\b/i.test(detail);
        throw new CoploraCallError(closed ? "Conversation is closed." : status ? `Coplora returned HTTP ${status}.` : "MCP rejected the request.", status, closed);
      }
      if (response.result?.structuredContent) return response.result.structuredContent;
      const content = response.result?.content;
      if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== "text") throw new Error();
      return JSON.parse(content[0].text);
    } catch (error) {
      stop();
      await child.exited;
      if (error instanceof CoploraCallError) throw error;
      throw new CoploraCallError("Invalid MCP response.");
    }
    finally { signal.removeEventListener("abort", stop); }
  };
}

export function createCoploraClient(call: Call = installedCoploraCall()): CoploraClient {
  return {
    async start(input, signal) {
      const host = setting("host"), folder = setting("folder");
      const result = await call("start", { host, folder, engine: input.engine,
        ...(input.model ? { model: input.model } : {}), ...(input.effort && input.effort !== "default" ? { effort: input.effort } : {}), name: input.name, text: input.text }, signal);
      if (!ID.test(result.id) || result.host !== host || result.engine !== input.engine) throw new Error("Coplora start did not return a conversation.");
      return { host: result.host, engine: result.engine, id: result.id };
    },
    async send(c, text, signal, flags) { await call("send", { ...c, text, ...flags }, signal); },
    async list(c, signal) {
      const result = await call("list", { host: c.host, engine: c.engine, ids: [c.id] }, signal);
      if (!Array.isArray(result.sessions)) throw new Error("Coplora state is unavailable.");
      return result.sessions.find((s: any) => s.host === c.host && s.engine === c.engine && s.id === c.id);
    },
    async read(c, signal) {
      const messages: AgentMessage[] = [], fragments = new Map<string, string>();
      let cursor: string | undefined;
      for (let page = 0; page < 8; page++) {
        const result = await call("read", { ...c, who: "agents", limit: 10, ...(cursor ? { cursor } : {}) }, signal);
        if (!Array.isArray(result.items)) throw new Error("Coplora answer is unavailable.");
        for (let item of result.items) {
          if (item.fragment) {
            const previous = fragments.get(item.id) ?? "", f = item.fragment;
            if (f.offset !== previous.length || f.total > 1_000_000 || typeof f.json !== "string") throw new Error("Coplora answer is incomplete.");
            const json = previous + f.json; fragments.set(item.id, json);
            if (json.length !== f.total) continue;
            item = JSON.parse(json); fragments.delete(item.id);
          }
          if (item.kind !== "assistant" || !Array.isArray(item.parts)) continue;
          const text = item.parts.filter((p: any) => p.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n");
          if (text.trim()) messages.push({ id: item.id, at: item.at, text });
        }
        if (!fragments.size) return messages;
        if (!result.older || result.older === cursor) break;
        cursor = result.older;
      }
      throw new Error("Coplora answer is incomplete.");
    },
  };
}

export function conversationPause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, ms); signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}
export const turnEnded = (state: string) => ["idle", "attention", "error", "ended"].includes(state);

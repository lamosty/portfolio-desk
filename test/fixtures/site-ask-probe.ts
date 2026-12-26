import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";
import { softwarePasskey } from "./software-passkey";

const dir = generateDemoData(), origin = "https://ask.example.org";
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "sources");
process.env.DESK_DEMO = "0"; process.env.DESK_SITE_LOGIN = "required";
unlinkSync(join(dir, "DEMO.json")); mkdirSync(join(dir, "private"), {recursive:true});
writeFileSync(join(dir, "private/site.json"), JSON.stringify({ origin, login: "passkey", ask: { enabled: true } }));
writeFileSync(join(dir, "bet-cards.jsonl"), JSON.stringify({ status: "computed", symbol: "AAA", timestamp: "2026-10-22T00:00:00Z", lean: { action: "dont-buy", reason: "Synthetic call." } }) + "\n");
let network = 0; const original = fetch;
globalThis.fetch = (async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return original(input, init);
  network++; throw Error("External access forbidden");
}) as typeof fetch;
const { SiteAuth } = await import("../../src/web/site-auth");
const { AskStore } = await import("../../src/web/ask-store");
const { startWebServer } = await import("../../src/web/server");
const server = await startWebServer({ port: 0 }), auth = new SiteAuth(dir, { origin, login: "passkey" }), inbox = new AskStore(dir);
let cookie = "", csrf = "";
async function request(path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) {
  const r = await fetch(server.url.origin + path, { method, redirect: "manual", headers: { host: new URL(origin).host, cookie,
    ...(method === "POST" ? { origin, "content-type": "application/json", "x-csrf-token": csrf } : {}), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (r.headers.has("set-cookie")) cookie += "; " + r.headers.get("set-cookie")!.split(";")[0];
  return r;
}
try {
  const protectedRoutes = await Promise.all([request("/api/ask"), request("/api/ask/events"), request("/api/ask", "POST", {})]);
  const locked = protectedRoutes.every(r => r.status === 401);
  csrf = (await (await request("/auth/bootstrap")).json()).csrfToken;
  const enrollment = new URL(auth.enrollmentLink()).hash.slice("#enroll=".length), key = softwarePasskey();
  const options = await request("/auth/enroll/options", "POST", { enrollment });
  const enrolled = await request("/auth/enroll/verify", "POST", { credential: key.register((await options.json()).challenge, origin) });
  if (enrolled.status !== 200) throw Error("Fixture enrollment failed");
  csrf = (await (await request("/auth/session")).json()).csrfToken;
  inbox.heartbeat(20);
  const plain = { id: "ask_fictional_question", words: "Last twelve months", context: { page: "/#plan" } };
  const noCsrf = await request("/api/ask", "POST", plain, { "x-csrf-token": "" });
  const foreign = await request("/api/ask", "POST", plain, { origin: "https://other.example.org" });
  mkdirSync(join(dir, "telegram"), { recursive: true }); writeFileSync(join(dir, "telegram/thread.jsonl"), "broken transcript\n");
  const acceptedWithoutView = await request("/api/ask", "POST", plain);
  const independentAck = acceptedWithoutView.status === 202 && (await acceptedWithoutView.json()).data.accepted === true;
  unlinkSync(join(dir, "telegram/thread.jsonl"));
  const sent = await request("/api/ask", "POST", plain);
  await request("/api/ask", "POST", plain); // transport retry must not duplicate a turn
  const turn = inbox.claim()!;
  const retiredQuestion = await request("/api/ask", "POST", { id: "ask_fictional_retired_q", words: "Last twelve months", context: { page: "/#plan", question: "yardstick" } });
  const chip = independentAck && sent.status === 202 && turn.words === "Last twelve months" && inbox.claim() === undefined && retiredQuestion.status === 409;
  inbox.finish(turn.id, "The saved answer.");
  const noteFile = (await (await request("/api/desk")).json()).data.notes[0].file;
  const note = await request("/api/ask", "POST", { id: "ask_fictional_note_1", words: "Why?", context: { page: "/desk", note: noteFile } });
  const noteContext = inbox.claim()!; inbox.finish(noteContext.id, "Note answer.");
  const card = await request("/api/ask", "POST", { id: "ask_fictional_card_1", words: "I skipped this", context: { page: "/#ideas", cardAt: "2026-10-22T00:00:00Z" } });
  const cardContext = inbox.claim()!; inbox.finish(cardContext.id, "Card answer.");
  const forged = await request("/api/ask", "POST", { id: "ask_fictional_forged", words: "Why?", context: { page: "/desk", note: "../site.json" } });
  const oversized = await request("/api/ask", "POST", { id: "ask_fictional_huge_1", words: "x".repeat(25_000), context: { page: "/#now" } });
  const method = await request("/api/ask", "DELETE", undefined, { origin, "x-csrf-token": csrf });
  const ready = await request("/api/ask/events"); const reader = ready.body!.getReader();
  const replay = new TextDecoder().decode((await reader.read()).value).includes("The saved answer."); await reader.cancel();
  for (let i = 0; i < 2; i++) await request("/api/ask", "POST", { id: `ask_fictional_limit_${i}`, words: "Why?", context: { page: "/#now" } });
  const limited = await request("/api/ask", "POST", { id: "ask_fictional_limit_3", words: "Why?", context: { page: "/#now" } });
  auth.revokeAll(); const revoked = await request("/api/ask");
  console.log(JSON.stringify({ locked, csrf: noCsrf.status === 403 && foreign.status === 403, chip,
    context: retiredQuestion.status === 409 && note.status === 202 && noteContext.context.reference === noteFile && card.status === 202 && cardContext.context.detail?.includes("Synthetic call.") && forged.status === 400,
    bounded: oversized.status === 413 && limited.status === 429 && limited.headers.get("retry-after") === "60" && method.status === 405,
    replay, revoked: revoked.status === 401, network }));
} catch { console.error("Synthetic Ask HTTP integration failed."); process.exitCode = 1; }
finally { await server.stop(true); auth.close(); inbox.close(); rmSync(dir, { recursive: true, force: true }); }

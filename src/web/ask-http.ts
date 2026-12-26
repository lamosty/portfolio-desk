import { recentThread, type ThreadMessage } from "../telegram";
import { AskError, type AskStore } from "./ask-store";
import { parseAskInput, publicAskText, resolveAskContext } from "./ask-context";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export class AskHttp {
  private streams = new Set<() => void>();
  private closed = false;
  constructor(private readonly store: AskStore | null, private readonly dataDir: string,
    private readonly authorized: (request: Request) => Promise<boolean>,
    private readonly redact: (data: unknown) => unknown,
    private readonly transcript: () => ThreadMessage[] = () => recentThread(dataDir)) {}
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const finish of this.streams) finish();
    this.store?.close();
  }
  view() {
    if (!this.store) return { configured: false, enabled: false, reason: "Ask is off in this installation.", messages: [], turns: [] };
    const text = (s: string) => publicAskText(s, this.dataDir);
    return this.redact({ configured: true, enabled: this.store.online(), reason: this.store.online() ? null : "The desk connection is unavailable. Reopen Ask when it is back.",
      messages: this.transcript().map(m => ({ time: m.time, direction: m.direction, text: text(m.text),
        ...(m.askId ? { requestId: m.askId } : {}), ...(m.pageContext ? { about: text(m.pageContext.about) } : {}) })),
      turns: this.store.turns().map(t => ({ requestId: t.id, words: text(t.words), about: text(t.context.about), created: t.created,
        state: t.state, answer: t.answer === null ? null : text(t.answer) })) });
  }
  async handle(request: Request) {
    const url = new URL(request.url);
    const json = (data: unknown, status = 200) => Response.json({ data }, { status, headers: { ...headers, ...(status === 429 ? { "Retry-After": "60" } : {}) } });
    if (url.pathname === "/api/ask" && request.method === "GET") return json(this.view());
    if (url.pathname === "/api/ask" && request.method === "POST") {
      if (!this.store) return json({ error: "Ask is off in this installation." }, 403);
      try {
        if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? "")) throw new AskError("Send a JSON question.", 415);
        const reader = request.body?.getReader();
        if (!reader) throw new AskError("Type a question first.");
        const chunks: Uint8Array[] = []; let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read(); if (done) break;
            size += value.length; if (size > 24_000) throw new AskError("This question is too long.", 413);
            chunks.push(value);
          }
        } finally { await reader.cancel().catch(() => {}); }
        let raw: unknown;
        try { raw = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { throw new AskError("This question could not be read."); }
        const input = parseAskInput(raw), context = resolveAskContext(input);
        this.store.submit(input.id, input.words, context);
        // A committed enqueue is acknowledged independently of transcript reads.
        // GET/SSE may be unavailable without making the accepted send fail.
        return json({ accepted: true }, 202);
      } catch (e) {
        // A storage failure can still leave acceptance uncertain. Preserve the
        // same send key on the client; never claim the question was not sent.
        return e instanceof AskError ? json({ error: e.message }, e.status) : json({ error: "Could not confirm this send. Check the conversation before trying again." }, 503);
      }
    }
    if (url.pathname !== "/api/ask/events" || request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    if (!this.store) return json({ error: "Ask is off in this installation." }, 403);
    if (this.streams.size >= 4) return json({ error: "Too many open Ask tabs. Close one and try again." }, 429);
    let timer: ReturnType<typeof setInterval> | undefined, ended = false, busy = false, previous = "", lastFrame = 0;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const finish = () => {
      if (ended) return;
      ended = true; clearInterval(timer); this.streams.delete(finish);
      request.signal.removeEventListener("abort", finish);
      try { controller.close(); } catch { /* Client already cancelled. */ }
    };
    const stream = new ReadableStream<Uint8Array>({
      start: c => {
        controller = c; this.streams.add(finish);
        const tick = async () => {
          if (ended || busy) return; busy = true;
          try {
            // Revocation and expiry close existing streams, not only new requests.
            if (!await this.authorized(request)) { finish(); return; }
            const body = JSON.stringify(this.view());
            // Every connect replays the bounded full view, so a dropped SSE frame
            // or an old Last-Event-ID cannot lose a completed answer.
            if (!ended && body !== previous) {
              if ((c.desiredSize ?? 0) <= 0) { finish(); return; }
              previous = body; lastFrame = Date.now(); c.enqueue(new TextEncoder().encode(`data: ${body}\n\n`));
            } else if (!ended && Date.now() - lastFrame >= 15_000) {
              if ((c.desiredSize ?? 0) <= 0) { finish(); return; }
              lastFrame = Date.now(); c.enqueue(new TextEncoder().encode(": keepalive\n\n"));
            }
          } catch { finish(); }
          finally { busy = false; }
        };
        timer = setInterval(() => void tick(), 1000); void tick();
        request.signal.addEventListener("abort", finish, { once: true });
        if (request.signal.aborted) finish();
      },
      cancel: finish,
    });
    return new Response(stream, { headers: { ...headers, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" } });
  }
}

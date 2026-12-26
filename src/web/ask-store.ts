import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type AskContext = { page: string; about: string; symbol?: string; reference?: string; detail?: string };
export type AskTurn = { id: string; words: string; context: AskContext; created: number; state: "queued" | "working" | "answered" | "failed"; answer: string | null };
type StoredTurn = Omit<AskTurn, "context"> & { context: string };
export class AskError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** The web process only enqueues. The existing, exclusively locked listener alone
 * claims work and spends its existing state.runs allowance for either channel. */
export interface AskInbox {
  pending(): boolean;
  claim(): AskTurn | undefined;
  finish(id: string, answer: string, failed?: boolean): void;
  recover(): void;
  heartbeat(remaining: number): void;
  offline(): void;
}

export class AskStore implements AskInbox {
  private readonly db: Database;
  constructor(dataDir: string, private readonly now = Date.now) {
    const dir = join(dataDir, "private/site");
    mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
    const file = join(dir, "ask.sqlite");
    try { writeFileSync(file, "", { flag: "wx", mode: 0o600 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    chmodSync(file, 0o600);
    this.db = new Database(file, { strict: true });
    this.db.query("PRAGMA busy_timeout=5000").run();
    this.db.query(`CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL, words TEXT NOT NULL, context TEXT NOT NULL, created INTEGER NOT NULL,
      state TEXT NOT NULL, answer TEXT)`).run();
    this.db.query("CREATE TABLE IF NOT EXISTS listener (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL, remaining INTEGER NOT NULL)").run();
  }
  close() { this.db.close(); }
  online() {
    const row = this.db.query<{ at: number }, []>("SELECT at FROM listener WHERE id=1").get();
    return !!row && this.now() >= row.at && this.now() - row.at < 10_000;
  }
  heartbeat(remaining: number) { this.db.query("INSERT OR REPLACE INTO listener VALUES (1, ?, ?)").run(this.now(), Math.max(0, remaining)); }
  offline() { this.db.query("DELETE FROM listener").run(); }
  private decode(row: StoredTurn): AskTurn { return { ...row, context: JSON.parse(row.context) }; }
  turns(): AskTurn[] {
    return this.db.query<StoredTurn, []>("SELECT id,words,context,created,state,answer FROM (SELECT * FROM turns ORDER BY seq DESC LIMIT 40) ORDER BY seq").all().map(row => this.decode(row));
  }
  submit(id: string, words: string, context: AskContext) {
    return this.db.transaction(() => {
      const old = this.db.query<StoredTurn, [string]>("SELECT id,words,context,created,state,answer FROM turns WHERE id=?").get(id);
      if (old) {
        if (old.words !== words || old.context !== JSON.stringify(context)) throw new AskError("That send key belongs to another question.", 409);
        return this.decode(old);
      }
      if (!this.online()) throw new AskError("The desk connection is unavailable. Your question has not been sent.", 503);
      const pending = this.db.query<{ n: number }, []>("SELECT count(*) AS n FROM turns WHERE state IN ('queued','working')").get()!.n;
      const recent = this.db.query<{ n: number }, [number]>("SELECT count(*) AS n FROM turns WHERE created>?").get(this.now() - 60_000)!.n;
      const remaining = this.db.query<{ remaining: number }, []>("SELECT remaining FROM listener WHERE id=1").get()!.remaining;
      if (pending >= 5 || recent >= 5 || pending >= remaining) throw new AskError("The desk's reply allowance is full. Try again later.", 429);
      this.db.query("INSERT INTO turns (id,words,context,created,state) VALUES (?,?,?,?, 'queued')").run(id, words, JSON.stringify(context), this.now());
      return { id, words, context, created: this.now(), state: "queued" as const, answer: null };
    }).immediate();
  }
  pending() { return !!this.db.query("SELECT 1 FROM turns WHERE state='queued' LIMIT 1").get(); }
  claim() {
    return this.db.transaction(() => {
      const row = this.db.query<StoredTurn, []>("SELECT id,words,context,created,state,answer FROM turns WHERE state='queued' ORDER BY seq LIMIT 1").get();
      if (!row) return;
      this.db.query("UPDATE turns SET state='working' WHERE id=?").run(row.id);
      return this.decode({ ...row, state: "working" });
    }).immediate();
  }
  finish(id: string, answer: string, failed = false) {
    this.db.query("UPDATE turns SET state=?,answer=? WHERE id=? AND state='working'").run(failed ? "failed" : "answered", answer, id);
  }
  recover() {
    // A send may already have reached Coplora. Never automatically replay a claimed turn.
    this.db.query("UPDATE turns SET state='failed',answer=? WHERE state='working'").run("The connection was interrupted. The desk may have received your question; it has not been sent again.");
  }
}

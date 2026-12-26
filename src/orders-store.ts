import { Database } from "bun:sqlite";
import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, fsyncSync } from "node:fs";
import { join } from "node:path";
import { digest, latestDecisions } from "./price-watch-model";
import { readJournal, requireJournalIntegrity, safeRoot, verifyOwnerEvidence } from "./idea-journal";
import { orderSummary, parseOrderTerms, regularSession, type OrderTerms } from "./orders-model";
import type { ThreadMessage } from "./telegram";

export type Attempt = { n: number; ref: string; day: string; orderId: number; quantity: number; filled: number; price: number; startedAt: number; expiresAt: number; changedAt: number;
  state: "claimed" | "open" | "cancelling" | "cancelled" | "filled" | "rejected"; reason?: string };
export type OrderConsent = { id: string; terms: OrderTerms; ideaHash: string; brokerBinding?: string; createdAt: number; deliveredAt?: number; agreedAt?: number; evidence?: { words: string; time: string; digest: string };
  state: "proposed" | "armed" | "retired" | "filled"; attempts: Attempt[] };
export type OrderNotice = { id: number; text: string; proposalId: string | null };

/** SQLite FULL transactions commit claims before broker I/O. A crash/unknown result is never replayed. */
export class OrderStore {
  readonly db: Database;
  readonly dir: string;
  currentBrokerBinding?: string;
  constructor(readonly root: string) {
    safeRoot(root); this.dir = join(root, "orders"); mkdirSync(this.dir, { mode: 0o700, recursive: true }); safeRoot(this.dir);
    const directory = lstatSync(this.dir);
    if (directory.uid !== process.getuid?.() || directory.mode & 0o077) throw new Error("Order directory must be private and owned.");
    const file = join(this.dir, "ledger.sqlite");
    for (const path of [file, file + "-wal", file + "-shm"]) if (existsSync(path) || path === file) {
      const fd = openSync(path, constants.O_NOFOLLOW | constants.O_RDWR | constants.O_CREAT, 0o600);
      try { const s = fstatSync(fd); if (!s.isFile() || s.uid !== process.getuid?.() || s.nlink !== 1 || s.mode & 0o077) throw new Error("Order ledger must be private and owned."); } finally { closeSync(fd); }
    }
    this.db = new Database(file); this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;");
    this.db.exec("CREATE TABLE IF NOT EXISTS consents(id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY, text TEXT NOT NULL, proposalId TEXT, claimed INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    const fd = openSync(this.dir, constants.O_RDONLY | constants.O_DIRECTORY); try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  close() { this.db.close(); }
  all(): OrderConsent[] { return (this.db.query("SELECT body FROM consents ORDER BY rowid").all() as { body: string }[]).map(r => JSON.parse(r.body)); }
  get(id: string) { return this.all().find(c => c.id === id); }
  save(c: OrderConsent) { this.db.query("INSERT INTO consents VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body").run(c.id, JSON.stringify(c)); }
  notice(text: string, proposalId: string | null = null) { this.db.query("INSERT INTO notices(text,proposalId) VALUES (?,?)").run(text, proposalId); }
  getSetting(key: string) { return (this.db.query("SELECT value FROM settings WHERE key=?").get(key) as { value: string } | null)?.value; }
  setSetting(key: string, value: string) { this.db.query("INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value); }
  transaction<T>(run: () => T) { return this.db.transaction(run)(); }
  current(c: OrderConsent) {
    // The runner rechecks this before transmission, including proposals armed
    // while it was waiting for broker I/O.
    if (this.currentBrokerBinding !== undefined && c.brokerBinding !== this.currentBrokerBinding) return false;
    const j = readJournal(this.root); requireJournalIntegrity(j);
    const idea = latestDecisions(j.ideas).find(i => i.id === c.terms.ideaId);
    // Bind the whole immutable idea, including reference repricing: alarm consent's narrow
    // repricing exception deliberately does NOT carry over to transmission consent.
    return !!idea && digest(JSON.stringify(idea)) === c.ideaHash;
  }
  propose(raw: unknown, now: number, brokerBinding = this.getSetting("brokerBinding")) {
    const terms = parseOrderTerms(raw), session = regularSession(now);
    if (terms.endDate < session.day || terms.tif === "DAY" && terms.endDate !== session.day) throw new Error("The order validity dates are unavailable or expired.");
    const j = readJournal(this.root); requireJournalIntegrity(j);
    const idea = latestDecisions(j.ideas).find(i => i.id === terms.ideaId);
    if (!idea || idea.symbol !== terms.instrument.symbol) throw new Error("Order must name a current idea for this underlying.");
    // Keep the checked connection with the proposal, not just the runner's last setting.
    // Old proposals deliberately remain unbound and the CLI refuses them.
    const c: OrderConsent = { id: crypto.randomUUID().replaceAll("-", "").slice(0, 20), terms, ideaHash: digest(JSON.stringify(idea)), brokerBinding, createdAt: now, state: "proposed", attempts: [] };
    this.transaction(() => {
      if (brokerBinding !== this.getSetting("brokerBinding")) throw new Error("The checked paper connection changed. Request a fresh proposal.");
      this.save(c); this.notice(orderSummary(c.id, terms), c.id);
    }); return c.id;
  }
  /** Called only for the installation's authenticated, unforwarded typed Telegram input. */
  ownerMessage(m: ThreadMessage, now: number): boolean {
    if (m.direction !== "in" || m.forwarded || m.media?.length || m.transcript || m.readError) return false;
    const match = m.text.match(/^yes ORDER ([a-f0-9]{20})$/i), control = m.text.trim().toLowerCase();
    if (!match && control !== "stop orders" && control !== "resume orders") return false;
    verifyOwnerEvidence(this.root, { agreedAt: m.time, words: m.text, evidence: { kind: "telegram", reference: m.time, digest: digest(m.text) } });
    this.transaction(() => {
      if (control === "stop orders" || control === "resume orders") {
        this.setSetting("stopped", control === "stop orders" ? "yes" : "no");
        this.notice(control === "stop orders" ? "Orders stopped. Transmission is disabled; open desk orders will be cancelled on the next broker run." : "Paper orders resumed. A file stop flag still takes priority."); return;
      }
      const c = this.get(match![1]!.toLowerCase()), at = Date.parse(m.time);
      if (!c || c.state !== "proposed" || c.deliveredAt === undefined || at < Math.floor(c.deliveredAt / 1000) * 1000 || at > now || c.createdAt > at + 1000
        || c.terms.endDate < regularSession(now).day || !this.current(c)) { this.notice("Order agreement refused: the proposal is missing, changed, expired or was not delivered. Request a fresh paper order proposal."); return; }
      c.state = "armed"; c.agreedAt = at; c.evidence = { words: m.text, time: m.time, digest: digest(m.text) }; this.save(c);
      this.notice(`Paper order agreed: ${c.terms.side} ${c.terms.quantity} ${c.terms.instrument.symbol}. Waiting for the agreed conditions and fresh prices.`);
    }); return true;
  }
  claimNotice(): OrderNotice | undefined {
    return this.transaction(() => {
      const n = this.db.query("SELECT id,text,proposalId FROM notices WHERE claimed=0 ORDER BY id LIMIT 1").get() as OrderNotice | null;
      if (!n) return; this.db.query("UPDATE notices SET claimed=1 WHERE id=?").run(n.id); return n;
    });
  }
  delivered(n: OrderNotice, at: number) {
    if (!n.proposalId) return;
    this.transaction(() => { const c = this.get(n.proposalId!); if (c?.state === "proposed") { c.deliveredAt = at; this.save(c); } });
  }
}

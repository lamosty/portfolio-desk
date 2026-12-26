import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON, type WebAuthnCredential } from "@simplewebauthn/server";

export type SiteConfig = { origin: string; login: "passkey"; ask?: { enabled: boolean } };
const SESSION = "__Host-desk-session", PREAUTH = "__Host-desk-login";
// A session lives 90 days from the last visit (renewed at most daily by renewal()), so a device in
// use stays signed in for weeks; a fixed 30 days from sign-in asked for the passkey too often.
const DAY = 86_400_000, SESSION_TTL = 90 * DAY, CHALLENGE_TTL = 5 * 60_000;
const RESOURCE_LIMIT = 600, BROWSER_CHALLENGE_LIMIT = 20, LIMIT_WINDOW = 60_000;
const random = () => randomBytes(32).toString("base64url");
const same = (a: string, b: string) => /^[A-Za-z0-9_-]{43}$/.test(a) && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

/** Invalid config fails closed; demo never even opens the private config file. */
export function readSiteConfig(dataDir: string, demo = process.env.DESK_DEMO === "1"): SiteConfig | null {
  if (demo) return null;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(dataDir, "private/site.json"), "utf8")); }
  catch (e) { if (missing(e)) return null; throw new Error("Private site config is unreadable or invalid."); }
  try {
    const value = raw as SiteConfig, url = new URL(value.origin);
    if (value.login !== "passkey" || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || value.origin !== url.origin) throw new Error();
    if (value.ask !== undefined && (!value.ask || typeof value.ask.enabled !== "boolean")) throw new Error();
    return { origin: url.origin, login: "passkey", ...(value.ask ? { ask: { enabled: value.ask.enabled } } : {}) };
  } catch { throw new Error("Private site config needs an HTTPS origin without a path and login passkey."); }
}

export function requireSiteBinding(host: string, site: SiteConfig | null) {
  if (!site && !["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("Dashboard must bind to a loopback address unless login is configured.");
}

type SavedKey = Omit<WebAuthnCredential, "publicKey"> & { publicKey: string };
type BrowserState = { id: string; csrf: string; expires: number };
type Challenge = { challenge: string; kind: string; enrollment: string | null; expires: number };

/** SQLite transactions serialize enrollment, revocation, counters and one-use challenges across CLI/server processes. */
export class SiteAuth {
  readonly db: Database;
  private readonly dir: string;
  private readonly secret: Buffer;
  private readonly rpID: string;
  constructor(readonly dataDir: string, readonly site: SiteConfig, private readonly now = Date.now) {
    this.dir = join(dataDir, "private/site");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const key = join(this.dir, "session.key");
    try { writeFileSync(key, randomBytes(32), { flag: "wx", mode: 0o600 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("Site session secret unavailable."); }
    chmodSync(key, 0o600);
    this.secret = readFileSync(key);
    if (this.secret.length !== 32) throw new Error("Site session secret is invalid.");
    const file = join(this.dir, "auth.sqlite");
    try { writeFileSync(file, "", { flag: "wx", mode: 0o600 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("Site login storage unavailable."); }
    chmodSync(file, 0o600);
    this.db = new Database(file, { strict: true });
    try {
      for (const statement of `PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS browsers (id TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, kind TEXT NOT NULL, enrollment TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS enrollment (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS limits (id TEXT PRIMARY KEY, started INTEGER NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, publicKey TEXT NOT NULL, counter INTEGER NOT NULL CHECK(counter>=0), transports TEXT);
      CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY);`.split(";").filter(s => s.trim())) this.db.query(statement).run();
      this.migrateKeys();
    } catch {
      this.db.close();
      throw new Error("Site login storage or legacy passkeys are unavailable.");
    }
    this.rpID = new URL(site.origin).hostname;
  }
  close() { this.db.close(); }
  private hash(token: string) { return createHmac("sha256", this.secret).update(this.site.origin).update("\0").update(token).digest("hex"); }
  private keys(): SavedKey[] {
    return this.db.query<Omit<SavedKey, "transports"> & { transports: string | null }, []>("SELECT * FROM passkeys").all()
      .map(({ transports, ...key }) => ({ ...key, ...(transports === null ? {} : { transports: JSON.parse(transports) as string[] }) }));
  }
  private saveKeys(keys: SavedKey[]) {
    // Prepared writes propagate SQLite errors. Bun's exec() can suppress an ABORT,
    // which would let the enclosing transaction commit only part of a revocation.
    this.db.query("DELETE FROM passkeys").run();
    for (const key of keys) this.db.query("INSERT INTO passkeys VALUES (?, ?, ?, ?)")
      .run(key.id, key.publicKey, key.counter, key.transports ? JSON.stringify(key.transports) : null);
  }
  private migrateKeys() {
    this.db.transaction(() => {
      // Mark even an absent/empty file: revocation must never reimport a stale JSON backup.
      if (this.db.query("SELECT id FROM migrations WHERE id='passkeys-json'").get()) return;
      let legacy: unknown = [];
      try { legacy = JSON.parse(readFileSync(join(this.dir, "passkeys.json"), "utf8")); }
      catch (e) { if (!missing(e)) throw e; }
      if (!Array.isArray(legacy) || legacy.some(k => !k || typeof k.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(k.id)
        || typeof k.publicKey !== "string" || !/^[A-Za-z0-9_-]+$/.test(k.publicKey) || !Number.isSafeInteger(k.counter) || k.counter < 0
        || k.transports !== undefined && (!Array.isArray(k.transports) || k.transports.some((t: unknown) => typeof t !== "string")))) throw new Error();
      // INSERT, rather than replacement, rejects duplicate or conflicting legacy entries atomically.
      for (const key of legacy as SavedKey[]) this.db.query("INSERT INTO passkeys VALUES (?, ?, ?, ?)")
        .run(key.id, key.publicKey, key.counter, key.transports ? JSON.stringify(key.transports) : null);
      this.db.query("INSERT INTO migrations VALUES ('passkeys-json')").run();
    }).immediate();
  }
  enrollmentLink() {
    return this.db.transaction(() => {
      if (this.keys().length) throw new Error("A passkey is already enrolled. Revoke first to replace it.");
      const token = random();
      this.db.query("DELETE FROM enrollment").run();
      this.db.query("DELETE FROM challenges WHERE kind='enroll'").run();
      this.db.query("INSERT INTO enrollment VALUES (?, ?)").run(this.hash(token), this.now() + 15 * 60_000);
      // Fragments stay out of proxy access logs and Referer headers.
      return this.site.origin + "/login#enroll=" + token;
    }).immediate();
  }
  cancelEnrollment(link: string) {
    const id = this.hash(new URLSearchParams(new URL(link).hash.slice(1)).get("enroll") ?? "");
    this.db.transaction(() => {
      this.db.query("DELETE FROM enrollment WHERE id=?").run(id);
      this.db.query("DELETE FROM challenges WHERE enrollment=?").run(id);
    }).immediate();
  }
  revokeAll() {
    this.db.transaction(() => {
      this.saveKeys([]);
      for (const table of ["sessions", "browsers", "challenges", "enrollment"]) this.db.query(`DELETE FROM ${table}`).run();
    }).immediate();
  }
  private cookieToken(request: Request, name: string) {
    const value = request.headers.get("cookie")?.split(";").map(v => v.trim()).find(v => v.startsWith(name + "="))?.slice(name.length + 1);
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  }
  private cookie(request: Request, name: string) {
    const token = this.cookieToken(request, name);
    return token ? this.hash(token) : "";
  }
  private state(request: Request, table: "sessions" | "browsers"): BrowserState | null {
    return this.db.query<BrowserState, [string, number]>(`SELECT * FROM ${table} WHERE id=? AND expires>?`).get(this.cookie(request, table === "sessions" ? SESSION : PREAUTH), this.now());
  }
  private setCookie(name: string, value: string, ttl: number) {
    return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor(ttl / 1000)}`;
  }
  private json(data: unknown, status = 200, headers: HeadersInit = {}) { return Response.json(data, { status, headers }); }
  private limited(bucket: string, cap: number, window: number) {
    // Only a high global resource ceiling lives here. nginx limits real connection
    // addresses; accepting forwarded identities here would let callers pick their bucket.
    return this.db.transaction(() => {
      this.db.query("INSERT INTO limits VALUES (?, ?, 0) ON CONFLICT(id) DO UPDATE SET started=excluded.started, count=0 WHERE started<=?")
        .run(bucket, this.now(), this.now() - window);
      this.db.query("UPDATE limits SET count=count+1 WHERE id=?").run(bucket);
      return this.db.query<{ count: number }, [string]>("SELECT count FROM limits WHERE id=?").get(bucket)!.count > cap;
    }).immediate();
  }
  private csrf(request: Request, state: BrowserState | null) {
    return !!state && request.headers.get("origin") === this.site.origin && same(request.headers.get("x-csrf-token") ?? "", state.csrf);
  }
  private enrollmentValid(id: string | null) {
    return !!id && !!this.db.query("SELECT id FROM enrollment WHERE id=? AND expires>?").get(id, this.now());
  }
  private consumeChallenge(id: string) {
    return this.db.transaction(() => {
      const challenge = this.db.query<Challenge, [string]>("SELECT * FROM challenges WHERE id=?").get(id);
      this.db.query("DELETE FROM challenges WHERE id=?").run(id);
      return challenge && challenge.expires > this.now() ? challenge : null;
    }).immediate();
  }
  private newSession() {
    const token = random(), csrf = random();
    this.db.query("INSERT INTO sessions VALUES (?, ?, ?)").run(this.hash(token), csrf, this.now() + SESSION_TTL);
    return this.json({ ok: true }, 200, { "Set-Cookie": this.setCookie(SESSION, token, SESSION_TTL) });
  }
  /** Runs before all application routing and static-file handling. null means authorized. */
  async gate(request: Request): Promise<Response | null> {
    const url = new URL(request.url), path = url.pathname;
    if (url.host !== new URL(this.site.origin).host) return this.json({ error: "Site Host required" }, 403);
    const read = request.method === "GET" || request.method === "HEAD";
    if (read && ["/login", "/login.js", "/login.css"].includes(path)) return null;
    const authRoute = /^\/auth\/(login|enroll)\/(options|verify)$/.exec(path);
    if ((path === "/auth/bootstrap" && request.method === "GET" || authRoute && request.method === "POST")
      && this.limited("resource", RESOURCE_LIMIT, LIMIT_WINDOW))
      return this.json({ error: "Login is busy; try again in a minute" }, 429, { "Retry-After": "60" });
    if (path === "/auth/bootstrap" && request.method === "GET") {
      if (request.headers.get("sec-fetch-site") === "cross-site") return this.json({ error: "Same-site login required" }, 403);
      const existing = this.state(request, "browsers");
      // Renew both state and cookie for another full prompt, retaining the identity
      // that owns its allowance. Reusing an almost-expired context breaks valid retries.
      if (existing && this.db.query("UPDATE browsers SET expires=? WHERE id=?").run(this.now() + CHALLENGE_TTL, existing.id).changes === 1)
        return this.json({ csrfToken: existing.csrf }, 200, { "Set-Cookie": this.setCookie(PREAUTH, this.cookieToken(request, PREAUTH)!, CHALLENGE_TTL) });
      const token = random(), csrf = random();
      this.db.transaction(() => {
        for (const table of ["sessions", "browsers", "challenges", "enrollment"]) this.db.query(`DELETE FROM ${table} WHERE expires<=?`).run(this.now());
        this.db.query("DELETE FROM limits WHERE started<=?").run(this.now() - LIMIT_WINDOW);
        this.db.query("INSERT INTO browsers VALUES (?, ?, ?)").run(this.hash(token), csrf, this.now() + CHALLENGE_TTL);
      }).immediate();
      return this.json({ csrfToken: csrf }, 200, { "Set-Cookie": this.setCookie(PREAUTH, token, CHALLENGE_TTL) });
    }
    if (authRoute) {
      if (request.method !== "POST") return this.json({ error: "Method not allowed" }, 405);
      const browser = this.state(request, "browsers");
      if (!this.csrf(request, browser)) return this.json({ error: "Login CSRF check failed" }, 403);
      // Restrict new prompts, not completion of the last successfully issued challenge.
      if (authRoute[2] === "options" && this.limited(`browser:${browser!.id}`, BROWSER_CHALLENGE_LIMIT, LIMIT_WINDOW))
        return this.json({ error: "Too many passkey prompts; try again in a minute" }, 429, { "Retry-After": "60" });
      try {
        if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return this.json({ error: "JSON required" }, 415);
        if (Number(request.headers.get("content-length") ?? 0) > 16_384) return this.json({ error: "Request too large" }, 413);
        // Stream the bound too: chunked bodies need not declare Content-Length.
        const chunks: Uint8Array[] = []; let size = 0;
        if (request.body) for await (const chunk of request.body) { size += chunk.length; if (size > 16_384) return this.json({ error: "Request too large" }, 413); chunks.push(chunk); }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
        const kind = authRoute[1]!;
        if (authRoute[2] === "options") {
          const enrollment = kind === "enroll" && typeof body.enrollment === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.enrollment) ? this.hash(body.enrollment) : null;
          if (kind === "enroll" && (!this.enrollmentValid(enrollment) || this.keys().length)) throw new Error();
          const options = kind === "enroll"
            ? await generateRegistrationOptions({ rpName: "Portfolio Desk", rpID: this.rpID, userName: "owner", userID: new TextEncoder().encode("owner"),
              attestationType: "none", supportedAlgorithmIDs: [-7, -257], authenticatorSelection: { residentKey: "required", userVerification: "required" } })
            : await generateAuthenticationOptions({ rpID: this.rpID, userVerification: "required", allowCredentials: this.keys().map(k => ({ id: k.id, transports: k.transports })) });
          this.db.query("INSERT OR REPLACE INTO challenges VALUES (?, ?, ?, ?, ?)").run(browser!.id, options.challenge, kind, enrollment, this.now() + CHALLENGE_TTL);
          return this.json(options);
        }
        const challenge = this.consumeChallenge(browser!.id);
        if (!challenge || challenge.kind !== kind) throw new Error();
        if (kind === "enroll") {
          if (!this.enrollmentValid(challenge.enrollment)) throw new Error();
          const result = await verifyRegistrationResponse({ response: body.credential as RegistrationResponseJSON, expectedChallenge: challenge.challenge,
            expectedOrigin: this.site.origin, expectedRPID: this.rpID, requireUserVerification: true, supportedAlgorithmIDs: [-7, -257] });
          if (!result.verified || !result.registrationInfo) throw new Error();
          return this.db.transaction(() => {
            if (!this.enrollmentValid(challenge.enrollment) || this.keys().length || !this.state(request, "browsers")) throw new Error();
            const credential = result.registrationInfo!.credential;
            this.saveKeys([{ ...credential, publicKey: Buffer.from(credential.publicKey).toString("base64url") }]);
            this.db.query("DELETE FROM enrollment").run();
            this.db.query("DELETE FROM challenges WHERE kind='enroll'").run();
            this.db.query("DELETE FROM browsers WHERE id=?").run(browser!.id);
            return this.newSession();
          }).immediate();
        }
        const saved = this.keys().find(k => k.id === body.credential?.id);
        if (!saved) throw new Error();
        const result = await verifyAuthenticationResponse({ response: body.credential as AuthenticationResponseJSON, expectedChallenge: challenge.challenge,
          expectedOrigin: this.site.origin, expectedRPID: this.rpID, requireUserVerification: true,
          credential: { ...saved, publicKey: new Uint8Array(Buffer.from(saved.publicKey, "base64url")) } });
        if (!result.verified) throw new Error();
        return this.db.transaction(() => {
          // Revocation or another assertion can have committed while verification awaited crypto.
          const keys = this.keys(), current = keys.find(k => k.id === saved.id);
          if (!current || current.publicKey !== saved.publicKey || current.counter !== saved.counter || !this.state(request, "browsers")) throw new Error();
          current.counter = result.authenticationInfo.newCounter;
          this.saveKeys(keys);
          this.db.query("DELETE FROM browsers WHERE id=?").run(browser!.id);
          return this.newSession();
        }).immediate();
      } catch { return this.json({ error: "Passkey check failed. Start again." }, 400); }
    }
    const session = this.state(request, "sessions");
    // The page asked for rides along so login.js can return to it; login.js accepts only a same-site path.
    const next = path !== "/" && path.length + url.search.length <= 1000 ? "?next=" + encodeURIComponent(path + url.search) : "";
    if (!session) return path.startsWith("/api/") || path.startsWith("/auth/") || !read
      ? this.json({ error: "Login required" }, 401) : new Response(null, { status: 303, headers: { Location: "/login" + next } });
    if (!read && !this.csrf(request, session)) return this.json({ error: "CSRF check failed" }, 403);
    if (path === "/auth/session" && request.method === "GET") return this.json({ csrfToken: session.csrf });
    if (path === "/auth/logout" && request.method === "POST") {
      this.db.query("DELETE FROM sessions WHERE id=?").run(session.id);
      return this.json({ ok: true }, 200, { "Set-Cookie": this.setCookie(SESSION, "", 0) });
    }
    return null;
  }
  /** Slides a valid session to a full lifetime once it is more than a day old; returns the cookie for an
   *  authorized response, or null. Reads first so ordinary visits take no write lock. */
  renewal(request: Request): string | null {
    const session = this.state(request, "sessions");
    if (!session || session.expires >= this.now() + SESSION_TTL - DAY) return null;
    // Logout or revocation can land between the read and this write; then nothing is renewed.
    if (this.db.query("UPDATE sessions SET expires=? WHERE id=? AND expires>?").run(this.now() + SESSION_TTL, session.id, this.now()).changes !== 1) return null;
    return this.setCookie(SESSION, this.cookieToken(request, SESSION)!, SESSION_TTL);
  }
}

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSiteConfig, requireSiteBinding, SiteAuth } from "../src/web/site-auth";
import { siteEnroll } from "../scripts/site-enroll";
import { softwarePasskey } from "./fixtures/software-passkey";

const origin = "https://desk.example.org";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function fixture(legacy?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "desk-site-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "private"));
  writeFileSync(join(dir, "private/site.json"), JSON.stringify({ origin, login: "passkey" }));
  if (legacy !== undefined) {
    mkdirSync(join(dir, "private/site"));
    writeFileSync(join(dir, "private/site/passkeys.json"), JSON.stringify(legacy));
  }
  let time = Date.now();
  const auth = new SiteAuth(dir, { origin, login: "passkey" }, () => time);
  cleanup.push(() => auth.close());
  return { dir, auth, advance: (ms: number) => { time += ms; } };
}
function browser(auth: SiteAuth) {
  let activeAuth = auth;
  let cookie = "", csrf = "";
  function prepareRequest(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
    return new Request(origin + path, { method, headers: {
      cookie, ...(method === "POST" ? { origin, "content-type": "application/json", "x-csrf-token": csrf } : {}), ...headers,
    }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }
  async function request(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
    const response = await activeAuth.gate(prepareRequest(path, method, body, headers));
    if (response?.headers.has("set-cookie")) {
      const value = response.headers.get("set-cookie")!.split(";")[0]!;
      cookie = cookie.split("; ").filter(c => !c.startsWith(value.split("=")[0] + "=")).concat(value).join("; ");
    }
    return response ?? new Response("Authorized", { status: 200 });
  }
  return {
    request,
    prepareRequest,
    useAuth(next: SiteAuth) { activeAuth = next; },
    async bootstrap() { const r = await request("/auth/bootstrap"); expect(r.status).toBe(200); csrf = (await r.json()).csrfToken; },
    async sessionCsrf() { const r = await request("/auth/session"); expect(r.status).toBe(200); csrf = (await r.json()).csrfToken; },
  };
}
function count(auth: SiteAuth, table: "passkeys" | "sessions" | "browsers" | "enrollment" | "challenges" | "migrations") {
  return auth.db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()!.count;
}
function counter(auth: SiteAuth) { return auth.db.query<{ counter: number }, []>("SELECT counter FROM passkeys").get()!.counter; }
function anotherHandle(dir: string) {
  const auth = new SiteAuth(dir, { origin, login: "passkey" }); cleanup.push(() => auth.close()); return auth;
}
async function loginOptions(client: ReturnType<typeof browser>) {
  const r = await client.request("/auth/login/options", "POST", {}); expect(r.status).toBe(200); return r.json();
}
async function enroll(auth: SiteAuth) {
  const client = browser(auth), key = softwarePasskey();
  const enrollment = new URL(auth.enrollmentLink()).hash.slice("#enroll=".length);
  await client.bootstrap();
  const options = await client.request("/auth/enroll/options", "POST", { enrollment });
  expect(options.status).toBe(200);
  const credential = key.register((await options.json()).challenge, origin);
  const result = await client.request("/auth/enroll/verify", "POST", { credential });
  expect(result.status).toBe(200);
  return { client, key, result, enrollment, credential };
}

test("private config validates an exact HTTPS origin, demo ignores it, and public binds require login", () => {
  const { dir } = fixture();
  expect(readSiteConfig(dir, false)).toEqual({ origin, login: "passkey" });
  expect(readSiteConfig(join(dir, "missing"), false)).toBeNull();
  requireSiteBinding("127.0.0.1", null);
  expect(() => requireSiteBinding("0.0.0.0", null)).toThrow();
  requireSiteBinding("0.0.0.0", { origin, login: "passkey" });
  for (const value of ["broken", JSON.stringify({ origin: "http://desk.example.org", login: "passkey" }), JSON.stringify({ origin: origin + "/", login: "passkey" }), JSON.stringify({ origin, login: "none" })]) {
    writeFileSync(join(dir, "private/site.json"), value);
    expect(() => readSiteConfig(dir, false)).toThrow();
    expect(readSiteConfig(dir, true)).toBeNull();
  }
});

test("every application route is private even for loopback clients; login assets alone are public", async () => {
  const { auth } = fixture();
  for (const path of ["/", "/index.html", "/css/desk.css", "/js/api.js", "/login.html", "/unknown", "/co/AAA?view=chart"]) {
    const r = await browser(auth).request(path); expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe(path === "/" ? "/login" : "/login?next=" + encodeURIComponent(path));
  }
  expect((await browser(auth).request("/" + "a".repeat(1000))).headers.get("location")).toBe("/login");
  for (const path of ["/api/overview", "/api/live-state", "/api/unknown", "/auth/session"]) expect((await browser(auth).request(path)).status).toBe(401);
  for (const path of ["/login", "/login.js", "/login.css"]) expect(await auth.gate(new Request(origin + path))).toBeNull();
  expect((await auth.gate(new Request("http://127.0.0.1/api/overview", { headers: { "x-forwarded-host": "desk.example.org" } })))?.status).toBe(403);
  expect((await browser(auth).request("/api/overview", "POST", {})).status).toBe(401);
});

test("software passkey enrolls once, persists only public keys, and issues a private 90-day cookie", async () => {
  const { dir, auth } = fixture();
  const { client, result, enrollment } = await enroll(auth);
  const cookie = result.headers.get("set-cookie") ?? "";
  for (const flag of ["__Host-desk-session=", "HttpOnly", "Secure", "SameSite=Strict", "Max-Age=7776000", "Path=/"]) expect(cookie.includes(flag)).toBe(true);
  expect(statSync(join(dir, "private/site/session.key")).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "private/site/auth.sqlite")).mode & 0o777).toBe(0o600);
  expect(existsSync(join(dir, "private/site/passkeys.json"))).toBe(false);
  const saved = auth.db.query<Record<string, unknown>, []>("SELECT * FROM passkeys").all();
  expect(saved.length).toBe(1); expect(saved[0]!.counter).toBe(0); expect(Object.hasOwn(saved[0]!, "privateKey")).toBe(false);
  expect((await client.request("/api/overview")).status).toBe(200);
  expect(() => auth.enrollmentLink()).toThrow();
  const stranger = browser(auth); await stranger.bootstrap();
  expect((await stranger.request("/auth/enroll/options", "POST", { enrollment })).status).toBe(400);
});

test("session writes need CSRF and exact origin, and logout kills the session", async () => {
  const { auth } = fixture(); const { client } = await enroll(auth);
  expect((await client.request("/api/symbol/AAA/refresh", "POST", {})).status).toBe(403);
  await client.sessionCsrf();
  expect((await client.request("/api/symbol/AAA/refresh", "POST", {})).status).toBe(200);
  for (const headers of [{ "x-csrf-token": "bad" }, { origin: "https://other.example.org" }, { origin: "" }] as Record<string, string>[])
    expect((await client.request("/api/symbol/AAA/refresh", "POST", {}, headers)).status).toBe(403);
  expect((await client.request("/auth/logout", "POST", {})).status).toBe(200);
  expect((await client.request("/api/overview")).status).toBe(401);
});

test("authentication verifies real signatures, origin, RP, user verification and one-use challenges", async () => {
  const { auth } = fixture(); const { key } = await enroll(auth);
  const client = browser(auth);
  await client.bootstrap();
  expect((await client.request("/auth/login/options", "POST", {}, { "x-csrf-token": "" })).status).toBe(403);
  for (const variant of ["origin", "rp", "uv", "signature", "valid"]) {
    const options = await client.request("/auth/login/options", "POST", {}); expect(options.status).toBe(200);
    const challenge = (await options.json()).challenge;
    const credential = key.authenticate(challenge, variant === "origin" ? "https://other.example.org" : origin, 1, variant === "rp" ? "other.example.org" : "desk.example.org", variant !== "uv");
    if (variant === "signature") credential.response.signature = Buffer.alloc(70).toString("base64url");
    const result = await client.request("/auth/login/verify", "POST", { credential });
    expect(result.status).toBe(variant === "valid" ? 200 : 400);
    if (variant !== "valid") expect((await client.request("/auth/login/verify", "POST", { credential })).status).toBe(400);
  }
  expect((await client.request("/api/overview")).status).toBe(200);
  await client.bootstrap();
  const next = await client.request("/auth/login/options", "POST", {});
  expect((await client.request("/auth/login/verify", "POST", { credential: key.authenticate((await next.json()).challenge, origin, 1) })).status).toBe(400);
});

test("enrollment expires after 15 minutes and replacement invalidates old links", async () => {
  const { auth, advance } = fixture();
  const token = () => new URL(auth.enrollmentLink()).hash.slice("#enroll=".length);
  const old = token(), current = token(), client = browser(auth);
  await client.bootstrap();
  expect((await client.request("/auth/enroll/options", "POST", { enrollment: old })).status).toBe(400);
  const options = await client.request("/auth/enroll/options", "POST", { enrollment: current }); expect(options.status).toBe(200);
  advance(15 * 60_000 + 1); await client.bootstrap();
  expect((await client.request("/auth/enroll/options", "POST", { enrollment: current })).status).toBe(400);
});

test("enrollment rejects wrong origins and missing user verification", async () => {
  const { auth } = fixture();
  const enrollment = new URL(auth.enrollmentLink()).hash.slice("#enroll=".length), client = browser(auth), key = softwarePasskey();
  await client.bootstrap();
  for (const variant of ["origin", "rp", "uv"]) {
    const options = await client.request("/auth/enroll/options", "POST", { enrollment });
    const credential = key.register((await options.json()).challenge, variant === "origin" ? "https://other.example.org" : origin, variant === "rp" ? "other.example.org" : "desk.example.org", variant !== "uv");
    expect((await client.request("/auth/enroll/verify", "POST", { credential })).status).toBe(400);
  }
});

test("sessions survive another server handle, expire after 90 days without a visit, and CLI revocation works live", async () => {
  const { dir, auth, advance } = fixture(); const { client } = await enroll(auth);
  const second = new SiteAuth(dir, { origin, login: "passkey" });
  cleanup.push(() => second.close());
  client.useAuth(second);
  expect((await client.request("/api/overview")).status).toBe(200);
  second.revokeAll();
  client.useAuth(auth);
  expect((await client.request("/api/overview")).status).toBe(401);
  const fresh = await enroll(auth);
  advance(90 * 86_400_000 + 1);
  expect((await fresh.client.request("/api/overview")).status).toBe(401);
  await siteEnroll(["--revoke"], dir, async () => { throw new Error("No delivery during revocation"); });
  expect(count(auth, "passkeys")).toBe(0);
});

test("one browser exhausts its prompts without blocking another browser's enrollment or login", async () => {
  const { dir, auth } = fixture(); const attacker = browser(auth);
  // More than the old shared bootstrap cap must not lock out a fresh owner browser.
  for (let n = 0; n < 80; n++) await attacker.bootstrap();
  for (let n = 0; n < 20; n++) await loginOptions(attacker);
  const blocked = await attacker.request("/auth/login/options", "POST", {});
  expect(blocked.status).toBe(429); expect(blocked.headers.get("retry-after")).toBe("60");
  attacker.useAuth(anotherHandle(dir)); await attacker.bootstrap();
  expect((await attacker.request("/auth/login/options", "POST", {}, { "x-forwarded-for": "192.0.2.1", forwarded: "for=192.0.2.2" })).status).toBe(429);
  const { key } = await enroll(auth);
  const owner = browser(anotherHandle(dir)); await owner.bootstrap();
  const options = await loginOptions(owner);
  expect((await owner.request("/auth/login/verify", "POST", { credential: key.authenticate(options.challenge, origin) })).status).toBe(200);
  expect((await owner.request("/api/overview")).status).toBe(200);
}, 30_000); // Over 100 persisted auth requests can exceed five seconds at low priority.

test("the final allowed prompt can still verify after the browser's issuance cap", async () => {
  const { auth } = fixture(); const { key } = await enroll(auth), client = browser(auth); await client.bootstrap();
  let challenge = "";
  for (let n = 0; n < 20; n++) challenge = (await loginOptions(client)).challenge;
  expect((await client.request("/auth/login/options", "POST", {})).status).toBe(429);
  expect((await client.request("/auth/login/verify", "POST", { credential: key.authenticate(challenge, origin) })).status).toBe(200);
});

test("high global resource ceiling is persistent and ignores forged proxy IPs", async () => {
  const { dir, auth, advance } = fixture();
  auth.db.query("INSERT INTO limits VALUES ('resource', ?, 599)").run(Date.now() - 1000);
  await browser(auth).bootstrap();
  const other = browser(anotherHandle(dir));
  expect((await other.request("/auth/bootstrap", "GET", undefined, { "x-forwarded-for": "192.0.2.1" })).status).toBe(429);
  advance(60_001);
  expect((await browser(auth).request("/auth/bootstrap")).status).toBe(200);
});

test("CLI defaults to injected Telegram delivery, cancels failed delivery and revokes without delivery", async () => {
  const { dir } = fixture(); let deliveries = 0, prints = 0;
  await siteEnroll([], dir, async link => { deliveries++; expect(new URL(link).origin === origin).toBe(true); }, () => { prints++; });
  expect(deliveries).toBe(1); expect(prints).toBe(0);
  await expect(siteEnroll([], dir, async () => { throw new Error("Synthetic failure"); }, () => { prints++; })).rejects.toThrow("delivery failed");
  const auth = new SiteAuth(dir, { origin, login: "passkey" }); cleanup.push(() => auth.close());
  expect(auth.db.query<{ count: number }, []>("SELECT count(*) AS count FROM enrollment").get()!.count).toBe(0);
  await siteEnroll(["--revoke"], dir, async () => { deliveries++; });
  expect(deliveries).toBe(1);
});

test("actual web server gates pages, APIs and writes on port zero without provider calls", async () => {
  const child = Bun.spawn([process.execPath, "test/fixtures/site-web-probe.ts"], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text(), errors = await new Response(child.stderr).text();
  // The fixture emits only boolean proof, never credentials or invitation URLs.
  expect(await child.exited).toBe(0); expect(errors.length === 0).toBe(true);
  expect(JSON.parse(output)).toEqual({ requiredRejected: true, protected: true, assets: true, authenticated: true, writes: true, revoked: true, compressed: true, revalidates: true, network: 0 });
});

test("same-browser challenge expiry rejects a valid signature without changing key or session state", async () => {
  const { auth, advance } = fixture(); const { key } = await enroll(auth), client = browser(auth); await client.bootstrap();
  const options = await loginOptions(client), credential = key.authenticate(options.challenge, origin);
  // Keep this exact cookie/CSRF valid so expiry cannot reject at the browser check.
  auth.db.exec("UPDATE browsers SET expires=expires+600000");
  advance(5 * 60_000 + 1);
  expect(count(auth, "browsers")).toBe(1); expect(count(auth, "challenges")).toBe(1);
  expect((await client.request("/auth/login/verify", "POST", { credential })).status).toBe(400);
  expect(count(auth, "challenges")).toBe(0); expect(count(auth, "sessions")).toBe(1); expect(counter(auth)).toBe(0);
});

test("a successful assertion cannot be replayed with either a still-valid browser context or a new challenge", async () => {
  const { auth } = fixture(); const { key } = await enroll(auth), client = browser(auth); await client.bootstrap();
  const originalBrowser = auth.db.query<{ id: string; csrf: string; expires: number }, []>("SELECT * FROM browsers").get()!;
  const options = await loginOptions(client), credential = key.authenticate(options.challenge, origin);
  const captured = client.prepareRequest("/auth/login/verify", "POST", { credential });
  expect((await auth.gate(captured.clone()))?.status).toBe(200);
  expect(count(auth, "sessions")).toBe(2); expect(counter(auth)).toBe(1);
  // Isolate challenge consumption from the independent successful-login browser deletion.
  auth.db.query("INSERT INTO browsers VALUES (?, ?, ?)").run(originalBrowser.id, originalBrowser.csrf, originalBrowser.expires);
  expect((await auth.gate(captured.clone()))?.status).toBe(400);
  await loginOptions(client);
  expect((await auth.gate(captured.clone()))?.status).toBe(400);
  expect(count(auth, "sessions")).toBe(2); expect(counter(auth)).toBe(1);
});

test("concurrent verification of one assertion through two handles commits exactly once", async () => {
  const { auth, dir } = fixture(); const { key } = await enroll(auth), client = browser(auth); await client.bootstrap();
  const options = await loginOptions(client), credential = key.authenticate(options.challenge, origin);
  const captured = client.prepareRequest("/auth/login/verify", "POST", { credential }), second = anotherHandle(dir);
  const results = await Promise.all([auth.gate(captured.clone()), second.gate(captured.clone())]);
  expect(results.map(r => r?.status).sort()).toEqual([200, 400]);
  expect(count(auth, "sessions")).toBe(2); expect(counter(auth)).toBe(1);
  expect(count(auth, "challenges")).toBe(0); expect(count(auth, "browsers")).toBe(0);
});

test("different-browser concurrent assertions cannot overwrite a newer counter", async () => {
  const { auth, dir } = fixture(); const { key } = await enroll(auth), second = anotherHandle(dir);
  const clients = [browser(auth), browser(second)]; for (const client of clients) await client.bootstrap();
  const requests: Request[] = [];
  for (const client of clients) {
    const options = await loginOptions(client);
    requests.push(client.prepareRequest("/auth/login/verify", "POST", { credential: key.authenticate(options.challenge, origin, 1) }));
  }
  const results = await Promise.all([auth.gate(requests[0]!), second.gate(requests[1]!)]);
  expect(results.map(r => r?.status).sort()).toEqual([200, 400]);
  expect(count(auth, "sessions")).toBe(2); expect(counter(auth)).toBe(1); expect(count(auth, "challenges")).toBe(0);
});

test("concurrent first enrollments commit one key and one session", async () => {
  const { auth, dir } = fixture(), second = anotherHandle(dir);
  const enrollment = new URL(auth.enrollmentLink()).hash.slice("#enroll=".length), clients = [browser(auth), browser(second)];
  const requests: Request[] = [];
  for (const client of clients) {
    await client.bootstrap();
    const options = await client.request("/auth/enroll/options", "POST", { enrollment }); expect(options.status).toBe(200);
    requests.push(client.prepareRequest("/auth/enroll/verify", "POST", { credential: softwarePasskey().register((await options.json()).challenge, origin) }));
  }
  const results = await Promise.all([auth.gate(requests[0]!), second.gate(requests[1]!)]);
  expect(results.map(r => r?.status).sort()).toEqual([200, 400]);
  expect(count(auth, "passkeys")).toBe(1); expect(count(auth, "sessions")).toBe(1); expect(count(auth, "enrollment")).toBe(0);
});

test("SQLite failure rolls back enrollment key, invitation consumption and session creation together", async () => {
  const { auth, dir } = fixture(), client = browser(auth), key = softwarePasskey();
  const enrollment = new URL(auth.enrollmentLink()).hash.slice("#enroll=".length); await client.bootstrap();
  const options = await client.request("/auth/enroll/options", "POST", { enrollment }); expect(options.status).toBe(200);
  auth.db.exec("CREATE TEMP TRIGGER fail_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  expect((await client.request("/auth/enroll/verify", "POST", { credential: key.register((await options.json()).challenge, origin) })).status).toBe(400);
  const reopened = anotherHandle(dir);
  expect(count(reopened, "passkeys")).toBe(0); expect(count(reopened, "sessions")).toBe(0);
  expect(count(reopened, "enrollment")).toBe(1); expect(count(reopened, "browsers")).toBe(1); expect(count(reopened, "challenges")).toBe(0);
  auth.db.exec("DROP TRIGGER fail_session");
  const retry = await client.request("/auth/enroll/options", "POST", { enrollment }); expect(retry.status).toBe(200);
  expect((await client.request("/auth/enroll/verify", "POST", { credential: key.register((await retry.json()).challenge, origin) })).status).toBe(200);
  expect(count(reopened, "passkeys")).toBe(1); expect(count(reopened, "sessions")).toBe(1); expect(count(reopened, "enrollment")).toBe(0);
});

test("SQLite failure rolls back an assertion's counter update and new session together", async () => {
  const { auth, dir } = fixture(); const { key } = await enroll(auth), client = browser(auth); await client.bootstrap();
  const options = await loginOptions(client);
  auth.db.exec("CREATE TEMP TRIGGER fail_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  expect((await client.request("/auth/login/verify", "POST", { credential: key.authenticate(options.challenge, origin, 1) })).status).toBe(400);
  const reopened = anotherHandle(dir);
  expect(counter(reopened)).toBe(0); expect(count(reopened, "sessions")).toBe(1); expect(count(reopened, "challenges")).toBe(0);
  auth.db.exec("DROP TRIGGER fail_session");
  const retry = await loginOptions(client);
  expect((await client.request("/auth/login/verify", "POST", { credential: key.authenticate(retry.challenge, origin, 1) })).status).toBe(200);
  expect(counter(reopened)).toBe(1); expect(count(reopened, "sessions")).toBe(2);
});

test("SQLite failure cannot leave revoked keys alongside still-valid sessions", async () => {
  const { auth, dir } = fixture(); const { client } = await enroll(auth);
  auth.db.exec("CREATE TEMP TRIGGER fail_revoke BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  expect(() => auth.revokeAll()).toThrow();
  const reopened = anotherHandle(dir); client.useAuth(reopened);
  expect(count(reopened, "passkeys")).toBe(1); expect(count(reopened, "sessions")).toBe(1);
  expect((await client.request("/api/overview")).status).toBe(200); expect(() => reopened.enrollmentLink()).toThrow();
  auth.db.exec("DROP TRIGGER fail_revoke"); auth.revokeAll();
  expect(count(reopened, "passkeys")).toBe(0); expect(count(reopened, "sessions")).toBe(0);
  expect((await client.request("/api/overview")).status).toBe(401);
});

test("legacy public keys migrate once with counters/transports and cannot resurrect after revocation", async () => {
  const source = fixture(), { key } = await enroll(source.auth);
  const old = source.auth.db.query<{ id: string; publicKey: string; counter: number; transports: string }, []>("SELECT * FROM passkeys").all()
    .map(k => ({ ...k, transports: JSON.parse(k.transports) }));
  const { auth, dir } = fixture(old);
  expect(count(auth, "passkeys")).toBe(1); expect(counter(auth)).toBe(0); expect(count(auth, "migrations")).toBe(1);
  const client = browser(auth); await client.bootstrap();
  const options = await loginOptions(client);
  expect(options.allowCredentials[0].transports).toEqual(["internal"]);
  expect((await client.request("/auth/login/verify", "POST", { credential: key.authenticate(options.challenge, origin, 1) })).status).toBe(200);
  auth.revokeAll();
  // Once marked, the old file is ignored even if it still contains stale keys or is malformed.
  writeFileSync(join(dir, "private/site/passkeys.json"), "malformed legacy backup");
  const reopened = anotherHandle(dir);
  expect(count(reopened, "passkeys")).toBe(0); expect(count(reopened, "sessions")).toBe(0);
  expect(typeof reopened.enrollmentLink() === "string").toBe(true);
});

test("duplicate or malformed legacy keys fail closed without a partial import", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-site-migration-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "private/site"), { recursive: true });
  const old = { id: "synthetic", publicKey: "c3ludGhldGlj", counter: 2, transports: ["internal"] };
  for (const legacy of [[old, old], [{ ...old, counter: -1 }], [{ ...old, transports: [1] }]]) {
    writeFileSync(join(dir, "private/site/passkeys.json"), JSON.stringify(legacy));
    expect(() => new SiteAuth(dir, { origin, login: "passkey" })).toThrow("legacy passkeys");
    const db = new Database(join(dir, "private/site/auth.sqlite"));
    try {
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM passkeys").get()!.n).toBe(0);
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM migrations").get()!.n).toBe(0);
    } finally { db.close(); }
  }
  writeFileSync(join(dir, "private/site/passkeys.json"), JSON.stringify([old]));
  const recovered = anotherHandle(dir);
  expect(count(recovered, "passkeys")).toBe(1); expect(counter(recovered)).toBe(2);
});

test("a completed no-file migration never imports a later stale JSON file", () => {
  const { auth, dir } = fixture();
  writeFileSync(join(dir, "private/site/passkeys.json"), JSON.stringify([{ id: "synthetic", publicKey: "c3ludGhldGlj", counter: 2 }]));
  const reopened = anotherHandle(dir);
  expect(count(auth, "migrations")).toBe(1); expect(count(reopened, "passkeys")).toBe(0);
});

test("retrying bootstrap renews browser lifetime without resetting its prompt allowance", async () => {
  const { auth, advance } = fixture(); const { key } = await enroll(auth), client = browser(auth); await client.bootstrap();
  // Exhaust part of this browser's allowance near the end of its original lifetime.
  advance(299_000);
  for (let n = 0; n < 19; n++) await loginOptions(client);
  await client.bootstrap();
  const options = await loginOptions(client);
  expect((await client.request("/auth/login/options", "POST", {})).status).toBe(429);
  advance(2_000);
  expect((await client.request("/auth/login/verify", "POST", { credential: key.authenticate(options.challenge, origin) })).status).toBe(200);
});

test("a visit more than a day after the last renewal slides the same Strict cookie to 90 days", async () => {
  const { auth, advance } = fixture(); const { client } = await enroll(auth);
  expect(auth.renewal(client.prepareRequest("/"))).toBeNull();
  advance(86_400_000 + 1);
  const renewed = auth.renewal(client.prepareRequest("/"))!;
  for (const flag of ["__Host-desk-session=", "HttpOnly", "Secure", "SameSite=Strict", "Max-Age=7776000", "Path=/"]) expect(renewed.includes(flag)).toBe(true);
  expect(client.prepareRequest("/").headers.get("cookie")!.split("; ")).toContain(renewed.split(";")[0]!);
  expect(auth.renewal(client.prepareRequest("/"))).toBeNull();
  // 90 days after sign-in, but only 89 after the renewal.
  advance(89 * 86_400_000);
  expect((await client.request("/api/overview")).status).toBe(200);
  advance(86_400_000 + 1);
  expect((await client.request("/api/overview")).status).toBe(401);
  expect(auth.renewal(client.prepareRequest("/"))).toBeNull();
  expect(auth.renewal(browser(auth).prepareRequest("/"))).toBeNull();
});

test("the login page returns only to a same-site path, and skips the prompt when the browser is signed in", async () => {
  const source = readFileSync(join(import.meta.dir, "../web/login.js"), "utf8");
  async function landing(search: string, signedIn = true) {
    let replaced = null as string | null;
    const element = () => ({ textContent: "", disabled: false, addEventListener() {} });
    const location = { origin, search, hash: "", replace(to: string) { replaced = to; } };
    new Function("location", "history", "document", "fetch", source)(location, { replaceState() {} }, { querySelector: element }, async () => ({ ok: signedIn }));
    await new Promise(resolve => setTimeout(resolve, 0));
    return replaced;
  }
  expect(await landing("?next=" + encodeURIComponent("/co/AAA?view=chart"))).toBe("/co/AAA?view=chart");
  expect(await landing("")).toBe("/");
  for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example/", "/\t/evil.example/", "/login", "/auth/logout", "co/AAA"])
    expect(await landing("?next=" + encodeURIComponent(next))).toBe("/");
  expect(await landing("?next=" + encodeURIComponent("/co/AAA"), false)).toBeNull();
});

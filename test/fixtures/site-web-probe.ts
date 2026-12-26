import { rmSync, unlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateDemoData } from "../../scripts/demo-data";
import { SiteAuth } from "../../src/web/site-auth";
import { softwarePasskey } from "./software-passkey";

const dir = generateDemoData(), origin = "https://desk.example.org";
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
process.env.DESK_DEMO = "0";
process.env.DESK_SITE_LOGIN = "required";
unlinkSync(join(dir, "DEMO.json"));
mkdirSync(join(dir, "private"), { recursive: true });
let network = 0;
const nativeFetch = fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
  network++; throw new Error("Provider calls forbidden");
}) as typeof fetch;
const { startWebServer } = await import("../../src/web/server");
let requiredRejected = false;
try {
  const unexpected = await startWebServer({ port: 0 });
  await unexpected.stop(true);
} catch (error) {
  requiredRejected = error instanceof Error && error.message.startsWith("Passkey site login is required;");
}
writeFileSync(join(dir, "private/site.json"), JSON.stringify({ origin, login: "passkey" }));
const server = await startWebServer({ port: 0 }), auth = new SiteAuth(dir, { origin, login: "passkey" });
let cookie = "", csrf = "";
async function request(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url.origin + path, { method, redirect: "manual", headers: { host: new URL(origin).host, cookie,
    ...(method === "POST" ? { origin, "content-type": "application/json", "x-csrf-token": csrf } : {}), ...headers,
  }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (response.headers.has("set-cookie")) cookie += "; " + response.headers.get("set-cookie")!.split(";")[0];
  return response;
}
try {
  const protectedRoutes = await Promise.all(["/", "/index.html", "/css/desk.css", "/api/overview", "/api/theme-strength", "/api/live-state", "/api/prices", "/api/returns", "/api/unknown", "/api/now", "/api/company/AAA", "/co/AAA", "/book", "/desk", "/sw.js", "/manifest.webmanifest", "/api/plan", "/api/desk", "/api/market-book", "/api/site-ideas", "/api/book"].map(path => request(path)));
  const protectedAll = protectedRoutes.every(r => [303, 401].includes(r.status) && r.headers.get("cache-control") === "no-store");
  const assets = await Promise.all(["/login", "/login.js", "/login.css"].map(path => request(path)));
  const assetsOK = assets.every(r => r.status === 200 && r.headers.get("referrer-policy") === "no-referrer") && (await assets[0]!.text()).includes("passkey");
  const bootstrap = await request("/auth/bootstrap"); csrf = (await bootstrap.json()).csrfToken;
  const enrollment = new URL(auth.enrollmentLink()).hash.slice("#enroll=".length);
  const options = await request("/auth/enroll/options", "POST", { enrollment });
  const key = softwarePasskey();
  const registered = await request("/auth/enroll/verify", "POST", { credential: key.register((await options.json()).challenge, origin) });
  const page = await request("/", "GET", undefined, { "accept-encoding": "gzip" }), api = await request("/api/notes"), unknown = await request("/api/unknown");
  const compressed = page.headers.get("content-encoding") === "gzip" && page.headers.get("cache-control") === "no-store" && (await page.clone().text()).includes("site-snapshot");
  // Scripts are revalidated, not re-downloaded: a validator on 200, then 304 for either kind of check.
  const script = await request("/js/first.js", "GET", undefined, { "accept-encoding": "gzip" });
  const etag = script.headers.get("etag") ?? "", modified = script.headers.get("last-modified") ?? "";
  const byTag = await request("/js/first.js", "GET", undefined, { "if-none-match": etag }), byDate = await request("/js/first.js", "GET", undefined, { "if-modified-since": modified });
  const revalidates = script.status === 200 && script.headers.get("cache-control") === "private, no-cache" && script.headers.get("content-encoding") === "gzip"
    && etag.startsWith('W/"') && byTag.status === 304 && byTag.headers.get("etag") === etag && byDate.status === 304 && (await byTag.text()) === "";
  const session = await request("/auth/session"); csrf = (await session.json()).csrfToken;
  const noCsrf = await request("/api/symbol/AAA/refresh?kind=quote", "POST", {}, { "x-csrf-token": "" });
  // An unsupported kind proves that the authorized POST reached application routing without spending credits.
  const accepted = await request("/api/symbol/AAA/refresh?kind=unknown", "POST", {});
  const foreign = await request("/api/notes", "GET", undefined, { host: "foreign.example.org" });
  auth.revokeAll();
  const revoked = await request("/api/notes");
  console.log(JSON.stringify({ requiredRejected, protected: protectedAll && foreign.status === 403, assets: assetsOK,
    authenticated: registered.status === 200 && page.status === 200 && api.status === 200 && unknown.status === 404,
    writes: noCsrf.status === 403 && accepted.status === 400, revoked: revoked.status === 401, compressed, revalidates, network }));
} catch { console.error("Synthetic site integration failed."); process.exitCode = 1; }
finally { await server.stop(true); auth.close(); rmSync(dir, { recursive: true, force: true }); }

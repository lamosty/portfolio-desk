import { setDefaultTimeout, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { spawnSync } from "node:child_process";
import { DESK_USER_AGENT, politeFetch, politeResponseRefusal, politeSourcePause, PoliteRefusal, retryAfterMs, withPoliteHttp, type PolitePolicy } from "../src/data/polite-http";

// Lock/fsync and child-process fixtures need room under the low-priority test runner.
setDefaultTimeout(30_000);

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(body = "ok", status = 200, headers: Record<string, string> = { "content-type": "text/plain" }) {
  const stateDir = mkdtempSync(join(tmpdir(), "desk-http-test-")); dirs.push(stateDir);
  let clock = 1_800_000_000_000;
  const starts: number[] = [], inits: RequestInit[] = [];
  const policy: PolitePolicy = { stateDir, now: () => clock, sleep: async ms => { clock += ms; }, fetch: (async (_url, init) => { starts.push(clock); inits.push(init!); return new Response(body, { status, headers }); }) as typeof fetch };
  return { policy, starts, inits, now: () => clock, advance: (ms: number) => { clock += ms; } };
}
test("official board API spaces all requests by one second and each endpoint by ten across callers", async () => {
  const f = fixture(), start = f.now();
  await politeFetch("https://a.4cdn.org/fictional/catalog.json", {}, f.policy);
  await politeFetch("https://a.4cdn.org/fictional/thread/41.json", {}, f.policy);
  await politeFetch("https://a.4cdn.org/fictional/catalog.json", {}, { ...f.policy });
  await politeFetch("https://a.4cdn.org/fictional/thread/41.json", {}, f.policy);
  expect(f.starts).toEqual([start, start + 1000, start + 10_000, start + 11_000]);
  const failed = fixture("", 304), at = failed.now();
  await politeFetch("https://a.4cdn.org/fictional/catalog.json", {}, failed.policy);
  await politeFetch("https://a.4cdn.org/fictional/catalog.json", {}, failed.policy);
  expect(failed.starts).toEqual([at, at + 10_000]);
});
test("MarketData requests go one second apart across callers", async () => {
  const f = fixture(), start = f.now();
  await politeFetch("https://api.marketdata.app/v1/stocks/quotes/FICX/", {}, f.policy);
  await politeFetch("https://api.marketdata.app/v1/stocks/quotes/FICY/", {}, { ...f.policy });
  expect(f.starts).toEqual([start, start + 1000]);
});
test("cooldown inspection uses the SEC host family without fetching or extending the pause", async () => {
  const f = fixture("denied", 403);
  await politeFetch("https://www.sec.gov/test", {}, f.policy);
  const file = join(f.policy.stateDir!, "sec.gov.json"), saved = readFileSync(file, "utf8");
  expect(politeSourcePause("data.sec.gov", f.now(), f.policy.stateDir)).toEqual({ until: f.now() + 864e5, status: 403 });
  expect(politeSourcePause("sec.gov", f.now() + 864e5, f.policy.stateDir)).toBeUndefined();
  expect(f.starts).toHaveLength(1); expect(readFileSync(file, "utf8")).toBe(saved);
});
test("SEC request evidence retains public paths and contact presence, never identifying headers or queries", async () => {
  const f = fixture();
  await politeFetch("https://www.sec.gov/Archives/public.htm?private=hidden-value", { headers: { "User-Agent": "Synthetic desk public-research@example.test", "X-Test": "hidden-header" } }, f.policy);
  const log = readFileSync(join(f.policy.stateDir!, "sec-requests.jsonl"), "utf8");
  expect(JSON.parse(log)).toMatchObject({ host: "www.sec.gov", path: "/Archives/public.htm", declaredContact: true, pid: process.pid });
  expect(log).not.toContain("public-research"); expect(log).not.toContain("hidden");
});
test("test preload supplies an absolute state directory to inherited child environments", async () => {
  expect(isAbsolute(process.env.DESK_HTTP_STATE_DIR ?? "")).toBe(true);
  const cmd = [process.execPath, "-e", "process.exit(process.env.DESK_HTTP_STATE_DIR ? 0 : 1)"];
  expect([Bun.spawnSync({ cmd }).exitCode, Bun.spawnSync({ cmd, env: { ...process.env } }).exitCode]).toEqual([0, 0]);
  expect(await Bun.spawn({ cmd }).exited).toBe(0);
  expect(spawnSync(cmd[0]!, cmd.slice(1)).status).toBe(0);
});
test("test preload clears state between files while preserving it for each file's children", () => {
  const home = mkdtempSync(join(tmpdir(), "desk-http-files-")); dirs.push(home);
  const stateDir = join(home, "http"); mkdirSync(stateDir);
  const body = `
    import { expect, test } from "bun:test";
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { politeFetch, politeExitCode } from ${JSON.stringify(join(import.meta.dir, "../src/data/polite-http.ts"))};
    const root = process.env.DESK_HTTP_STATE_DIR!;
    const refusal = join(root, "host.json"), cache = join(root, "cache");
    test("starts clean and shares state with its child", async () => {
      expect(existsSync(refusal)).toBe(false); expect(existsSync(cache)).toBe(false);
      expect(politeExitCode(7)).toBe(7);
      expect((await politeFetch("https://file-isolation.example/", {}, { fetch: async () => new Response("denied", { status: 403 }) })).status).toBe(403);
      expect(politeExitCode(7)).toBe(0);
      writeFileSync(refusal, JSON.stringify({ status: 403, until: Date.now() + 86400000 }));
      mkdirSync(cache); writeFileSync(join(cache, "entry"), "mock response");
      const child = Bun.spawnSync({ cmd: [process.execPath, "-e",
        'import { existsSync } from "node:fs"; import { join } from "node:path"; process.exit(existsSync(join(process.env.DESK_HTTP_STATE_DIR, "host.json")) && existsSync(join(process.env.DESK_HTTP_STATE_DIR, "cache/entry")) ? 0 : 1)'
      ] });
      expect(child.exitCode).toBe(0);
    });
    test("keeps state inside the file", () => { expect(existsSync(refusal)).toBe(true); });
  `;
  for (const name of ["one.test.ts", "two.test.ts"]) writeFileSync(join(home, name), body);
  const result = Bun.spawnSync({
    cmd: [process.execPath, "test", "--preload", join(import.meta.dir, "preload.ts"), "one.test.ts", "two.test.ts"],
    cwd: home, env: { ...process.env, DESK_HTTP_STATE_DIR: stateDir },
  });
  expect(result.stderr.toString()).toContain("4 pass");
  expect(result.exitCode).toBe(0);
});
test("test-only memory reset refuses unset, relative and aliased live state", () => {
  const home = mkdtempSync(join(tmpdir(), "desk-http-reset-guard-")); dirs.push(home);
  const live = join(home, ".local/state/oml-desk/http"), alias = join(home, "alias");
  mkdirSync(live, { recursive: true }); symlinkSync(live, alias);
  for (const stateDir of [undefined, "relative", live, alias]) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.DESK_HTTP_STATE_DIR;
    if (stateDir !== undefined) env.DESK_HTTP_STATE_DIR = stateDir;
    const result = Bun.spawnSync({
      cmd: [process.execPath, "-e", `import { resetPoliteHttpForTests } from ${JSON.stringify(join(import.meta.dir, "../src/data/polite-http.ts"))}; resetPoliteHttpForTests();`],
      cwd: home, env,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Cannot reset polite HTTP tests against live state.");
  }
});
test("absolute state environment overrides the default; relative and unset values keep HOME fallback", () => {
  const home = mkdtempSync(join(tmpdir(), "desk-http-home-")); dirs.push(home);
  const live = join(home, ".local/state/oml-desk/http"), isolated = join(home, "isolated");
  const module = join(import.meta.dir, "../src/data/polite-http.ts");
  for (const [override, host, expected] of [[isolated, "absolute.example", isolated], ["relative", "relative.example", live], [undefined, "unset.example", live]] as const) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.DESK_HTTP_STATE_DIR;
    if (override !== undefined) env.DESK_HTTP_STATE_DIR = override;
    const result = Bun.spawnSync({ cmd: [process.execPath, "-e", `
      import { politeFetch } from ${JSON.stringify(module)};
      await politeFetch("https://${host}/", {}, { fetch: async () => new Response("denied", { status: 403 }) });
    `], env, cwd: home });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(expected, `${host}.json`), "utf8")).status).toBe(403);
    expect(existsSync(join(expected === live ? isolated : live, `${host}.json`))).toBe(false);
  }
});
test("test preload rejects missing, relative and live directories before importing tests", () => {
  const home = mkdtempSync(join(tmpdir(), "desk-http-guard-")); dirs.push(home);
  const live = join(home, ".local/state/oml-desk/http"), alias = join(home, "alias");
  mkdirSync(live, { recursive: true }); symlinkSync(live, alias);
  for (const stateDir of [undefined, "relative", live, join(live, "..", "http"), alias]) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.DESK_HTTP_STATE_DIR;
    if (stateDir !== undefined) env.DESK_HTTP_STATE_DIR = stateDir;
    const result = Bun.spawnSync({
      cmd: [process.execPath, "--preload", join(import.meta.dir, "preload.ts"), "-e", "throw new Error('test body reached')"],
      cwd: home, env,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Run bun run test [files] instead of bun test to isolate polite HTTP state.");
    expect(result.stderr.toString()).not.toContain("test body reached");
  }
});
test("test pacing override allows repeated mocked requests with a frozen clock", () => {
  const home = mkdtempSync(join(tmpdir(), "desk-http-zero-")); dirs.push(home);
  mkdirSync(join(home, "http"));
  writeFileSync(join(home, "http/zero.example.json"), JSON.stringify({ next: 1_800_000_010_000 }));
  const result = Bun.spawnSync({ cmd: [process.execPath, "-e", `
    import { politeFetch } from ${JSON.stringify(join(import.meta.dir, "../src/data/polite-http.ts"))};
    Date.now = () => 1_800_000_000_000;
    const starts = [];
    globalThis.fetch = async () => { starts.push(Date.now()); return new Response("ok"); };
    for (let i = 0; i < 2; i++) await politeFetch("https://zero.example/", {}, { deadline: Date.now() + 1000 });
    let backoffCalls = 0;
    globalThis.fetch = async () => { backoffCalls++; return new Response("later", { headers: { "retry-after": "7200" } }); };
    await politeFetch("https://backoff.example/");
    try { await politeFetch("https://backoff.example/", {}, { deadline: Date.now() + 1000 }); process.exit(1); }
    catch (error) { if (!String(error).includes("pacing exceeds request deadline")) throw error; }
    if (backoffCalls !== 1) throw new Error("Server backoff was bypassed");
    console.log(JSON.stringify(starts));
  `], cwd: home, env: { ...process.env, HOME: home, DESK_HTTP_STATE_DIR: join(home, "http"), DESK_HTTP_PACE_MS: "0" } });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual([1_800_000_000_000, 1_800_000_000_000]);
});
test("zero test pacing preserves persisted refusal cooldowns across processes", () => {
  const home = mkdtempSync(join(tmpdir(), "desk-http-cooldown-")); dirs.push(home);
  const env = { ...process.env, HOME: home, DESK_HTTP_STATE_DIR: join(home, "http"), DESK_HTTP_PACE_MS: "0" };
  const module = JSON.stringify(join(import.meta.dir, "../src/data/polite-http.ts"));
  const refused = Bun.spawnSync({ cmd: [process.execPath, "-e", `
    import { politeFetch } from ${module};
    globalThis.fetch = async () => new Response("denied", { status: 403 });
    console.log((await politeFetch("https://cooldown.example/")).status);
  `], cwd: home, env });
  expect(refused.exitCode).toBe(0); expect(refused.stdout.toString().trim()).toBe("403");
  const next = Bun.spawnSync({ cmd: [process.execPath, "-e", `
    import { politeFetch, PoliteRefusal } from ${module};
    globalThis.fetch = async () => { throw new Error("must not dispatch"); };
    try { await politeFetch("https://cooldown.example/"); process.exit(1); }
    catch (error) { if (!(error instanceof PoliteRefusal)) throw error; console.log("cooldown"); }
  `], cwd: home, env });
  expect(next.exitCode).toBe(0); expect(next.stdout.toString().trim()).toBe("cooldown");
  expect(JSON.parse(readFileSync(join(home, "http/cooldown.example.json"), "utf8")).until).toBeGreaterThan(Date.now() + 23 * 3600_000);
});
test("old cooldown state without optional refusal times keeps its existing behavior", async () => {
  const f = fixture();
  writeFileSync(join(f.policy.stateDir!, "one.example.json"), JSON.stringify({ next: f.now(), until: f.now() + 3600_000, status: 403, reason: "HTTP 403" }));
  try {
    await politeFetch("https://one.example/a", {}, f.policy);
    throw new Error("Expected the stored cooldown");
  } catch (e) {
    expect(e).toBeInstanceOf(PoliteRefusal);
    const refusal = e as PoliteRefusal;
    expect(refusal.message).toBe("Outside source paused: one.example (403; HTTP 403).");
    expect(refusal.status).toBe(403); expect(refusal.reason).toBe("HTTP 403");
    expect(refusal.refusedAt).toBeUndefined(); expect(refusal.retryAt).toBeUndefined();
  }
  expect(f.starts).toHaveLength(0);
});
test("new refusals expose optional timing without changing the returned response or gate", async () => {
  const f = fixture("refused", 403), at = f.now(), retryAt = at + 24 * 3600_000;
  const response = await politeFetch("https://one.example/a", {}, f.policy);
  expect(response.status).toBe(403); expect(await response.text()).toBe("refused");
  expect(politeResponseRefusal(response)).toMatchObject({ status: 403, refusedAt: at, retryAt });
  expect(JSON.parse(readFileSync(join(f.policy.stateDir!, "one.example.json"), "utf8"))).toMatchObject({ until: retryAt, refusedAt: at, retryAt });
  try { await politeFetch("https://one.example/b", {}, f.policy); throw new Error("Expected the process gate"); }
  catch (e) { expect(e).toMatchObject({ status: 0, reason: "refused earlier in this run", refusedAt: at, retryAt }); }
  expect(f.starts).toHaveLength(1);
});
test("invalid future pacing is repaired and logged once even when dispatch is budget-blocked", async () => {
  const f = fixture(), file = join(f.policy.stateDir!, "one.example.json");
  writeFileSync(file, JSON.stringify({ next: f.now() + 5_000_000_000 }));
  for (let i = 0; i < 2; i++) {
    await expect(politeFetch("https://one.example/", {}, { ...f.policy, beforeRequest: () => { throw new Error("budget blocked"); } })).rejects.toThrow("budget blocked");
  }
  expect(JSON.parse(readFileSync(file, "utf8")).next).toBe(0);
  const log = readFileSync(join(f.policy.stateDir!, "refusals.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(log).toHaveLength(1);
  expect(log[0]).toMatchObject({ host: "one.example", status: 0, reason: "invalid pacing state" });
  await politeFetch("https://one.example/", {}, f.policy);
  expect(f.starts).toEqual([1_800_000_000_000]);
});
test("server-directed Retry-After keeps its status and is not repaired as corrupt pacing", async () => {
  const f = fixture("later", 200, { "content-type": "text/plain", "retry-after": "7200" });
  await politeFetch("https://one.example/", {}, f.policy);
  const state = JSON.parse(readFileSync(join(f.policy.stateDir!, "one.example.json"), "utf8"));
  expect(state).toMatchObject({ next: f.now() + 7_200_000, status: 200, reason: "Retry-After" });
  await politeFetch("https://one.example/again", {}, f.policy);
  expect(f.starts[1]! - f.starts[0]!).toBe(7_200_000);
  expect(existsSync(join(f.policy.stateDir!, "refusals.jsonl"))).toBe(false);
});
test("separate callers share host starts, and different hosts do not wait", async () => {
  const f = fixture();
  await politeFetch("https://one.example/a", {}, f.policy);
  await politeFetch("https://one.example/b", {}, { ...f.policy });
  await politeFetch("https://two.example/a", {}, f.policy);
  expect(f.starts).toEqual([1_800_000_000_000, 1_800_000_010_000, 1_800_000_010_000]);
  expect(new Headers(f.inits[0]!.headers).get("user-agent")).toBe(DESK_USER_AGENT);
  expect(f.inits[0]!.redirect).toBe("manual");
});
test("SEC hosts share the existing stricter-than-published ceiling", async () => {
  const f = fixture();
  await politeFetch("https://www.sec.gov/a", {}, f.policy);
  await politeFetch("https://data.sec.gov/b", {}, f.policy);
  expect(f.starts[1]! - f.starts[0]!).toBe(150);
});
test("early timer wakeups cannot shorten the host interval", async () => {
  const f = fixture(); let waits = 0;
  await politeFetch("https://one.example/a", {}, f.policy);
  await politeFetch("https://one.example/b", {}, { ...f.policy, sleep: async ms => {
    waits++; f.advance(waits === 1 ? ms - 0.5 : ms);
  } });
  expect(waits).toBe(2);
  expect(f.starts[1]! - f.starts[0]!).toBeGreaterThanOrEqual(10_000);
});
test("scoped pacing isolates nested provider calls and restores the outer policy", async () => {
  const a = fixture(), b = fixture(), explicit = fixture();
  const call = (f: ReturnType<typeof fixture>) => politeFetch("https://one.example/a", {}, { fetch: f.policy.fetch });
  await withPoliteHttp(a.policy, async () => {
    await call(a);
    await withPoliteHttp(b.policy, async () => { await call(b); await call(b); });
    await call(a);
    // An explicit caller policy takes precedence over the surrounding scope.
    await politeFetch("https://one.example/a", {}, explicit.policy);
  });
  expect(a.starts).toEqual([1_800_000_000_000, 1_800_000_010_000]);
  expect(b.starts).toEqual([1_800_000_000_000, 1_800_000_010_000]);
  expect(explicit.starts).toEqual([1_800_000_000_000]);
});
test("429 preserves paid response headers, persists Retry-After and never retries", async () => {
  const f = fixture("limited", 429, { "content-type": "text/plain", "retry-after": "7200" });
  expect((await politeFetch("https://one.example/a?api_key=not-a-real-key", {}, f.policy)).status).toBe(429);
  f.advance(8000_000);
  await expect(politeFetch("https://one.example/b", {}, f.policy)).rejects.toBeInstanceOf(PoliteRefusal);
  expect(f.starts).toHaveLength(1);
  const state = JSON.parse(readFileSync(join(f.policy.stateDir!, "one.example.json"), "utf8"));
  expect(state.until).toBe(1_800_007_200_000);
  const log = readFileSync(join(f.policy.stateDir!, "refusals.jsonl"), "utf8");
  expect(log).not.toContain("api_key"); expect(log).not.toContain("not-a-real-key");
});
test("403 and successful HTML challenge pages stop the host, without retry", async () => {
  for (const [body, status] of [["denied", 403], ["<html><title>Just a moment...</title><div id='challenge-form'></div></html>", 200]] as const) {
    const f = fixture(body, status, { "content-type": "text/html" });
    try { await politeFetch("https://one.example/a", {}, f.policy); } catch (e) { expect(e).toBeInstanceOf(PoliteRefusal); }
    await expect(politeFetch("https://one.example/b", {}, f.policy)).rejects.toBeInstanceOf(PoliteRefusal);
    expect(f.starts).toHaveLength(1);
  }
});
test("a story discussing captcha is not itself a block page", async () => {
  const f = fixture("<html><title>Security results</title><p>We improved our captcha and blocked attacks.</p><form><div class='g-recaptcha'></div></form></html>", 200, { "content-type": "text/html" });
  expect((await politeFetch("https://one.example/a", {}, f.policy)).ok).toBe(true);
});
test("deadline and cancellation prevent dispatch and billing after a pacing wait", async () => {
  const f = fixture(); let reserved = 0;
  await politeFetch("https://one.example/a", {}, f.policy);
  await expect(politeFetch("https://one.example/b", {}, { ...f.policy, deadline: f.now() + 5000, beforeRequest: () => { reserved++; } })).rejects.toThrow("deadline");
  const stop = new AbortController(); stop.abort();
  await expect(politeFetch("https://two.example/a", { signal: stop.signal }, { ...f.policy, beforeRequest: () => { reserved++; } })).rejects.toThrow("cancelled");
  expect(reserved).toBe(0); expect(f.starts).toHaveLength(1);
});
test("cache reuses successful public reads only until their TTL", async () => {
  const f = fixture("cached");
  expect(await (await politeFetch("https://one.example/a", {}, { ...f.policy, cacheMs: 60_000 })).text()).toBe("cached");
  await politeFetch("https://one.example/a", {}, { ...f.policy, cacheMs: 60_000 });
  expect(f.starts).toHaveLength(1);
  f.advance(60_000);
  await politeFetch("https://one.example/a", {}, { ...f.policy, cacheMs: 60_000 });
  expect(f.starts).toHaveLength(2);
});
test("outbound private contact is refused before any request", async () => {
  const f = fixture();
  await expect(politeFetch("https://one.example/a", { headers: { From: "no-reply@gmail.com" } }, f.policy)).rejects.toThrow("personal contact");
  expect(f.starts).toHaveLength(0);
});
test("account-specific 403 exemption cannot bypass 429", async () => {
  const f = fixture("limited", 429);
  await politeFetch("https://api.x.com/a", {}, { ...f.policy, isRefusal: () => false });
  await expect(politeFetch("https://api.x.com/b", {}, { ...f.policy, isRefusal: () => false })).rejects.toBeInstanceOf(PoliteRefusal);
  expect(f.starts).toHaveLength(1);
});
test("Retry-After accepts seconds and HTTP dates", () => {
  expect(retryAfterMs("12", 0)).toBe(12000);
  expect(retryAfterMs("Thu, 22 Oct 2026 12:00:00 GMT", Date.parse("2026-10-22T11:00:00Z"))).toBe(3600000);
  expect(retryAfterMs("invalid", 0)).toBe(0);
});

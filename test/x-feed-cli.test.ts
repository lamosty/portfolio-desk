import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
const root = resolve(import.meta.dir, "..");
test("synthetic env-file token is consumed without disclosure; unattended collector is one-shot/cadence-gated", async () => {
  const child = Bun.spawn([process.execPath, "test/fixtures/x-feed-probe.ts", "cli"], { cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH! }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); expect(code).toBe(0); expect(err).toBe("");
  const r = JSON.parse(out); expect(r.first).toMatchObject({ status: "complete", requests: 2, collected: 1, conservativeUnits: 150 }); expect(r.second.status).toBe("cadence"); expect(r.secretAbsent).toBe(true); expect(r.hasRaw).toBe(true); expect(r.fileModes.every((n: number) => n === 0o600)).toBe(true); expect(r.directoryMode).toBe(0o700); expect(out).not.toContain("synthetic-collector-token");
});
test("actual CLI absent/invalid config has fixed sanitized output and no provider work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-x-cli-disabled-")); try {
    mkdirSync(join(dir, "empty"));
    for (const xFeed of [undefined, { enabled: true, handles: ["private/invalid"], monthlyBudgetUsd: Infinity, cadenceMinutes: 5 }]) {
      writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ xFeed, omlDir: "empty" }));
      const child = Bun.spawn([process.execPath, "scripts/collect-x.ts"], { cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code).toBe(xFeed ? 1 : 0); if (!xFeed) expect(out).toBe("X feed collection is switched off.\n"); else { expect(out).toBe(""); expect(err).toContain("X feed failed: X feed settings are invalid."); expect(err).toContain("src/data/x-feed.ts:"); } expect(out + err).not.toContain("private/invalid");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("original replay errors retain their message, record and location while secrets stay out", async () => {
  for (const status of ["diagnostic", "diagnostic-cause"]) {
    const child = Bun.spawn([process.execPath, "--preload", "./test/fixtures/x-feed-job-probe.ts", "scripts/collect-x.ts"], {
      cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, X_TEST_STATUS: status, X_TEST_SECRET: "synthetic-env-secret" }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(1); expect(err).toBe("");
    expect(out).toBe("X feed failed during replay at record 241: Cannot replay [private] [private] [private]; at src/data/x-feed.ts:99:7 <- src/data/x-feed.ts:315:5.\n");
  }
});
test("a real replay exception reaches diagnostics before token lookup or provider work", async () => {
  const { collectX } = await import("./fixtures/x-provider"), { XFeedStore } = await import("../src/data/x-feed-store");
  const dir = mkdtempSync(join(tmpdir(), "desk-x-replay-failure-")), store = new XFeedStore(dir);
  const failures: { error: unknown; context: unknown }[] = []; let storeOpen = true;
  try {
    expect(await store.lock(new AbortController().signal)).toBe(true); store.load(() => {});
    store.append({ type: "unsupported-fixture-event" }, () => {}); await store.close(); storeOpen = false;
    const result = await collectX({ dataDir: dir, settings: { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 1, cadenceMinutes: 5 },
      getToken: () => { throw new Error("Token lookup must not run after failed replay."); },
      fetch: (() => { throw new Error("Provider calls forbidden."); }) as unknown as typeof fetch,
      onError: (error, context) => { failures.push({ error, context }); } });
    expect(result).toMatchObject({ status: "unavailable", requests: 0 }); expect(failures).toHaveLength(1);
    expect(failures[0]!.context).toEqual({ stage: "replay", recordSequence: 1 });
    expect(failures[0]!.error).toBeInstanceOf(Error);
    expect((failures[0]!.error as Error).stack).toContain("src/data/x-feed.ts:");
  } finally { if (storeOpen) await store.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("scheduled collector explains expected stops without failing and keeps unsafe failures nonzero", async () => {
  for (const status of ["budget", "bounded", "partial", "busy", "cadence", "no_token", "complete", "unavailable"]) {
    const child = Bun.spawn([process.execPath, "--preload", "./test/fixtures/x-feed-job-probe.ts", "scripts/collect-x.ts"], {
      cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, X_TEST_STATUS: status }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(status === "unavailable" ? 1 : 0); expect(err).toBe("");
    expect(out.trim().split("\n")).toHaveLength(1); expect(out).toStartWith("X feed ");
    if (status === "budget") expect(out).toContain("paused at its spending limit");
    if (status === "partial") { expect(out).toContain("remain incomplete"); expect(out).not.toContain("will be retried"); }
    if (status === "unavailable") expect(out).toContain("could not run safely");
  }
});
test("public 1Password template contains placeholder references only; no op dependency in runtime", () => {
  const template = readFileSync(join(root, "examples/desk-secrets.tpl"), "utf8"), lines = template.trimEnd().split("\n");
  expect(lines).toHaveLength(9); expect(lines.every(l => /^[A-Z_]+="\{\{ op:\/\/PLACEHOLDER_VAULT\/PLACEHOLDER_ITEM\/[A-Z_]+ \}\}"$/.test(l))).toBe(true); expect(lines.some(l => l.startsWith("X_BEARER_TOKEN="))).toBe(true);
  expect(readFileSync(join(root, "src/data/x-feed.ts"), "utf8")).not.toContain("op inject");
});
test("scheduled CLI reports automatic timeout recoveries and their full charge", async () => {
  const child = Bun.spawn([process.execPath, "--preload", "./test/fixtures/x-feed-job-probe.ts", "scripts/collect-x.ts"], {
    cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, X_TEST_STATUS: "complete", X_TEST_TIMEOUT_RECOVERY: "1" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code).toBe(0); expect(err).toBe("");
  expect(out).toBe("X feed automatically acknowledged 2 timeouts with no response after one hour, charged at full holds ($0.40).\nX feed collection completed with 0 posts collected.\n");
});
test("actual acknowledgement-only CLI exits after the named hold without a provider sign-in or collection", async () => {
  const { XFeedStore } = await import("../src/data/x-feed-store");
  const dir = mkdtempSync(join(tmpdir(), "desk-x-cli-ack-only-")), id = crypto.randomUUID(), at = Date.now() - 1000;
  const store = new XFeedStore(dir);
  let storeOpen = true;
  try {
    mkdirSync(join(dir, "empty"));
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ omlDir: "empty", xFeed: { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 1, cadenceMinutes: 60 } }));
    expect(await store.lock(new AbortController().signal)).toBe(true); store.load(() => {});
    store.append({ type: "reserve", reservation: { id, kind: "post", maximum: 40, units: 2000, months: [new Date(at).toISOString().slice(0, 7)], at } }, () => {});
    await store.close(); storeOpen = false;
    const child = Bun.spawn([process.execPath, "scripts/collect-x.ts", "--acknowledge-unknown", id, "--acknowledge-only"], {
      cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(0); expect(err).toBe("");
    expect(out).toBe("X feed acknowledged 1 unknown responses, charged at full holds ($0.20).\nX feed acknowledgement-only check completed; no collection was started.\n");
    const reader = new XFeedStore(dir, true);
    try {
      const records = reader.readSnapshot(() => {});
      expect(records).toHaveLength(2);
      expect(records[1]!.event).toMatchObject({ type: "run", operatorAcknowledgement: { reservationId: id, units: 2000 } });
    } finally { await reader.close(); }
  } finally { if (storeOpen) await store.close(); rmSync(dir, { recursive: true, force: true }); }
});

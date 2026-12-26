import { expect, test } from "bun:test";
import { mkdtempXBudget } from "./fixtures/x-budget";
import { collectX } from "./fixtures/x-provider";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { XFeedStore, type XRecord } from "../src/data/x-feed-store";
import { xPostsFromRecords } from "../src/data/x-feed";

const now = Date.parse("2026-10-24T00:00:00Z");
const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 2, cadenceMinutes: 5 };
async function seedUnknown(root: string) {
  const store = new XFeedStore(root), id = crypto.randomUUID();
  try {
    expect(await store.lock(new AbortController().signal)).toBe(true); store.load(() => {});
    store.append({ type: "reserve", reservation: { id, kind: "post", maximum: 40, units: 2000, months: ["2026-10"], at: now } }, () => {});
  } finally { await store.close(); }
  return id;
}
async function journal(root: string, events: unknown[] = []): Promise<XRecord[]> {
  const store = new XFeedStore(root);
  try {
    expect(await store.lock(new AbortController().signal)).toBe(true);
    const records = store.load(() => {});
    for (const event of events) store.append(event, () => {});
    return records;
  } finally { await store.close(); }
}
async function fixture(monthlyBudgetUsd = 5) {
  const root = mkdtempXBudget(join(tmpdir(), "desk-x-timeout-")), lookup = crypto.randomUUID();
  await journal(root, [
    { type: "reserve", reservation: { id: lookup, kind: "user", maximum: 1, units: 100, months: ["2026-10"], at: now } },
    { type: "response", reservationId: lookup, settled: { units: 100, expectedUnits: 100, at: now, ids: ["100"] }, resolved: { requested: "fixture_a", user: { id: "100", username: "fixture_a" } } },
  ]);
  let at = now, clock = 0, paid = 0;
  const advance = (ms: number) => { at += ms; clock += ms; };
  const run = (request: () => Promise<Response> = async () => Response.json({ meta: { result_count: 0 } }), extra = {}) => collectX({
    dataDir: root, settings: { ...settings, monthlyBudgetUsd }, completeCapture: true,
    getToken: () => "synthetic-timeout-credential", wallNow: () => at, monotonicNow: () => clock,
    fetch: (async (input: Parameters<typeof fetch>[0]) => {
      if (new URL(String(input)).hostname === "console.x.com") return Response.json({ defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } });
      paid++; return request();
    }) as typeof fetch, ...extra,
  });
  const timeout = () => run(async () => { advance(15001); throw Error("Synthetic transport timeout."); });
  return { root, run, timeout, advance, paid: () => paid, clean: () => rmSync(root, { recursive: true, force: true }) };
}
test("acknowledgement-only charges named holds under the lock without credentials or collection", async () => {
  const root = mkdtempXBudget(join(tmpdir(), "desk-x-ack-only-"));
  try {
    const id = await seedUnknown(root);
    const run = () => collectX({ dataDir: root, settings, acknowledgeUnknown: [id], acknowledgeOnly: true, wallNow: () => now + 1,
      getToken: () => { throw Error("No credentials in acknowledgement-only mode."); },
      fetch: (() => { throw Error("No network in acknowledgement-only mode."); }) as unknown as typeof fetch });
    expect(await run()).toMatchObject({ status: "complete", requests: 0, collected: 0, acknowledgedUnknownRequests: 1, acknowledgedUnknownUnits: 2000, conservativeUnits: 2000, uncertainUnits: 0 });
    expect(await run()).toMatchObject({ status: "complete", requests: 0, conservativeUnits: 2000, uncertainUnits: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a no-response timeline timeout retains transport facts and recovers at exactly one hour at its full hold", async () => {
  const f = await fixture();
  try {
    expect(await f.timeout()).toMatchObject({ status: "partial", requests: 1, uncertainUnits: 5000, conservativeUnits: 5100, skipReasons: { timeline_unavailable: 1 } });
    const records = await journal(f.root), events = records.map(r => r.event as any), failure = events.find(e => e.transportFailure)?.transportFailure;
    expect(failure).toMatchObject({ kind: "timeout", elapsedMs: 15001, responseReceived: false, responseBytes: 0, at: now + 15001 });
    expect(JSON.stringify(events)).not.toContain("Synthetic transport timeout.");
    expect(events.some(e => e.type === "media-observed" || e.operatorAcknowledgement)).toBe(false);
    f.advance(3599999);
    expect(await f.run(undefined, { getToken: () => undefined })).toMatchObject({ status: "no_token", requests: 0, uncertainUnits: 5000, conservativeUnits: 5100 });
    expect((await journal(f.root)).some(r => (r.event as any).operatorAcknowledgement)).toBe(false);
    expect(f.paid()).toBe(1);
    f.advance(1);
    expect(await f.run()).toMatchObject({ status: "complete", requests: 1, automaticallyAcknowledgedTimeoutRequests: 1, automaticallyAcknowledgedTimeoutUnits: 5000, uncertainUnits: 0, conservativeUnits: 5100 });
    const after = (await journal(f.root)).map(r => r.event as any), ack = after.find(e => e.operatorAcknowledgement)?.operatorAcknowledgement;
    expect(ack).toEqual({ reservationId: failure.reservationId, units: 5000, at: now + 3615001, note: "unknown response, charged at hold", automaticTimeout: true });
    expect(after.filter(e => e.type === "response" && e.reservationId === failure.reservationId)).toHaveLength(0);
    expect(xPostsFromRecords(await journal(f.root))).toHaveLength(0);
    expect(await f.run()).toMatchObject({ status: "cadence", requests: 0, uncertainUnits: 0, conservativeUnits: 5100 });
    expect(f.paid()).toBe(2);
    expect((await journal(f.root)).filter(r => (r.event as any).operatorAcknowledgement)).toHaveLength(1);
  } finally { f.clean(); }
});

test("a recovered timeout cannot release its full charge to fund a request past the monthly cap", async () => {
  const f = await fixture(.51);
  try {
    await f.timeout(); f.advance(3600000);
    expect(await f.run()).toMatchObject({ status: "budget", requests: 0, automaticallyAcknowledgedTimeoutRequests: 1, automaticallyAcknowledgedTimeoutUnits: 5000, conservativeUnits: 5100, uncertainUnits: 0 });
    expect(f.paid()).toBe(1);
  } finally { f.clean(); }
});

test("ordinary timeline requests also preserve and acknowledge no-response timeout evidence", async () => {
  const f = await fixture();
  try {
    expect(await f.run(async () => { f.advance(15001); throw Error("Synthetic ordinary timeout."); }, { completeCapture: false })).toMatchObject({ status: "partial", requests: 1, uncertainUnits: 10000 });
    expect((await journal(f.root)).map(r => (r.event as any).transportFailure).find(Boolean)).toMatchObject({ kind: "timeout", elapsedMs: 15001, responseReceived: false, responseBytes: 0 });
    f.advance(3600000);
    expect(await f.run(undefined, { completeCapture: false })).toMatchObject({ status: "complete", requests: 1, automaticallyAcknowledgedTimeoutRequests: 1, automaticallyAcknowledgedTimeoutUnits: 10000, conservativeUnits: 10100, uncertainUnits: 0 });
  } finally { f.clean(); }
});

test("automatic acknowledgement preserves cadence and never looks up credentials off cadence", async () => {
  const f = await fixture();
  try {
    await f.timeout(); f.advance(3600000);
    await journal(f.root, [{ type: "run", at: now + 3615000 }]);
    expect(await f.run(undefined, { getToken: () => { throw Error("Cadence must not look up credentials."); } })).toMatchObject({ status: "cadence", requests: 0, automaticallyAcknowledgedTimeoutRequests: 1, conservativeUnits: 5100 });
    expect(f.paid()).toBe(1);
  } finally { f.clean(); }
});

test("timeouts after response headers, with zero or partial bytes, remain manual after an hour", async () => {
  for (const partial of [false, true]) {
    const f = await fixture();
    try {
      let reads = 0;
      await f.run(async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (partial && reads++ === 0) { controller.enqueue(new TextEncoder().encode("partial")); return; }
          f.advance(15001); controller.close();
        },
      }, { highWaterMark: 0 }), { headers: { "content-type": "application/json" } }));
      const failure = (await journal(f.root)).map(r => (r.event as any).transportFailure).find(Boolean);
      expect(failure).toMatchObject({ kind: "timeout", responseReceived: true, responseBytes: partial ? 7 : 0 });
      f.advance(3600000);
      expect(await f.run()).toMatchObject({ status: "partial", requests: 0, conservativeUnits: 5100, uncertainUnits: 5000 });
      expect(f.paid()).toBe(1);
      expect((await journal(f.root)).some(r => (r.event as any).operatorAcknowledgement)).toBe(false);
    } finally { f.clean(); }
  }
});

test("network errors, cancellations, and captured invalid responses never become automatic timeout recoveries", async () => {
  for (const kind of ["transport", "cancelled", "captured", "json", "http"] as const) {
    const f = await fixture(), cancellation = new AbortController();
    try {
      await f.run(async () => {
        if (kind === "transport") throw Error("Synthetic connection reset.");
        if (kind === "cancelled") { cancellation.abort(); throw Error("Synthetic cancellation."); }
        if (kind === "json") return new Response("invalid JSON");
        if (kind === "http") return Response.json({ title: "Unavailable" }, { status: 503 });
        return Response.json({ meta: { result_count: 0 }, errors: [{ type: "https://api.x.com/2/problems/invalid" }] });
      }, { signal: cancellation.signal });
      const records = await journal(f.root), failure = records.map(r => (r.event as any).transportFailure).find(Boolean);
      if (kind === "transport" || kind === "cancelled") expect(failure).toMatchObject({ kind, responseReceived: false, responseBytes: 0 });
      if (kind === "captured") expect(records.some(r => (r.event as any).type === "media-observed")).toBe(true);
      f.advance(3600000);
      expect(await f.run()).toMatchObject({ status: "partial", requests: 0, conservativeUnits: 5100, uncertainUnits: 5000 });
      expect(f.paid()).toBe(1);
      expect((await journal(f.root)).some(r => (r.event as any).operatorAcknowledgement)).toBe(false);
    } finally { f.clean(); }
  }
});

test("legacy unknown holds without a timeout receipt stay manual", async () => {
  const f = await fixture();
  try {
    await journal(f.root, [{ type: "reserve", reservation: { id: crypto.randomUUID(), kind: "post", maximum: 40, units: 2000, months: ["2026-10"], at: now, backfillUserId: "100" } }]);
    f.advance(7200000);
    expect(await f.run()).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 2000 });
    expect(f.paid()).toBe(0);
    expect((await journal(f.root)).some(r => (r.event as any).operatorAcknowledgement)).toBe(false);
  } finally { f.clean(); }
});

test("a timeline reaching the overall run deadline still writes its timeout evidence", async () => {
  const f = await fixture();
  try {
    const result = await f.run(undefined, { fetch: (async (input: Parameters<typeof fetch>[0]) => {
      if (new URL(String(input)).hostname === "console.x.com") { f.advance(105000); return Response.json({ defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 } }); }
      f.advance(15001); throw Error("Synthetic last-request timeout.");
    }) as typeof fetch });
    expect(result).toMatchObject({ status: "bounded", requests: 1, conservativeUnits: 5100, uncertainUnits: 5000 });
    expect((await journal(f.root)).map(r => (r.event as any).transportFailure).find(Boolean)).toMatchObject({ kind: "timeout", elapsedMs: 15001, responseReceived: false, responseBytes: 0 });
    f.advance(3600000);
    expect(await f.run()).toMatchObject({ status: "complete", automaticallyAcknowledgedTimeoutRequests: 1, automaticallyAcknowledgedTimeoutUnits: 5000, uncertainUnits: 0 });
  } finally { f.clean(); }
});

test("archive and one-off timeline timeouts never enter the live automatic recovery path", async () => {
  for (const archive of [false, true]) {
    const f = await fixture();
    try {
      const backfill = { handles: ["fixture_a"], startTime: new Date(now - 86400000).toISOString(), ...(archive ? { archive: { id: "fixture-timeout", budgetUsd: 1, endTime: new Date(now - 3600000).toISOString() } } : {}) };
      await f.run(async () => { f.advance(15001); throw Error("Synthetic history timeout."); }, { backfill });
      expect((await journal(f.root)).some(r => (r.event as any).transportFailure)).toBe(false);
      f.advance(3600000);
      expect(await f.run()).toMatchObject({ status: "partial", requests: 0, uncertainUnits: 5000 });
      expect(f.paid()).toBe(1);
      expect((await journal(f.root)).some(r => (r.event as any).operatorAcknowledgement)).toBe(false);
    } finally { f.clean(); }
  }
});

test("journal replay rejects automatic recovery without eligible evidence or before the full hour", async () => {
  for (const invalid of ["missing", "early", "headers", "bytes", "transport", "captured"] as const) {
    const f = await fixture();
    try {
      const id = crypto.randomUUID(), failureAt = now + 15000;
      const events: unknown[] = [{ type: "reserve", reservation: { id, kind: "post", maximum: 40, units: 2000, months: ["2026-10"], at: now, backfillUserId: "100" } }];
      if (invalid !== "missing") events.push({ type: "run", at: now, transportFailure: { reservationId: id, kind: invalid === "transport" ? "transport" : "timeout", elapsedMs: 15000, responseReceived: invalid === "headers" || invalid === "bytes", responseBytes: invalid === "bytes" ? 7 : 0, at: failureAt } });
      if (invalid === "captured") events.push({ type: "media-observed", reservationId: id, count: 0, at: failureAt, rawResponse: { meta: { result_count: 0 } } });
      events.push({ type: "run", at: now, operatorAcknowledgement: { reservationId: id, units: 2000, at: failureAt + 3600000 - (invalid === "early" ? 1 : 0), note: "unknown response, charged at hold", automaticTimeout: true } });
      await journal(f.root, events);
      const records = await journal(f.root);
      expect(() => xPostsFromRecords(records)).toThrow();
    } finally { f.clean(); }
  }
});

import { collectX, runArchiveRead } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { setDefaultTimeout, expect, test } from "bun:test";
import {rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveExitCode, archiveSettings, archiveWindows, loadArchiveRecords, type ArchiveRead } from "../scripts/archive-x";
import { waitX, recordXArchiveRecovery, xArchiveAllowanceFromRecords, xBackfillPlanFromRecords } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";

// Disk, pacing and child-process fixtures need room under the low-priority runner.
setDefaultTimeout(30000);


const now = Date.parse("2026-10-22T12:00:00Z"), uid = "12345";
const tariff = { defaultCost: 0, eventTypePricing: { Post: .005, User: .01, Media: .005, Poll: .005, Place: .005 }, requestTypePricing: { CountsAll: .01 } };
const pricing = { status: 200, retrievedAt: "2026-10-22T10:10:39Z", body: tariff };
const sf = (date: string) => ((BigInt(Date.parse(date)) - 1288834974657n) << 22n).toString();
const post = (date: string, self = false) => ({ id: sf(date), created_at: date, text: "Synthetic call", author_id: uid,
  ...(self ? { in_reply_to_user_id: uid, referenced_posts: [{ type: "replied_to", id: sf("2024-01-10T00:00:00Z") }] } : {}) });
async function append(root: string, events: any[]) {
  const store = new XFeedStore(root);
  try { await store.lock(new AbortController().signal); store.load(() => {}); for (const e of events) store.append(e, () => {}); }
  finally { await store.close(); }
}
const lookup = (at: number) => {
  const id = crypto.randomUUID(); return [
    { type: "reserve", reservation: { id, kind: "user", maximum: 1, units: 100, at, months: ["2026-10"] } },
    { type: "response", reservationId: id, settled: { at, ids: [uid], units: 100, expectedUnits: 100 }, resolved: { requested: "fixture_a", user: { id: uid, username: "fixture_a" } } },
  ];
};
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "x-archive-recovery-")); await append(root, lookup(now - 60000)); let tick = 0;
  const read: ArchiveRead = { handle: "fixture_a", start: "2024-01-01T00:00:00Z", end: "2024-04-01T00:00:00Z", archiveId: "fixture-recovery", maxSpendUsd: 10, exportFile: join(root, "proof/posts.jsonl") };
  const options = { dataDir: root, getToken: () => "synthetic-recovery-credential", wallNow: () => now + ++tick * 2000 };
  return { root, read, options, clean: () => rmSync(root, { recursive: true, force: true }) };
}
const failure = () => Response.json({ title: "Too Many Requests", detail: "See https://example.test/private and contact help@example.test; Bearer synthetic-other-value", errors: [{ message: "rate limit" }] }, { status: 429 });

for (const archive of [false, true]) test(`expected provider refusals retain evidence and return partial (${archive ? "archive" : "live collector"})`, async () => {
  for (const status of [400, 401, 402, 403, 429, 503]) {
    const f = await fixture(); let requests = 0;
    try {
      const result = await collectX({ ...f.options, completeCapture: true, settings: archiveSettings("fixture_a"),
        ...(archive ? { backfill: archiveWindows(f.read, now)[0] } : {}),
        fetch: (async (input: any) => {
          if (new URL(input).hostname === "console.x.com") return Response.json(tariff);
          requests++;
          return status === 401 ? new Response("Sign-in required", { status }) : Response.json({ title: "Provider refusal", detail: status === 403 ? "Your monthly spend cap has been reached." : "Expected provider stop" }, { status });
        }) as typeof fetch });
      expect(result).toMatchObject({ status: "partial", requests: 1, collected: 0 });
      expect(result.stopReason).toBe(status === 402 ? "payment_or_credit" : archive || [401,403,429].includes(status) ? "provider_request_rejected" : undefined);
      expect(requests).toBe(1); expect(result.uncertainUnits).toBeGreaterThan(0);
      const events = (await loadArchiveRecords(f.root)).map(r => r.event as any);
      if (archive) expect(events.find(e => e.type === "provider-stop")).toMatchObject({ status });
      else expect(events.some(e => e.type === "provider-stop")).toBe(false);
      expect(events.filter(e => e.type === "primary-author-response")).toHaveLength(0);
      if (archive) expect(events.find(e => e.type === "archive-http-failure")).toMatchObject({ status, errorBody: { phase: "provider" } });
    } finally { f.clean(); }
  }
});

test("archive expected findings exit zero while unsafe execution failures stay nonzero", () => {
  for (const status of ["complete", "complete_with_gaps", "estimate_exceeds_cap", "count_exceeds_cap", "count_incomplete", "retry_failed", "budget", "bounded", "busy", "no_token", "partial"]) expect(archiveExitCode({ status })).toBe(0);
  for (const status of ["unavailable", "reference_fields_unconfirmed", "reference_probe_unavailable"]) expect(archiveExitCode({ status })).toBe(1);
});

test("a protected account is skipped without writing a new live event or stopping the other account", async () => {
  const f = await fixture();
  try {
    const lookupId = crypto.randomUUID();
    await append(f.root, [
      { type: "reserve", reservation: { id: lookupId, kind: "user", maximum: 1, units: 100, at: now - 50000, months: ["2026-10"] } },
      { type: "response", reservationId: lookupId, settled: { at: now - 50000, ids: ["777"], units: 100, expectedUnits: 100 }, resolved: { requested: "fixture_b", user: { id: "777", username: "fixture_b" } } },
    ]);
    const got: string[] = [];
    const result = await collectX({ ...f.options, settings: { ...archiveSettings("fixture_a"), handles: ["fixture_a", "fixture_b"] },
      fetch: (async (input: any) => {
        const url = new URL(input); got.push(url.pathname);
        if (url.pathname.includes(uid)) return Response.json({ title: "Forbidden", detail: "This account is protected." }, { status: 403 });
        return Response.json({ data: [{ ...post("2026-10-22T11:00:00Z"), author_id: "777" }], meta: { result_count: 1 } });
      }) as typeof fetch });
    expect(result).toMatchObject({ status: "partial", collected: 1, skippedAccounts: 1 });
    expect(got.some(path => path.includes("777"))).toBe(true);
    const events = (await loadArchiveRecords(f.root)).map(r => r.event as any);
    expect(events.some(e => e.type === "provider-stop")).toBe(false);
    expect(events.some(e => e.type === "account-skip" && e.skip.reason === "timeline_unavailable")).toBe(true);
  } finally { f.clean(); }
});

test("operator acknowledges only named unknown live requests at full holds, preserves coverage and is idempotent", async () => {
  const f = await fixture();
  try {
    const settings = archiveSettings("fixture_a"), denied = (async (input: any) => new URL(input).hostname === "console.x.com" ? Response.json(tariff) : Response.json({ title: "Forbidden", detail: "Your monthly spend cap has been reached." }, { status: 403 })) as typeof fetch;
    expect(await collectX({ ...f.options, settings, completeCapture: true, fetch: denied })).toMatchObject({ status: "partial", requests: 1, collected: 0 });
    const before = await loadArchiveRecords(f.root), reserve = before.map(r => r.event as any).filter(e => e.type === "reserve" && e.reservation.kind === "post").at(-1)!.reservation;
    let requests = 0;
    const wire = (async (input: any) => { if (new URL(input).hostname === "console.x.com") return Response.json(tariff); requests++; return Response.json({ data: [], meta: { result_count: 0 } }); }) as typeof fetch;
    const invalid = await collectX({ ...f.options, settings, completeCapture: true, acknowledgeUnknown: [reserve.id, crypto.randomUUID()], fetch: wire });
    expect(invalid.status).toBe("unavailable"); expect(requests).toBe(0);
    expect((await loadArchiveRecords(f.root)).length).toBe(before.length);
    const result = await collectX({ ...f.options, settings, completeCapture: true, acknowledgeUnknown: [reserve.id], fetch: wire });
    expect(result).toMatchObject({ status: "complete", requests: 1, acknowledgedUnknownRequests: 1, acknowledgedUnknownUnits: reserve.units, conservativeUnits: 100 + reserve.units, uncertainUnits: 0 });
    const after = await loadArchiveRecords(f.root), ack = after.map(r => r.event as any).find(e => e.operatorAcknowledgement);
    expect(ack).toMatchObject({ type: "run", operatorAcknowledgement: { reservationId: reserve.id, units: reserve.units, note: "unknown response, charged at hold" } });
    expect(ack.historyCovered).toBeUndefined();
    expect(after.some(r => ["response", "request-reconciled"].includes((r.event as any).type) && (r.event as any).reservationId === reserve.id)).toBe(false);
    expect(await collectX({ ...f.options, settings, completeCapture: true, wallNow: () => Math.max(...after.map(r => (r.event as any).type === "run" ? (r.event as any).at : 0)) + 1000, acknowledgeUnknown: [reserve.id], fetch: wire })).toMatchObject({ status: "cadence", requests: 0 });
    expect(requests).toBe(1);
  } finally { f.clean(); }
});

test("archive pacing wait is cancelled immediately by termination", async () => {
  const controller = new AbortController(), at = performance.now();
  const waiting = waitX(10000, controller.signal); setTimeout(() => controller.abort(new Error("fixture termination")), 10);
  await expect(waiting).rejects.toThrow("fixture termination");
  expect(performance.now() - at).toBeLessThan(1000);
});

test("HTTP 200 schema failures retain a sanitized provider error and validation phase without raw rejected posts", async () => {
  const f = await fixture();
  try {
    const result = await collectX({ ...f.options, settings: archiveSettings("fixture_a"), backfill: archiveWindows(f.read, now)[0], fetch: (async (input: any) =>
      new URL(input).hostname === "console.x.com" ? Response.json(tariff) : Response.json({ data: [post("2024-01-10T00:00:00Z")], meta: { result_count: 1 },
        errors: [{ title: "Missing media", detail: "See https://example.test/private; Bearer synthetic-other-value" }] })) as typeof fetch });
    expect(result).toMatchObject({ status: "unavailable", collected: 0, requests: 1 });
    const records = await loadArchiveRecords(f.root), events = records.map(r => r.event as any);
    const evidence = events.find(e => e.type === "archive-http-failure");
    expect(evidence).toMatchObject({ status: 200, errorBody: { phase: "primary_schema", provider: { errors: [{ title: "Missing media" }] } } });
    expect(JSON.stringify(evidence)).not.toMatch(/example\.test|synthetic-other-value/);
    expect(events.some(e => e.type === "media-observed" || e.type === "primary-author-response")).toBe(false);
    expect(xArchiveAllowanceFromRecords(records, { id: f.read.archiveId, budgetUsd: 10 })).toBe(.25);
  } finally { f.clean(); }
});

for (const retryFails of [false, true]) test(`scoped recovery retains the hold, runs disjoint windows, then retries once (${retryFails ? "failed" : "complete"})`, async () => {
  const f = await fixture(), windows = archiveWindows(f.read, now), a = post("2024-01-10T00:00:00Z"), b = post("2024-03-10T00:00:00Z"), c = post("2024-03-11T00:00:00Z", true), d = post("2024-01-11T00:00:00Z", true);
  try {
    expect(await collectX({ ...f.options, settings: archiveSettings("fixture_a"), backfill: windows[0], fetch: (async (input: any) => new URL(input).hostname === "console.x.com" ? Response.json(tariff) : Response.json({ data: [a], meta: { result_count: 1 } })) as typeof fetch })).toMatchObject({ status: "complete" });
    expect(await collectX({ ...f.options, settings: archiveSettings("fixture_a"), backfill: windows[1], fetch: (async (input: any) => new URL(input).hostname === "console.x.com" ? Response.json(tariff) : failure()) as typeof fetch })).toMatchObject({ status: "partial", stopReason: "provider_request_rejected" });
    let records = await loadArchiveRecords(f.root);
    expect(xArchiveAllowanceFromRecords(records, { id: f.read.archiveId, budgetUsd: 10 })).toBe(.255);
    const evidence = records.map(r => r.event as any).find(e => e.type === "archive-http-failure");
    expect(evidence.status).toBe(429); expect(JSON.stringify(evidence.errorBody)).not.toMatch(/example\.test|synthetic-other-value/);
    expect(xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), windows[2]!, now + 100000).accounts[0]!.blocked).toBe("unreconciled_paid_response");
    f.read.recoveryWindow = { start: windows[1]!.startTime, end: windows[1]!.archive!.endTime };
    await recordXArchiveRecovery(f.root, { archiveId: f.read.archiveId, ...f.read.recoveryWindow, selfRepliesOnly: true }, f.options.wallNow());
    records = await loadArchiveRecords(f.root);
    expect(xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), windows[2]!, now + 100000).accounts[0]!.blocked).toBeUndefined();
    expect(xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), { ...windows[2]!, archive: { ...windows[2]!.archive!, id: "other-archive" } }, now + 100000).accounts[0]!.blocked).toBe("unreconciled_paid_response");
    expect(xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), windows[1]!, now + 100000).accounts[0]!.blocked).toBe("unreconciled_paid_response");
    const order: string[] = [];
    const wire = (async (input: any) => {
      const url = new URL(input); if (url.hostname === "console.x.com") return Response.json(tariff);
      if (url.pathname === "/2/tweets/counts/all") return Response.json({ data: [], meta: { total_tweet_count: 0 } });
      const self = url.searchParams.get("query")!.includes(" to:"), retry = self && BigInt(url.searchParams.get("until_id")!) <= BigInt(sf("2024-03-01T00:00:00Z"));
      order.push(retry ? "retry" : self ? "disjoint-self" : "disjoint-original");
      if (retry && retryFails) return failure();
      const rows = [retry ? d : self ? c : b].filter(p => BigInt(p.id) > BigInt(url.searchParams.get("since_id")!) && BigInt(p.id) < BigInt(url.searchParams.get("until_id")!));
      return Response.json({ data: rows, meta: { result_count: rows.length } });
    }) as typeof fetch;
    const result = await runArchiveRead(f.read, pricing, { ...f.options, fetch: wire }, () => {});
    expect(order).toEqual(["disjoint-self", "disjoint-original", "retry"]);
    expect(result.status).toBe(retryFails ? "retry_failed" : "complete");
    records = await loadArchiveRecords(f.root);
    expect(xArchiveAllowanceFromRecords(records, { id: f.read.archiveId, budgetUsd: 10 })).toBe(retryFails ? .535 : .29);
    const phases = records.map(r => r.event as any).filter(e => e.type === "archive-retry").map(e => e.phase);
    expect(phases).toEqual(["started", retryFails ? "failed" : "complete"]);
    expect(await runArchiveRead(f.read, pricing, { ...f.options, fetch: (async () => { throw Error("No further requests permitted"); }) as unknown as typeof fetch }, () => {})).toMatchObject({ status: retryFails ? "retry_failed" : "complete" });
  } finally { f.clean(); }
});

test("rolling request pacing refuses dispatch before 250 recent requests age out", async () => {
  const f = await fixture();
  try {
    await append(f.root, Array.from({ length: 250 }, () => lookup(now - 10000)).flat());
    const result = await collectX({ ...f.options, wallNow: () => now, settings: archiveSettings("fixture_a"), backfill: archiveWindows(f.read, now)[0], fetch: (async (input: any) => {
      expect(new URL(input).hostname).toBe("console.x.com"); return Response.json(tariff);
    }) as typeof fetch });
    expect(result).toMatchObject({ status: "bounded", requests: 0 });
    expect(result.retryAfterMs).toBeGreaterThan(800000);
    expect(xArchiveAllowanceFromRecords(await loadArchiveRecords(f.root), { id: f.read.archiveId, budgetUsd: 10 })).toBe(0);
  } finally { f.clean(); }
});

test("old self-reply coverage with holes at known original IDs remains complete after planner optimization", async () => {
  const f = await fixture(), windows = archiveWindows(f.read, now), a = post("2024-01-10T00:00:00Z");
  try {
    await collectX({ ...f.options, settings: archiveSettings("fixture_a"), backfill: windows[0], fetch: (async (input: any) => new URL(input).hostname === "console.x.com" ? Response.json(tariff) : Response.json({ data: [a], meta: { result_count: 1 } })) as typeof fetch });
    const lower = String(BigInt(sf(windows[1]!.startTime)) - 1n), upper = sf(windows[1]!.archive!.endTime), events: any[] = [];
    for (const [since, until] of [[lower, a.id], [a.id, upper]]) {
      const id = crypto.randomUUID();
      events.push({ type: "primary-author-batch", userId: uid, pending: { since, until, start: windows[1]!.startTime, end: windows[1]!.archive!.endTime, pages: 0, tokens: [], selfRepliesOnly: true } },
        { type: "reserve", reservation: { id, kind: "post", maximum: 40, units: 2000, at: now, months: ["2026-10"], backfillUserId: uid, primaryAuthorOnly: true, archive: { id: f.read.archiveId, limitUnits: 100000 } } },
        { type: "primary-author-response", reservationId: id, settled: { at: now, ids: [], units: 0, expectedUnits: 0 }, timeline: { userId: uid, backfill: true, selfRepliesOnly: true, posts: [], coverage: { since, until } } });
    }
    await append(f.root, events);
    const records = await loadArchiveRecords(f.root);
    expect(xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), windows[1]!, now + 100000).accounts[0]!.uncoveredIntervals).toBe(0);
    expect(await collectX({ ...f.options, settings: archiveSettings("fixture_a"), backfill: windows[1], fetch: (async (input: any) => {
      expect(new URL(input).hostname).toBe("console.x.com"); return Response.json(tariff);
    }) as typeof fetch })).toMatchObject({ status: "complete", requests: 0 });
  } finally { f.clean(); }
});

for (const retryFails of [false, true]) test(`two approved frozen windows keep both holds and retry once each at the end (${retryFails ? "failed" : "complete"})`, async () => {
  const f = await fixture(); f.read.end = "2024-06-01T00:00:00Z";
  const windows = archiveWindows(f.read, now), a = post("2024-01-10T00:00:00Z");
  try {
    const run = (index: number, response: () => Response) => collectX({ ...f.options, settings: archiveSettings("fixture_a"), backfill: windows[index],
      fetch: (async (input: any) => new URL(input).hostname === "console.x.com" ? Response.json(tariff) : response()) as typeof fetch });
    expect(await run(0, () => Response.json({ data: [a], meta: { result_count: 1 } }))).toMatchObject({ status: "complete" });
    expect(await run(1, failure)).toMatchObject({ status: "partial", stopReason: "provider_request_rejected" });
    f.read.recoveryWindow = { start: windows[1]!.startTime, end: windows[1]!.archive!.endTime };
    await recordXArchiveRecovery(f.root, { archiveId: f.read.archiveId, ...f.read.recoveryWindow, selfRepliesOnly: true }, f.options.wallNow());
    expect(await run(2, failure)).toMatchObject({ status: "partial", stopReason: "provider_request_rejected" });
    f.read.originalRecoveryWindow = { start: windows[2]!.startTime, end: windows[2]!.archive!.endTime };
    await recordXArchiveRecovery(f.root, { archiveId: f.read.archiveId, ...f.read.originalRecoveryWindow, selfRepliesOnly: false }, f.options.wallNow());
    expect(xArchiveAllowanceFromRecords(await loadArchiveRecords(f.root), { id: f.read.archiveId, budgetUsd: 10 })).toBe(.505);
    const order: string[] = [], proof: any[] = [];
    const wire = (async (input: any) => {
      const url = new URL(input); if (url.hostname === "console.x.com") return Response.json(tariff);
      if (url.pathname === "/2/tweets/counts/all") return Response.json({ data: [], meta: { total_post_count: 0 } });
      const self = url.searchParams.get("query")!.includes(" to:"), lower = BigInt(url.searchParams.get("since_id")!);
      const early = lower < BigInt(sf("2024-03-01T00:00:00Z")) - 1n, late = lower >= BigInt(sf("2024-04-30T00:00:00Z")) - 1n;
      order.push(late ? self ? "probe-self" : "late-original" : early ? "retry-self" : self ? "overlap-self" : "retry-original");
      if (retryFails && !self && !late) return failure();
      const row = post(late ? self ? "2024-05-02T00:00:00Z" : "2024-05-01T00:00:00Z" : early ? "2024-01-11T00:00:00Z" : self ? "2024-03-11T00:00:00Z" : "2024-03-10T00:00:00Z", self);
      return Response.json({ data: [row], meta: { result_count: 1 } });
    }) as typeof fetch;
    const result = await runArchiveRead(f.read, pricing, { ...f.options, fetch: wire }, p => proof.push(p));
    expect(result).toMatchObject({ status: retryFails ? "retry_failed" : "complete" });
    expect(order).toEqual(["probe-self", "late-original", "retry-self", "retry-original", ...(retryFails ? [] : ["overlap-self"])]);
    expect(proof.find(p => p.firstPageReferenceCheck)?.firstPageReferenceCheck).toMatchObject({ status: "verified", posts: 1, references: 1, referencedPostObjects: 0, settledPostResources: 1, settledCostUsd: .005 });
    const records = await loadArchiveRecords(f.root), phases = records.map(r => r.event as any).filter(e => e.type === "archive-retry").map(e => e.phase);
    expect(phases).toEqual(["started", "complete", "started", retryFails ? "failed" : "complete"]);
    expect(xArchiveAllowanceFromRecords(records, { id: f.read.archiveId, budgetUsd: 10 })).toBe(retryFails ? .79 : .55);
    expect(await runArchiveRead(f.read, pricing, { ...f.options, fetch: (async () => { throw Error("No provider read on restart"); }) as unknown as typeof fetch }, () => {})).toMatchObject({ status: retryFails ? "retry_failed" : "complete" });
  } finally { f.clean(); }
});

for (const originalFails of [false, true]) test(`explicit lane isolation retains new holds and continues only the other primary lane (${originalFails ? "both stopped" : "self stopped"})`, async () => {
  const f = await fixture(); f.read.continueOtherLanes = true;
  let selfRequests = 0, originals = 0; const proof: any[] = [];
  try {
    const wire = (async (input: any) => {
      const url = new URL(input);
      if (url.hostname === "console.x.com") return Response.json(tariff);
      if (url.pathname === "/2/tweets/counts/all") return Response.json({ data: [], meta: { total_post_count: 0 } });
      if (url.searchParams.get("query")!.includes(" to:")) {
        selfRequests++;
        // The real first-page failure: a self-directed query also returned a
        // non-reply. Preserve its structure, not its rejected post text.
        return Response.json({ data: [post("2024-03-11T00:00:00Z", true), post("2024-03-12T00:00:00Z")], meta: { result_count: 2 } });
      }
      originals++;
      const early = BigInt(url.searchParams.get("since_id")!) < BigInt(sf("2024-03-01T00:00:00Z")) - 1n;
      if (originalFails && early) return failure();
      return Response.json({ data: [post(early ? "2024-01-10T00:00:00Z" : "2024-03-10T00:00:00Z")], meta: { result_count: 1 } });
    }) as typeof fetch;
    const result = await runArchiveRead(f.read, pricing, { ...f.options, fetch: wire }, p => proof.push(p));
    expect(result).toMatchObject({ status: "complete_with_gaps", purchasedOriginals: originalFails ? 1 : 2, purchasedThreadContinuations: 0, spentUsd: originalFails ? .525 : .28 });
    expect(selfRequests).toBe(1); expect(originals).toBe(2);
    expect(result.gaps).toHaveLength(originalFails ? 3 : 2);
    const records = await loadArchiveRecords(f.root), stops = records.map(r => r.event as any).filter(e => e.type === "archive-lane-stop");
    expect(stops).toHaveLength(originalFails ? 2 : 1);
    expect(stops[0].selfRepliesOnly).toBe(true);
    const first = proof.find(p => p.firstPageReferenceCheck?.status === "verified")?.firstPageReferenceCheck;
    expect(first).toMatchObject({ posts: 1, references: 0, referencedPostObjects: 0, settledPostResources: 1, settledCostUsd: .005 });
    expect(first.referenceFieldEvidenceSequence).toBeGreaterThan(0);
    const window = archiveWindows(f.read, now)[0]!;
    expect(xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), { ...window, archive: { ...window.archive!, primaryAuthorOnly: false } }, now + 100000).accounts[0]!.blocked).toBe("unreconciled_paid_response");
    expect(xBackfillPlanFromRecords(records, archiveSettings("fixture_a"), { ...window, archive: { ...window.archive!, id: "another-archive" } }, now + 100000).accounts[0]!.blocked).toBe("unreconciled_paid_response");
    expect(await runArchiveRead(f.read, pricing, { ...f.options, fetch: (async () => { throw Error("No paid lane restart"); }) as unknown as typeof fetch }, () => {})).toMatchObject({ status: "complete_with_gaps" });
  } finally { f.clean(); }
});

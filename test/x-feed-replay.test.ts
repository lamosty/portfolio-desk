import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { xBackfillPlanFromRecords, xPostsFromRecords } from "../src/data/x-feed";
import type { XRecord } from "../src/data/x-feed-store";

const at = Date.parse("2026-10-25T12:00:00Z"), start = new Date(at - 86400000).toISOString(), end = new Date(at - 60000).toISOString();
const snowflake = (time: string) => (BigInt(Date.parse(time)) - 1288834974657n) << 22n;

test("indexed replay preserves paid-point gaps, settlement deduplication and duplicate observation rejection", () => {
  const records: XRecord[] = [], lower = snowflake(start) - 1n, upper = snowflake(end), userId = String(lower + 6n);
  const append = (event: unknown) => {
    const sequence = records.length + 1, previous = records.at(-1)?.digest ?? "";
    records.push({ version: 1, sequence, previous, event, digest: createHash("sha256").update(JSON.stringify([1, sequence, previous, event])).digest("hex") });
  };
  // A paid USER ID in a gap must never become evidence of a paid POST.
  const lookup = crypto.randomUUID();
  append({ type: "reserve", reservation: { id: lookup, kind: "user", maximum: 1, units: 100, months: ["2026-10"], at } });
  append({ type: "response", reservationId: lookup, settled: { at, units: 100, expectedUnits: 100, ids: [userId] }, resolved: { requested: "fixture_a", user: { id: userId, username: "fixture_a" } } });
  let observation: unknown;
  const pay = (ids: bigint[], rows = false) => {
    const reservationId = crypto.randomUUID();
    append({ type: "batch", userId, backfill: true, pending: { since: String(lower), until: String(upper), start, end, pages: 0, tokens: [] } });
    append({ type: "reserve", reservation: { id: reservationId, kind: "post", maximum: 40, units: 2000, months: ["2026-10"], at } });
    observation = { type: "media-observed", reservationId, count: 0, polls: 0, at };
    append(observation);
    append({ type: "response", reservationId, settled: { at, units: ids.length * 50, expectedUnits: ids.length * 50, ids: ids.map(String) }, timeline: { userId, backfill: true, posts: [], ...(rows ? { rows: [...new Set(ids)].map(id => ({ id: String(id), text: "Synthetic point.", created_at: end })) } : {}) } });
  };
  // Descending batches on both sides exercise insertions, range boundaries and
  // repeated settlements without letting unrelated paid IDs fill this window.
  for (let batch = 99; batch >= 0; batch--) pay(Array.from({ length: 40 }, (_, i) => batch % 2 ? lower - BigInt(10000 + batch * 40 + i) : upper + BigInt(10000 + batch * 40 + i)));
  pay([upper, lower + 11n, lower + 9n, lower + 7n, lower + 5n, lower], true);
  pay([lower + 5n, lower + 5n]);
  for (const [since, until] of [[lower + 11n, upper], [lower + 12n, upper - 1n], [lower, lower + 5n], [lower + 1n, lower + 4n], [lower + 5n, lower + 6n]]) {
    const reservationId = crypto.randomUUID();
    append({ type: "batch", userId, backfill: true, pending: { since: String(lower), until: String(upper), start, end, pages: 0, tokens: [] } });
    append({ type: "reserve", reservation: { id: reservationId, kind: "post", maximum: 1, units: 50, months: ["2026-10"], at } });
    append({ type: "response", reservationId, settled: { at, units: 0, expectedUnits: 0, ids: [] }, timeline: { userId, backfill: true, posts: [], coverage: { since: String(since), until: String(until) } } });
  }
  const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 5, cadenceMinutes: 60 };
  const backfill = { handles: ["fixture_a"], startTime: start, archive: { id: "fixture-index", budgetUsd: 5, endTime: end } };
  expect(xBackfillPlanFromRecords(records, settings, backfill, at).accounts[0]!.uncoveredIntervals).toBe(3);
  append({ type: "batch", userId, pending: { since: String(lower), start, end, pages: 0, tokens: [] } });
  const complete = { type: "run", at, historyCovered: { userId, since: String(upper - 1n), clearPending: true } };
  const rejectsCompletion = () => {
    append(complete); expect(() => xPostsFromRecords(records)).toThrow(); records.pop();
  };
  rejectsCompletion();
  pay([lower + 8n, lower + 6n], true);
  rejectsCompletion();
  pay([lower + 10n], true);
  expect(xBackfillPlanFromRecords(records, settings, backfill, at).accounts[0]!.uncoveredIntervals).toBe(0);
  append(complete); expect(xPostsFromRecords(records)).toEqual([]);
  // Reject a second observation even when the original reservation is unsettled.
  const reservationId = crypto.randomUUID();
  append({ type: "reserve", reservation: { id: reservationId, kind: "post", maximum: 1, units: 50, months: ["2026-10"], at } });
  observation = { type: "media-observed", reservationId, count: 0, at };
  append(observation); expect(xPostsFromRecords(records)).toEqual([]);
  append(observation); expect(() => xPostsFromRecords(records)).toThrow();
});

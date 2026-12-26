import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function probe(mode = "normal", since = "2026-10-01T00:00:00Z"): Promise<any> {
  const client = new Client({ name: "followthrough-proof", version: "1" });
  const transport = new StdioClientTransport({ command: "bun", args: ["test/fixtures/followthrough-probe.ts", mode], cwd: join(import.meta.dir, ".."), env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) }, stderr: "pipe" });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "whats_new", arguments: { detail: true, peek: true, since } });
    if (result.isError) throw new Error("Synthetic whats_new failed");
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  } finally { await client.close(); }
}

test("whats_new carries older open ideas and only the latest explicit amendment, independently of since", async () => {
  const r = await probe();
  expect(r.ideasLogged).toEqual([]);
  expect(r.openIdeas.ideas.map((i: any) => i.id).sort()).toEqual(["aaa", "bbb", "ccc", "ddd", "eee", "fff", "gap", "independent", "opt", "quote"]);
  expect(r.openIdeas.completedWindows).toBe(1);
  expect(r.openIdeas.ideas.find((i: any) => i.id === "bbb")).toMatchObject({ rootId: "b-old", amends: "b-old", invalidation: "Synthetic catalyst fails" });
  expect(r.openIdeas.creditsUsed).toBe(0);
  expect(r.marketdataBudget.usedLast24h).toBe(0);
});

test("conditional market levels show pending, traded and expired, with literal distances and exit observations", async () => {
  const r = (await probe()).openIdeas.ideas;
  const get = (id: string) => r.find((i: any) => i.id === id);
  expect(get("bbb").entry).toEqual({ status: "pending", distanceBasis: "condition", condition: "at_or_below", distancePct: -13.64, fillBy: "2026-10-07" });
  expect(get("ccc").entry).toMatchObject({ status: "traded", observedOn: "2026-09-29" });
  expect(get("ddd").entry.status).toBe("expired");
  expect(get("ccc").exit).toEqual({ observationBasis: "daily_range_touch; not necessarily a closing-price breach", distancePct: 5.56, hit: true, observedOn: "2026-09-30" });
  expect(get("fff").exit).toEqual({ observationBasis: "daily_range_touch; not necessarily a closing-price breach", distancePct: -1.82, hit: true, observedOn: "2026-09-30" });
  expect(r.slice(0, 3).map((i: any) => i.id).sort()).toEqual(["ccc", "ddd", "fff"]);
});

test("matched EOD results are benchmark relative; missing entry evidence and option marks remain unavailable", async () => {
  const r = (await probe()).openIdeas.ideas;
  const get = (id: string) => r.find((i: any) => i.id === id);
  expect(get("aaa").entry).toEqual({ status: "traded", distancePct: -9.09, distanceBasis: "observation_close", observedOn: "2026-09-28" });
  expect(get("aaa").result).toEqual({ asOf: "2026-09-30", pct: 10, vsBenchmarkPct: 8 });
  expect(get("ccc").result).toEqual({ asOf: "2026-09-30", pct: -10, vsBenchmarkPct: -11 });
  expect(get("eee").entry.status).toBe("unknown");
  expect(get("eee").exit.hit).toBeNull();
  expect(get("eee").result).toEqual({ unavailable: "entry condition unknown: missing low on 2026-09-28" });
  expect(get("gap").entry.status).toBe("unknown");
  expect(get("opt").result).toEqual({ unavailable: "No current option mark; underlying movement is not an option return." });
});

test("catalyst and horizon facts count sessions; a cached quote updates levels without revising EOD returns", async () => {
  const r = (await probe()).openIdeas.ideas;
  expect(r.find((i: any) => i.id === "bbb").catalyst).toEqual({ date: "2026-10-08", sessionsAway: 5, within5Sessions: true });
  expect(r.find((i: any) => i.id === "bbb").horizon).toEqual({ date: "2026-10-07", sessionsAway: 4, endingWithin5Sessions: true, ended: false });
  const q = r.find((i: any) => i.id === "quote");
  expect(q.priceAsOf).toBe("2026-10-01T14:59:00.000Z");
  expect(q.priceBasis).toBe("cached_quote");
  expect(q.entry).toMatchObject({ status: "traded", distancePct: 1.06, observedOn: "2026-10-01T14:59:00.000Z" });
  expect(q.result).toEqual({ unavailable: "No matched EOD entry observation yet." });
  expect(q.exit.hit).toBeNull();
});

for (const mode of ["stale", "future", "crossed", "snapshot-only"]) test(`${mode} quote never turns a pending entry into traded`, async () => {
  const q = (await probe(mode)).openIdeas.ideas.find((i: any) => i.id === "quote");
  expect(q.priceBasis).toBe("eod_close");
  expect(q.priceAsOf).toBe("2026-09-30");
  expect(q.entry.status).toBe("pending");
  expect(q.entry.distancePct).toBe(-13.64);
});

test("Good Friday is not a session when identifying a catalyst within five sessions", async () => {
  const r = (await probe("holiday")).openIdeas.ideas[0];
  expect(r.catalyst).toEqual({ date: "2026-04-07", sessionsAway: 5, within5Sessions: true });
});

test("session today is the New York civil date across DST and a UTC midnight", async () => {
  const r = (await probe("dst")).openIdeas.ideas[0];
  expect(r.catalyst).toEqual({ date: "2026-03-09", sessionsAway: 1, within5Sessions: true });
});


test("a fresh cached quote can observe an exit without turning the EOD return into a stop-adjusted return", async () => {
  const r = (await probe("exit-quote")).openIdeas.ideas.find((i: any) => i.id === "aaa");
  expect(r.exit).toEqual({ observationBasis: "intraday_quote_touch", distancePct: 1.06, hit: true, observedOn: "2026-10-01T14:59:00.000Z" });
  expect(r.result).toEqual({ asOf: "2026-09-30", pct: 10, vsBenchmarkPct: 8 });
});


test("a weekend fill deadline expires before Monday's close when all eligible sessions were observed", async () => {
  const r = (await probe("weekend")).openIdeas.ideas[0];
  expect(r.priceAsOf).toBe("2026-09-25");
  expect(r.entry.status).toBe("expired");
  expect(r.entry.fillBy).toBe("2026-09-27");
});

test("a later Book sell line suppresses a stale record alert without changing its historical result", async () => {
  const row = (await probe("book-exit")).openIdeas.ideas.find((i: any) => i.id === "ccc");
  expect(row.exit).toMatchObject({ active: false, hit: null, distancePct: null, supersededByBook: { level: 80, basis: "close" } });
  expect(row.result).toEqual({ asOf: "2026-09-30", pct: -10, vsBenchmarkPct: -11 });
});
test("a matching Book sell line cannot hide a competing one in follow-through", async () => {
  const row = (await probe("book-exit-double")).openIdeas.ideas.find((i: any) => i.id === "ccc");
  expect(row.exit).toMatchObject({ active: false, hit: null, distancePct: null, competingBookLines: [
    { level: 80, basis: "close" }, { level: 95, basis: "touch" },
  ] });
});
test("follow-through uses the amended exit and only the live pending option carries into whats_new", async () => {
  const current = await probe("operative-families");
  expect(current.ideasLogged.map((i: any) => i.id)).toEqual(["live-option"]);
  const ids = current.openIdeas.ideas.map((i: any) => i.id);
  expect(ids).toContain("live-option");
  for (const id of ["ccc", "cancelled-option", "cancel-option", "superseded-option"]) expect(ids).not.toContain(id);
  const amended = current.openIdeas.ideas.find((i: any) => i.id === "ccc-amended");
  expect(amended.exit).toMatchObject({ observationBasis: "strict_closing_breach", distancePct: -11.11, hit: false });
  const history = (await probe("operative-families", "2026-09-27T00:00:00Z")).ideasLogged;
  expect(history.filter((i: any) => i.id === "ccc" || i.id === "ccc-amended").map((i: any) => i.exitPrice)).toEqual([95, 80]);
  for (const id of ["cancelled-option", "cancel-option", "superseded-option"]) expect(history.map((i: any) => i.id)).toContain(id);
});
test("a closing line ignores an intraday quote breach, and a temporary line expires", async () => {
  const close = (await probe("close-quote")).openIdeas.ideas.find((i: any) => i.id === "aaa");
  expect(close.exit).toMatchObject({ observationBasis: "strict_closing_breach", hit: false });
  const expired = (await probe("exit-expired")).openIdeas.ideas.find((i: any) => i.id === "ccc");
  expect(expired.exit).toMatchObject({ expired: true, active: false, hit: null, distancePct: null });
});

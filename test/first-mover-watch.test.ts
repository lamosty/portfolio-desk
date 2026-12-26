import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumBugIds, collectFirstMovers, copiesMark, distinctFlags, distrustMark, firstMoverNotice, firstMoverListSchema, FIRST_MOVER_PAGE_CAP,
  gerritQuery, groupStories, isFlagged, isOffHours, matchedWords, offHoursMark, parseGerritReply, storyKey, type BugAccess, type FirstMoverFetchers,
  type FirstMoverList, type FirstMoverMatch, type GerritChange, type Mark } from "../src/first-mover-watch";
import { firstMoverMain, probeChromiumBug, runFirstMoverWatch } from "../scripts/first-mover-watch";
import { politeSourcePause } from "../src/data/polite-http";
import { FIRST_MOVER_HEADER, notifyFirstMoverLead } from "../src/level-notify";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
useFictionalCoplora();

const FIX = join(import.meta.dir, "fixtures", "first-mover-watch");
const fixture = (name: string) => readFileSync(join(FIX, name), "utf8");
const signal = new AbortController().signal;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "first-mover-")); dirs.push(dir); return dir; };
const PACIFIC = "America/Los_Angeles";

const list: FirstMoverList = { entries: [{
  sign: "Risk to 256-bit elliptic-curve signatures", words: ["ML-DSA", "post-quantum", "ECDSA", "hybrid PQ", "PQ"], capitalsOnly: ["PQ"],
  sources: [
    { kind: "gerrit", host: "review.example.org", project: "browser/src", mainBranch: "main", zone: PACIFIC, bugTracker: "chromium" },
    { kind: "gerrit", host: "crypto.example.org", mainBranch: "master", zone: PACIFIC },
  ] }] };
const change = (over: Partial<GerritChange> & { number: number }): GerritChange => ({ project: "browser/src", branch: "main", changeId: `I${over.number}`,
  subject: "Add an ML-DSA verifier", message: "Add an ML-DSA verifier\n\nChange-Id: I0", status: "NEW", created: "2026-11-18T18:00:00Z", ...over });

/** Synthetic Gerrit: changes per host, related changes per number, bug answers per id; counts calls. */
function fakeGerrit(byHost: Record<string, GerritChange[]>, related: Record<number, GerritChange[]> = {}, bugs: Record<string, BugAccess> = {}) {
  const calls = { search: 0, related: 0, bug: [] as string[] };
  const fetch: FirstMoverFetchers = {
    search: async (source, _query, start, n) => { calls.search++; const all = byHost[source.host] ?? []; return { changes: all.slice(start, start + n), more: start + n < all.length }; },
    related: async (_source, c) => { calls.related++; return related[c.number] ?? []; },
    bug: async id => { calls.bug.push(id); return bugs[id] ?? "public"; },
  };
  return { fetch, calls };
}

test("words match whole, with spaces and hyphens alike, and capitals-only acronyms need capitals", () => {
  const entry = list.entries[0]!;
  expect(matchedWords(entry, "Wire ML DSA into the seed verifier")).toEqual(["ML-DSA"]);
  expect(matchedWords(entry, "post quantum signatures")).toEqual(["post-quantum"]);
  expect(matchedWords(entry, "Label hybrid PQ samples")).toEqual(["hybrid PQ", "PQ"]);
  expect(matchedWords(entry, "label hybrid pq samples")).toEqual(["hybrid PQ"]);
  expect(matchedWords(entry, "the pq flag")).toEqual([]);
  expect(matchedWords(entry, "XECDSA and ECDSAs are other words")).toEqual([]);
  expect(matchedWords(entry, "fix ecdsa test")).toEqual(["ECDSA"]);
  expect(firstMoverListSchema.safeParse(JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "first-mover-watch.example.json"), "utf8"))).success).toBe(true);
  expect(firstMoverListSchema.safeParse({ entries: [{ ...entry, capitalsOnly: ["RSA"] }] }).success).toBe(false);
  expect(firstMoverListSchema.safeParse({ entries: [{ ...entry, words: ['bad"word'] }] }).success).toBe(false);
  expect(firstMoverListSchema.safeParse({ entries: [{ ...entry, sources: [{ ...entry.sources[0]!, zone: "Mars/Olympus" }] }] }).success).toBe(false);
});

test("a synthetic Gerrit reply parses to the fields used, with the merge time and no account fields", () => {
  const [c] = parseGerritReply(fixture("chromium-9900101.json")).changes;
  expect(c).toMatchObject({ number: 9900101, project: "chromium/src", branch: "main", changeId: "Ia1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
    subject: "[test panel] Label hybrid PQ samples during key rotation", status: "MERGED", created: "2026-11-21T04:15:12Z", merged: "2026-11-21T13:25:16Z" });
  expect(chromiumBugIds(c!.message)).toEqual(["900001111"]);
  expect(JSON.stringify(c)).not.toContain("_account_id");
  expect(c).not.toHaveProperty("owner");
  expect(() => parseGerritReply("[]")).toThrow("not a Gerrit reply");
  const search = parseGerritReply(fixture("chromium-search.json"));
  expect(search.changes.map(x => x.number)).toEqual([9900201, 9900202]);
  expect(chromiumBugIds("Bug: b:123456, chromium:7654321 skia:12345\nFixed: 99999\nBug: none")).toEqual(["123456", "7654321", "99999"]);
});

test("the query bounds by last update a day early, and code keeps only changes created in the window", async () => {
  const entry = list.entries[0]!;
  expect(gerritQuery(entry, entry.sources[0]!, "2026-11-16T12:00:00Z"))
    .toBe('project:browser/src branch:main after:"2026-11-15" (message:"ML-DSA" OR message:"post-quantum" OR message:"ECDSA" OR message:"hybrid PQ" OR message:"PQ")');
  const g = fakeGerrit({ "review.example.org": [
    change({ number: 1, created: "2026-10-02T10:00:00Z" }), // only updated inside the window
    change({ number: 2, created: "2026-11-17T10:00:00Z" }),
    change({ number: 3, created: "2026-11-17T11:00:00Z", subject: "Roll third_party/crypto 1a..2b", message: "Roll in ML-DSA fixes" }),
    change({ number: 4, created: "2026-11-17T12:00:00Z", branch: "refs/branch-heads/7000" }),
    change({ number: 5, created: "2026-11-17T13:00:00Z", subject: "Tidy a test", message: "Tidy a test" }),
  ] });
  const r = await collectFirstMovers(list, { from: "2026-11-16T12:00:00Z", to: "2026-11-23T12:00:00Z" }, g.fetch, signal);
  expect(r.matches.map(m => m.number)).toEqual([2]);
  expect(r.sources.map(s => [s.key, s.status, s.matches])).toEqual([["crypto.example.org@master", "ok", 0], ["review.example.org/browser/src@main", "ok", 1]]);
});

test("abandoned changes are not matches and consume no related lookups or bug probes", async () => {
  // Condensed 8951881: one parent, a cherry-pick line, and unindented Bug: lines throughout
  // concatenated imported messages. Account fields and imported prose are omitted.
  const [abandoned] = parseGerritReply(fixture("chromium-8951881.json")).changes;
  const g = fakeGerrit({ "review.example.org": [abandoned!] });
  const r = await collectFirstMovers(list, { from: "2026-12-11T00:00:00Z", to: "2026-12-12T00:00:00Z" }, g.fetch, signal);
  expect(r.matches).toEqual([]);
  expect(r.sources.every(s => s.status === "ok" && s.matches === 0)).toBe(true);
  expect(g.calls.related).toBe(0);
  expect(g.calls.bug).toEqual([]);
});

test("merges and either form of cherry-pick inherit no bugs, while their other hurry marks remain", async () => {
  const seed = JSON.parse(fixture("chromium-8951881.json").slice(4))[0];
  const cherryMessage = seed.revisions[seed.current_revision].commit.message;
  const plainMessage = cherryMessage.replace(/^\(cherry picked from commit [a-f0-9]+\)\n/gm, "");
  const raw = (number: number, parents: unknown[], message = plainMessage, cherryPickOf?: number) => ({
    ...seed, _number: number, change_id: `I${number}`, status: "MERGED", created: "2026-11-21 05:00:00.000000000",
    submitted: "2026-11-21 14:00:00.000000000", ...(cherryPickOf ? { cherry_pick_of_change: cherryPickOf } : {}),
    revisions: {
      // Only the current commit's parents decide; unknown parent details are irrelevant.
      older: { commit: { parents: [{}, {}], message: plainMessage } },
      [seed.current_revision]: { commit: { parents, message } },
    },
  });
  const changes = parseGerritReply(")]}'\n" + JSON.stringify([
    raw(1, [{ commit: "a" }, { commit: "b" }]), raw(2, [{}, {}, {}]),
    raw(3, [{}], plainMessage, 99), raw(4, [{}], cherryMessage), raw(5, [{}]),
  ])).changes;
  const related = Object.fromEntries(changes.map(c => [c.number, [change({ number: 100 + c.number, branch: "refs/branch-heads/1",
    changeId: c.changeId, created: "2026-11-21T15:00:00Z" })]]));
  const g = fakeGerrit({ "review.example.org": changes }, related,
    { "100001": "restricted", "100002": "restricted", "100003": "restricted", "100004": "restricted" });
  const r = await collectFirstMovers(list, { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }, g.fetch, signal);
  expect(r.matches).toHaveLength(5);
  for (const match of r.matches.slice(0, 4)) {
    expect(match.bugs).toEqual([]);
    expect(match.bugAccess).toBeUndefined();
    expect(match.marks.map(m => m.kind)).toEqual(["off-hours", "distrust", "copies"]);
    expect(match.flagged).toBe(true);
  }
  expect(r.matches[4]!.bugs).toEqual(["100001", "100002", "100003", "100004"]);
  expect(r.matches[4]!.marks.map(m => m.kind)).toEqual(["off-hours", "distrust", "copies", "restricted-bug"]);
  expect(g.calls.related).toBe(5);
  expect(g.calls.bug).toEqual(["100001", "100002", "100003", "100004"]);
  expect(r.bugProbes).toEqual({ used: 4, skipped: 0 });
});

test("off-hours reads the source's own zone: weekend, or Friday from 17:00", () => {
  expect(isOffHours("2026-11-21T00:59:00Z", PACIFIC)).toBe(false); // Friday 16:59
  expect(isOffHours("2026-11-21T01:00:00Z", PACIFIC)).toBe(true); // Friday 17:00
  expect(isOffHours("2026-11-22T20:00:00Z", PACIFIC)).toBe(true); // Sunday
  expect(isOffHours("2026-11-23T18:00:00Z", PACIFIC)).toBe(false); // Monday
  expect(isOffHours("2026-11-23T07:00:00Z", PACIFIC)).toBe(true); // Sunday 23:00 there
  expect(isOffHours("2026-11-23T07:00:00Z", "Europe/Berlin")).toBe(false); // Monday 08:00 there
  expect(offHoursMark({ created: "2026-11-21T05:02:49Z", merged: "2026-11-21T14:14:08Z" }, PACIFIC)?.evidence)
    .toBe("created Fri Nov 20 21:02 and merged Sat Nov 21 06:14 America/Los_Angeles");
  expect(offHoursMark({ created: "2026-11-23T18:00:00Z" }, PACIFIC)).toBeUndefined();
});

test("copies of the synthetic change are wide; old, late, main-branch and unrelated changes are not copies", () => {
  const [main] = parseGerritReply(fixture("chromium-9900101.json")).changes, related = parseGerritReply(fixture("chromium-copies.json")).changes;
  const mark = copiesMark(main!, related, "main")!;
  expect(mark.wide).toBe(true);
  expect(mark.branches).toEqual(["9101", "9102", "9103", "9104", "9105"]);
  expect(mark.evidence).toContain("wide: copied to 5 other branches");
  const merged = "2026-11-21T14:14:08Z", base = change({ number: 10, changeId: "Ix", status: "MERGED", merged });
  const copy = (number: number, branch: string, created: string, over: Partial<GerritChange> = {}) => change({ number, branch, created, changeId: "Ix", ...over });
  const narrow = copiesMark(base, [copy(11, "refs/branch-heads/1", "2026-11-22T00:00:00Z"), copy(12, "refs/branch-heads/1", "2026-11-22T01:00:00Z"),
    copy(13, "refs/branch-heads/3", "2026-11-25T14:14:09Z"), copy(14, "refs/branch-heads/4", "2026-11-21T14:00:00Z"), copy(15, "main", "2026-11-22T00:00:00Z"),
    copy(16, "refs/branch-heads/5", "2026-11-22T00:00:00Z", { changeId: "Iother" }), copy(17, "refs/branch-heads/6", "2026-11-22T00:00:00Z", { changeId: "Iother", cherryPickOf: 10 })], "main")!;
  expect(narrow.wide).toBe(false);
  expect(narrow.branches).toEqual(["1", "6"]); // two copies on one branch count once
  expect(narrow.evidence).toBe("copied to 2 other branches (1, 6), the first 9.8 hours after the merge");
  expect(copiesMark({ ...base, merged: undefined }, [copy(11, "refs/branch-heads/1", "2026-11-22T00:00:00Z")], "main")).toBeUndefined();
});

test("the distrust words are whole words and rule B flags a wide copy or two different marks, except exactly off-hours with a restricted bug", () => {
  expect(distrustMark("Label hybrid PQ samples during key rotation")?.evidence).toBe('says "key rotation"');
  expect(distrustMark("Set legacy seed key distrust pref")?.evidence).toBe('says "distrust"');
  expect(distrustMark("kLegacySeedKeyDistrusted is renamed")).toBeUndefined();
  const m = (kind: Mark["kind"], wide?: boolean): Mark => ({ kind, evidence: "x", ...(wide === undefined ? {} : { wide }) });
  expect(isFlagged([m("copies", true)])).toBe(true);
  expect(isFlagged([m("copies", false)])).toBe(false);
  expect(isFlagged([m("off-hours")])).toBe(false);
  expect(isFlagged([m("off-hours"), m("distrust")])).toBe(true);
  expect(isFlagged([m("restricted-bug"), m("copies", false)])).toBe(true);
  expect(isFlagged([])).toBe(false);
  // The one pair left out, and the same pair with any third mark.
  expect(isFlagged([m("off-hours"), m("restricted-bug")])).toBe(false);
  expect(isFlagged([m("restricted-bug"), m("off-hours"), m("restricted-bug")])).toBe(false);
  expect(isFlagged([m("off-hours"), m("restricted-bug"), m("distrust")])).toBe(true);
  expect(isFlagged([m("off-hours"), m("restricted-bug"), m("copies", false)])).toBe(true);
  expect(isFlagged([m("off-hours"), m("restricted-bug"), m("copies", true)])).toBe(true);
  expect(isFlagged([m("distrust"), m("restricted-bug")])).toBe(true);
});

test("a story is the lowest-numbered restricted bug, compared as numbers, or the change itself; flags with one story group together", () => {
  const f = (n: number, created: string, restricted?: string[]) => ({ host: "review.example.org", changeId: `I${n}`, number: n, created,
    marks: [{ kind: "off-hours" as const, evidence: "x" }, { kind: "distrust" as const, evidence: "x" },
      ...(restricted ? [{ kind: "restricted-bug" as const, evidence: "x", bugs: restricted }] : [])] }) as unknown as FirstMoverMatch;
  expect(storyKey(f(1, "2026-11-21T00:00:00Z", ["900001111", "99999999"]))).toBe("chromium bug 99999999");
  expect(storyKey(f(2, "2026-11-21T00:00:00Z"))).toBe("review.example.org change I2");
  const stories = groupStories([f(3, "2026-11-23T00:00:00Z", ["99999999"]), f(4, "2026-11-22T00:00:00Z"), f(5, "2026-11-21T00:00:00Z", ["900001111", "99999999"])]);
  expect(stories.map(s => [s.key, s.changes.map(c => c.number)])).toEqual([["chromium bug 99999999", [5, 3]], ["review.example.org change I4", [4]]]);
});

test("the synthetic weekend change is flagged once: its copies are marks, not matches, and two signs make one flag", async () => {
  const [main] = parseGerritReply(fixture("chromium-9900101.json")).changes, related = parseGerritReply(fixture("chromium-copies.json")).changes;
  const two: FirstMoverList = { entries: [list.entries[0]!, { sign: "Second sign", words: ["key rotation"], sources: [list.entries[0]!.sources[0]!] }] };
  // The synthetic copies lookup also returns the main change, without its message; the search reply carries it whole.
  const g = fakeGerrit({ "review.example.org": [main!, ...related.filter(c => c.number !== main!.number)] }, { 9900101: related }, { "900001111": "restricted" });
  const r = await collectFirstMovers(two, { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }, g.fetch, signal);
  expect(r.matches.map(x => [x.number, x.sign])).toEqual([[9900101, "Risk to 256-bit elliptic-curve signatures"], [9900101, "Second sign"]]);
  expect(r.matches[0]!.marks.map(k => k.kind)).toEqual(["off-hours", "distrust", "copies", "restricted-bug"]);
  expect(r.matches[0]!.link).toBe("https://review.example.org/c/chromium/src/+/9900101");
  expect(g.calls.bug).toEqual(["900001111"]); // asked once for both matches
  const flags = distinctFlags(r.matches);
  expect(flags).toHaveLength(1);
  expect(flags[0]!.sign).toBe("Risk to 256-bit elliptic-curve signatures / Second sign");
  expect(flags[0]!.story).toBe("chromium bug 900001111");
});

test("bug probes go only to marked changes on a chromium tracker source, at most the cap: changes a bug decides first, then flagged ones", async () => {
  const mk = (number: number, created: string, extra = "") => change({ number, created, message: `Add an ML-DSA verifier${extra}\n\nBug: ${number}00000` });
  const g = fakeGerrit({
    "review.example.org": [mk(1, "2026-11-17T18:00:00Z"), mk(2, "2026-11-21T20:00:00Z"), mk(3, "2026-11-22T20:00:00Z", " and revoke the old key"),
      mk(4, "2026-11-18T18:00:00Z", " and revoke the old key"), mk(5, "2026-11-21T02:00:00Z")],
    "crypto.example.org": [change({ number: 9, branch: "master", created: "2026-11-21T20:00:00Z", message: "ML-DSA\n\nBug: 90000000" })],
  }, {}, { "200000": "restricted", "300000": "restricted", "400000": "restricted" });
  const r = await collectFirstMovers(list, { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }, g.fetch, signal, 3);
  // 1 has no mark. 4 (distrust alone) is decided by its bug; 3 is flagged already and its bug sets its story;
  // 2 and 5 (off-hours alone) cannot be flagged by a bug, so they come last, newest first.
  expect(g.calls.bug).toEqual(["400000", "300000", "200000"]);
  expect(r.bugProbes).toEqual({ used: 3, skipped: 1 });
  const by = Object.fromEntries(r.matches.map(m => [m.number, m]));
  expect([by[4]!.flagged, by[4]!.story]).toEqual([true, "chromium bug 400000"]);
  expect([by[3]!.flagged, by[3]!.story]).toEqual([true, "chromium bug 300000"]);
  expect(by[2]!.marks.map(k => k.kind)).toEqual(["off-hours", "restricted-bug"]);
  expect([by[2]!.flagged, by[2]!.story]).toEqual([false, undefined]);
  expect(by[5]!.flagged).toBe(false);
  expect(by[9]!.bugs).toEqual([]);
});

test("the tracker's 403 for a restricted bug reads as restricted and starts no pause on the host", async () => {
  const state = temp();
  let clock = Date.parse("2026-12-07T08:00:00Z");
  const answer = (status: number, body: string) => async () => new Response(body, { status, headers: { "content-type": "application/json; charset=utf-8" } });
  const policy = { stateDir: state, now: () => clock, sleep: async (ms: number) => { clock += ms; } };
  expect(await probeChromiumBug("900001111", signal, { ...policy, fetch: answer(403, fixture("bug-restricted.txt")) })).toBe("restricted");
  expect(politeSourcePause("issues.chromium.org", clock, state)).toBeUndefined();
  expect(existsSync(join(state, "refusals.jsonl"))).toBe(false);
  expect(await probeChromiumBug("593030566", signal, { ...policy, fetch: answer(200, ")]}'\n[]") })).toBe("public");
  expect(await probeChromiumBug("1", signal, { ...policy, fetch: answer(200, "") })).toBe("unknown");
  // A rate limit is still a refusal and pauses the host as usual.
  expect(await probeChromiumBug("900001112", signal, { ...policy, fetch: answer(429, "") })).toBe("unknown");
  expect(politeSourcePause("issues.chromium.org", clock, state)?.status).toBe(429);
});

test("a source at the page cap is incomplete, never nothing found", async () => {
  const many = Array.from({ length: FIRST_MOVER_PAGE_CAP * 100 + 1 }, (_, i) => change({ number: 1000 + i, subject: "Tidy", message: "Tidy" }));
  const r = await collectFirstMovers(list, { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }, fakeGerrit({ "review.example.org": many }).fetch, signal);
  expect(r.sources.find(s => s.host === "review.example.org")).toMatchObject({ status: "incomplete", pages: FIRST_MOVER_PAGE_CAP, errors: [`page cap of ${FIRST_MOVER_PAGE_CAP} reached`] });
});

test("the notice keeps a line per story under the limit, counts a story's other changes, and counts the rest", () => {
  const flag = (n: number) => ({ sign: "Sign", host: "review.example.org", project: "p", number: n, link: `https://review.example.org/c/p/+/${n}`, changeId: `I${n}`,
    subject: "Add an ML-DSA verifier", status: "MERGED", created: "2026-11-21T05:02:49Z", merged: "2026-11-21T14:14:08Z", zone: PACIFIC, words: ["ML-DSA"], bugs: [],
    marks: [{ kind: "copies" as const, wide: true, evidence: "wide: copied to 3 other branches (1, 2, 3), the first 0.5 hours after the merge" }], flagged: true });
  const one = firstMoverNotice([{ key: "chromium bug 1", changes: [flag(1), flag(2), flag(3)] }], 3000, "first-mover-watch/days/2026-11-23.json");
  expect(one).toContain("One new story");
  expect(one).toContain("change 1, https://review.example.org/c/p/+/1");
  expect(one).toContain("Created Fri Nov 20 21:02, merged Sat Nov 21 06:14 (America/Los_Angeles). Marks: copies (wide:");
  expect(one).toContain("…and 2 more changes in this story (chromium bug 1).");
  expect(one).not.toContain("change 2,");
  const many = firstMoverNotice(Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, changes: [flag(i + 1)] })), 1200, "first-mover-watch/days/2026-11-23.json");
  expect(many.length).toBeLessThanOrEqual(1200);
  expect(many).toMatch(/…and \d+ more, listed in first-mover-watch\/days\/2026-11-23\.json\.$/);
});

function dataRoot(listValue: unknown = list) {
  const root = temp();
  mkdirSync(join(root, "first-mover-watch"));
  writeFileSync(join(root, "first-mover-watch", "list.json"), JSON.stringify(listValue));
  return root;
}
const weekend = () => fakeGerrit({ "review.example.org": [change({ number: 7, status: "MERGED", created: "2026-11-21T05:00:00Z", merged: "2026-11-21T14:00:00Z",
  message: "Add an ML-DSA verifier\n\nKey rotation follows.\n\nBug: 700000" })] });

test("the daily run tells a story once, writes the day file without names, and keeps a refused send for the next run", async () => {
  const root = dataRoot(), sent: string[] = [], g = weekend();
  const run = (now: string, result: "accepted" | "failed" = "accepted") => runFirstMoverWatch({ root, list, now, signal, fetch: g.fetch,
    send: async text => { sent.push(text); return result; }, failure: async () => { throw new Error("no failure expected"); } });
  const refused = await run("2026-11-22T12:00:00Z", "failed");
  expect(refused.deliveries).toEqual({ flags: "failed" });
  const first = await run("2026-11-23T12:00:00Z");
  // Bug 700000 reads as public, so the change is its own story.
  expect(first.told).toEqual(["review.example.org change I7"]);
  expect((await run("2026-11-24T12:00:00Z")).told).toEqual([]);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("change 7, https://review.example.org/c/browser/src/+/7");
  const day = readFileSync(join(root, "first-mover-watch", "days", "2026-11-23.json"), "utf8");
  expect(JSON.parse(day).matches[0]).toMatchObject({ number: 7, flagged: true, bugs: ["700000"], story: "review.example.org change I7" });
  expect(day).not.toMatch(/[\w.+-]+@[\w-]+\.[A-Za-z]|_account_id|"owner"|email/);
  expect(JSON.parse(readFileSync(join(root, "first-mover-watch", "state.json"), "utf8")).stories).toEqual({ "review.example.org change I7": "2026-11-23T12:00:00Z" });
});

test("a later flag under a told story goes to the day file and is not sent; after 30 days the story is told again", async () => {
  const root = dataRoot(), sent: string[] = [];
  const mk = (number: number, created: string) => change({ number, created, message: "Add an ML-DSA verifier\n\nKey rotation follows.\n\nBug: 700000" });
  // 7 is Friday evening, 8 Sunday night and 9 a Saturday, Pacific time; all three say "key rotation" and cite restricted bug 700000.
  const g = fakeGerrit({ "review.example.org": [mk(7, "2026-11-21T05:00:00Z"), mk(8, "2026-11-23T06:00:00Z"), mk(9, "2026-12-19T20:00:00Z")] }, {}, { "700000": "restricted" });
  const run = (now: string) => runFirstMoverWatch({ root, list, now, signal, fetch: g.fetch,
    send: async text => { sent.push(text); return "accepted"; }, failure: async () => { throw new Error("no failure expected"); } });
  expect((await run("2026-11-22T12:00:00Z")).told).toEqual(["chromium bug 700000"]);
  const second = await run("2026-11-23T12:00:00Z");
  expect([second.flags, second.told]).toEqual([["review.example.org#I7", "review.example.org#I8"], []]);
  const day = JSON.parse(readFileSync(join(root, "first-mover-watch", "days", "2026-11-23.json"), "utf8"));
  expect(day.stories).toEqual([{ key: "chromium bug 700000", changes: ["review.example.org#I7", "review.example.org#I8"], toldBefore: "2026-11-22T12:00:00Z" }]);
  expect(day.matches.find((m: FirstMoverMatch) => m.number === 8)).toMatchObject({ flagged: true, story: "chromium bug 700000" });
  expect((await run("2026-12-21T12:00:00Z")).told).toEqual([]); // 29 days after it was told
  expect(sent).toHaveLength(1);
  expect((await run("2026-12-23T12:00:00Z")).told).toEqual(["chromium bug 700000"]); // 31 days after
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("change 9, https://review.example.org/c/browser/src/+/9");
  expect(JSON.parse(readFileSync(join(root, "first-mover-watch", "state.json"), "utf8")).stories).toEqual({ "chromium bug 700000": "2026-12-23T12:00:00Z" });
});

test("a source failing three runs in a row sends one job-problem notice; recovery resets it", async () => {
  const root = dataRoot(), problems: string[] = [];
  let broken = true;
  const base = fakeGerrit({});
  const fetch: FirstMoverFetchers = { ...base.fetch, search: async (source, ...rest) => {
    if (broken && source.host === "crypto.example.org") throw new Error("crypto.example.org answered 503");
    return base.fetch.search(source, ...rest);
  } };
  const run = (day: number) => runFirstMoverWatch({ root, list, now: `2026-11-${day}T12:00:00Z`, signal, fetch,
    send: async () => "accepted", failure: async text => { problems.push(text); return "accepted"; } });
  for (const day of [20, 21, 22, 23]) await run(day);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("the crypto.example.org@master source failed or stopped incomplete on 3 runs in a row");
  expect(problems[0]).toContain("answered 503");
  broken = false; await run(24); broken = true;
  for (const day of [25, 26]) await run(day);
  expect(problems).toHaveLength(1);
  await run(27);
  expect(problems).toHaveLength(2);
});

test("the dry run reads but sends nothing and writes nothing", async () => {
  const root = dataRoot();
  const r = await runFirstMoverWatch({ root, list, now: "2026-11-23T12:00:00Z", signal, dryRun: true, fetch: weekend().fetch,
    send: async () => { throw new Error("no send in a dry run"); }, failure: async () => { throw new Error("no send in a dry run"); } });
  expect(r.flags).toEqual(["review.example.org#I7"]);
  expect(existsSync(join(root, "first-mover-watch", "days"))).toBe(false);
  expect(existsSync(join(root, "first-mover-watch", "state.json"))).toBe(false);
});

test("a missing or invalid list prints one line and exits 1; a replay writes a report and no state", async () => {
  const lines: string[] = [], errors: string[] = [], reports: Record<string, string> = {};
  const deps = (root: string) => ({ root, now: () => "2026-12-07T08:00:00Z", fetch: weekend().fetch, send: async () => { throw new Error("no send"); },
    failure: async () => { throw new Error("no send"); }, print: (l: string) => lines.push(l), printError: (l: string) => errors.push(l),
    writeReport: (path: string, text: string) => { reports[path] = text; } }) as const;
  expect(await firstMoverMain([], deps(temp()))).toBe(1);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatch(/^First-mover watch: no list at .+list\.json; the lead keeps it/);
  expect(await firstMoverMain(["--dry-run"], deps(dataRoot({ entries: [] })))).toBe(1);
  expect(errors[1]).toMatch(/^First-mover watch: the list at .+ is invalid: entries /);
  expect(errors[1]).not.toContain("\n");
  expect(await firstMoverMain(["--from", "2026-11-20"], deps(dataRoot()))).toBe(1);
  const root = dataRoot();
  expect(await firstMoverMain(["--from", "2026-11-16", "--to", "2026-11-22", "--report", "/report.md"], deps(root))).toBe(0);
  expect(reports["/report.md"]).toContain("| [7](https://review.example.org/c/browser/src/+/7) | review.example.org |");
  expect(reports["/report.md"]).toContain("- review.example.org/browser/src@main: 2026-11-21 1");
  expect(JSON.parse(lines[0]!).flags).toEqual(["https://review.example.org/c/browser/src/+/7"]);
  expect(reports["/report.md"]).toContain("Counts: matching changes 1, flagged changes 1, stories 1.");
  expect(reports["/report.md"]).toContain("| review.example.org change I7 | [7](https://review.example.org/c/browser/src/+/7) | review.example.org |");
  expect(existsSync(join(root, "first-mover-watch", "state.json"))).toBe(false);
  expect(existsSync(join(root, "first-mover-watch", "days"))).toBe(false);
});

test("the first-mover notice reaches the triage conversation with no order or phone authority, and an overlong one is refused", async () => {
  const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
  let calls = 0;
  expect(await notifyFirstMoverLead(link, "One new flag.", signal, async (name, args) => {
    calls++; expect(name).toBe("send"); expect(args.id).toBe("11111111-1111-1111-1111-111111111111");
    expect(args.text).toBe(`${FIRST_MOVER_HEADER}\n\nOne new flag.`);
    expect(args.text).toContain("no order is authorized"); expect(args.text).toContain("do not send a phone notification");
    return { ok: true };
  })).toBe("accepted");
  expect(await notifyFirstMoverLead(link, "x".repeat(3500), signal, async () => { calls++; return { ok: true }; })).toBe("failed");
  expect(calls).toBe(1);
});

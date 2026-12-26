import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dueNotices, eventLine, expiryDay, fastEntryDates, fastEntryEvent, lockupEvents, noticeKey, noticeText, parseLockupTable, prospectusText, ruleEvents,
  tradingDaysBetween, nthTradingDay, type FlowEvent, type Role,
} from "../src/calc/forced-flow";
import { forcedFlowEvents, readProspectus, recordFlowNotice } from "../src/data/forced-flow";
import { runForcedFlowWatch, type ForcedFlowWatchOptions } from "../scripts/forced-flow-watch";
import { FORCED_FLOW_HEADER } from "../src/level-notify";

test("trading days skip weekends and NYSE holidays", () => {
  expect(tradingDaysBetween("2026-11-25", "2026-11-30")).toBe(2); // Thanksgiving Nov 26
  expect(tradingDaysBetween("2026-11-30", "2026-11-25")).toBe(-2);
  expect(tradingDaysBetween("2026-11-30", "2026-11-30")).toBe(0);
  expect(nthTradingDay("2026-12-24", 2)).toBe("2026-12-28"); // Christmas Dec 25
  expect(expiryDay(2026, 6)).toBe("2026-06-18"); // third Friday Jun 19 is Juneteenth
  expect(expiryDay(2026, 12)).toBe("2026-12-18");
});

test("Nasdaq-100 fast entry follows the 7/10/15 trading-day rule and folds into the December reconstitution", () => {
  // A June listing like the one that entered on July 7 2026: Juneteenth and July 3 are closed.
  expect(fastEntryDates("2026-06-12")).toEqual({ rank: "2026-06-23", announce: "2026-06-26", date: "2026-07-06", effective: "2026-07-07", folded: false });
  // A late-November listing rides the December reconstitution: announced the second Friday, in effect after the third.
  expect(fastEntryDates("2026-11-19")).toEqual({ rank: "2026-11-30", announce: "2026-12-11", date: "2026-12-18", effective: "2026-12-21", folded: true });
  expect(fastEntryDates("2026-09-01").folded).toBe(false);
  const e = fastEntryEvent("FICX", "Fictex", "2026-11-19", "https://example.test/fictex-424b4.htm");
  expect(e).toMatchObject({ id: "fast_entry:Nasdaq-100:FICX", status: "estimated", date: "2026-12-18", announce: "2026-12-11" });
  expect(eventLine(e, "2026-11-30")).toContain("announcement 9 trading days out, funds trade 14 trading days out");
});

test("rule dates: quarterly rebalances, the annual reconstitution and expiries", () => {
  const dec = ruleEvents("2026-11-30", "2026-12-31");
  expect(dec.find(e => e.id === "index_rebalance:S&P 500:2026-12-18")).toMatchObject({ announce: "2026-12-04", effective: "2026-12-21" });
  expect(dec.find(e => e.kind === "index_reconstitution")).toMatchObject({ index: "Nasdaq-100", announce: "2026-12-11", date: "2026-12-18", effective: "2026-12-21" });
  expect(dec.find(e => e.kind === "options_expiry")?.label).toContain("Quarterly");
  const jan = ruleEvents("2027-01-01", "2027-01-31");
  expect(jan.map(e => e.id)).toEqual(["options_expiry:2027-01-15"]);
});

const fictionalProspectus = (padding = 2000) => `<html><body><p>PROSPECTUS</p>
<p>Prior to this offering, there has been no public market for our Class A common stock. We have been approved to list our Class A common stock on the Nasdaq Global Select Market under the symbol &#8220;FICX.&#8221;</p>
<p>Shares Eligible for Future Sale</p><p>Subject to the lock-up agreements, the shares will be available for sale in the public market as follows:</p>
<table>
<tr><td>The first trading day following the date of this prospectus (March 3, 2027)</td><td>Up to 10.0 million shares of Class A common stock and up to 2.5 million shares of Class N common stock</td></tr>
<tr><td>29<sup>th</sup> day after the date of this prospectus (April&nbsp;1, 2027)</td><td>Up to 20 million shares</td></tr>
</table><p>12 Table of Contents</p><table>
<tr><td>The second full trading day immediately following the public release of our quarterly results for the quarter ending March 31, 2027</td><td>Up to 1.2 billion shares</td></tr>
<tr><td>If the reported closing price of our Class A common stock is at least 30% above the initial public offering price for 5 of 10 trading days, the second full trading day immediately after the First Earnings Release Date</td><td>Up to 300 million additional shares</td></tr>
<tr><td>June 1, 2027 (90th day after the date of this prospectus)</td><td>Up to 50 million shares</td></tr>
<tr><td>June 1, 2027 (90th day after the date of this prospectus)</td><td>Up to 400 million shares held by our founder</td></tr>
</table><p>${"Unrelated risk discussion. ".repeat(padding / 26)}</p><p>Other holders may sell up to 99 million shares.</p></body></html>`;

test("the unlock table parser reads dated, results-tied and conditional rows and stops after the table", () => {
  const rows = parseLockupTable(prospectusText(fictionalProspectus()));
  expect(rows.map(r => [r.date ?? null, r.sharesMillions, r.conditional])).toEqual([
    ["2027-03-03", 10, false], ["2027-04-01", 20, false], [null, 1200, false], [null, 300, true], ["2027-06-01", 50, false], ["2027-06-01", 400, false],
  ]);
  // Two holders freed on one day add up; a results-tied row stays undated.
  const events = lockupEvents("FICX", "Fictex", rows, "https://example.test/fictex-424b4.htm");
  expect(events.map(e => [e.date, e.sharesMillions])).toEqual([["2027-03-03", 10], ["2027-04-01", 20], ["2027-06-01", 450]]);
  const read = readProspectus(fictionalProspectus(), "2027-03-02");
  expect(read).toMatchObject({ ipo: true, exchange: "Nasdaq", listed: "2027-03-03" });
  expect(() => readProspectus("<html><title>Access Denied</title></html>", "2027-03-02")).toThrow("not a prospectus");
});

const ev = (symbol: string, date: string, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ id: `lockup_expiry:${symbol}:${date}`, kind: "lockup_expiry", symbol, date, status: "prospectus", label: "Lock-up release", who: "Insiders may sell.", source: "https://example.test/p.htm", ...extra });

test("notices go only to held, Favorite or idea names 10 trading days out or less, once per date", () => {
  const roles = new Map<string, Role[]>([["FICX", ["holding"]], ["BIGCO", ["big"]], ["FAVY", ["favorite"]]]);
  const events = [ev("FICX", "2026-12-14"), ev("BIGCO", "2026-12-02"), ev("FAVY", "2026-12-15"), ev("NOBODY", "2026-12-02")];
  expect(dueNotices(events, "2026-11-30", roles, {}).map(e => e.symbol)).toEqual(["FICX"]); // Dec 14 is 10 out, Dec 15 is 11
  expect(dueNotices(events, "2026-11-30", roles, { [events[0]!.id]: noticeKey(events[0]!) })).toEqual([]);
  // A moved announcement is news again.
  const moved = { ...events[0]!, announce: "2026-12-04" };
  expect(dueNotices([moved], "2026-11-30", roles, { [events[0]!.id]: noticeKey(events[0]!) })).toHaveLength(1);
  expect(noticeText([events[0]!], "2026-11-30", roles)).toContain("Covered as a holding");
  // Many long events still fit the lead message cap with the header.
  const many = Array.from({ length: 12 }, (_, i) => ev("FICX", `2026-12-${String(i + 1).padStart(2, "0")}`, { note: "x".repeat(600) }));
  expect(`${FORCED_FLOW_HEADER}\n\n${noticeText(many, "2026-11-30", roles)}`.length).toBeLessThanOrEqual(3500);
});

test("a recorded index notice replaces the computed estimate and trades at the close before it takes effect", () => {
  const root = mkdtempSync(join(tmpdir(), "forced-flow-store-"));
  try {
    const e = recordFlowNotice({ symbol: "ficx", kind: "fast_entry", index: "Nasdaq-100", effective: "2026-12-21", announce: "2026-12-11", status: "reported", source: "https://example.test/report" }, root, "2026-11-30T12:00:00Z");
    expect(e).toMatchObject({ id: "fast_entry:Nasdaq-100:FICX", date: "2026-12-18", status: "reported" });
    expect(() => recordFlowNotice({ symbol: "FICX", kind: "index_add", index: "S&P 500", effective: "2026-12-25", status: "confirmed", source: "https://example.test/x" }, root)).toThrow("not a US trading day");
    const { events } = forcedFlowEvents("2026-11-30", "2026-12-31", root);
    expect(events.filter(x => x.symbol === "FICX").map(x => x.status)).toEqual(["reported"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the watch tells the lead once, keeps going when the scan fails, and a dry run saves nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "forced-flow-watch-"));
  const sent: string[] = [], failures: string[] = [];
  let refreshFails = false, events = [ev("FICX", "2026-12-08")];
  const o: ForcedFlowWatchOptions = { root, today: "2026-11-30", now: "2026-11-30T22:00:00Z", signal: AbortSignal.timeout(5000),
    refresh: async () => { if (refreshFails) throw new Error("SEC 503"); return { errors: [] }; },
    read: () => ({ events, roles: new Map<string, Role[]>([["FICX", ["holding"]]]) }),
    send: async text => { sent.push(text); return "accepted"; }, failure: async text => { failures.push(text); return "accepted"; } };
  try {
    const dry = await runForcedFlowWatch({ ...o, dryRun: true });
    expect(dry.due).toEqual(["lockup_expiry:FICX:2026-12-08"]);
    expect(sent).toHaveLength(0);
    await runForcedFlowWatch(o); await runForcedFlowWatch(o);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("FICX (FICX): Lock-up release, sellable from Dec 8 (6 trading days out");
    refreshFails = true; events = [...events, ev("FICX", "2026-12-09")];
    await runForcedFlowWatch(o); await runForcedFlowWatch(o);
    expect(sent).toHaveLength(2); // the saved dates still reach the lead
    expect(failures).toHaveLength(1); // one problem notice per stretch
    const state = JSON.parse(readFileSync(join(root, "forced-flow-watch-state.json"), "utf8"));
    expect(state.told["lockup_expiry:FICX:2026-12-09"]).toBe("2026-12-09|");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

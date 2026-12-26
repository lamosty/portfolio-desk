import { expect, test } from "bun:test";
import { openWaits } from "../src/open-ideas";
import type { Idea } from "../src/store";

const idea = (id: string, symbol: string, more: Partial<Idea> = {}) => ({ id, symbol, createdAt: "2027-03-01T15:00:00Z", action: "wait", origin: "desk",
  source: "background", horizonDays: 60, direction: "long", thesis: "Synthetic.", catalystDate: "2027-04-20", ...more }) as Idea;
const open = (ideas: Idea[], today = "2027-03-02") => openWaits(ideas, today).map(w => w.idea.id);

test("the desk's own buy-only-when calls are open until bought, withdrawn, replaced or a week past their date", () => {
  expect(open([idea("a", "FICA"), idea("b", "FICB", { action: "buy", deskView: "wait" })])).toEqual(["a", "b"]);
  expect(open([idea("a", "FICA"), idea("b", "FICA", { amends: "a", action: "withdrawn" })])).toEqual([]);
  expect(open([idea("a", "FICA"), idea("b", "FICA", { action: "dont-buy" })])).toEqual([]);
  expect(open([idea("a", "FICA"), idea("b", "FICA")])).toEqual(["b"]);
  expect(open([idea("a", "FICA"), idea("b", "FICA", { origin: "owner", action: "buy", deskView: "act" })])).toEqual([]);
  expect(open([idea("a", "FICA")], "2027-04-27")).toEqual(["a"]);
  expect(open([idea("a", "FICA")], "2027-04-28")).toEqual([]);
});

test("withdrawing an older call leaves the newer one open, and withdrawing a newer call reopens nothing", () => {
  expect(open([idea("a", "FICA"), idea("b", "FICA"), idea("c", "FICA", { amends: "a", action: "withdrawn" })])).toEqual(["b"]);
  expect(open([idea("a", "FICA"), idea("b", "FICA", { action: "dont-buy" }), idea("c", "FICA", { amends: "b", action: "withdrawn" })])).toEqual([]);
});

test("the date is the event, else the first day it may buy, else the last one, else ten days", () => {
  const dates = (more: Partial<Idea>) => openWaits([idea("a", "FICA", more)], "2027-03-02").map(w => w.date);
  expect(dates({ entryNotBefore: "2027-04-21", fillBy: "2027-04-30" })).toEqual(["2027-04-20"]);
  expect(dates({ catalystDate: undefined, entryNotBefore: "2027-04-21", fillBy: "2027-04-30" })).toEqual(["2027-04-21"]);
  expect(dates({ catalystDate: undefined, fillBy: "2027-04-30" })).toEqual(["2027-04-30"]);
  expect(dates({ catalystDate: undefined })).toEqual(["2027-03-11"]);
});

test("owner picks, a poster's calls, plan steps, wild tickets, funds and agreed plans don't count", () => {
  const agreed = { watchIdentity: { agreement: { agreedAt: "2027-03-01T15:00:00Z", words: "Synthetic." } } } as unknown as Partial<Idea>;
  expect(open([idea("a", "FICA", { origin: "owner" }), idea("b", "FICB", { origin: "x:@synthetic" }), idea("c", "FICC", { stageFraction: .5 }),
    idea("d", "FICD", { bucket: "wild" }), idea("e", "QQQ"), idea("f", "IBIT"), idea("g", "FICG", agreed), idea("h", "FICH", { marketWatch: {} as Idea["marketWatch"] })])).toEqual([]);
  // The same shapes without the exemption count, and a sector fund is a pick like any other.
  expect(open([idea("a", "FICA"), idea("b", "SMH"), idea("c", "FICC", { origin: "persona:synthetic" })])).toEqual(["a", "b", "c"]);
});

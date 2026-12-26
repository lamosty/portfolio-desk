import { emptyDailyPage, renderDailyPage, type DailyHand } from "../../src/daily-page";
import { expectedPageWindow } from "../../src/calc/page-close-evidence";
import { writePageFile } from "../../src/data/page-file";
const data = emptyDailyPage("2027-04-09T06:00:00Z"); data.accountAt = "2027-04-08T21:15:00Z"; data.latestBar = "2027-04-08";
data.cashPct = 40; data.investedPct = 60; data.stripReason = null; data.moveDate = "2027-04-08";
data.actionChecks.fill("checked"); data.holdingChecks.fill("checked");
data.actions = [{ source: { kind: "idea", decisionId: "stage" }, company: "Invented Company", sizePct: 2, stageFraction: .5, currency: "USD", price: 48,
  side: "buy", sizeNote: "of your portfolio", priceNote: "or lower", now: 49, nowNote: "2% above", bookAgreed: false, proposed: true },
  { source: { kind: "idea", decisionId: "option" }, company: "Example Company", sizePct: 3.6, stageFraction: 1, currency: "USD", price: 2,
    side: "sell", sizeNote: "set aside", priceNote: "or better, each", now: 1.9, nowNote: "Bid at the last read", bookAgreed: false, proposed: true, option: { right: "put", strike: 45, expiry: "2027-07-16" } }];
data.waiting = Array.from({ length: 7 }, (_, i) => ({ decisionId: "waiting-" + i, name: "Invented " + String.fromCharCode(65 + i), price: 50 + i * 4,
  currency: "USD", lower: 44, upper: 49, status: "proposed" as const, gate: i === 2, hit: false, watched: false, bookWatched: false, bookAgreed: false, at: "2027-04-08T20:15:00Z", basis: "snapshot" as const, sizePct: 4 }));
data.pricesAt = "2027-04-08T20:15:00Z";
const breadth = expectedPageWindow("2027-04-08", 60)!.map((date, i) => ({ date, pct: 60 - i * .45 + Math.sin(i / 7) * 6 }));
data.dip = { name: "Invented index fund", currency: "USD", price: 102, priceAt: "2027-04-08", underHighPct: 1,
  levels: [100, 97, 92], breadth: { points: breadth,
    currentPct: breadth.at(-1)!.pct, covered: 63, members: 70, asOf: "2027-04-08" } };
data.plan = { id: "rule", title: "Invented asset plan", column: "dollar fund, about", currency: "USD", week: "2027-04-05", amountPct: .6, basePct: .4,
  purchaseState: "no_trades", missingDays: true, coveredThrough: null, monday: true, currentPrice: 18, stepAt: "2027-04-08", scoreAt: "2027-04-08", currentRow: 3,
  rows: [3, 2, 1.5, 1, .5, 0, undefined].map((multiplier, i) => ({ rowIndex: i, lower: i ? 6 + i * 4 : null, upper: i === 6 ? null : 10 + i * 4,
    ...(multiplier !== undefined ? { multiplier } : { instruction: "review a sale" as const }) })), progressPct: 38, progressAt: data.accountAt };
data.holdings = Array.from({ length: 13 }, (_, i) => ({ symbol: "EXAMPLE" + i, name: "Invented company " + String.fromCharCode(65 + i), weightPct: i === 0 ? 12 : 4, movePct: i === 3 ? null : (i - 5) / 3, flag: i === 4 ? "results tomorrow" : null }));
data.events = Array.from({ length: 6 }, (_, i) => ({ id: "event-" + i, date: "2027-04-" + String(i === 1 ? 10 : 9 + i * 2).padStart(2, "0"), time: i === 0 ? "10:17" : null,
  title: i === 0 ? "Invented release" : i === 1 ? "Invented company E results" : "Invented company results", confirmed: i < 2 }));
const hand: DailyHand = { version: 3, currentDecisionIds: ["stage", "option"], planId: "rule",
  actions: [{ source: { kind: "idea", decisionId: "stage" }, verb: "buy the first half", why: "The next results can change the plan." },
    { source: { kind: "idea", decisionId: "option" }, verb: "sell puts", why: "Only the agreed stage is covered." }],
  eventReasons: data.events.map(e => ({ eventId: e.id, why: "This can change the current plan." })) };
writePageFile(process.argv[2]!, renderDailyPage(data, hand));

import { expect, test } from "bun:test";
import { quoteSession, quoteTiming as originalTiming } from "../src/data/volume";
import type { Quote } from "../src/data/marketdata";
const market = await import("../src/data/marketdata") as typeof import("../src/data/marketdata") & { quoteTiming?: typeof originalTiming };
const broker = await import("../src/data/ibkr-market") as typeof import("../src/data/ibkr-market") & { equityQuoteSession?: (time?: string) => string };
const timing = (q: Quote) => (market.quoteTiming ?? originalTiming)(q);
const session = (time: string) => (broker.equityQuoteSession ?? quoteSession)(time);
test("Sunday evening and Monday early-morning US share trades have the overnight clock label",()=>{
 expect(session("2026-10-12T00:16:00Z")).toBe("overnight");expect(session("2026-10-12T05:01:00Z")).toBe("overnight");
 const q=timing({symbol:"SYN",source:"ibkr",last:100,lastTradeAt:"2026-10-12T00:16:00Z",bid:99,ask:101,fieldTimes:{bid:"2026-10-12T05:01:00Z",ask:"2026-10-12T05:01:00Z"}});
 expect(q.lastTrade.session).toBe("overnight");expect(q.bid.observedSession).toBe("overnight");expect(q.ask.observedSession).toBe("overnight");
 expect(q.bid.session).toBe("unknown");expect(q.bid.timeBasis).toBe("local_receipt");
});
test("overnight boundaries respect the Friday/weekend gap, holidays and New York DST",()=>{
 expect(session("2026-10-11T23:59:59Z")).toBe("closed");expect(session("2026-10-12T00:00:00Z")).toBe("overnight");
 expect(session("2026-10-12T07:49:59Z")).toBe("overnight");expect(session("2026-10-12T07:50:00Z")).toBe("outside_extended_hours");
 expect(session("2026-10-10T00:16:00Z")).toBe("outside_extended_hours");expect(session("2026-10-11T05:01:00Z")).toBe("closed");
 expect(session("2026-11-02T01:16:00Z")).toBe("overnight");expect(session("2026-11-02T00:16:00Z")).toBe("closed");
 expect(session("2026-11-27T01:16:00Z")).toBe("overnight");expect(session("2026-12-25T02:16:00Z")).toBe("outside_extended_hours");
});
test("a paid snapshot's clock cannot become a last-trade or bid/ask exchange timestamp",()=>{
 const q=timing({symbol:"SYN",source:"marketdata",last:100,bid:99,ask:101,updated:"2026-10-12T05:01:00Z"});
 expect(q.lastTrade.at).toBeNull();expect(q.lastTrade.session).toBe("unknown");expect(q.bid.at).toBeNull();expect(q.bid.session).toBe("unknown");
});

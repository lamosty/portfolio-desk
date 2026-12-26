import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as deskGates from "../src/calc/desk-gates";
import { inspectTranscript, OWNER_REPLY_MARKER, replayTranscript } from "../src/calc/desk-gates";
import { bookLabels, latestIncomingSender, runStop, secNames } from "../scripts/desk-gates";
import { initAgreements } from "../src/agreements";
import { logOwnerPost, ownerPostFields, readOwnerPosts } from "../src/owner-posts";

const time = "2026-05-14T16:00:00.000Z", now = Date.parse(time);
const afterHours = Date.parse("2026-05-14T22:00:00Z");
const past = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const user = (content: unknown, uuid = "prompt", at = time, extra = {}) =>
  ({ type: "user", uuid, timestamp: at, origin: { kind: "human" }, message: { content }, ...extra });
const answer = (text: string, at = time) => ({ type: "assistant", timestamp: at, message: { content: [{ type: "text", text }] } });
const source = "Source conversation: https://board.example/hosts/demo/claude/example";
const idea = "mcp__desk__log_idea", post = "mcp__desk__log_post", quotes = "mcp__desk__quotes";
const evidence = { symbol: "FICX", check: "check.md", review: "review.md", verdict: "agree" };
function call(name: string, input = {}, at = time, isError = false, result = {}) {
  const id = "tool-" + name;
  return [
    { type: "assistant", timestamp: at, message: { content: [{ type: "tool_use", name, input, id }] } },
    { type: "user", sourceToolAssistantUUID: "assistant", message: { content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(result), is_error: isError }] } },
  ];
}
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
const misses = (raw: string, at = now) => inspectTranscript(raw, { now: at })?.misses.map(miss => miss.gate);

test("paste gate covers the status link author and the pasted post author", () => {
  const prompt = user("https://x.com/fakewriter/status/123\n\n@elsewhere 2h\nA new rumor.");
  const reply = answer("Thanks for passing this along.");
  const one = call(idea, { origin: "x:@FakeWriter" });
  const raw = jsonl(prompt, ...one, reply);
  expect(misses(raw)).toEqual(["paste"]);
  expect(inspectTranscript(raw, { now })?.misses[0]?.reason).toContain("@elsewhere");
  expect(misses(jsonl(prompt, ...one, ...call(post, { handle: "@ELSEWHERE" }), reply))).toEqual([]);
});

test("paste gate skips ad blocks, body mentions and Replying to lines", () => {
  const prompt = user(`
@fictional_root · 2h
I agree with @body_example about yesterday's news.
@fictional_ad
Ad
Read https://x.com/fictional_ad/status/123.
@fictional_reply
·
3h
@fictional_bot
Replying to @fictional_target
What did the company announce?
@fictional_promo
Promoted
Sponsored message.
@fictional_last
The announcement is here.
`);
  const reply = answer("Thanks.");
  expect(inspectTranscript(jsonl(prompt, reply), { now })?.misses[0]?.reason).toContain(
    "record @fictional_root, @fictional_reply, @fictional_last with log_idea",
  );
  expect(misses(jsonl(user("@fictional_ad\nAd\nRead https://x.com/fictional_ad/status/123."), reply))).toEqual([]);
});

test("a post without an author-shaped handle needs one generic record", () => {
  for (const prose of [
    'Replying to @fictional_target\nThe company posted “No further details.”',
    "The company published an update.\n2,000 views",
  ]) {
    const prompt = user(prose), reply = answer("Thanks.");
    expect(inspectTranscript(jsonl(prompt, reply), { now })?.misses[0]?.reason).toContain("record the post or image with log_idea");
    expect(misses(jsonl(prompt, ...call(post), reply))).toEqual([]);
  }
});

test("one successful log_post records the root author and every listed reply author", () => {
  const prompt = user("@fictional_root · 2h\nOriginal post.\n@fictional_first\n·\n3h\nFirst reply.\n@fictional_second · 4h\nSecond reply.");
  const reply = answer("Thanks.");
  const row = { handle: "@fictional_root", replies: ["FICTIONAL_FIRST", "@fictional_second"] };
  expect(misses(jsonl(prompt, ...call(post, row), reply))).toEqual([]);
  expect(misses(jsonl(prompt, ...call(post, row, time, true), reply))).toEqual(["paste"]);
  expect(misses(jsonl(prompt, ...call(post, { ...row, replies: row.replies.slice(0, 1) }), reply))).toEqual(["paste"]);
});

test("log_post validates and stores up to forty reply handles", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-post-replies-"));
  const row = { handle: "@fictional_root", pastedAt: time, conversation: source.slice("Source conversation: ".length),
    kind: "x-post" as const, claim: "A fictional thread.", tickers: [], excerpt: "First post." };
  const forty = Array.from({ length: 40 }, (_, i) => `fictional_${i}`);
  expect(ownerPostFields.replies.safeParse(forty).success).toBe(true);
  expect(ownerPostFields.replies.safeParse([...forty, "fictional_extra"]).success).toBe(false);
  expect(ownerPostFields.replies.safeParse(["@fictional!bad"]).success).toBe(false);
  // logOwnerPostTool falls back to the configured lead, which may be a chat link.
  expect(ownerPostFields.conversation.safeParse("https://board.example.test/chat/4242").success).toBe(true);
  for (const link of ["https://board.example.test/chat/0", "https://board.example.test/chat/042", "https://board.example.test/chat/abc", "https://board.example.test/chat/4242?x=1"])
    expect(ownerPostFields.conversation.safeParse(link).success).toBe(false);
  logOwnerPost(row, root);
  logOwnerPost({ ...row, replies: ["@FICTIONAL_FIRST"] }, root);
  logOwnerPost({ ...row, replies: ["fictional_first", "Fictional_Second"] }, root);
  logOwnerPost(row, root);
  expect(readOwnerPosts(root).map(post => post.replies)).toEqual([["@fictional_first", "@fictional_second"]]);
});

test("paste gate accepts image blocks and upload references, but requires a successful record in the turn", () => {
  const prompts = [
    user([{ type: "text", text: "Look at this." }, { type: "image" }]),
    user("Look at ~/.local/share/example-board/uploads/example.png"),
    user("See https://twitter.com/i/web/status/123."),
  ];
  for (const prompt of prompts) {
    const reply = answer("Thanks.");
    expect(misses(jsonl(prompt, reply))).toEqual(["paste"]);
    expect(misses(jsonl(prompt, ...call(post, {}, time, true), reply))).toEqual(["paste"]);
    expect(misses(jsonl(user("Earlier", "previous"), ...call(post), prompt, reply))).toEqual(["paste"]);
    expect(misses(jsonl(prompt, ...call(post), reply))).toEqual([]);
  }
  expect(misses(jsonl(user("Did you speak to @fakewriter about it?"), answer("Thanks.")))).toEqual([]);
  expect(misses(jsonl(user("See https://example-x.com and https://x.com.example/path."), answer("Thanks.")))).toEqual([]);
});

test("live gate recognizes a market reply and accepts a successful same-turn account or quotes call", () => {
  const prompt = user("What's the latest?");
  const reply = answer("Nasdaq is down 1.2%.");
  expect(misses(jsonl(prompt, reply))).toEqual(["live-check"]);
  expect(misses(jsonl(prompt, ...call("mcp__desk__account"), reply))).toEqual([]);
  expect(misses(jsonl(prompt, ...call(quotes), reply))).toEqual([]);
  expect(misses(jsonl(prompt, ...call(quotes, {}, time, true), reply))).toEqual(["live-check"]);
  expect(misses(jsonl(prompt, ...call(quotes).slice(0, 1), reply))).toEqual(["live-check"]);
  expect(misses(jsonl(prompt, answer("I can look into that tomorrow.")))).toEqual([]);
  expect(misses(jsonl(prompt, answer("The buy or sell call gate is ready.")))).toEqual([]);
  const earlier = user("First question.", "previous", past(25));
  const account = call("mcp__desk__account", {}, past(25), false, { holdings: [{ symbol: "FICX" }] });
  expect(misses(jsonl(earlier, ...account, prompt, answer("FICX is back where it started.")))).toEqual(["live-check"]);
});

test("live gate uses the inclusive trailing 15 minutes and the New York calendar", () => {
  const earlier = user("First question.", "previous", past(25)), prompt = user("And now?");
  const reply = answer("The Nasdaq 100 is up 0.8%.");
  expect(misses(jsonl(earlier, ...call(quotes, {}, past(15)), prompt, reply))).toEqual([]);
  expect(misses(jsonl(earlier, ...call(quotes, {}, past(16)), prompt, reply))).toEqual(["live-check"]);
  expect(misses(jsonl(earlier, ...call(quotes, {}, past(-1)), prompt, reply))).toEqual(["live-check"]);
  for (const date of ["2026-05-14T11:59:00Z", "2026-05-14T21:00:00Z", "2026-05-16T16:00:00Z", "2026-05-25T16:00:00Z"]) {
    expect(misses(jsonl(prompt, reply), Date.parse(date))).toEqual([]);
  }
  expect(misses(jsonl(prompt, reply), Date.parse("2026-05-14T12:00:00Z"))).toEqual(["live-check"]);
});

test("live gate checks that the opening paragraph carries today's index moves", () => {
  const prompt = user("What's the latest?");
  const check = (reply: string) => inspectTranscript(jsonl(prompt, ...call(quotes), answer(reply)), { now })?.misses;
  for (const reply of ["The portfolio moved.\n\nThe Nasdaq 100 is +0.2%.", "The S&P 500 moved 0.6%.", "The Nasdaq 100 printed 19,800.", "My mistake.\n\nDow +0.5%."]) {
    expect(check(reply)).toMatchObject([{ gate: "live-check" }]);
    expect(check(reply)?.[0]?.reason).toContain("open with");
  }
  // The wording of an admission is not policed; the numbers in the opening are enough.
  for (const reply of ["You're right, I missed it. The S&P 500 is down 0.6%.", "I should have checked, and the S&P 500 is −0.4% today.",
    "Nasdaq 100 at 19,800 (0.2%).", "Dow +0.5%.", "Nasdaq 100 is down 1%. My first answer left that out.",
    "My mistake, the S&P 500 is down 0.6%.\n\nWhy it happened: I answered from an older snapshot."]) {
    expect(check(reply)).toEqual([]);
  }
});

test("an owner market complaint triggers the live gate even when the reply is generic, during US hours only", () => {
  const raw = jsonl(user("That answer ignored how stocks are trading."), answer("Fair point, that was careless."));
  const reasons = inspectTranscript(raw, { now })?.misses;
  expect(reasons).toMatchObject([{ gate: "live-check" }]);
  expect(reasons?.[0]?.reason).toContain("run account and quotes");
  expect(reasons?.[0]?.reason).toContain("open with");
  expect(misses(raw, afterHours)).toEqual([]);
});

test("call gate requires a successful check pair for each recommended symbol", () => {
  const prompt = user("What should I do?"), reply = answer("Buy FICX and FICY.");
  expect(misses(jsonl(prompt, reply), afterHours)).toEqual(["call"]);
  const partiallyChecked = jsonl(prompt, ...call(idea, evidence), reply);
  expect(inspectTranscript(partiallyChecked, { now: afterHours })?.misses[0]?.reason).toContain("FICY");
  expect(misses(jsonl(user("Earlier", "pre"), ...call(idea, evidence), prompt, ...call(idea, { ...evidence, symbol: "FICY" }), reply), afterHours)).toEqual([]);
  for (const receipt of [call(idea, { ...evidence, review: undefined }), call(idea, evidence, time, true),
    call(idea, evidence, time, false, { check: { state: "not_checked" } })]) {
    expect(misses(jsonl(prompt, ...receipt, answer("FICX — trim after results.")), afterHours)).toEqual(["call"]);
  }
  expect(inspectTranscript(jsonl(prompt, ...call(idea, evidence), answer("Trim FICX and buy FICY.")), { now: afterHours })?.misses[0]?.reason).toContain("FICY");
});

test("an unchecked sale needs a reply time; negative advice passes the call gate", () => {
  const prompt = user("Would you change anything?");
  expect(misses(jsonl(prompt, answer("FICX: Buy. Sell FICY (unchecked).")), afterHours)).toEqual(["call"]);
  for (const reply of ["Sell FICX (unchecked).", "Trim FICX.\n\nThis call is unchecked.", "Sell FICX. FICX is unchecked."])
    expect(misses(jsonl(prompt, answer(reply)), afterHours)).toEqual(["call"]);
  for (const reply of ["Sell FICX (unchecked). You'll hear by 18:00.", "Trim FICX.\n\nThis call is unchecked. I'll update you tomorrow.",
    "Sell FICX. FICX is unchecked. I'll answer Friday.", "Hold FICX, unchecked. I'll answer tonight.", "Do not buy FICX.",
    "FICX is unchecked, no new buy until its check pair is done.", "If we sell FICX, what changes?", "Should I buy FICX?",
    "The founders sell FICX to their employees."]) {
    expect(misses(jsonl(prompt, answer(reply)), afterHours)).toEqual([]);
  }
});

test("an unchecked label cannot clear a new buy or add without a standing-buy lookup", () => {
  const prompt = user("Would you change anything?");
  for (const reply of ["Buy FICX (unchecked).", "Buy FICX.\n\nThis call is unchecked.", "Buy FICX. FICX is unchecked.",
    "Buy FICX (unchecked). You'll hear by 18:00.", "Add to FICX (unchecked). I'll answer tomorrow."])
    expect(misses(jsonl(prompt, answer(reply)), afterHours)).toEqual(["call"]);
  expect(inspectTranscript(jsonl(prompt, answer("Buy FICX, 150 shares.")), { now: afterHours })?.misses).toEqual([{
    gate: "call", reason: "Call gate: FICX needs log_idea with its check pair, or say it is unchecked, give the standing answer (a plain no to a new buy), and say when the owner will hear; if it is a standing buy the desk already checked, log_idea it again with that check and review." }]);
  expect(misses(jsonl(prompt, answer("FICX is unchecked: no new buy. You'll hear by 18:00.")), afterHours)).toEqual([]);
});

test("the owner's own move needs no check pair up to 2% of the portfolio or in the play pot; above that outside the pot it does", () => {
  const prompt = user("Would you change anything?");
  const gates = (input: Record<string, unknown>, labels?: () => { symbol: string; label: string }[], weight = 1.5) =>
    inspectTranscript(jsonl(prompt, ...call(idea, { symbol: "FICX", action: "buy", origin: "owner", ...input }),
      answer(`Buy 30 FICX shares, about ${weight}% of your portfolio.`)), { now: afterHours, labels })?.misses.map(m => m.gate);
  expect(gates({ sizePctNav: 1.5 })).toEqual([]);
  expect(gates({ sizePctNav: 2 })).toEqual([]);
  expect(gates({ sizePctNav: 1.25 })).toEqual(["call"]);
  expect(gates({ sizePctNav: 1.24 })).toEqual(["call"]);
  expect(gates({ sizePctNav: 1.96 }, undefined, 2)).toEqual([]);
  expect(gates({ sizePctNav: 1.96 }, undefined, 2.2)).toEqual(["call"]);
  expect(gates({ sizePctNav: 1.96 }, undefined, 1.9)).toEqual([]);
  expect(gates({ sizePctNav: 3 })).toEqual(["call"]);
  expect(gates({})).toEqual(["call"]);
  expect(gates({ sizePctNav: 3 }, () => [{ symbol: "FICX", label: "trade" }], 3)).toEqual([]);
  expect(gates({ sizePctNav: 1 }, () => [{ symbol: "FICX", label: "trade" }], 3)).toEqual(["call"]);
  expect(gates({ sizePctNav: 3 }, () => [{ symbol: "FICX", label: "core" }])).toEqual(["call"]);
  // The desk's own idea needs its pair at any size.
  expect(misses(jsonl(prompt, ...call(idea, { symbol: "FICX", action: "buy", origin: "desk", sizePctNav: 1 }), answer("Buy FICX.")), afterHours)).toEqual(["call"]);
});

test("an earlier owner record exempts only its own direction and stated size", () => {
  const old = call(idea, { symbol: "FICX", action: "buy", origin: "owner", sizePctNav: 1 });
  const run = (reply: string) => misses(jsonl(user("Earlier", "pre"), ...old, user("What should I do?"), answer(reply)), afterHours);
  for (const reply of ["Sell the whole FICX position.", "Trim FICX.", "Buy FICX, 3% of your portfolio.",
    "Buy FICX; about 3% of your portfolio.", "Buy FICX and sell FICX."])
    expect(run(reply)).toEqual(["call"]);
  expect(run("Add to FICX, 1.25% of your portfolio.")).toEqual(["call"]);
  expect(run("Add to FICX, 1% of your portfolio.")).toEqual([]);
  expect(run("Buy 10000 FICX shares.")).toEqual(["call"]);
  expect(inspectTranscript(jsonl(user("What should I do?"), ...old, answer("Buy 10000 FICX shares.")), { now: afterHours })?.misses)
    .toEqual([{ gate: "call", reason: "Call gate: FICX: give its weight as a share of the owner's portfolio." }]);
  expect(run("Buy FICX.")).toEqual([]);
  expect(run("Buy 10000 FICX shares, 1% of your portfolio.")).toEqual([]);
  const rounded = (weight: string) => misses(jsonl(user("What should I do?"),
    ...call(idea, { symbol: "FICX", action: "buy", origin: "owner", sizePctNav: 1.96 }),
    answer(`Buy 30 FICX shares, ${weight}% of your portfolio.`)), afterHours);
  expect(rounded("2")).toEqual([]);
  expect(rounded("2.0")).toEqual([]);
  expect(rounded("2.00")).toEqual(["call"]);
  expect(rounded("2.2")).toEqual(["call"]);
  const sell = call(idea, { symbol: "FICX", action: "sell", origin: "owner", sizePctNav: 1 });
  expect(misses(jsonl(user("What should I do?"), ...sell, answer("Trim FICX, 1% of your portfolio.")), afterHours)).toEqual([]);
  expect(misses(jsonl(user("What should I do?"), ...sell, answer("Buy FICX.")), afterHours)).toEqual(["call"]);
  const second = call(idea, { symbol: "RCKT", action: "sell", origin: "owner", sizePctNav: 1 });
  expect(misses(jsonl(user("What should I do?"), ...call("mcp__desk__chart", { symbols: ["FICX", "RCKT"] }), ...old, ...second,
    answer("Buy FICX, 1% of your portfolio, and trim RCKT, 1% of your portfolio.")), afterHours)).toEqual([]);
});

test("a pick exempts only the picked symbols, not an owner record for another core move", () => {
  for (const ask of ["My play-pot pick is FICX; should I buy RCKT too?", "I want to buy FICX; should I buy RCKT too?"]) {
    const raw = jsonl(user(ask), ...call(idea, { symbol: "FICX", origin: "owner", action: "buy", sizePctNav: 3 }),
      ...call(idea, { symbol: "RCKT", origin: "owner", action: "buy", sizePctNav: 5 }),
      answer("Buy 40 FICX shares, 3% of your portfolio; sell below $12. Buy 20 RCKT shares, 5% of your portfolio."));
    expect(inspectTranscript(raw, { now: afterHours, labels: () => [{ symbol: "RCKT", label: "core" }] })?.misses).toEqual([{
      gate: "call", reason: "Call gate: RCKT needs log_idea with its check pair, or say it is unchecked, give the standing answer (a plain no to a new buy), and say when the owner will hear; if it is a standing buy the desk already checked, log_idea it again with that check and review.",
    }]);
  }
});

test("price-line gate checks a logged shares exit against each non-pot Book label", () => {
  for (const label of ["core", "new-money", "conviction"]) {
    const raw = jsonl(user("What is Fictex's plan?"),
      ...call(idea, { symbol: " ficx ", action: "hold", origin: "owner", exitPrice: 27.45 }),
      answer("Keep Fictex while sales keep growing."));
    expect(inspectTranscript(raw, { now: afterHours, labels: () => [{ symbol: "FICX", label }] })?.misses).toEqual([{
      gate: "price-line", reason: `Price-line gate: FICX is labelled ${label} in the Book, not trade, so it carries a business test, not a sell price. Drop exitPrice and say in the reply and the log what the business or its results must show; if the owner set the price themselves, quote their words.`,
    }]);
  }
});

test("price-line gate allows trade labels, unlabelled symbols and an unavailable Book", () => {
  const raw = jsonl(user("What is Fictex's plan?"), ...call(idea, { symbol: "FICX", action: "hold", exitPrice: 27.45 }),
    answer("Keep Fictex while sales keep growing."));
  for (const labels of [() => [{ symbol: "FICX", label: "trade" }], () => [], () => { throw new Error("Book unavailable"); }])
    expect(inspectTranscript(raw, { now: afterHours, labels })?.misses).toEqual([]);
});

test("price-line gate parses the owner's own price within half a cent", () => {
  const check = (price: string) => inspectTranscript(jsonl(user(`Keep Fictex's sell price at ${price}.`),
    ...call(idea, { symbol: "FICX", action: "hold", exitPrice: 27.45 }), answer("Keep Fictex while sales keep growing.")),
  { now: afterHours, labels: () => [{ symbol: "FICX", label: "core" }] })?.misses.map(m => m.gate);
  for (const price of ["27.45", "$27.45", "27,45", "27.445", "27.455"]) expect(check(price)).toEqual([]);
  for (const price of ["$127.45", "27.456", "27.444"]) expect(check(price)).toEqual(["price-line"]);
  const thousands = (price: string) => inspectTranscript(jsonl(user(`Keep Fictex's sell price at ${price}.`),
    ...call(idea, { symbol: "FICX", action: "hold", exitPrice: 1234.5 }), answer("Keep Fictex while sales keep growing.")),
  { now: afterHours, labels: () => [{ symbol: "FICX", label: "core" }] })?.misses.map(m => m.gate);
  for (const price of ["$1,234.50", "1234.5", "1,234.5"]) expect(thousands(price)).toEqual([]);
});

test("price-line gate leaves option structures and records without a finite exit price alone", () => {
  const check = (input: Record<string, unknown>) => inspectTranscript(jsonl(user("What is Fictex's plan?"),
    ...call(idea, { symbol: "FICX", action: "hold", exitPrice: 27.45, ...input }), answer("Keep Fictex while sales keep growing.")),
  { now: afterHours, labels: () => [{ symbol: "FICX", label: "core" }] })?.misses;
  for (const input of [{ legs: [{ type: "put", strike: 28 }] }, { expiry: "2026-06-19" },
    ...["sell-put", "covered-CALL", "credit-spread", "straddle", "strangle", "collar", "iron-condor"].map(action => ({ action })),
    { exitPrice: undefined }, { exitPrice: null }, { exitPrice: "27.45" }, { exitPrice: Infinity }, { exitPrice: NaN }])
    expect(check(input)).toEqual([]);
});

test("price-line gate names every offending symbol and uses only this turn's own idea logs", () => {
  const labels = () => [{ symbol: "FICX", label: "core" }, { symbol: "RCKT", label: "conviction" }];
  const log = call(idea, { symbol: "FICX", action: "hold", exitPrice: 27.45 });
  const raw = jsonl(user("What is the plan?"), ...log,
    ...call(idea, { symbol: "RCKT", action: "hold", exitPrice: 20 }), answer("Keep both while sales keep growing."));
  const result = inspectTranscript(raw, { now: afterHours, labels })?.misses;
  expect(result).toHaveLength(1);
  expect(result?.[0]?.reason).toContain("FICX is labelled core");
  expect(result?.[0]?.reason).toContain("RCKT is labelled conviction");
  expect(inspectTranscript(jsonl(user("Earlier", "pre"), ...log, user("What is the plan?"),
    ...call(post, { symbol: "RCKT", exitPrice: 20 }), answer("Keep both while sales keep growing.")),
  { now: afterHours, labels })?.misses).toEqual([]);
});

test("price-line gate skips non-owner background turns", () => {
  const raw = jsonl(user(source + "\n\nWhat is Fictex's plan?"),
    ...call(idea, { symbol: "FICX", action: "hold", exitPrice: 27.45 }), answer("Keep Fictex while sales keep growing."));
  expect(inspectTranscript(raw, { now: afterHours, labels: () => [{ symbol: "FICX", label: "core" }] }))
    .toMatchObject({ owner: false, misses: [] });
});

test("pick gate: a name the owner says they want gets a weight, a share count and a sell line, never a no, a wait or a business test", () => {
  const companyName = (symbol: string) => ({ FICX: "Fictex Holdings Group", RCKT: "Rocketco Inc" } as Record<string, string>)[symbol];
  const run = (reply: string, ask = "I want to buy some fictex, it keeps running", ...rows: unknown[]) =>
    inspectTranscript(jsonl(user(ask), ...rows, answer(reply)), { now: afterHours, companyName })?.misses ?? [];
  const pick = (reply: string, ask?: string, ...rows: unknown[]) => run(reply, ask, ...rows).filter(m => m.gate === "pick").map(m => m.reason);
  const sized = "Your pick: 40 Fictex shares, about 1.5% of your portfolio; sell on a close below $12.";
  expect(pick(sized)).toEqual([]);
  // The refusal shapes: a no, a wait for results, a price zone and a business-test entry.
  const no = pick("Don't buy Fictex: it still burns cash.");
  expect(no[0]).toContain("cut \"Don't buy Fictex: it still burns cash.\": a no, a wait or a business test is not the answer");
  expect(no[0]).toContain("give its weight as a % of the owner's portfolio, the share count, a sell line at a price");
  for (const refusal of ["Hold off on Fictex until the spring report.", "Buy Fictex only after a quarter with rising orders.",
    "Fictex is a buy in the $20–22 zone.", "The pot has 0.6% of room against the usual 2%, so I'd skip it for now.", "I'd wait.",
    "Not yet.", "Buy it if the next report shows a second factory."]) {
    expect(pick(refusal)).toHaveLength(1);
    expect(pick(`${sized} ${refusal}`)).toHaveLength(1);
  }
  expect(pick("Buy Fictex, 1.5% of your portfolio; sell on a close below $12.")[0]).toContain("give the share count.");
  expect(pick("Buy 40 Fictex shares, 1.5% of your portfolio.")[0]).toContain("give a sell line at a price.");
  // Sized down to the room left, a business view beside the size, a negated wait and a quoted refusal all pass.
  for (const reply of ["The pot has 0.6% of room left, so 16 Fictex shares, 0.6% of your portfolio; sell on a close below $12.",
    `${sized} Business view: it still burns cash, so this is a bet, not an investment.`,
    `No need to wait for the report: ${sized}`, `The last note says "don't buy Fictex", and that was the wrong kind of answer. ${sized}`,
    `${sized} Add 20 more if the next report shows cash coming in.`, `${sized} Buy at the open and sell if the next report shows no cash.`,
    `${sized} I'd buy it even if the report disappoints.`])
    expect(pick(reply)).toEqual([]);
  // Other ways the owner says they want it.
  for (const ask of ["Would the budget allow me to grab fictex?", "I wanted to add it before the product launch",
    "can I buy fictex?", "I'm buying fictex tomorrow", "my pick, size it", "let's buy FICX"]) expect(pick("Don't buy it.", ask)).toHaveLength(1);
  // Not a pick: the owner's own no-trade words, a question, a fund, an option closing trade, or a name the Book labels outside the pot.
  for (const ask of ["Fictex was on last month's list and the desk said don't buy. No trades for it this week.",
    "I want to buy fictex, just asking", "should I buy fictex?", "I want to add to the index fund", "I'm about to buy back the covered call"])
    expect(pick("Don't buy it.", ask)).toEqual([]);
  // An earlier refusal repeated in the owner's prompt is not their own no.
  for (const ask of ["The desk said don't buy. I would like to own fictex", "Last month's note told us don't touch it. Let's add fictex"])
    expect(pick("Don't buy it.", ask)).toHaveLength(1);
  const labelled = (label: string) => inspectTranscript(jsonl(user("I want to add some FICX"), answer("Don't add FICX: the plan is full.")),
    { now: afterHours, companyName, labels: () => [{ symbol: "FICX", label }, { symbol: "RCKT", label: "trade" }] })?.misses.filter(m => m.gate === "pick") ?? [];
  expect(labelled("core")).toEqual([]);
  expect(labelled("trade")).toHaveLength(1);
  // A name labelled outside the pot is found by its company name too: "fictex" is the first word of the registered name.
  expect(inspectTranscript(jsonl(user("I want to add some fictex"), answer("Don't add it.")),
    { now: afterHours, companyName, labels: () => [{ symbol: "FICX", label: "conviction" }] })?.misses.filter(m => m.gate === "pick")).toEqual([]);

  // A full pot still needs the pick's terms, plus a named funding sale and its own count.
  const account = call("mcp__desk__account", {}, time, false, { holdings: [{ symbol: "RCKT" }] });
  expect(pick("The pot is full at 10%, so sell your 60 Rocketco shares to make room, then buy Fictex.", undefined, ...account)[0])
    .toContain("give its weight as a % of the owner's portfolio, the share count, a sell line at a price");
  expect(pick(`The pot is full. Sell RCKT to make room. ${sized}`, undefined, ...account)[0]).toContain("with its share count");
  expect(pick("The pot is full. Sell RCKT to make room.", undefined, ...account)[0]).toContain("the share count");
  expect(pick("The pot is full. Sell 60 RCKT shares to make room. Buy Fictex, 1.5% of your portfolio; sell below $12.", undefined, ...account)[0])
    .toContain("give the share count");
  expect(pick(`The pot is full. Sell your 60 Rocketco shares to make room. ${sized}`, undefined, ...account)).toEqual([]);
  expect(pick("The pot is full at 10%, so there is no room for Fictex.", undefined, ...account)[0]).toContain("name the pot holding the owner sells to make room");
  expect(pick("The play pot is full. Sell the 60 FICZ shares to make room.", undefined, ...account)[0]).toContain("name the pot holding");
  const core = inspectTranscript(jsonl(user("I want to buy some fictex"), ...account, answer("The pot is full, so sell your 60 Rocketco shares to make room.")),
    { now: afterHours, companyName, labels: () => [{ symbol: "RCKT", label: "core" }] })?.misses.filter(m => m.gate === "pick") ?? [];
  expect(core[0]?.reason).toContain("name the pot holding");
  expect(pick(`The play pot is full. Sell your 60 Rocketco shares to make room. ${sized}`)).toEqual([]);
  expect(pick("The pot isn't full: 40 Fictex shares, 1.5% of your portfolio; sell on a close below $12.")).toEqual([]);

  // The call gate takes the owner's pick logged with origin owner without a check pair, and says so when it is missing.
  const sizedCall = "Buy 40 FICX shares, about 1.5% of your portfolio; sell on a close below $12.";
  expect(run(sizedCall, undefined, ...call(idea, { symbol: "FICX", action: "buy", origin: "owner", sizePctNav: 1.5 })).map(m => m.gate)).toEqual([]);
  expect(run(sizedCall).find(m => m.gate === "call")?.reason).toContain("FICX is the owner's own play-pot pick: log_idea it with origin owner");
  expect(run(sizedCall, "Should I buy FICX?").find(m => m.gate === "call")?.reason).toContain("FICX needs log_idea with its check pair, or say it is unchecked");
});

test("pick gate: unreadable Book labels keep the gate but ask for the name's label instead of cutting a business test", () => {
  const companyName = (symbol: string) => ({ FICX: "Fictex Holdings Group", RCKT: "Rocketco Inc" } as Record<string, string>)[symbol];
  const pick = (ask: string, labels: () => { symbol: string; label: string }[]) =>
    inspectTranscript(jsonl(user(ask), answer("Don't add FICX yet: wait until the results show cash coming in.")),
      { now: afterHours, companyName, labels })?.misses.filter(m => m.gate === "pick").map(m => m.reason) ?? [];
  // Read through the module so this file still loads where the class does not exist yet.
  const unreadable = () => { throw new deskGates.BookLabelsUnreadable([{ symbol: "RCKT", label: "trade" }]); };
  // A wanted core name with readable labels is an add, not a pick, as before.
  expect(pick("I want to add some FICX", () => [{ symbol: "FICX", label: "core" }])).toEqual([]);
  // The same name with the labels lost: the gate fires, says why, and does not demand the business test be cut.
  const core = pick("I want to add some FICX", unreadable);
  expect(core).toHaveLength(1);
  expect(core[0]).toContain("the Book's labels could not be read, so this gate cannot tell a play-pot pick from an add to a core holding");
  expect(core[0]).toContain("check the name's label in the Book before answering");
  expect(core[0]).not.toContain("cut ");
  expect(core[0]).not.toContain("never a no");
  // An unlabelled name with the labels lost gets the same sentence; a lookup that fails outright counts as unreadable too.
  const unlabelled = pick("I want to buy some fictex", unreadable);
  expect(unlabelled).toHaveLength(1);
  expect(unlabelled[0]).toContain("the Book's labels could not be read");
  expect(pick("I want to buy some fictex", () => { throw new Error("Book unavailable"); })[0]).toContain("the Book's labels could not be read");
  // A sized pick with the labels lost still passes.
  expect(inspectTranscript(jsonl(user("I want to buy some fictex"), answer("Your pick: 40 Fictex shares, about 1.5% of your portfolio; sell on a close below $12.")),
    { now: afterHours, companyName, labels: unreadable })?.misses.filter(m => m.gate === "pick")).toEqual([]);
});

test("call gate: with unreadable Book labels a wanted name is not called a pick that needs no check pair", () => {
  const companyName = (symbol: string) => ({ FICX: "Fictex Holdings Group" } as Record<string, string>)[symbol];
  const sizedCall = "Buy 40 FICX shares, about 1.5% of your portfolio; sell on a close below $12.";
  const callGate = (labels?: () => { symbol: string; label: string }[]) =>
    inspectTranscript(jsonl(user("I want to add some FICX"), answer(sizedCall)), { now: afterHours, companyName, labels })?.misses.find(m => m.gate === "call")?.reason;
  expect(callGate()).toContain("FICX is the owner's own play-pot pick: log_idea it with origin owner");
  const lost = callGate(() => { throw new Error("Book unavailable"); });
  expect(lost).toContain("FICX: the Book's labels could not be read, so check the label first");
  expect(lost).toContain("a name the Book labels outside the pot needs log_idea with its check pair instead");
  expect(lost).not.toContain("it needs no check pair");
});

test("the gate's Book label lookup reports an unreadable store instead of giving no labels", () => {
  // A lookup that takes no folder would read the installation's own store: stop before calling it.
  expect(bookLabels.length).toBe(1);
  const root = mkdtempSync(join(tmpdir(), "desk-gates-labels-"));
  const lookup = bookLabels(join(root, "absent"));
  expect(lookup).toThrow(deskGates.BookLabelsUnreadable);
  initAgreements(root, {
    version: 1, revision: 0, updatedAt: "2031-03-02T10:00:00Z",
    pots: [], bets: [], labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold." }],
    levels: [], events: [], plan: [], stress: [], fundMap: [], standingPlanOverrides: [], rules: [],
  }, { actor: "test", source: "synthetic", ownerWords: "Keep FICX core.", now: "2031-03-02T10:00:00Z" });
  expect(bookLabels(root)().map(l => [l.symbol, l.label])).toEqual([["FICX", "core"]]);
});

test("a refusal about another name does not veto the owner's sized pick", () => {
  const companyName = (symbol: string) => ({ FICX: "Fictex Holdings Group", RCKT: "Rocketco Inc" } as Record<string, string>)[symbol];
  const sized = "Your pick: 40 Fictex shares, 1.5% of your portfolio; sell below $12.";
  const pick = (reply: string, ask = "My play-pot pick is FICX; should I buy RCKT too?") =>
    inspectTranscript(jsonl(user(ask), answer(reply)), { now: afterHours, companyName })?.misses.filter(m => m.gate === "pick");
  for (const other of ["Don't buy RCKT.", "Wait for Rocketco's results.", "Buy RCKT only once the results show positive cash flow."])
    expect(pick(`${sized} ${other}`)).toEqual([]);
  expect(pick("Your pick: 40 FICX shares, 1.5% of your portfolio; sell below $12; do not buy RCKT.")).toEqual([]);
  expect(pick("Your pick: 40 FICX shares, 1.5% of your portfolio; sell below $12 and do not buy RCKT.")).toEqual([]);
  expect(pick("Your pick: 40 FICX shares, 1.5% of your portfolio; sell below $12; do not buy FICX.")).toHaveLength(1);
  const prefix = "Your pick: 40 FICX shares, 1.5% of your portfolio, sell below $12";
  for (const other of [", but do not buy RCKT.", ", whereas RCKT is not a buy."])
    expect(pick(prefix + other)).toEqual([]);
  for (const refusal of [", but do not buy FICX.", ", whereas Fictex is not a buy.", ", but do not buy.", ", whereas it is not a buy."])
    expect(pick(prefix + refusal)).toHaveLength(1);
  expect(pick(`${sized} Don't buy RCKT.`, "I want to buy FICX; should I buy RCKT too?")).toEqual([]);
  expect(pick(`${sized} Don't buy.`)).toHaveLength(1);
  expect(pick(`${sized} Don't buy Fictex.`)).toHaveLength(1);
  expect(pick(`${sized} Don't buy FICX or RCKT.`)).toHaveLength(1);
  // If the ask names no pick, keep the existing conservative scope.
  expect(pick(`${sized} Don't buy RCKT.`, "My pick, size it.")).toHaveLength(1);
});

test("tax gate: a tax-split result needs earnings per share and profit before tax with their change in one sentence", () => {
  const prompt = user("How did Fictex's results look?");
  const joined = "Earnings per share fell 45% to $1.10, while profit before tax rose 2%, because the tax rate jumped to 52%.";
  const page = { symbol: "FICX", book: { path: "names/FICX.md", now: `---\ntitle: Fictex Labs\n---\nHold. Reported earnings per share fell 45% to $1.10, but profit before tax rose 2%: the tax rate jumped to about 52%.` } };
  const gates = (reply: string, ...rows: unknown[]) => misses(jsonl(prompt, ...rows, answer(reply)), afterHours);
  // Named in the reply: profit before tax, or a company's tax rate, without the per-share figure in the same sentence.
  expect(gates("Fictex's results were fine: profit before tax held flat through a slow quarter.")).toEqual(["tax"]);
  expect(gates("Earnings per share fell 45%. The drop came from a higher tax rate, while profit before tax held flat.")).toEqual(["tax"]);
  expect(gates("Profit before tax held flat, while earnings per share fell.")).toEqual(["tax"]);
  expect(gates("The quarter's tax rate jumped to 52%.")).toEqual(["tax"]);
  expect(gates(`Fictex had a decent quarter. ${joined}`)).toEqual([]);
  // A record read this turn that pairs the two makes any talk of results need the joined sentence.
  for (const read of [
    call("mcp__desk__symbol", { symbol: "FICX" }, time, false, page),
    call("mcp__desk__read_notes", { symbol: "FICX" }, time, false, { notes: [{ body: page.book.now }] }),
    call("Read", { file_path: "/srv/demo/.oml-desk/book/names/FICX.md" }, time, false, page.book.now),
  ]) {
    expect(gates("Last night's results passed our test: store visits grew 6%.", ...read)).toEqual(["tax"]);
    expect(gates(`Last night's results passed our test. ${joined}`, ...read)).toEqual([]);
    expect(gates("The shares are 40% below their high and the chart is weak.", ...read)).toEqual([]);
  }
  const symbol = call("mcp__desk__symbol", { symbol: "FICX" }, time, false, page);
  for (const reply of ["At $18 you pay 16 times last year's reported earnings.", "Fictex's sales grew 8% this quarter.", "FICX's latest results showed sales up 8%."])
    expect(gates(reply, ...symbol)).toEqual(["tax"]);
  // Coming results, an option in profit, another company's results and talk of results or of the rule without a
  // figure are not the record's own results in numbers.
  for (const reply of ["Your Fictex put expires Friday, right after tonight's results.", "One of your puts is 12% in profit.",
    "Korea's index jumped 7% because Hanbit's profit rose sevenfold.", "Fictex is down 4% ahead of its results tonight.",
    "The results passed our test.", "The answer gave profit before tax without earnings per share beside it."])
    expect(gates(reply, ...symbol)).toEqual([]);
  expect(gates("The answer gave profit before tax without earnings per share beside it.")).toEqual([]);
  // A read of another desk folder, such as the mistake exam's answers, is not the company's record.
  expect(gates("Sales grew 8% this quarter.", ...call("Read", { file_path: "/srv/demo/.oml-desk/exam/runs/x/answer.md" }, time, false, page.book.now))).toEqual([]);
  // A failed read, a read outside the desk's data or a record without the pairing triggers nothing.
  expect(gates("Last night's results passed our test.", ...call("mcp__desk__symbol", { symbol: "FICX" }, time, true, page))).toEqual([]);
  expect(gates("Last night's results passed our test.", ...call("Read", { file_path: "/tmp/FICX.md" }, time, false, page.book.now))).toEqual([]);
  expect(gates("Last night's results passed our test.", ...call("mcp__desk__symbol", { symbol: "FICX" }, time, false, { book: { now: "Earnings per share rose 10%. Sales grew 8%." } }))).toEqual([]);
  // The owner's own tax on gains is not a company's tax rate.
  expect(gates("Selling now realizes the gain at your 30% tax rate, so waiting a month saves money.")).toEqual([]);
});

test("registered names come from the cached SEC ticker list; a missing list names nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-gates-names-"));
  writeFileSync(join(dir, "tickers.json"), JSON.stringify({ at: past(60), text: JSON.stringify({ 0: { cik_str: 1, ticker: "ficx", title: "Fictex Holdings Group" } }) }));
  expect(secNames(join(dir, "tickers.json"))("FICX")).toBe("Fictex Holdings Group");
  expect(secNames(join(dir, "missing.json"))("FICX")).toBeUndefined();
});

test("a direct company-name or sized call needs a check pair even without a ticker", () => {
  const prompt = user("Would you change anything?");
  const prose = ["With my own money I'd buy Acme tonight.", "So: buy 150 shares at about $10.", "Trim 2% of your portfolio.",
    "Add to Bluecap Labs.", "Sell about 150 more shares."];
  for (const reply of prose) {
    const raw = jsonl(prompt, answer(reply));
    expect(inspectTranscript(raw, { now: afterHours })?.misses).toEqual([{
      gate: "call", reason: "Call gate: this buy or sell call needs log_idea with its check pair, or say it is unchecked, give the standing answer (a plain no to a new buy), and say when the owner will hear; if it is a standing buy the desk already checked, log_idea it again with that check and review.",
    }]);
    expect(misses(jsonl(prompt, ...call(idea, evidence), answer(reply)), afterHours)).toEqual([]);
  }
  expect(misses(jsonl(user("Earlier", "pre"), ...call(idea, evidence), prompt, answer(prose[0]!)), afterHours)).toEqual([]);
  for (const receipt of [call(idea, { ...evidence, review: undefined }), call(idea, evidence, time, true)]) {
    expect(misses(jsonl(prompt, ...receipt, answer(prose[0]!)), afterHours)).toEqual(["call"]);
  }
  expect(misses(jsonl(prompt, ...call(idea, evidence), answer("Buy FICY. Trim 2% of your portfolio.")), afterHours)).toEqual(["call"]);
});

test("an unchecked unnamed sale needs a reply time; generic dips and sell-offs pass the call gate", () => {
  const prompt = user("Would you change anything?");
  for (const reply of ["I'd buy Fictex (unchecked).", "I'd buy Fictex (unchecked). I'll answer tomorrow.", "I'd sell Fictex (unchecked).",
    "I'd trim Fictex. This call is unchecked."])
    expect(misses(jsonl(prompt, answer(reply)), afterHours)).toEqual(["call"]);
  for (const reply of ["I'd sell Fictex (unchecked). I'll answer tomorrow.", "I'd trim Fictex. This call is unchecked. You'll hear by 18:00.", "Do not buy Fictex.", "Buy the dip.",
    "Sell-off after results.", "Sell-off in FICX.", "Should I buy 150 shares?"]) {
    expect(misses(jsonl(prompt, answer(reply)), afterHours)).toEqual([]);
  }
});

test("a sized instruction needs a check pair for the symbol researched in this turn", () => {
  const prompt = user("Would you change anything?"), previous = user("Earlier", "pre");
  const chart = call("mcp__desk__chart", { symbol: "ficx" });
  const reply = answer("I'd buy the 150 tonight.");
  expect(inspectTranscript(jsonl(prompt, ...chart, reply), { now: afterHours })?.misses).toEqual([{
    gate: "call", reason: "Call gate: FICX needs log_idea with its check pair, or say it is unchecked, give the standing answer (a plain no to a new buy), and say when the owner will hear; if it is a standing buy the desk already checked, log_idea it again with that check and review.",
  }]);
  expect(misses(jsonl(prompt, ...chart, ...call(idea, { ...evidence, symbol: "FICY" }), reply), afterHours)).toEqual(["call"]);
  expect(misses(jsonl(previous, ...call(idea, evidence), prompt, ...chart, reply), afterHours)).toEqual([]);
  expect(misses(jsonl(previous, ...chart, prompt, reply), afterHours)).toEqual([]);
  for (const text of ["I'd sell the 150 tonight, unchecked. I'll answer tomorrow.", "I'd trim the 150 tonight. This call is unchecked. You'll hear by 18:00.",
    "I'd sell the 150 tonight. FICX is unchecked. I'll update you Friday.", "Unchecked call: I'd sell the 150 tonight. I'll answer tomorrow.",
    "Unchecked, so no new buy of the 150 tonight.", "I'd buy the dip.", "Sell-off after results.", "I'd buy if all of those 150 units are still offered."]) {
    expect(misses(jsonl(prompt, ...chart, answer(text)), afterHours)).toEqual([]);
  }
  for (const text of ["I'd buy the 150 tonight.", "Trim part of the position.", "Sell these shares.", "Add a little Bluecap."]) {
    expect(misses(jsonl(prompt, ...chart, answer(text)), afterHours)).toEqual(["call"]);
  }
});

test("research subjects include batch and event tools but exclude quote symbols and peers", () => {
  const prompt = user("Would you change anything?");
  const quote = call(quotes, { symbols: ["FICQ"] });
  expect(misses(jsonl(prompt, ...quote, answer("Buy the dip.")), afterHours)).toEqual([]);
  expect(misses(jsonl(prompt, ...quote, answer("Buy the 150.")), afterHours)).toEqual([]);
  const research = [
    ...call("mcp__desk__symbol", { symbol: "FICA", peers: ["FICP"] }),
    ...call("mcp__desk__event_study", { symbols: ["FICB"], events: [{ symbol: "FICC", date: "2026-04-01" }] }),
    ...call("mcp__desk__bet_card", { symbol: "FICD" }),
    ...call("mcp__desk__options_calc", { symbol: "FICE" }, time, true),
    ...call("mcp__desk__option_chain", { symbols: ["FICF", "FICG"] }),
  ];
  const result = inspectTranscript(jsonl(prompt, ...quote, ...research, ...call(idea, { ...evidence, symbol: "FICA" }), answer("Buy the 150.")), { now: afterHours });
  expect(result?.misses).toEqual([{
    gate: "call", reason: "Call gate: FICB, FICC, FICD, FICE, FICF, FICG needs log_idea with its check pair, or say it is unchecked, give the standing answer (a plain no to a new buy), and say when the owner will hear; if it is a standing buy the desk already checked, log_idea it again with that check and review.",
  }]);
});

test("source envelopes, background jobs and compact summaries stay outside the gates", () => {
  const reply = answer("Buy FICX."), sourcePrompt = source + "\n\nReview https://x.com/fakewriter/status/4.";
  for (const prompt of [sourcePrompt, '\n\n<pasted_content id="12">\n' + sourcePrompt + "\n</pasted_content>",
    "Results watch. Information only; no order is authorized. Check this.", "Task: Check today's fills.\nlate: finish it.",
    "13:00 May 14. (local) Example Corp results: read its release."]) {
    expect(inspectTranscript(jsonl(user(prompt), reply), { now })).toMatchObject({ owner: false, misses: [] });
  }
  const raw = jsonl(user("Check https://x.com/fakewriter/status/4."), answer("Thanks."),
    user(sourcePrompt, "compact", time, { isCompactSummary: true, isVisibleInTranscriptOnly: true }));
  expect(inspectTranscript(raw, { now, mode: "background" })?.misses).toEqual([]);
  expect(inspectTranscript(raw, { now })).toMatchObject({ prompt: "prompt", owner: true });
  expect(replayTranscript(raw)).toEqual([{ at: time, answered: true, misses: ["paste"] }]);
  expect(replayTranscript(raw, id => id === "prompt")).toEqual([{ at: time, answered: true, misses: [] }]);
});

test("Telegram checks only the marked owner burst, including headless replies and images", () => {
  const context = {
    kind: "owner_reply",
    thread: [{ direction: "in", text: "https://x.com/oldwriter/status/1" }],
    newMessages: [{ direction: "in", text: "See this.", media: [{ kind: "image", path: "/private/example.png" }] }],
  };
  const envelope = JSON.stringify(context, null, 2);
  const reply = answer("Thanks.");
  const prompt = user(source + "\n\n" + OWNER_REPLY_MARKER + "\n\n" + envelope);
  expect(misses(jsonl(prompt, reply))).toEqual(["paste"]);
  expect(misses(jsonl(prompt, ...call(post), reply))).toEqual([]);
  const raw = jsonl(user("Configured agent: Claude.\n\n" + envelope + "\n\nReply brief"), reply);
  expect(inspectTranscript(raw, { now, mode: "reply" })).toMatchObject({ owner: true, misses: [{ gate: "paste" }] });
  const currentWordsOnly = jsonl(user(OWNER_REPLY_MARKER + "\n\n" + JSON.stringify({ ...context, newMessages: [{ direction: "in", text: "Thanks." }] })), reply);
  expect(misses(currentWordsOnly)).toEqual([]);
});

test("Stop uses the supplied final answer, caps a turn at two blocks and logs each unresolved gate once", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-stop-")), transcript = join(dataDir, "transcript.jsonl");
  let lookups = 0;
  const options = { dataDir, now, lookupSender: async () => { lookups++; return "person" as const; } };
  const stop = (active = false) => runStop(JSON.stringify({ session_id: "fictional-session", transcript_path: transcript,
    stop_hook_active: active, last_assistant_message: "Buy FICX." }), options);
  const owner = user("https://x.com/fakewriter/status/12");
  writeFileSync(transcript, jsonl(owner));
  expect(await stop()).toMatchObject({ decision: "block", reason: expect.stringContaining("Paste gate") });
  writeFileSync(transcript, jsonl(owner, ...call(post, { handle: "fakewriter" })));
  expect(await stop(true)).toMatchObject({ decision: "block", reason: expect.stringContaining("Live-check gate") });
  expect(await stop(true)).toBeUndefined();
  expect(await stop(true)).toBeUndefined();
  expect(lookups).toBe(2);
  const file = join(dataDir, "gates", "misses.jsonl");
  const rows = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(rows.map(row => [row.session, row.time, row.gate])).toEqual([
    ["fictional-session", time, "live-check"], ["fictional-session", time, "call"],
  ]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(dataDir, "gates", "fictional-session.json")).mode & 0o777).toBe(0o600);
  writeFileSync(transcript, jsonl(owner, user("New turn.", "new-prompt")));
  expect(await stop()).toMatchObject({ decision: "block" });
});

test("a malformed transcript fails open and leaves a private miss", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-malformed-")), transcript = join(dataDir, "transcript.jsonl");
  writeFileSync(transcript, "{broken\n");
  expect(await runStop(JSON.stringify({ session_id: "fictional-session", transcript_path: transcript, stop_hook_active: false }), { dataDir, now })).toBeUndefined();
  const file = join(dataDir, "gates", "misses.jsonl");
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ session: "fictional-session", gate: "transcript", time });
  expect(existsSync(join(dataDir, "gates", "fictional-session.json"))).toBe(false);
});

test("the configured build lead is ungated except when answering a routed owner message", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-build-stop-")), transcript = join(dataDir, "transcript.jsonl");
  const input = JSON.stringify({ session_id: "example", transcript_path: transcript, stop_hook_active: false, last_assistant_message: "Thanks." });
  const options = { dataDir, now, buildLead: "https://board.example/hosts/demo/claude/example",
    lookupSender: async () => { throw new Error("Unexpected sender lookup"); } };
  const text = "https://x.com/fakewriter/status/12";
  writeFileSync(transcript, jsonl(user(text)));
  expect(await runStop(input, options)).toBeUndefined();
  writeFileSync(transcript, jsonl(user(OWNER_REPLY_MARKER + "\n" + JSON.stringify({ kind: "owner_reply", newMessages: [{ direction: "in", text }] }))));
  expect(await runStop(input, options)).toMatchObject({ decision: "block" });
  expect(existsSync(join(dataDir, "gates", "misses.jsonl"))).toBe(false);
});

test("Stop asks Coplora only for a pending interactive block and exempts an agent's start brief", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-sender-")), transcript = join(dataDir, "transcript.jsonl");
  const input = JSON.stringify({ session_id: "fictional-session", transcript_path: transcript, stop_hook_active: false, last_assistant_message: "Thanks." });
  const conversation = { host: "fictional-host", engine: "claude", id: "fictional-session" } as const;
  let sender = "AI agent", reads = 0;
  const lookupSender = (prompt: string, signal: AbortSignal) => latestIncomingSender(conversation, prompt, signal, async (tool, args) => {
    reads++;
    expect(tool).toBe("read");
    expect(args).toMatchObject({ ...conversation, from: "user", last: 1 });
    return { items: [{ kind: "user", id: "prompt", sender }] };
  });
  const options = { dataDir, now, lookupSender };
  writeFileSync(transcript, jsonl(user("A normal turn.")));
  expect(await runStop(input, options)).toBeUndefined();
  expect(reads).toBe(0);
  writeFileSync(transcript, jsonl(user('Review the "pasted content" examples with @fakewriter.')));
  expect(await runStop(input, options)).toBeUndefined();
  expect(reads).toBe(1);
  expect(existsSync(join(dataDir, "gates"))).toBe(false);
  sender = "Fictional reader";
  expect(await runStop(input, options)).toMatchObject({ decision: "block", reason: expect.stringContaining("Paste gate") });
  expect(reads).toBe(2);
});

test("Stop fails open for unavailable, stale and timed-out sender reads", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-sender-error-")), transcript = join(dataDir, "transcript.jsonl");
  const input = JSON.stringify({ session_id: "fictional-session", transcript_path: transcript, stop_hook_active: false, last_assistant_message: "Thanks." });
  const conversation = { host: "fictional-host", engine: "claude", id: "fictional-session" } as const;
  writeFileSync(transcript, jsonl(user("See https://x.com/fakewriter/status/1.")));
  let aborted = false;
  const reads = [
    async () => { throw new Error("Private client error"); },
    async () => ({ items: [{ kind: "user", id: "old-prompt", sender: "Fictional reader" }] }),
    async (_tool: string, _args: unknown, signal: AbortSignal) => new Promise(() => {
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
    }),
  ];
  for (const read of reads) {
    const lookupSender = (prompt: string, signal: AbortSignal) => latestIncomingSender(conversation, prompt, signal, read);
    expect(await runStop(input, { dataDir, now, lookupSender })).toBeUndefined();
  }
  expect(aborted).toBe(true);
  const rows = readFileSync(join(dataDir, "gates", "misses.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(rows.map(row => [row.gate, row.reason])).toEqual([
    ["sender", "Coplora sender lookup failed."],
    ["sender", "Coplora could not identify the current prompt sender."],
    ["sender", "Coplora sender lookup timed out after 1.5 seconds."],
  ]);
  expect(existsSync(join(dataDir, "gates", "fictional-session.json"))).toBe(false);
});

test("the hook reads its own Coplora identity through the installed client adapter", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-sender-cli-")), transcript = join(dataDir, "transcript.jsonl");
  const entry = join(dataDir, "coplora.ts");
  writeFileSync(transcript, jsonl(user("See https://x.com/fakewriter/status/1.")));
  writeFileSync(entry, `
    const { id, params } = JSON.parse(await Bun.stdin.text());
    if (params.name !== "read" || params.arguments.host !== "fictional-reply-host" || params.arguments.engine !== "claude" ||
        params.arguments.id !== "fictional-session" || params.arguments.from !== "user" || params.arguments.last !== 1) process.exit(1);
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { items: [{ kind: "user", id: "prompt", sender: "AI agent" }] } } }));
  `);
  const child = Bun.spawn([process.execPath, "scripts/desk-gates.ts"], {
    env: { ...process.env, DESK_GATES: "", DESK_DATA_DIR: dataDir, DESK_COPLORA_ENTRY: entry,
      DESK_COPLORA_KEY_FILE: join(dataDir, "unused.key"), DESK_COPLORA_URL: "https://board.example.org", DESK_COPLORA_HOST: "fictional-config-host",
      COPLORA_HOST_ID: "fictional-reply-host", COPLORA_CONVERSATION_ID: "claude:fictional-session" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(JSON.stringify({ session_id: "fictional-session", transcript_path: transcript, stop_hook_active: false, last_assistant_message: "Thanks." }));
  child.stdin.end();
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect([out, err, code]).toEqual(["", "", 0]);
  expect(existsSync(join(dataDir, "gates"))).toBe(false);
});

test("the headless wrapper loads only the desk Stop hook and persists only marked owner replies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-stop-cli-")), bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  for (const owner of [false, true]) {
    const child = Bun.spawn(["bash", "scripts/claude-job.sh", "-p"], {
      env: { ...process.env, PATH: bin + ":" + process.env.PATH, DESK_GATES: owner ? "reply" : "background" },
      stdout: "pipe", stderr: "pipe",
    });
    const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(status).toBe(0);
    const args = output.trimEnd().split("\n"), settings = args[args.indexOf("--settings") + 1]!;
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args.includes("--no-session-persistence")).toBe(!owner);
    if (owner) {
      const hooks = JSON.parse(readFileSync(settings, "utf8")).hooks;
      expect(Object.keys(hooks)).toEqual(["Stop"]);
      expect(hooks.Stop[0].hooks[0].timeout).toBe(4);
    }
    else expect(JSON.parse(settings)).toMatchObject({ disableAllHooks: true });
  }
});

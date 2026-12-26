import { useTelegramOwner } from "./fixtures/telegram-owner";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync, linkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeDecision, latestDecisions, digest, tradeEvidence, tradePacket, bandDistance, closePackets, sessionInstant, type Decision, type TriggerPacket } from "../src/price-watch-model";
import { appendJournalRows, decodeJournal, readJournal, receipt, validateIdeaDelta, withJournalLock, withJournalLockAsync, verifyOwnerEvidence } from "../src/idea-journal";
import { publishJob } from "../src/job-publication";
import { pollOccurrence, pollPriceWatch, enqueueAfterPublication, enqueueAfterPublicationAsync, claimPricePreparation, claimPriceDelivery, deliverPriceBatch, pendingPricePackets, priceAlertsEnabled, claimPricePreparationAsync, claimPriceDeliveryAsync, terminalPriceBatchAsync, type PriceTriggerContext } from "../src/price-watch-runner";
import type { Quote } from "../src/data/marketdata";
import type { DeskConfig } from "../src/config";
import { projectPriceWatch } from "../src/price-watch";

const start = "2027-02-10T15:00:00Z", touch = "2027-02-10T15:03:00Z", now = Date.parse("2027-02-10T15:04:00Z");
const seed = (id = "synthetic-one"): Decision => ({ id, symbol: "SYN", createdAt: start, action: "buy", direction: "long", source: "interactive", horizonDays: 30, thesis: "Synthetic decision only.", entryMin: 90, entryMax: 95, sizePctNav: 1, exitPrice: 80 });
const q = (symbol = "SYN"): Quote => ({ symbol, last: 93, source: "ibkr", marketDataType: 1, lastTradeAt: touch, fieldSources: { last: "ibkr" }, fieldTimes: { last: touch } });
function approved() {
  const base = normalizeDecision(seed(), undefined);
  const words = "I agree to these synthetic terms.";
  return normalizeDecision({ ...seed("synthetic-two"), amends: base.id, rootId: base.id, createdAt: "2027-02-10T15:02:00Z", ownerAgreement: { words, agreedAt: "2027-02-10T15:01:00Z", evidence: { kind: "telegram", reference: "2027-02-10T15:01:00Z", digest: digest(words) } } }, base);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-price-watch-")); mkdirSync(join(root, "notes")); mkdirSync(join(root, "telegram"));
  return { root, clean: () => rmSync(root, { recursive: true, force: true }) };
}
function live(f: ReturnType<typeof fixture>) {
  const a = approved(); writeFileSync(join(f.root, "telegram/thread.jsonl"), JSON.stringify({ direction: "in", text: a.ownerAgreement!.words, time: a.ownerAgreement!.agreedAt }) + "\n", { mode: 0o600 });
  withJournalLock(f.root, () => { const base = validateIdeaDelta(f.root, [], [seed()]); appendJournalRows(f.root, [...base, ...validateIdeaDelta(f.root, base, [{ ...a, watchIdentity: undefined }])]); });
  return latestDecisions(readJournal(f.root).ideas)[0]!;
}
test("metadata preserves absolute economic anchor/defaults; changed terms and reversion retire consent permanently", () => {
  const a = approved(), meta = normalizeDecision({ ...a, id: "meta", ownerAgreement: undefined, createdAt: "2027-02-11T15:00:00Z", thesis: "Synthetic unchanged economics." }, a);
  expect(meta.watchIdentity).toEqual(a.watchIdentity);
  const changed = normalizeDecision({ ...meta, id: "changed", sizePctNav: 2 }, meta);
  expect(changed.watchIdentity?.agreement).toBeUndefined();
  const reverted = normalizeDecision({ ...changed, id: "reverted", sizePctNav: 1 }, changed);
  expect(() => normalizeDecision({ ...reverted, id: "copied", ownerAgreement: { ...a.ownerAgreement!, agreedAt: meta.createdAt } }, reverted)).toThrow("retired");
  expect(meta.watchIdentity?.fillBy).toBe("2027-02-20");
  expect(meta.watchIdentity?.horizonEnd).toBe("2027-03-12");
});
test("revoked evidence cannot be revived by changing copied words or time", () => {
  const a = approved(), revoked = normalizeDecision({ ...a, id: "revoked", ownerAgreement: undefined, revokeAgreement: true }, a);
  expect(() => normalizeDecision({ ...revoked, id: "copy", revokeAgreement: undefined, ownerAgreement: { ...a.ownerAgreement!, words: "I agree", agreedAt: "2027-02-10T15:01:30Z" } }, revoked)).toThrow("retired");
});
test("band distances are zero inside/at edges, nearest outside, and preserve one-sided direction", () => {
  for (const price of [90, 93, 95]) expect(bandDistance(seed(), price)).toBe(0);
  expect(bandDistance(seed(), 100)).toBeCloseTo(5); expect(bandDistance(seed(), 80)).toBeCloseTo(12.5);
  expect(bandDistance({ ...seed(), entryMin: undefined }, 80)).toBe(0);
  expect(bandDistance({ ...seed(), entryMax: undefined }, 100)).toBe(0);
});
test("only a paired live exchange trade after decision/agreement/confirmation can trigger", () => {
  expect(tradePacket(approved(), q(), now, "poll", "pub")).toBeDefined();
  for (const quote of [undefined, { ...q(), source: "marketdata" as const }, { ...q(), marketDataType: 3 }, { ...q(), marketDataType: undefined },
    { ...q(), fieldTimes: { last: new Date(now).toISOString() } }, { ...q(), lastTradeAt: start, fieldTimes: { last: start } }, { ...q(), last: NaN },
    { ...q(), lastTradeAt: "2027-02-10T15:05:00Z", fieldTimes: { last: "2027-02-10T15:05:00Z" } },
    { ...q(), last: undefined, ask: 93, receivedAt: new Date(now).toISOString() }]) expect(tradePacket(approved(), quote, now, "p", "c")).toBeUndefined();
  expect(tradePacket(approved(), q(), now + 300_000, "p", "c")).toBeUndefined();
  expect(tradePacket({ ...approved(), entryCondition: "Synthetic result", entryConditionConfirmed: true, entryConditionConfirmedAt: touch }, q(), now, "p", "c")).toBeUndefined();
  expect(tradePacket(approved(), { ...q(), bid: 90, ask: 100, fieldTimes: { last: touch, ask: start } }, now, "p", "c")).toBeDefined(); // sides never supply freshness
});
test("close uses the exact event instant, acquisition provenance, next actual session and deadline", () => {
  const a = approved();
  const w = normalizeDecision({ ...seed("market"), action: "market_watch", entryMin: undefined, entryMax: undefined, marketWatch: { kind: "close_below", levels: [100, 90], currency: "USD", adjustment: "none", eventUntil: "2027-02-12", deliveryPolicy: "next_regular_close" } }, undefined);
  const agreed = normalizeDecision({ ...w, id: "market-approved", createdAt: "2027-02-10T15:02:00Z", ownerAgreement: a.ownerAgreement }, w);
  const bar = { date: "2027-02-12", close: 89, complete: true, provenance: { source: "ibkr", currency: "USD", adjustment: "none", session: "regular", fetchedAt: "2027-02-12T21:01:00Z" } };
  const mondayHoliday = Date.parse("2027-02-15T16:00:00Z"), next = Date.parse("2027-02-16T15:00:00Z");
  expect(closePackets(agreed, [bar], mondayHoliday, "p", "c")).toHaveLength(0);
  const packets = closePackets(agreed, [bar], next, "p", "c"); expect(packets).toHaveLength(2); expect(packets[0]?.expiresAt).toBe("2027-02-16T21:00:00.000Z");
  for (const row of [{ ...bar, provenance: { ...bar.provenance, calendar: "venue_unverified" as const } }, { ...bar, complete: false }, { ...bar, provenance: { ...bar.provenance, fetchedAt: "2027-02-12T20:59:00Z" } }, { ...bar, provenance: { ...bar.provenance, adjustment: "unknown" } }]) expect(closePackets(agreed, [row], next, "p", "c")).toHaveLength(0);
  const unknown = { ...bar, provenance: { ...bar.provenance, calendar: "venue_unverified" as const } };
  const view = projectPriceWatch([agreed], {}, next, "normal", { SYN: unknown })[0]!;
  expect(view.conditionEligible).toBe(false); expect(view.exclusion).toBe("unverified_venue_calendar");
  expect(closePackets({ ...agreed, watchIdentity: { ...agreed.watchIdentity!, agreement: { ...agreed.watchIdentity!.agreement!, agreedAt: "2027-02-12T21:01:00Z" } } }, [bar], next, "p", "c")).toHaveLength(0);
  expect(closePackets(agreed, [bar], Date.parse("2027-02-16T21:00:00Z"), "p", "c")).toHaveLength(0);
  expect(sessionInstant("2027-11-26", 780)).toBe(Date.parse("2027-11-26T18:00:00Z"));
});
test("actual cadence is 09:30-phase, duplicate slot identities stable, late/manual/unknown sessions excluded", () => {
  const cfg = { priceWatch: { cadence: { timeZone: "America/New_York", weekdays: [1, 2, 3, 4, 5], start: "09:30", end: "16:00", everyMinutes: 60, verifiedAt: "2027-01-01T00:00:00Z" } } } as DeskConfig;
  expect(pollOccurrence(cfg, "2027-02-10T15:30:00Z")?.occurrenceAt).toBe("2027-02-10T15:30:00.000Z");
  expect(pollOccurrence(cfg, "2027-02-10T15:34:00Z")?.id).toBe(pollOccurrence(cfg, "2027-02-10T15:30:00Z")?.id);
  expect(pollOccurrence(cfg, "2027-02-10T15:00:00Z")).toBeUndefined();
  expect(pollOccurrence(cfg, "2027-11-26T19:30:00Z")).toBeUndefined();
  expect(pollOccurrence(cfg, "2029-02-10T15:30:00Z")).toBeUndefined();
});
test("journal decoder excludes receipts and uncommitted/invalid publication ideas", () => {
  const row = { ...approved(), publicationId: "publication" }, line = JSON.stringify(row) + "\n";
  expect(decodeJournal(line).ideas).toHaveLength(0);
  expect(decodeJournal(line + JSON.stringify(receipt("publication_commit", { id: "publication", hash: digest(line), count: 1 })) + "\n").ideas).toHaveLength(1);
  expect(decodeJournal(line + JSON.stringify(receipt("publication_commit", { id: "publication", hash: "bad", count: 1 })) + "\n").ideas).toHaveLength(0);
  expect(decodeJournal(JSON.stringify(approved())).ideas).toHaveLength(0);
});
test("latest LIVE head rejects stale branches and operational deltas without echoing owner evidence", () => {
  const f = fixture(); try {
    const a = live(f); const revoked = validateIdeaDelta(f.root, readJournal(f.root).ideas, [{ ...a, id: "revocation", ownerAgreement: undefined, revokeAgreement: true, amends: a.id }])[0]!;
    withJournalLock(f.root, () => appendJournalRows(f.root, [revoked]));
    expect(() => validateIdeaDelta(f.root, readJournal(f.root).ideas, [{ ...a, id: "stale", amends: a.id }])).toThrow("latest live");
    expect(() => validateIdeaDelta(f.root, readJournal(f.root).ideas, [receipt("enqueue", { packet: {} }) as unknown as Decision])).toThrow("runner-owned");
  } finally { f.clean(); }
});
test("publication validates whole stale draft before notes; concurrent live receipts survive successful publication", async () => {
  const f = fixture(); try {
    const a = live(f), draft = join(f.root, "draft"); mkdirSync(draft); mkdirSync(join(draft, "notes"));
    const baseline = readFileSync(join(f.root, "ideas.jsonl"), "utf8");
    writeFileSync(join(draft, "baseline.json"), JSON.stringify({ runId: "publish", ideas: baseline, notes: {} }));
    const stale = { ...a, source:"background", ownerAgreement:undefined, id: "stale-draft", amends: a.id };
    writeFileSync(join(draft, "ideas.jsonl"), baseline + JSON.stringify(stale) + "\n");
    writeFileSync(join(draft, "notes", "synthetic.md"), "---\ntitle: synthetic\nsource: background\njob: research\n---\nSynthetic research.\n");
    withJournalLock(f.root, () => appendJournalRows(f.root, validateIdeaDelta(f.root, readJournal(f.root).ideas, [{ ...a, id: "revoke", ownerAgreement: undefined, revokeAgreement: true, amends: a.id }])));
    const before = readFileSync(join(f.root, "ideas.jsonl"), "utf8");
    await expect(publishJob(draft, f.root, new AbortController().signal)).rejects.toThrow("latest live");
    expect(readFileSync(join(f.root, "ideas.jsonl"), "utf8")).toBe(before); expect(readFileSync(join(draft, "notes/synthetic.md"), "utf8")).toContain("Synthetic");
    writeFileSync(join(draft, "ideas.jsonl"), baseline + JSON.stringify({...seed("independent"),source:"background"}) + "\n");
    withJournalLock(f.root, () => appendJournalRows(f.root, [receipt("poll_claim", { id: "poll" })]));
    await publishJob(draft, f.root, new AbortController().signal);
    expect(readJournal(f.root).receipts.some(r => r.id === "poll")).toBe(true); expect(readJournal(f.root).ideas.map(i => i.id)).toContain("independent");
  } finally { f.clean(); }
});
test("bounded cancellable contention and symlink/hardlink refusal leave external modes/content unchanged", async () => {
  const f = fixture(); try {
    mkdirSync(join(f.root, "ideas.lock"));
    await expect(withJournalLockAsync(f.root, AbortSignal.timeout(10), () => true)).rejects.toThrow();
    const external = join(f.root, "outside"); writeFileSync(external, "unchanged", { mode: 0o644 });
    const externalMode = statSync(external).mode & 0o777;
    symlinkSync(external, join(f.root, "ideas.jsonl")); expect(() => readJournal(f.root)).toThrow();
    expect(statSync(external).mode & 0o777).toBe(externalMode); expect(readFileSync(external, "utf8")).toBe("unchanged");
  } finally { f.clean(); }
});
test("owner pending reserves priority; one preparation/claim/send per key; uncertain delivery never replays", async () => {
  const f = fixture(); try {
    const a = live(f), packet = tradePacket(a, q(), now, "poll", "publication")!;
    withJournalLock(f.root, () => appendJournalRows(f.root, [receipt("enqueue", { packet })]));
    const state = { now, ownerPending: () => true, getQuote: () => q() };
    expect(claimPricePreparation(f.root, state)).toBeUndefined();
    const batch = claimPricePreparation(f.root, { ...state, ownerPending: () => false })!; expect(batch.packets).toHaveLength(1);
    expect(claimPricePreparation(f.root, { ...state, ownerPending: () => false })).toBeUndefined();
    let calls = 0;
    const api = async () => { calls++; throw new Error("Synthetic uncertain transport."); };
    await deliverPriceBatch(f.root, batch, "Synthetic answer.", { ...state, ownerPending: () => false }, api, "synthetic-chat", new AbortController().signal);
    await deliverPriceBatch(f.root, batch, "Synthetic answer.", { ...state, ownerPending: () => false }, api, "synthetic-chat", new AbortController().signal);
    expect(calls).toBe(1); expect(pendingPricePackets(f.root, now)).toHaveLength(0);
    expect(readJournal(f.root).receipts.at(-1)?.outcome).toBe("uncertain");
  } finally { f.clean(); }
});
test("scheduler-origin flag is required even in phase; distinct invocations and failed refresh never repay a claimed slot", async () => {
  const f = fixture(), nativeNow = Date.now;
  const at = "2027-02-10T15:30:00Z"; Date.now = () => Date.parse(at);
  const cfg = { dataDir: f.root, marketdata: { maxQuoteSymbols: 3 }, priceWatch: { enabled: true, cadence: { timeZone: "America/New_York", weekdays: [1,2,3,4,5], start: "09:30", end: "16:00", everyMinutes: 60, verifiedAt: "2027-01-01T00:00:00Z" } } } as DeskConfig;
  let calls = 0;
  try {
    live(f);
    const refresh = async () => { calls++; throw new Error("Synthetic crash after live poll claim."); };
    const manual = await pollPriceWatch(f.root, "manual", at, new AbortController().signal, refresh, cfg);
    expect(manual.outcome).toBe("parked_or_unscheduled"); expect(calls).toBe(0);
    await expect(pollPriceWatch(f.root, "scheduled-one", at, new AbortController().signal, refresh, cfg, true)).rejects.toThrow();
    const again = await pollPriceWatch(f.root, "scheduled-two", at, new AbortController().signal, refresh, cfg, true);
    expect(again.outcome).toBe("already_claimed"); expect(calls).toBe(1);
    expect(readJournal(f.root).receipts.filter(r => r.journalKind === "poll_claim")).toHaveLength(1);
  } finally { Date.now = nativeNow; f.clean(); }
});
test("enqueue requires the successful publication boundary and current consent; revocation after poll prevents it", () => {
  const f = fixture(); try {
    const a = live(f);
    withJournalLock(f.root, () => appendJournalRows(f.root, [receipt("poll_claim", { id: "poll", invocationId: "run" }), receipt("poll_result", { id: "result", pollId: "poll", invocationId: "run", quotes: [q()] })]));
    expect(enqueueAfterPublication(f.root, "run", now, () => [], "normal")).toHaveLength(0);
    withJournalLock(f.root, () => appendJournalRows(f.root, [receipt("publication_commit", { id: "pub", invocationId: "run", count: 0, hash: digest("") })]));
    const revoked = validateIdeaDelta(f.root, readJournal(f.root).ideas, [{ ...a, id: "retire", amends: a.id, ownerAgreement: undefined, revokeAgreement: true }]);
    withJournalLock(f.root, () => appendJournalRows(f.root, revoked));
    expect(enqueueAfterPublication(f.root, "run", now, () => [], "normal")).toHaveLength(0);
  } finally { f.clean(); }
});
test("proposed within-3% discovery remains dated and never gains live or alert eligibility", () => {
  const row = projectPriceWatch([seed()], {}, now, "normal", { SYN: { date: "2027-02-09", close: 97, complete: true } })[0]!;
  expect(row.status).toBe("proposed"); expect(row.proposedNear).toBe(true); expect(row.discovery?.basis).toBe("dated_eod_not_trigger"); expect(row.live).toBeNull();
  expect(tradePacket(seed(), q(), now, "poll", "pub")).toBeUndefined();
});
test("a batch prepares at most three keys and claims all of them before one successful send", async () => {
  const f = fixture(); try {
    const rows: Decision[] = [], packets: TriggerPacket[] = [];
    for (let n = 0; n < 4; n++) {
      const root = "root-" + n, base = { ...seed(root), symbol: "SYN" + n }, old = approved();
      const a = { ...old, id: "agreed-" + n, symbol: base.symbol, rootId: root, amends: root, watchIdentity: { ...old.watchIdentity!, generation: root, anchorId: root } };
      rows.push(base, a); packets.push(tradePacket(a, q(base.symbol), now, "poll", "pub")!);
    }
    withJournalLock(f.root, () => appendJournalRows(f.root, [...rows, ...packets.map(packet => receipt("enqueue", { packet }))]));
    const state = { now, ownerPending: () => false, getQuote: (symbol: string) => q(symbol) };
    const batch = claimPricePreparation(f.root, state)!; expect(batch.packets).toHaveLength(3); expect(pendingPricePackets(f.root)).toHaveLength(1);
    let calls = 0; const api = async () => { expect(readJournal(f.root).receipts.at(-1)?.journalKind).toBe("delivery_claim"); calls++; return { ok: true, status: 200, result: { message_id: 17 } }; };
    expect(await deliverPriceBatch(f.root, batch, "Synthetic three-trigger answer.", state, api, "synthetic", new AbortController().signal)).toBe(true);
    expect(calls).toBe(1); expect(readJournal(f.root).receipts.at(-1)?.messageId).toBe(17);
  } finally { f.clean(); }
});


test("note consent needs whole retained inbound words and actual decision time; legacy notes remain proposed", () => {
  const f = fixture(); try {
    const words = "I agree to these synthetic terms.", agreedAt = "2027-02-10T15:01:00Z";
    const put = (createdAt?: string, source = "interactive") => {
      const body = `---\nsource: ${source}\n${createdAt ? `createdAt: ${createdAt}\n` : ""}---\n${words}\n`;
      writeFileSync(join(f.root,"notes/decision.md"), body);
      return { words, agreedAt, evidence: { kind: "note" as const, reference: "decision.md", digest: digest(body) } };
    };
    const retained = (text = words, time = agreedAt, extra = {}) => writeFileSync(join(f.root,"telegram/thread.jsonl"), JSON.stringify({direction:"in",text,time,...extra})+"\n");
    retained();
    expect(() => verifyOwnerEvidence(f.root, put("2025-03-04T12:00:00Z"))).toThrow("does not match");
    expect(() => verifyOwnerEvidence(f.root, put())).toThrow("does not match");
    expect(() => verifyOwnerEvidence(f.root, put("2027-02-10T15:02:00Z", "background"))).toThrow("does not match");
    const evidence = put("2027-02-10T15:02:00Z");
    expect(() => verifyOwnerEvidence(f.root, evidence)).not.toThrow();
    retained(words, "2025-03-04T12:00:00Z"); expect(() => verifyOwnerEvidence(f.root, evidence)).toThrow("does not match");
    retained("Additional condition. "+words); expect(() => verifyOwnerEvidence(f.root, evidence)).toThrow("does not match");
    retained(words, agreedAt, {forwarded:true}); expect(() => verifyOwnerEvidence(f.root, evidence)).toThrow("does not match");
    rmSync(join(f.root,"telegram/thread.jsonl")); expect(() => verifyOwnerEvidence(f.root, evidence)).toThrow("unavailable");
    expect(normalizeDecision(seed(), undefined).watchIdentity?.consentStatus).toBe("proposed");
  } finally { f.clean(); }
});
test("activation and poll share cadence validation, while valid off-phase delivery stays enabled", () => {
  const cadence = {timeZone:"America/New_York",weekdays:[1,2,3,4,5],start:"09:30",end:"16:00",everyMinutes:60,verifiedAt:"2027-01-01T00:00:00Z"};
  const cfg = (delta = {}) => ({priceWatch:{enabled:true,cadence:{...cadence,...delta}}}) as DeskConfig;
  expect(priceAlertsEnabled(cfg(),now)).toBe(true); expect(pollOccurrence(cfg(),new Date(now).toISOString())).toBeUndefined();
  for (const delta of [{everyMinutes:0},{everyMinutes:1.5},{everyMinutes:391},{weekdays:[]},{weekdays:[0]},{weekdays:[1.5]},{timeZone:"UTC"},{start:"bad"},{start:"09:99"},{start:"08:30"},{end:"17:00"},{end:"09:00"},{verifiedAt:"bad"},{verifiedAt:"2028-01-01T00:00:00Z"}]) {
    expect(priceAlertsEnabled(cfg(delta),now)).toBe(false);
    expect(pollOccurrence(cfg(delta),"2027-02-10T15:30:00Z")).toBeUndefined();
  }
});
test("async delivery rechecks owner priority and deadline after contention; cancellation cannot send or replay", async () => {
  for (const change of ["owner", "deadline", "cancel"] as const) {
    const f = fixture(); try {
      const a = live(f), packet = tradePacket(a,q(),now,"poll","pub")!;
      withJournalLock(f.root,()=>appendJournalRows(f.root,[receipt("enqueue",{packet})]));
      let time = now, owner = false;
      const state = () => ({now:time,ownerPending:()=>owner,getQuote:()=>q()});
      const batch = await claimPricePreparationAsync(f.root,state,new AbortController().signal);
      expect(batch).toBeDefined();
      const lock = join(f.root,"ideas.lock"); mkdirSync(lock); writeFileSync(join(lock,"owner.json"),JSON.stringify({pid:process.pid,nonce:"synthetic-lock"}));
      const controller = new AbortController(); let calls = 0;
      const timer = setTimeout(()=>{ if(change==="owner")owner=true; if(change==="deadline")time=Date.parse(batch!.deadlineAt); if(change==="cancel")controller.abort(); rmSync(lock,{recursive:true}); },50);
      try {
        expect(await deliverPriceBatch(f.root,batch!,"Synthetic answer.",state,async()=>{calls++;return {ok:true,status:200,result:{message_id:7}};},"synthetic",controller.signal)).toBe(false);
        expect(calls).toBe(0); expect(pendingPricePackets(f.root,time)).toHaveLength(0);
        expect(await claimPriceDeliveryAsync(f.root,batch!,"Synthetic answer.",state,new AbortController().signal)).toBe(false);
      } finally {clearTimeout(timer);}
    } finally {f.clean();}
  }
});
test("terminal contention is bounded even with a frozen wall clock; durable preparation prevents replay", async () => {
  const f = fixture(), nativeNow = Date.now; Date.now=()=>now;
  try {
    const a=live(f),packet=tradePacket(a,q(),now,"poll","pub")!;
    withJournalLock(f.root,()=>appendJournalRows(f.root,[receipt("enqueue",{packet})]));
    const batch=claimPricePreparation(f.root,{now,ownerPending:()=>false,getQuote:()=>q()})!;
    const lock=join(f.root,"ideas.lock");mkdirSync(lock);writeFileSync(join(lock,"owner.json"),JSON.stringify({pid:process.pid,nonce:"synthetic-lock"}));
    const begin=performance.now();
    expect(await terminalPriceBatchAsync(f.root,batch,"synthetic",now,{},AbortSignal.timeout(30))).toBe(false);
    expect(performance.now()-begin).toBeLessThan(300);
    rmSync(lock,{recursive:true}); expect(pendingPricePackets(f.root,now)).toHaveLength(0);
    expect(await terminalPriceBatchAsync(f.root,batch,"synthetic",now)).toBe(true);
    expect(await terminalPriceBatchAsync(f.root,batch,"synthetic",now)).toBe(true);
    expect(readJournal(f.root).receipts.filter(r=>r.journalKind==="terminal")).toHaveLength(1);
  } finally {Date.now=nativeNow;f.clean();}
});


function holdLiveLock(root: string, released: () => void = () => {}, ms = 50) {
  const lock=join(root,"ideas.lock");mkdirSync(lock);writeFileSync(join(lock,"owner.json"),JSON.stringify({pid:process.pid,nonce:"synthetic-runner-holder"}));
  return setTimeout(()=>{released();rmSync(lock,{recursive:true});},ms);
}
const pollCfg = (root: string) => ({dataDir:root,marketdata:{maxQuoteSymbols:3},priceWatch:{enabled:true,cadence:{timeZone:"America/New_York",weekdays:[1,2,3,4,5],start:"09:30",end:"16:00",everyMinutes:60,verifiedAt:"2027-01-01T00:00:00Z"}}}) as DeskConfig;
test("scheduled poll waits for claim and result locks, claims once across invocations and never repeats spend", async () => {
  const f=fixture();try {
    live(f);const at="2027-02-10T15:30:00Z",clock=()=>Date.parse(at), cfg=pollCfg(f.root);let calls=0;
    holdLiveLock(f.root);
    const refresh=async()=>{calls++;holdLiveLock(f.root);return {quotes:[],outcome:"observed"};};
    const first=await pollPriceWatch(f.root,"run-one",at,new AbortController().signal,refresh,cfg,true,clock);
    expect(first.outcome).toBe("observed");expect(calls).toBe(1);
    const again=await pollPriceWatch(f.root,"run-two",at,new AbortController().signal,refresh,cfg,true,clock);
    expect(again.outcome).toBe("already_claimed");expect(calls).toBe(1);
    const j=readJournal(f.root);expect(j.receipts.filter(r=>r.journalKind==="poll_claim")).toHaveLength(1);expect(j.receipts.filter(r=>r.journalKind==="poll_result")).toHaveLength(1);
  } finally {f.clean();}
});
test("poll rechecks phase after waiting and cancellation cannot spend; result cancellation retains the slot", async () => {
  for (const boundary of ["phase","claim_cancel","result_cancel"] as const) {
    const f=fixture();try {
      live(f);const at="2027-02-10T15:34:59Z",cfg=pollCfg(f.root);let time=Date.parse(at),calls=0;const controller=new AbortController();
      if(boundary!=="result_cancel")holdLiveLock(f.root,()=>{if(boundary==="phase")time+=2000;else controller.abort();});
      const refresh=async()=>{calls++;holdLiveLock(f.root,()=>controller.abort());return {quotes:[],outcome:"observed"};};
      const work=pollPriceWatch(f.root,"boundary",at,controller.signal,refresh,cfg,true,()=>time);
      if(boundary==="phase")expect((await work).outcome).toBe("phase_expired");else await expect(work).rejects.toThrow();
      expect(calls).toBe(boundary==="result_cancel"?1:0);
      expect(readJournal(f.root).receipts.filter(r=>r.journalKind==="poll_result")).toHaveLength(0);
      if(boundary==="result_cancel") {
        expect((await pollPriceWatch(f.root,"next",at,new AbortController().signal,refresh,cfg,true,()=>time)).outcome).toBe("already_claimed");expect(calls).toBe(1);
      }
    } finally {f.clean();}
  }
});
test("poll exhaustion is bounded without aborting research or spending; journal integrity errors remain errors", async () => {
  const f=fixture();try {
    live(f);const at="2027-02-10T15:30:00Z",time=Date.parse(at),cfg=pollCfg(f.root);let calls=0;
    const timer=holdLiveLock(f.root,()=>{},2300),begin=performance.now();
    try {
      const result=await pollPriceWatch(f.root,"busy",at,new AbortController().signal,async()=>{calls++;return {quotes:[],outcome:"observed"};},cfg,true,()=>time);
      expect(result.outcome).toBe("poll_lock_unavailable");expect(calls).toBe(0);expect(performance.now()-begin).toBeLessThan(2200);
    } finally {clearTimeout(timer);rmSync(join(f.root,"ideas.lock"),{recursive:true});}
    writeFileSync(join(f.root,"ideas.jsonl"),"invalid\n");
    await expect(pollPriceWatch(f.root,"bad",at,new AbortController().signal,undefined,cfg,true,()=>time)).rejects.toThrow("integrity");
  } finally {f.clean();}
});
test("async completion waits then checks fresh expiry and latest consent; concurrent completions enqueue once", async () => {
  for(const boundary of ["positive","expired","revoked"] as const) {
    const f=fixture();try {
      const a=live(f);let time=now;
      withJournalLock(f.root,()=>appendJournalRows(f.root,[receipt("poll_claim",{id:"poll",invocationId:"run"}),receipt("poll_result",{id:"result",pollId:"poll",invocationId:"run",quotes:[q()]}),receipt("publication_commit",{id:"pub",invocationId:"run",count:0,hash:digest("")})]));
      holdLiveLock(f.root,()=>{
        if(boundary==="expired")time=Date.parse(touch)+300_000;
        if(boundary==="revoked")appendJournalRows(f.root,validateIdeaDelta(f.root,readJournal(f.root).ideas,[{...a,id:"revoked-at-release",amends:a.id,ownerAgreement:undefined,revokeAgreement:true}]));
      });
      const complete=()=>enqueueAfterPublicationAsync(f.root,"run",new AbortController().signal,()=>time,()=>[],()=>"normal");
      const [one,two]=await Promise.all([complete(),complete()]);
      expect(one.length+two.length).toBe(boundary==="positive"?1:0);
      expect(readJournal(f.root).receipts.filter(r=>r.journalKind==="enqueue")).toHaveLength(boundary==="positive"?1:0);
    } finally {f.clean();}
  }
});


test("trusted complete CLI uses cancellable lock waiting and enqueues only once without provider calls", async () => {
  const f=fixture();try {
    live(f);
    withJournalLock(f.root,()=>appendJournalRows(f.root,[receipt("poll_claim",{id:"poll",invocationId:"run"}),receipt("poll_result",{id:"result",pollId:"poll",invocationId:"run",quotes:[q()]}),receipt("publication_commit",{id:"pub",invocationId:"run",count:0,hash:digest("")})]));
    const clockFile=join(f.root,"synthetic-clock.ts");writeFileSync(clockFile,`Date.now=()=>${now};\n`);
    holdLiveLock(f.root,()=>{},250);
    const run=async()=>{
      const child=Bun.spawn([process.execPath,"--preload",clockFile,"scripts/price-watch.ts","complete","run"],{cwd:join(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:f.root,DESK_DATA_DIR:f.root},stdout:"pipe",stderr:"pipe"});
      const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
      expect(err).toBe("");expect(code).toBe(0);return JSON.parse(out);
    };
    expect(await run()).toHaveLength(1);expect(await run()).toHaveLength(0);
    expect(readJournal(f.root).receipts.filter(r=>r.journalKind==="enqueue")).toHaveLength(1);
  } finally {f.clean();}
});


test("scheduled poll CLI survives transient contention with an empty universe and no provider work", async () => {
  const f=fixture();try {
    const at="2027-02-10T15:30:00Z",clockFile=join(f.root,"synthetic-clock.ts");
    writeFileSync(clockFile,`Date.now=()=>${Date.parse(at)};\n`);writeFileSync(join(f.root,"desk.config.json"),JSON.stringify(pollCfg(f.root)));
    holdLiveLock(f.root,()=>{},250);
    const run=async(id:string)=>{
      const child=Bun.spawn([process.execPath,"--preload",clockFile,"scripts/price-watch.ts","poll",id,at,"scheduled"],{cwd:join(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:f.root,DESK_DATA_DIR:f.root},stdout:"pipe",stderr:"pipe"});
      const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
      expect(err).toBe("");expect(code).toBe(0);return JSON.parse(out);
    };
    expect((await run("scheduled-one")).outcome).toBe("empty_selection");
    expect((await run("scheduled-two")).outcome).toBe("already_claimed");
    const j=readJournal(f.root);expect(j.receipts.filter(r=>r.journalKind==="poll_claim")).toHaveLength(1);expect(j.receipts.filter(r=>r.journalKind==="poll_result")).toHaveLength(1);
    expect(j.receipts.find(r=>r.journalKind==="poll_claim")?.symbols).toEqual([]);
  } finally {f.clean();}
});


test("prepare excludes an owned live journal lock; after release the draft can append without changing live ideas", () => {
  const f=fixture();try {
    live(f);const before=readFileSync(join(f.root,"ideas.jsonl"),"utf8"),draft=join(f.root,"job-drafts/synthetic");
    const env={ DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:f.root,DESK_DATA_DIR:f.root};
    withJournalLock(f.root,()=>{
      const owner=JSON.parse(readFileSync(join(f.root,"ideas.lock/owner.json"),"utf8"));expect(owner.pid).toBe(process.pid);expect(typeof owner.nonce).toBe("string");
      const prepare=Bun.spawnSync([process.execPath,"ops/job-run.ts","prepare",draft,"synthetic-run"],{cwd:join(import.meta.dir,".."),env: { TMPDIR: process.env.TMPDIR!, ...env }});
      expect(prepare.stderr.toString()).toBe("");expect(prepare.exitCode).toBe(0);
      expect(readdirSync(draft)).not.toContain("ideas.lock");
    });
    expect(readdirSync(f.root)).not.toContain("ideas.lock");expect(readdirSync(draft)).not.toContain("ideas.lock");
    const append=Bun.spawnSync([process.execPath,"-e",'const {appendIdea}=await import("./src/store");appendIdea(JSON.parse(process.argv.at(-1)!));',JSON.stringify({...seed("synthetic-draft-only"),source:"background"})],{cwd:join(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!,...env,DESK_DATA_DIR:draft}});
    expect(append.stderr.toString()).toBe("");expect(append.exitCode).toBe(0);
    expect(readJournal(draft).ideas.map(i=>i.id)).toContain("synthetic-draft-only");
    expect(readFileSync(join(f.root,"ideas.jsonl"),"utf8")).toBe(before);expect(readdirSync(draft)).not.toContain("ideas.lock");
  } finally {f.clean();}
});

useTelegramOwner();

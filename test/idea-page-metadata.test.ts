import { useTelegramOwner } from "./fixtures/telegram-owner";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { economicTerms, normalizeDecision, digest, tradePacket, type Decision } from "../src/price-watch-model";
import { responseMatchesCurrentIntent, orderIntentSchema } from "../src/idea-page-metadata";
import { noteInputWitness, verifyDiscussion, ownerInputWitnesses, verifyOwnerEvidence, validateIdeaDelta } from "../src/idea-journal";
const observedAt = Date.parse("2027-04-08T23:00:00Z");
const base = (patch: Partial<Decision> = {}): Decision => ({ id: "synthetic-base", createdAt: "2027-04-08T13:00:00Z", source: "interactive", symbol: "SYNTH", action: "buy", direction: "long",
  horizonDays: 30, thesis: "Synthetic demand can improve.", entryMin: 40, entryMax: 50, sizePctNav: 4, ...patch });
const approval = { agreedAt: "2027-04-08T14:00:00Z", words: "Use those terms.", evidence: { kind: "telegram" as const, reference: "2027-04-08T14:00:00Z", digest: digest("Use those terms.") } };
const order = { kind: "limit" as const, side: "buy" as const, price: 49, currency: "USD", unit: "share" as const, validUntil: "2027-04-10", state: "open" as const };
test("absent metadata leaves legacy canonical terms byte-identical, while absent stage remains absent", () => {
  const i = base(), actual = economicTerms(i, i.createdAt);
  const expected = { symbol: "SYNTH", action: "buy", direction: "long", structure: null, bucket: null, sizePctNav: 4, entryMin: 40, entryMax: 50,
    exitPrice: null, invalidation: null, entryNotBefore: null, entryCondition: null, expiry: null, legs: null, contracts: null, marketWatch: null, fillBy: "2027-04-18", horizonEnd: "2027-05-08" };
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected)); expect(normalizeDecision(i, undefined).stageFraction).toBeUndefined();
});
test("stage/limit/clear/withdrawal retire consent and old packets permanently, including term reversion", () => {
  const first = normalizeDecision(base({ stageFraction: .5, orderIntent: order }), undefined);
  const agreed = normalizeDecision(base({ id: "agreed", amends: first.id, stageFraction: .5, orderIntent: order, createdAt: "2027-04-08T14:01:00Z", ownerAgreement: approval }), first, () => {});
  expect(agreed.watchIdentity!.agreement).toBeDefined();
  for (const patch of [{ stageFraction: 1 }, { stageFraction: null }, { orderIntent: { ...order, price: 48 } }, { orderIntent: null }, { orderIntent: { ...order, state: "withdrawn" as const } }]) {
    const changed = normalizeDecision(base({ ...patch, id: "changed", createdAt: "2027-04-08T15:00:00Z" }), agreed);
    expect(changed.watchIdentity!.agreement).toBeUndefined(); expect(changed.watchIdentity!.retired).toContain(agreed.watchIdentity!.agreement!.identity);
    expect(changed.watchIdentity!.generation).toBe("changed"); expect(changed.watchIdentity!.termsHash).not.toBe(agreed.watchIdentity!.termsHash);
    const reverted = normalizeDecision(base({ id: "reverted", createdAt: "2027-04-08T16:00:00Z", stageFraction: .5, orderIntent: order }), changed);
    expect(reverted.watchIdentity!.agreement).toBeUndefined();
    expect(() => normalizeDecision(base({ id: "stale-yes", createdAt: "2027-04-08T16:01:00Z", ownerAgreement: approval }), reverted, () => {})).toThrow();
    if (patch.stageFraction === null) expect(economicTerms(changed, changed.watchIdentity!.anchorAt)).not.toHaveProperty("stageFraction");
    if (patch.orderIntent === null) expect(economicTerms(changed, changed.watchIdentity!.anchorAt)).not.toHaveProperty("orderIntent");
    const at = "2027-04-08T16:00:00Z";
    expect(tradePacket(reverted, { symbol: "SYNTH", last: 49, source: "ibkr", marketDataType: 1, lastTradeAt: at, fieldTimes: { last: at }, fieldSources: { last: "ibkr" } }, Date.parse(at) + 1, "poll", "pub")).toBeUndefined();
  }
});
test("optional amendments inherit metadata, but invalid stage/order/expiry/side/response clear fails", () => {
  const first = normalizeDecision(base({ stageFraction: .5, orderIntent: order }), undefined);
  const next = normalizeDecision(base({ id: "next", createdAt: "2027-04-08T14:01:00Z" }), first);
  expect(next.stageFraction).toBe(.5); expect(next.orderIntent).toEqual(order);
  for (const patch of [{ stageFraction: 0 }, { stageFraction: Infinity }, { stageFraction: 2 }, { orderIntent: { ...order, currency: "EUR" } }, { orderIntent: { ...order, validUntil: "2027-06-01" } }, { orderIntent: { ...order, side: "sell" as const } }, { orderIntent: { ...order, unit: "option_premium_unit" as const } }])
    expect(() => normalizeDecision(base(patch), undefined)).toThrow();
  expect(() => orderIntentSchema.parse({ ...order, extra: true })).toThrow();
  expect(() => normalizeDecision(base({ legs: [{ action: "buy", right: "call", strike: 50, price: 3 }, { action: "sell", right: "call", strike: 60, price: 1 }], expiry: "2027-04-10", orderIntent: { ...order, unit: "option_premium_unit" } }), undefined)).toThrow("unambiguous");
});
test("genuine whole-word response suppresses only current intent, never creates consent or reopens unchanged terms", () => {
  const first = normalizeDecision(base({ stageFraction: .5, orderIntent: order }), undefined);
  const response = { at: approval.agreedAt, words: "  Keep it as a proposal.  ", evidence: { ...approval.evidence, digest: digest("  Keep it as a proposal.  ") }, termsHash: first.watchIdentity!.termsHash };
  let verified = 0;
  const answered = normalizeDecision(base({ id: "answered", createdAt: "2027-04-08T14:01:00Z", ownerResponse: response }), first, a => { verified++; expect(a.words).toBe(response.words); expect(a.agreedAt).toBe(response.at); });
  expect(verified).toBe(1); expect(responseMatchesCurrentIntent(answered)).toBe(true); expect(answered.watchIdentity!.agreement).toBeUndefined();
  const inherited = normalizeDecision(base({ id: "annotation", createdAt: "2027-04-08T14:02:00Z", discussions: [] }), answered);
  expect(inherited.ownerResponse).toEqual(response); expect(responseMatchesCurrentIntent(inherited)).toBe(true);
  expect(() => normalizeDecision(base({ id: "clear-response", ownerResponse: null as any }), answered)).toThrow();
  expect(() => normalizeDecision(base({ id: "replace-response", ownerResponse: { ...response, words: "Different answer." }, createdAt: "2027-04-08T14:03:00Z" }), answered)).toThrow("cannot be reopened");
  const changed = normalizeDecision(base({ id: "changed", createdAt: "2027-04-08T15:00:00Z", stageFraction: 1 }), answered);
  expect(responseMatchesCurrentIntent(changed)).toBe(false);
  const reverted = normalizeDecision(base({ id: "reverted", createdAt: "2027-04-08T16:00:00Z", stageFraction: .5 }), changed);
  expect(responseMatchesCurrentIntent(reverted)).toBe(false);
  for (const at of ["2027-04-08T12:00:00Z", "2027-04-09T12:00:00Z"]) expect(() => normalizeDecision(base({ ownerResponse: { ...response, at }, createdAt: "2027-04-08T14:01:00Z" }), first)).toThrow("genuine response time");
});
test("current canonical note witnesses reject old revisions, unknown revisions and unbound sidecar grants", () => {
  const root = mkdtempSync(join(tmpdir(), "page-note-")); mkdirSync(join(root, "notes"));
  const write = (file: string, revision: number, symbols: string[] = ["SYNTH"]) => writeFileSync(join(root, "notes", file), '---\ntitle: "Synthetic research"\ncreatedAt: 2027-04-08T10:00:00Z\nsource: background\njob: research\nrunId: "11111111-1111-1111-1111-111111111111"\nrevision: ' + revision + '\nsymbols: ' + JSON.stringify(symbols) + '\nsources: []\n---\nPlain research.\n');
  try {
    write("first.md", 1); const old = noteInputWitness(root, { file: "first.md", revision: 1 }, observedAt)!; expect(old).toBeDefined();
    const discussion = { kind: "earnings_question" as const, state: "open" as const, sourceNote: old };
    expect(() => verifyDiscussion(root, base(), discussion)).not.toThrow();
    write("second.md", 2); expect(noteInputWitness(root, { file: "first.md", revision: 1 }, observedAt)).toBeUndefined();
    expect(() => verifyDiscussion(root, base(), discussion)).toThrow("current note");
    const current = noteInputWitness(root, { file: "second.md", revision: 2 }, observedAt)!;
    expect(() => verifyDiscussion(root, base(), { ...discussion, sourceNote: { ...current, digest: "0".repeat(64) } })).toThrow();
    expect(noteInputWitness(root, { file: "second.md" }, observedAt)).toBeUndefined();
    write("second.md", 2, []);
    const unlinked = noteInputWitness(root, { file: "second.md", revision: 2 }, observedAt)!;
    writeFileSync(join(root, "notes", "fake.note-meta.json"), JSON.stringify({ version: 1, key: "0".repeat(64), noteFile: "second.md", updatedAt: "2027-04-08T11:00:00Z", metadata: { symbols: ["SYNTH"], sources: [] } }));
    expect(() => verifyDiscussion(root, base(), { ...discussion, sourceNote: unlinked })).toThrow("not linked");
    const sidecar = { version: 1, key: "0".repeat(64), noteFile: "second.md", updatedAt: "2027-04-08T11:00:00Z", metadata: { symbols: ["SYNTH"], sources: [] } };
    const commit = () => writeFileSync(join(root, "ideas.jsonl"), JSON.stringify({ journalKind: "publication_commit", id: "synthetic-commit", at: sidecar.updatedAt, count: 0, hash: digest(""), notes: [{ file: "fake.note-meta.json", hash: digest(JSON.stringify(sidecar)) }] }) + "\n");
    commit(); expect(() => verifyDiscussion(root, base(), { ...discussion, sourceNote: unlinked })).toThrow("not linked");
    sidecar.key = digest(JSON.stringify(["Synthetic research", "research", "2027-04-08", "background", "Plain research."]));
    writeFileSync(join(root, "notes", "fake.note-meta.json"), JSON.stringify(sidecar)); commit();
    expect(() => verifyDiscussion(root, base(), { ...discussion, sourceNote: unlinked })).not.toThrow();
    const future = readFileSync(join(root, "notes", "second.md"), "utf8").replace("2027-04-08T10:00:00Z", "2027-04-10T10:00:00Z");
    writeFileSync(join(root, "notes", "second.md"), future);
    expect(noteInputWitness(root, { file: "second.md", revision: 2 }, observedAt)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("retained context witness copied without hashing capabilities validates exact response and rejects forwarding/time edits", () => {
  const root = mkdtempSync(join(tmpdir(), "page-owner-")); mkdirSync(join(root, "telegram"));
  try {
    const message = { direction: "in" as const, time: "2027-04-08T14:00:00Z", text: "  No, leave this proposal open.  " };
    writeFileSync(join(root, "telegram", "thread.jsonl"), JSON.stringify(message) + "\n");
    const context = { kind: "owner_reply", ownerInputWitnesses: ownerInputWitnesses(root, [message]) };
    const witness = context.ownerInputWitnesses[0]!;
    const first = normalizeDecision(base({ stageFraction: .5, orderIntent: order }), undefined);
    const response = { at: witness.time, words: witness.words, evidence: witness.evidence, termsHash: first.watchIdentity!.termsHash };
    const result = validateIdeaDelta(root, [first], [base({ id: "answered", amends: first.id, createdAt: "2027-04-08T14:01:00Z", ownerResponse: response })])[0]!;
    expect(result.ownerResponse).toEqual(response); expect(result.watchIdentity!.agreement).toBeUndefined();
    expect(() => verifyOwnerEvidence(root, { agreedAt: response.at, words: response.words.trim(), evidence: response.evidence })).toThrow();
    expect(() => verifyOwnerEvidence(root, { agreedAt: "2027-04-08T14:01:00Z", words: response.words, evidence: response.evidence })).toThrow();
    writeFileSync(join(root, "telegram", "thread.jsonl"), JSON.stringify({ ...message, forwarded: true }) + "\n");
    expect(ownerInputWitnesses(root, [message])).toEqual([]);
    expect(() => verifyOwnerEvidence(root, { agreedAt: response.at, words: response.words, evidence: response.evidence })).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

useTelegramOwner();

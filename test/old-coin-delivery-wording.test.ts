import { expect, test } from "bun:test";
import { notifyOldCoinLead, oldCoinHeader, OLD_COIN_HEADER } from "../src/level-notify";
import { useFictionalCoplora } from "./fixtures/coplora-settings";

useFictionalCoplora();
const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
for (const outcome of ["failed", "uncertain"] as const) test(`an old-coin lead notice does not claim the phone was told after ${outcome}`, async () => {
  let text = "";
  expect(await notifyOldCoinLead(link, "Fictional agreed trigger.", new AbortController().signal, true, outcome, async (_method, args) => {
    text = String(args.text); return { ok: true };
  })).toBe("accepted");
  expect(text).toContain(outcome);
  expect(text).not.toContain("phone was told");
  if (outcome === "uncertain") expect(text).toContain("unconfirmed");
});

test("mixed old-coin outcomes distinguish accepted, failed, uncertain and held sends", () => {
  const text = oldCoinHeader("accepted, failed, uncertain, held");
  expect(text).toContain("phone was told for the accepted sends");
  expect(text).toContain("Telegram failed for some sends");
  expect(text).toContain("Telegram delivery is uncertain for some sends");
  expect(text).toContain("Other moves were held by the one-an-hour limit");
  const unsuccessful = oldCoinHeader("failed, uncertain, held, not attempted");
  expect(unsuccessful).not.toContain("phone was told");
  expect(unsuccessful).toContain("failed");
  expect(unsuccessful).toContain("unconfirmed");
  expect(unsuccessful).toContain("not attempted");
});

test("only accepted outcomes support a phone-delivery claim, including missing reply links", () => {
  for (const outcome of ["accepted", "accepted_without_reply_link", "accepted, accepted_without_reply_link"])
    expect(oldCoinHeader(outcome)).toContain("phone was told");
  expect(oldCoinHeader("accepted_without_reply_link")).toContain("without its reply link");
  for (const outcome of ["held", "not attempted", "catch-up", "unknown", "failed, uncertain"])
    expect(oldCoinHeader(outcome)).not.toContain("phone was told");
  expect(oldCoinHeader("unknown")).toContain("unconfirmed");
  expect(oldCoinHeader()).toBe(OLD_COIN_HEADER);
});

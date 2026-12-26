import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agreementsStoreSchema, emptyAgreementsStore } from "../src/agreements";

const event = { id: "registration", type: "sec_registration" as const, company: "Fictional Labs PBC", note: "Review the filing.", until: "2027-12-31", tag: "desk" as const };
test("registration rows validate strictly in agreementsStoreSchema", () => {
  const check = (events: unknown[]) => agreementsStoreSchema.safeParse({ ...emptyAgreementsStore("2026-10-24T09:00:00Z"), events }).success;
  expect(check([event])).toBe(true);
  for (const bad of [{ ...event, company: "" }, { ...event, company: "x".repeat(121) }, { ...event, company: "A\nB" },
    { ...event, company: 1 }, { ...event, extra: 1 }, { ...event, company: undefined }, { ...event, until: "2026-02-30" }]) {
    expect(check([event, bad])).toBe(false);
  }
});

for (const [mode, description] of [
  ["match", "exact filer fires once to the lead through public-identity secFetch; repeats and amendments stay silent"],
  ["exclude", "SPVs, mentions and pre-arming filings cannot fire; first-armed date survives removal"],
  ["failure", "failed and malformed SEC searches record errors without notices, then recover"],
  ["receipts", "registration receipts suppress Telegram and never replay uncertain delivery"],
  ["corrupt", "invalid registration state fails closed before fetching"],
]) test(description!, async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-registration-"));
  try {
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ sec: { contact: "research@example.test" } }));
    const child = Bun.spawn([process.execPath, "test/fixtures/event-registration-probe.ts", mode!], {
      cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: root,
        OML_DIR: join(root, "source"), DESK_HTTP_STATE_DIR: join(root, "http"), DESK_HTTP_PACE_MS: "0",
        SEC_USER_AGENT: "oml-desk/1.2 Synthetic Person private@private.test research@example.test" }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(err).toBe(""); expect(code).toBe(0); expect(out.trim()).toBe("ok");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

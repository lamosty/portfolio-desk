import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordExternalXCharge } from "../src/data/x-feed";
import { XFeedStore } from "../src/data/x-feed-store";
const synthetic = { id: "synthetic-operator-evidence", sourceSha256: "a".repeat(64), month: "2026-10", units: 350, postResources: 7, recordedAt: Date.parse("2026-10-14T12:00:00Z") };
test("external operator charge is truthful, idempotent and budgeted in its explicit month without a fake request", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-x-charge-")); let requests = 0;
  try {
    expect(await recordExternalXCharge(root, synthetic)).toEqual({ recorded: true, alreadyRecorded: false });
    expect(await recordExternalXCharge(root, { ...synthetic })).toEqual({ recorded: false, alreadyRecorded: true });
    const { id, ...rest } = synthetic; expect(await recordExternalXCharge(root, { ...rest, id })).toEqual({ recorded: false, alreadyRecorded: true });
    for (const charge of [{ ...synthetic, units: 1850 }, { ...synthetic, id: "different" }, { ...synthetic, sourceSha256: "b".repeat(64) }]) await expect(recordExternalXCharge(root, charge)).rejects.toThrow();
    const store = new XFeedStore(root); try { await store.lock(new AbortController().signal); const records = store.load(() => {}); expect(records).toHaveLength(1); expect((records[0]!.event as any).type).toBe("external-charge"); expect(JSON.stringify(records)).not.toContain("reservationId"); } finally { await store.close(); }
    const settings = { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: .04, cadenceMinutes: 5 };
    const fake = (async () => { requests++; return Response.json({ data: { id: "999", username: "fixture_a" } }); }) as unknown as typeof fetch;
    const run = (at: string) => collectX({ dataDir: root, settings, getToken: () => "synthetic-charge-token", fetch: fake, wallNow: () => Date.parse(at) });
    expect(await run("2026-10-14T12:00:00Z")).toMatchObject({ status: "budget", requests: 0, conservativeUnits: 350 }); expect(requests).toBe(0);
    expect((await run("2026-11-01T12:00:00Z")).conservativeUnits).not.toBe(350); expect(requests).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("external evidence rejects malformed/count-unit conflicts and cancellation leaves no entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-x-charge-"));
  try {
    for (const bad of [{ ...synthetic, units: Infinity }, { ...synthetic, units: 1901 }, { ...synthetic, month: "2026-13" }, { ...synthetic, sourceSha256: "not-a-hash" }, { ...synthetic, postResources: 0 }]) await expect(recordExternalXCharge(root, bad)).rejects.toThrow();
    const controller = new AbortController(); controller.abort(); await expect(recordExternalXCharge(root, synthetic, controller.signal)).rejects.toThrow();
    expect(await recordExternalXCharge(root, synthetic)).toMatchObject({ recorded: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

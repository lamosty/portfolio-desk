import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { useTimeZone } from "./fixtures/time-zone";

useTimeZone("Europe/Berlin");

const root = mkdtempSync(join(tmpdir(), "plan-pause-"));
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "sources");
process.env.DESK_ENV_FILE = join(root, "absent.env");
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin" }));
const { emptyAgreementsStore, standingPlanOverrideSchema } = await import("../src/agreements");
const { reconcileBookState } = await import("../src/book-state");
const { buildProjection } = await import("../src/projection");

test("a name-keyed pause scheduled for tomorrow must not hide today's purchase status", () => {
  const now = "2026-12-10T15:00:00Z";
  const agreements = emptyAgreementsStore(now);
  agreements.standingPlanOverrides = [standingPlanOverrideSchema.parse({
    planId: "Weekly fund", tag: "owner", status: "paused", since: "2026-12-11",
    words: "Pause Weekly fund from Friday", source: "Synthetic owner instruction",
  })];
  const bookState = reconcileBookState({ now, dataDir: root,
    account: { src: "statement", asOf: "2026-12-09", base: "EUR", navBase: 100_000 },
    cashByCurrency: [], positions: [], lots: [], closedLotsYtd: [], options: [], fills: [],
    restingOrders: [], splits: [], assignments: [], fundMap: [],
  });
  const projection = buildProjection({ now, dataDir: root, trigger: "review", bookState, agreements,
    deskView: { ok: false, error: "Synthetic view absent" },
    alarmRuntime: { levels: {} }, earnings: { nextBySymbol: {} },
    watchers: { standingPlansAsOf: now, standingPlans: [{ id: "legacy-example", name: "Weekly fund", status: "not bought" }] },
    recentFilings: [],
  });
  expect(projection.plans.find(p => p.id === "legacy-example")?.status).toBe("not bought");
  const next = buildProjection({ now: "2026-12-10T23:00:00Z", dataDir: root, trigger: "review", bookState, agreements,
    deskView: { ok: false, error: "Synthetic view absent" },
    alarmRuntime: { levels: {} }, earnings: { nextBySymbol: {} },
    watchers: { standingPlans: [{ id: "legacy-example", name: "Weekly fund", status: "not bought" }] },
    recentFilings: [],
  });
  expect(next.plans.find(p => p.id === "legacy-example")?.status).toBe("paused");
});

import { expect, test } from "bun:test";
import { projectLiveState } from "../src/web/live-state";
import { clock, inputs, seed, installationConfig } from "./fixtures/live-state-data";
import { priceAlertsEnabled } from "../src/price-watch-runner";
// Existing browser modules are plain JavaScript, exercised with the same escaping templates.
const rendererPath = "../web/js/live-state.js";
const { liveStatePage } = await import(rendererPath);
const projection = (input = inputs(), cfg = installationConfig()) => projectLiveState(input.acct as any, input.changes as any,
  { AAA: "Synthetic Alpha Company" }, clock, priceAlertsEnabled(cfg, clock));

test("saved holdings, distinct broker orders, latest proposals and observations stay separate", () => {
  const p = projection();
  expect(p.account).toMatchObject({ asOf: "2027-02-09", cashPct: 55 });
  expect((p.account as any).holdings[0]).toMatchObject({ name: "Synthetic Alpha Company", weightPct: 30 });
  expect((p.account as any).holdings[1]).toMatchObject({ name: null, weightPct: null });
  expect(p.restingOrders).toMatchObject({ current: false, coverage: "complete", asOf: "2027-02-08T15:10:00Z" });
  expect(p.restingOrders.orders).toHaveLength(2);
  expect((p.plannedOrders as any).rows).toHaveLength(3);
  expect((p.plannedOrders as any).rows.filter((r: any) => r.symbol === "AAA")).toHaveLength(1);
  expect((p.plannedOrders as any).rows[0].priceObservation).not.toBeNull();
  expect((p.plannedOrders as any).rows[0].fillBy).toBe("2027-02-16");
  const text = JSON.stringify(p);
  for (const value of ["synthetic-agreed", "termsHash", '"evidence":', "synthetic-evidence.md", "private-test-file.md", "Private synthetic text", "conId", "rootId"]) expect(text).not.toContain(value);
});

test("watch armed and observation results come directly from existing projection, including quiet and date gates", () => {
  for (const mode of ["active", "quiet"]) {
    const input = inputs(mode), rows = (projection(input).watches as any).rows;
    for (let i = 0; i < rows.length; i++) {
      const saved = input.changes.priceWatch.plans[i]!;
      expect(rows[i].armed).toBe(saved.open && saved.status === "agreed" && saved.alarmExclusion === null);
      expect(rows[i].observationEligible).toBe(saved.alarmEligible);
      expect(rows[i].conditionEligible).toBe(saved.conditionEligible);
    }
    expect(rows.find((r: any) => r.symbol === "AAA").armed).toBe(mode === "active");
  }
});

test("disabled, missing, invalid and unverified installation schedules cannot arm an agreed watch", () => {
  const disabled = installationConfig(); Object.assign(disabled.priceWatch!, { enabled: false });
  const omitted = installationConfig(); delete omitted.priceWatch!.enabled;
  const missing = installationConfig(); delete missing.priceWatch!.cadence;
  const invalid = installationConfig(); invalid.priceWatch!.cadence!.everyMinutes = 0;
  const unverified = installationConfig(); delete (unverified.priceWatch!.cadence as any).verifiedAt;
  const future = installationConfig(); future.priceWatch!.cadence!.verifiedAt = "2027-02-11T12:00:00Z";
  for (const cfg of [disabled, omitted, missing, invalid, unverified, future]) {
    expect(priceAlertsEnabled(cfg, clock)).toBe(false);
    const p = projection(inputs(), cfg), watches = p.watches as any;
    expect(watches.installationEnabled).toBe(false);
    expect(watches.rows.every((r: any) => r.armed === false)).toBe(true);
    expect(watches.rows.find((r: any) => r.symbol === "AAA").observationEligible).toBe(true);
    const page = String(liveStatePage(p));
    expect(page).not.toContain("Armed: yes");
    expect(page).toContain("Alert installation check: not enabled");
    expect(page).toContain("It does not establish that a process is running or that delivery works");
  }
  expect((projection().watches as any).rows.find((r: any) => r.symbol === "AAA").armed).toBe(true);
  const input = inputs();
  expect((projectLiveState(input.acct as any, input.changes as any, {}, clock).watches as any).installationEnabled).toBe(false);
});

test("agreed conditional buy marked wait stays planned until an actual withdrawal or deadline", () => {
  const input = inputs(), row = input.changes.openIdeas.ideas.find(r => r.decision.symbol === "AAA")!;
  expect(row.decision.deskView).toBe("wait");
  expect(row.decision.watchIdentity?.consentStatus).toBe("agreed");
  expect((projection(input).plannedOrders as any).rows.find((r: any) => r.symbol === "AAA")).toMatchObject({ agreement: "agreed", entryMin: 70, entryMax: 75, order: { state: "open" } });
  // A conditional plan need not yet carry a separately declared order limit.
  row.decision.orderIntent = null;
  expect((projection(input).plannedOrders as any).rows.some((r: any) => r.symbol === "AAA")).toBe(true);
});

test("unknown, unavailable and genuinely empty saved order coverage remain explicit", () => {
  for (const coverage of ["unknown", "unavailable", "complete"]) {
    const input = inputs(); Object.assign(input.acct.restingOrders, { coverage, orders: [], reason: "Synthetic incomplete reading." });
    const page = String(liveStatePage(projection(input)));
    expect(page).toContain("Current resting orders are not confirmed");
    expect(page).toContain(coverage === "complete" ? "Their absence now is not confirmed" : coverage === "unknown" ? "An empty list cannot establish" : "Returned rows are partial evidence");
  }
});

test("withdrawn, expired, skipped and completed plans disappear; a price touch does not", () => {
  const input = inputs(), row = input.changes.openIdeas.ideas[0]!;
  for (const extra of [
    { ...seed("withdrawn"), orderIntent: { ...seed("x").orderIntent!, state: "withdrawn" } },
    { ...seed("expired"), orderIntent: { ...seed("x").orderIntent!, validUntil: "2027-02-09" } },
    { ...seed("skipped"), action: "skip" },
    { ...seed("not-an-order"), entryMin: undefined, entryMax: undefined, orderIntent: undefined },
  ]) input.changes.openIdeas.ideas.push({ ...row, decision: extra as any });
  input.changes.openIdeas.ideas.push({ ...row, horizon: { ended: true } });
  expect((projection(input).plannedOrders as any).rows).toHaveLength(3);
});

test("rendered conditions wrap without losing text and escape untrusted names and conditions", () => {
  const p = projection(), page = String(liveStatePage(p, { demo: true }));
  expect(page).toContain("Armed: yes"); expect(page).toContain("Armed: no");
  expect(page).toContain("Synthetic Alpha Company"); expect(page).toContain("Instrument name not recorded");
  expect(page).toContain("strictly below 66.00 USD or 61.00 USD");
  expect(page).toContain("Not confirmed. The alarm may report");
  expect(page).toContain("No option premium touch or spread fill is inferred");
  expect(page).toContain("&lt;img"); expect(page).not.toContain("<img");
  expect(page).toContain("The dated evidence must support each condition");
  expect(page).not.toContain("statement_mark");
  const malicious = projectLiveState(inputs().acct as any, inputs().changes as any, { AAA: "<script>synthetic</script>" }, clock);
  expect(String(liveStatePage(malicious))).toContain("&lt;script&gt;");
  expect(String(liveStatePage(malicious))).not.toContain("<script>");
});

test("foreign ticker collisions do not borrow US issuer names and mode expiry is read without acknowledgement", () => {
  const input = inputs(); input.acct.holdings[0]!.currency = "EUR";
  Object.assign(input.changes.ownerMode, { mode: "normal", until: null, expired: { mode: "quiet", until: "2027-02-09" } });
  const p = projection(input);
  expect((p.account as any).holdings[0].name).toBeNull();
  expect(String(liveStatePage(p))).toContain("Normal mode applies; this read does not acknowledge or change it");
  expect(p.ownerMode).not.toHaveProperty("note");
});

test("partial cache failure preserves the other independent sections", () => {
  const input = inputs(), missing = { unavailable: true, reason: "Synthetic cache unavailable." };
  const p = projectLiveState(missing, input.changes as any, {}, clock);
  expect((p.watches as any).rows.length).toBeGreaterThan(0);
  const q = projectLiveState(input.acct as any, missing, {}, clock);
  expect(q.restingOrders.orders).toHaveLength(2);
  expect(String(liveStatePage(q))).toContain("Synthetic cache unavailable");
});

test("HTTP live-state is cache-only, redacted, complete and rejects writer requests", async () => {
  const child = Bun.spawn(["bun", "run", "test/fixtures/web-live-state-probe.ts"], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe" });
  const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(errors).toBe(""); expect(code).toBe(0);
  const r = JSON.parse(output);
  expect(r).toMatchObject({ status: 200, cached: true, demo: true, holdings: 4, orders: 2, current: false, planned: 3,
    watches: 4, installationEnabled: false, allUnarmed: true, ownerMode: "active", externalRequests: 0, unchanged: true, creditsUnchanged: true, redacted: true, post: 405, foreignHost: 403 });
}, 30000);

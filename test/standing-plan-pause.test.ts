import { expect, test } from "bun:test";

async function probe(mode: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/standing-plan-pause-probe.ts", mode], {
    cwd: import.meta.dir + "/..", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  return JSON.parse(out);
}

for (const mode of ["paused", "paused-no-reading"]) test(`a verified pause suppresses this week's purchase and reaches the rendered page: ${mode}`, async () => {
  const { week, page, section, webPlans, webSection } = await probe(mode);
  expect(week).toMatchObject({ status: "paused", scheduled: 0, scheduledPctPortfolio: 0, pageScheduledPctPortfolio: 0, pausedSince: "2032-01-05" });
  expect(page).toMatchObject({ amountPct: 0, pausedSince: "2032-01-05" });
  expect(section).toContain("Paused since");
  expect(section).toContain("5 Jan");
  for (const buyText of ["This week:", "Not bought yet", "%", "ladder", "size comes from"]) expect(section).not.toContain(buyText);
  expect(webPlans.map((p: { name: string }) => p.name)).toEqual(["Synthetic plan", "Synthetic unmapped rule"]);
  for (const row of webPlans) expect(row).toMatchObject({ status: "paused", pausedSince: "2032-01-05", amountPct: 0 });
  expect(webSection.match(/Paused since 5 Jan\./g)).toHaveLength(2);
  for (const buyText of ["This week", "Purchase record", "of your portfolio", "The confirmed weekly rule continues."]) expect(webSection).not.toContain(buyText);
});

for (const mode of ["normal", "future"]) test(`an unpaused week retains its purchase and ordinary page: ${mode}`, async () => {
  const { week, page, section, webPlans, webSection } = await probe(mode);
  expect(week).toMatchObject({ scheduled: 75, scheduledPctPortfolio: .75, pageScheduledPctPortfolio: .75 });
  expect(page.amountPct).toBe(.75);
  expect(page.pausedSince).toBeUndefined();
  expect(section).toContain("This week:");
  expect(section).not.toContain("Paused since");
  expect(webPlans).toHaveLength(2);
  for (const row of webPlans) {
    expect(row.amountPct).toBe(.75);
    expect(row.status).toBeUndefined();
    expect(row.pausedSince).toBeUndefined();
  }
  expect(webSection).toContain("This week");
  expect(webSection).toContain("Purchase record");
  expect(webSection).not.toContain("Paused since");
});

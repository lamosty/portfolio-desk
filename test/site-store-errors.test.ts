import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";
import { writeDeskViewLocked } from "../src/desk-view";
import { writeWeeklyPageAtomic } from "../src/weekly-page";

test("site store failures stay unavailable without price-line absence or weekly substitution", () => {
  for (const failed of ["agreements", "desk-view"] as const) for (const corrupt of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "desk-site-store-errors-"));
    if (failed !== "agreements") initAgreements(root, emptyAgreementsStore(), { actor: "test", source: "invented fixture" });
    if (failed !== "desk-view") writeDeskViewLocked(root, {
      version: 1, updatedAt: "2028-04-03T12:00:00Z",
      view: { asOf: "2028-04-03", risk: "Invented current risk.", fact: "Invented evidence.", nextEuro: "Invented next step." },
      holdings: [{ symbol: "FICX", stance: "hold", test: "Invented widget test." }], signs: [], outside: [],
    });
    if (corrupt) writeFileSync(join(root, `${failed}.json`), "{invalid");
    writeWeeklyPageAtomic(root, "2028-04-03", "---\ntitle: Invented weekly\nupdated: 2028-04-03\nstatus: current\nsources: []\n---\n## Now\nINVENTED_WEEKLY_SENTINEL\n## Decided\n\n## Replaced\n");
    const result = Bun.spawnSync([process.execPath, "--preload", "./test/fixtures/refuse-home-data.ts", "-e", `
      const { companyViewFromStores, nowSnapshot } = await import('./src/web/snapshot');
      const { marketBookData } = await import('./src/web/pages-data');
      const company = companyViewFromStores('FICX');
      const market = marketBookData();
      const snapshot = await nowSnapshot({ account: async () => ({asOf:'2028-04-03',holdings: []}), ownerTradingRecord: async () => ({sales: [],realizedBySymbol: []}) });
      console.log(JSON.stringify({company,market,call:snapshot.call}));
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: join(root, "sources"), DESK_ENV_FILE: join(root, "absent.env") }, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const data = JSON.parse(result.stdout.toString());
    expect(data.company.unavailable).toBe(true);
    expect(data.company.now).toContain("unavailable");
    expect(data.company.now).not.toContain("No price line");
    expect(data.market.unavailable).toBe(true);
    expect(JSON.stringify(data.market.chapters)).not.toContain("INVENTED_WEEKLY_SENTINEL");
    expect(data.call.unavailable).toBe(true);
    expect(JSON.stringify(data.call)).not.toContain("INVENTED_WEEKLY_SENTINEL");
  }
}, 30000);

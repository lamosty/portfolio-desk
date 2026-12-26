import { mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startWebServer } from "../../src/web/server";
import { clock, decisions, inputs, quote, installationConfig } from "./live-state-data";

process.env.DESK_DEMO = "1";
process.env.DESK_ENV_FILE = "/dev/null";
const NativeDate = Date;
const FixtureDate = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [clock]), get: (target, key) => key === "now" ? () => clock : Reflect.get(target, key) });
globalThis.Date = FixtureDate;
const nativeFetch = fetch;
let externalRequests = 0;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
  externalRequests++;
  throw new Error("Synthetic live-state fixture forbids external requests.");
}) as typeof fetch;
const server = await startWebServer({ port: 0 }), root = server.url.origin, dir = process.env.DESK_DATA_DIR!;
// The demo stops its clock at its own evening; this fixture's records belong to its own moment.
globalThis.Date = FixtureDate;
const put = (name: string, value: unknown) => {
  const file = join(dir, name); mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
const snapshot = () => readdirSync(dir, { recursive: true }).sort().flatMap(name => {
  const file = join(dir, String(name)), stat = statSync(file);
  return stat.isFile() ? [[String(name), readFileSync(file, "utf8"), stat.mtimeMs]] : [];
});
try {
  rmSync(join(dir, "account-readings"), {recursive:true, force:true});
  const { keepAccountReading } = await import("../../src/data/account-readings");
  const { budgetStatus } = await import("../../src/data/marketdata");
  const restingOrders = inputs().acct.restingOrders;
  keepAccountReading({ account: "SYNTHETIC", fetchedAt: restingOrders.asOf, accounts: 1, baseCurrency: "EUR", netLiquidation: 100000,
    totalCash: 50000, fx: { EUR: 1, USD: 0.9 }, positions: [], fills: [],
    restingOrders: { ...restingOrders, coverage: "complete" } });
  const rows = decisions();
  if (process.argv.includes("--visual")) {
    const { config } = await import("../../src/config");
    // Synthetic browser proof includes a positively configured installation.
    // This mutates only this isolated fixture process, never the live config.
    config().priceWatch = installationConfig().priceWatch;
  }
  rows[2]!.entryCondition += " /home/synthetic/private-place U987654321";
  put("ideas.jsonl", rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  put("notes/2027-02-10--synthetic-mode.md", '---\ntitle: "Owner mode: active until 2027-02-16"\ncreatedAt: 2027-02-10T12:00:00Z\nsource: interactive\nsymbols: []\nsources: []\n---\nSynthetic mode instruction.\n');
  // Runner observations already have the provider's own price clock.
  put("ideas.jsonl", readFileSync(join(dir, "ideas.jsonl"), "utf8") + JSON.stringify({ journalKind: "poll_result", id: "synthetic-poll", at: new Date(clock).toISOString(), quotes: [quote] }) + "\n");
  const before = JSON.stringify(snapshot()), credits = budgetStatus().usedLast24h;
  const response = await fetch(`${root}/api/live-state`), body = await response.json() as any;
  const post = await fetch(`${root}/api/live-state`, { method: "POST" });
  const foreign = await fetch(`${root}/api/live-state`, { headers: { host: "foreign.example" } });
  const text = JSON.stringify(body), p = body.data;
  const result = { status: response.status, cached: body.meta.dataAccess === "cached", demo: body.meta.demo,
    holdings: p.account.holdings?.length, orders: p.restingOrders.orders?.length, current: p.restingOrders.current,
    planned: p.plannedOrders.rows?.length, watches: p.watches.rows?.length, ownerMode: p.ownerMode.mode,
    installationEnabled: p.watches.installationEnabled, allUnarmed: p.watches.rows?.every((r: any) => !r.armed),
    unchanged: before === JSON.stringify(snapshot()), creditsUnchanged: credits === budgetStatus().usedLast24h, externalRequests,
    redacted: !["U987654321", "/home/synthetic", "synthetic-evidence.md", "termsHash", "rootId", "ownerContext"].some(value => text.includes(value)),
    post: post.status, foreignHost: foreign.status };
  if (process.argv.includes("--visual")) {
    console.log(JSON.stringify({ fixtureUrl: `${root}/#/live-state`, synthetic: true }));
    // One bounded synthetic harness. EOF closes it; the deadline is a backstop.
    const reader = Bun.stdin.stream().getReader();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([reader.read(), new Promise(resolve => { timer = setTimeout(resolve, 60000); })]); }
    finally { clearTimeout(timer); await reader.cancel(); }
  }
  console.log(JSON.stringify(result));
} finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }

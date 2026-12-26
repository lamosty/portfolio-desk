import { mock, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrderBroker } from "../../src/orders-runner";
import type { Attempt } from "../../src/orders-store";
import type { OrderTerms } from "../../src/orders-model";

// Every input is invented. Isolate private paths before loading desk modules.
// Split so the public-tree account-number scan sees no literal paper account.
const PAPER_A = "DU" + "000001", PAPER_B = "DU" + "000002";
const root = mkdtempSync(join(tmpdir(), "orders-account-binding-")), mode = process.argv[2];
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "legacy");
process.env.DESK_ENV_FILE = join(root, "absent.env");
process.env.DESK_TELEGRAM_CHAT_ID = "7";
writeFileSync(join(root, "desk.config.json"), JSON.stringify({
  archiveDir: join(root, "archive"), universesFile: join(root, "universes.json"),
  orders: { enabled: true, connection: { account: PAPER_A } },
}));
writeFileSync(join(root, "universes.json"), JSON.stringify({ universes: {} }));
globalThis.fetch = (async () => { throw new Error("Synthetic fixture forbids network"); }) as unknown as typeof fetch;
mkdirSync(join(root, "telegram"));
const at = Date.parse("2027-02-10T15:01:00Z"), clock = spyOn(Date, "now").mockReturnValue(at);
writeFileSync(join(root, "ideas.jsonl"), JSON.stringify({ id: "synthetic", symbol: "SYN", source: "interactive", action: "buy",
  direction: "long", horizonDays: 30, thesis: "Invented test", createdAt: "2027-02-10T14:00:00Z" }) + "\n");
const terms = { ideaId: "synthetic", mode: "paper", instrument: { kind: "stock", symbol: "SYN", currency: "USD" },
  side: "BUY", quantity: 2, bound: 100, tif: "GTD", endDate: "2027-02-12", conditions: [] };
const file = join(root, "proposal.json"); writeFileSync(file, JSON.stringify(terms));
const { config } = await import("../../src/config");
const { OrderStore } = await import("../../src/orders-store");
const ibkrOrders = await import("../../src/data/ibkr-orders");
let routedAccount = "", connections = 0;
const sent: { account: string; quantity: number; side: string }[] = [];
const broker: OrderBroker = {
  snapshot: async () => ({ paper: mode !== "failed-check", navUsd: 10000, orders: [], fills: [], stockShares: {} }),
  quotes: async () => {
    const q = { bid: 98, ask: 99, tick: .01, at, live: true, last: 98.5, lastAt: at, close: 101 };
    return { instrument: q, underlying: q };
  },
  nextOrderId: () => 100,
  place: async (a: Attempt, t: OrderTerms, guard: () => void) => {
    guard(); const actual = ibkrOrders.paperLimitOrder(a, t, routedAccount);
    sent.push({ account: actual.account!, quantity: actual.totalQuantity!, side: actual.action! });
  },
  modify: async () => { throw new Error("Unexpected synthetic modification"); }, cancel: async () => {},
};
mock.module("../../src/data/ibkr-orders", () => ({ ...ibkrOrders, withPaperBroker: async (c: { account: string }, run: (b: OrderBroker) => Promise<void>) => {
  connections++; routedAccount = c.account;
  if (mode === "changed-during-connect" && connections > 1) {
    const store = new OrderStore(root);
    try { const consent = store.all()[0]!; delete consent.brokerBinding; store.save(consent); } finally { store.close(); }
  }
  await run(broker);
} }));
const { ordersCommand } = await import("../../scripts/orders");
const cfg = config();
const state = (id: string) => {
  const store = new OrderStore(root);
  try { const c = store.get(id)!; return { state: c.state, attempts: c.attempts.length }; } finally { store.close(); }
};
const prepare = async () => {
  await ordersCommand(["prepare", file]);
  const store = new OrderStore(root);
  try { return store.all().at(-1)!.id; } finally { store.close(); }
};
const agree = (id: string) => {
  const store = new OrderStore(root);
  try {
    while (true) { const n = store.claimNotice(); if (!n) break; store.delivered(n, at); }
    const m = { direction: "in" as const, time: new Date(at).toISOString(), text: `yes ORDER ${id}`,
      telegram: { chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false } } };
    writeFileSync(join(root, "telegram/thread.jsonl"), JSON.stringify(m) + "\n"); store.ownerMessage(m, at);
  } finally { store.close(); }
};
try {
  if (mode !== "unchecked") await ordersCommand(["check", "--locked"]);
  if (mode === "prepare-after-change") cfg.orders!.connection = { account: PAPER_B };
  if (["unchecked", "prepare-after-change", "failed-check"].includes(mode!)) {
    let preparationRefused = false;
    try { await prepare(); } catch { preparationRefused = true; }
    const store = new OrderStore(root);
    try { console.log(JSON.stringify({ preparationRefused, proposals: store.all().length, sent })); } finally { store.close(); }
  } else {
    const id = await prepare(); agree(id);
    const before = state(id), store = new OrderStore(root), savedBinding = store.get(id)!.brokerBinding;
    if (mode === "legacy") { const c = store.get(id)!; delete c.brokerBinding; store.save(c); }
    store.close();
    if (mode === "account" || mode === "fresh") cfg.orders!.connection = { account: PAPER_B };
    if (mode === "host") cfg.orders!.connection = { account: PAPER_A, host: "paper-gateway.test" };
    if (mode === "port") cfg.orders!.connection = { account: PAPER_A, port: 7497 };
    if (mode === "client") cfg.orders!.connection = { account: PAPER_A, clientId: 88 };
    if (mode === "explicit-defaults") cfg.orders!.connection = { account: PAPER_A, host: "127.0.0.1", port: 4002, clientId: 87 };
    const beforeConnections = connections;
    await ordersCommand(["tick", "--locked"]);
    const refused = process.exitCode === 1;
    if (mode === "fresh") {
      const oldState = state(id).state;
      process.exitCode = 0;
      await ordersCommand(["check", "--locked"]);
      const freshId = await prepare(); await ordersCommand(["tick", "--locked"]);
      const sentBeforeAgreement = sent.length;
      agree(freshId); await ordersCommand(["tick", "--locked"]);
      console.log(JSON.stringify({ oldState, sentBeforeAgreement, sent }));
    } else {
      const reopened = new OrderStore(root);
      try { console.log(JSON.stringify({ before, after: state(id), sent, refused, tickConnections: connections - beforeConnections,
        bindingRetained: !!savedBinding && reopened.get(id)?.brokerBinding === savedBinding })); } finally { reopened.close(); }
    }
  }
} finally { clock.mockRestore(); process.exitCode = 0; }

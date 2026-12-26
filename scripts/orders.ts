#!/usr/bin/env bun
import { constants, closeSync, fstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { ownedText } from "../src/idea-journal";
import { orderPolicy, regularSession } from "../src/orders-model";
import { OrderStore } from "../src/orders-store";
import { brokerUnavailable, ordersStopped, runOrders } from "../src/orders-runner";
import { paperConnectionSchema, withPaperBroker } from "../src/data/ibkr-orders";
import { digest } from "../src/price-watch-model";

export async function ordersCommand(args: string[]) {
  const cfg = config(), store = new OrderStore(cfg.dataDir);
  try {
    const command = args[0];
    if (command === "prepare") {
      const file = args[1];
      if (!file?.endsWith(".json")) throw new Error("Use a private JSON order file.");
      orderPolicy(cfg.orders);
      const connection = paperConnectionSchema.parse(cfg.orders?.connection);
      const binding = digest(JSON.stringify(connection));
      if (store.getSetting("brokerBinding") !== binding) throw new Error("Check this paper account connection before preparing a new proposal.");
      store.propose(JSON.parse(ownedText(file)), Date.now(), binding);
      console.log("Paper order proposal queued for the trusted Telegram listener. No order transmitted."); return;
    }
    if (command !== "tick" && command !== "check") throw new Error("Usage: bun scripts/orders.ts prepare <private.json> | check | tick");
    if (!args.includes("--locked")) {
      const lock = join(store.dir, "runner.lock"), fd = openSync(lock, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try { const s = fstatSync(fd); if (!s.isFile() || s.uid !== process.getuid?.() || s.nlink !== 1 || s.mode & 0o077) throw new Error(); } finally { closeSync(fd); }
      const child = Bun.spawn(["flock", "--no-fork", "-n", "-E", "73", lock, process.execPath, import.meta.path, ...args, "--locked"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
      const stop = () => child.kill("SIGTERM"); process.on("SIGTERM", stop); process.on("SIGINT", stop);
      try { const code = await child.exited; if (code !== 73) process.exitCode = code; } finally { process.off("SIGTERM", stop); process.off("SIGINT", stop); }
      return;
    }
    const all = store.all(), unresolved = all.some(c => c.attempts.some(a => ["claimed", "open", "cancelling"].includes(a.state)));
    if (command === "tick" && !unresolved && !ordersStopped(store) && (!all.some(c => c.state === "armed") || !regularSession(Date.now()).open)) return;
    const policy = orderPolicy(cfg.orders);
    if (command === "tick" && !policy.enabled && !unresolved && !ordersStopped(store)) return;
    const connection = paperConnectionSchema.safeParse(cfg.orders?.connection);
    if (!connection.success) {
      if (store.getSetting("configurationError") !== "yes") store.notice("Paper orders disabled: configure a separate paper gateway and its paper account in private orders.connection. Live mode and live gateway ports are refused.");
      store.setSetting("configurationError", "yes"); console.error("Paper order connection configuration is missing or refused. No order transmitted."); process.exitCode = 1; return;
    }
    store.setSetting("configurationError", "no");
    const binding = digest(JSON.stringify(connection.data));
    store.currentBrokerBinding = binding;
    if (all.some(c => c.attempts.length && c.brokerBinding !== binding)
      || all.some(c => c.attempts.length) && store.getSetting("brokerBinding") !== binding) {
      console.error("Paper account endpoint or writer client changed. Restore its original private connection settings; unresolved attempts cannot move between brokers."); process.exitCode = 1; return;
    }
    const changed = all.filter(c => !c.attempts.length && ["proposed", "armed"].includes(c.state) && c.brokerBinding !== binding);
    if (changed.length) {
      store.transaction(() => {
        for (const c of changed) { c.state = "retired"; store.save(c); }
        store.notice("Paper order proposals refused: their checked account connection is missing or changed. Request fresh proposals and agree to them again.");
      });
      if (command === "tick") { console.error("Paper order connection changed or was not saved with the proposal. Fresh proposals and agreements are required. No order transmitted."); process.exitCode = 1; return; }
    }
    const known = new Map(all.flatMap(c => c.attempts.map(a => [a.ref, a.orderId] as const)));
    try {
      await withPaperBroker(connection.data, async broker => {
        if (command === "check") {
          const book = await broker.snapshot();
          if (!book.paper) throw new Error("A paper account was not confirmed.");
          store.setSetting("brokerBinding", binding);
          console.log(JSON.stringify({ paperConfirmed: book.paper, portfolioValueAvailable: Number.isFinite(book.navUsd) && book.navUsd > 0,
            openDeskOrders: book.orders.filter(o => o.ref.startsWith("oml-desk:") && o.status === "open").length, apiReadOnly: "not exposed by TWS API; verify in the paper gateway settings" }));
        } else await runOrders(store, broker, policy);
      }, AbortSignal.timeout(50_000), known);
    } catch {
      brokerUnavailable(store); console.error("Paper broker unavailable or refused. No unconfirmed operation will be replayed."); process.exitCode = 1;
    }
  } finally { store.close(); }
}
if (import.meta.main) {
  try { await ordersCommand(process.argv.slice(2)); }
  catch { console.error("Paper order command refused: check private configuration, JSON terms and journal integrity. No raw broker details were logged."); process.exitCode = 1; }
}

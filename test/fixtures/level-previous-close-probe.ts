// A fictional fund's quoted previous close lags the newest saved close by one session.
// The watcher must use the newest saved close as the previous close.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "desk-level-previous-")), dataDir = join(dir, "desk");
process.env.DESK_DATA_DIR = dataDir; process.env.DESK_ENV_FILE = "/dev/null";
try {
  mkdirSync(join(dataDir, "market-history"), { recursive: true });
  writeFileSync(join(dataDir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin" }));
  const bar = (date: string, close: number) => ({ date, open: close, high: close, low: close, close, volume: 1000 });
  writeFileSync(join(dataDir, "market-history", "zzq.json"), JSON.stringify({ series: { TRADES: [bar("2026-11-20", 610), bar("2026-11-23", 651), bar("2026-11-24", 638)] } }));
  const { emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
  const { readLevelState, runLevelPoll } = await import("../../src/level-watch");
  const now = Date.parse("2026-11-25T10:10:00Z"), clock = () => now, root = join(dir, "state"); mkdirSync(root);
  initAgreements(root, {
    ...emptyAgreementsStore("2026-11-25T09:00:00Z"),
    levels: [{ id: "lvl-zzq", tag: "owner", kind: "alert", symbol: "ZZQ", op: "dropPct", level: 3, basis: "touch", note: "Test line" }],
  }, { actor: "test", source: "test", ownerWords: "Init test level", now: "2026-11-25T09:00:00Z" });
  await runLevelPoll({ root, now, clock, signal: new AbortController().signal,
    quote: async () => ({ price: 623, at: now - 60_000, previous: 651 }), send: async () => "accepted" as const });
  console.log(JSON.stringify({ observation: readLevelState(root).observations?.ZZQ }));
} finally { rmSync(dir, { recursive: true, force: true }); }

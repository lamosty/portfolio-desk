import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Status = "connected" | "disconnected" | "unreachable";
let logDir = join(process.env.DESK_DATA_DIR ?? join(homedir(), ".oml-desk"), "logs");
function finish(status: Status): never {
  const now = new Date(), pad = (n: number) => String(n).padStart(2, "0");
  const offset = -now.getTimezoneOffset();
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  const line = `${stamp} ${status}`;
  try { mkdirSync(logDir, { recursive: true }); appendFileSync(join(logDir, "broker-status.log"), `${line}\n`, { mode: 0o600 }); } catch { /* Keep the status probe successful even if its log cannot be written. */ }
  console.log(line);
  process.exit(0);
}

// One overall deadline includes startup, reconnects and silent requests. Exit also closes
// this read-only client's socket if the existing broker helper is still awaiting a response.
setTimeout(() => finish("unreachable"), 8_000);
try {
  const { config } = await import("../src/config");
  logDir = join(config().dataDir, "logs");
  const { withIBKRClient } = await import("../src/data/ibkr");
  const { EventName } = await import("@stoqey/ib");
  await withIBKRClient(ib => new Promise<void>(resolve => {
    ib.once(EventName.currentTime, () => resolve());
    ib.reqCurrentTime(); // Server clock only; never request account or position data.
  }));
  finish("connected");
} catch (error) {
  // Classification comes from the existing core-connectivity guard, never farm notices.
  finish(error instanceof Error && error.message.includes("IB Gateway is running but not connected to the broker") ? "disconnected" : "unreachable");
}

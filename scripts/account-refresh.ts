import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { liveSnapshot } from "../src/data/ibkr";

export type AccountRefreshStatus = {
  checkedAt: string;
  status: "connected" | "broker not connected" | "error";
  readingAt?: string;
};

/** Only known connectivity failures are routine. A duplicate client id, invalid data,
 * permissions failure or failed request after connection still needs investigation. */
export function brokerNotConnected(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /^IBKR connection (?:timeout$|error (?:502|504)$|unavailable:)/.test(message)
    || message === "IBKR returned no managed accounts"
    || /^IBKR error (?:502|504|1100|2110):/.test(message)
    || ["ECONNREFUSED", "ECONNRESET", "ENOTCONN", "EHOSTUNREACH", "ETIMEDOUT"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");
}

/** liveSnapshot owns persistence and its finally disconnects before returning or throwing.
 * Never repeat the read here or print provider errors, which may contain account data. */
export async function refreshAccount(): Promise<0 | 1> {
  let status: AccountRefreshStatus;
  try {
    process.env.DESK_IBKR_CLIENT_ID ??= "32";
    if (process.env.DESK_IBKR_CLIENT_ID !== "32") throw new Error("Account refresher requires its assigned broker client id.");
    const snapshot = await liveSnapshot();
    status = { checkedAt: new Date().toISOString(), status: "connected", readingAt: snapshot.fetchedAt };
  } catch (error) {
    status = { checkedAt: new Date().toISOString(), status: brokerNotConnected(error) ? "broker not connected" : "error" };
  }
  try {
    const target = join(config().dataDir, "account-refresh-status.json");
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(status) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temporary, target);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  } catch {
    console.error("Account refresh could not save its status.");
    return 1;
  }
  if (status.status === "error") console.error("Account refresh failed unexpectedly; no account values were printed.");
  return status.status === "error" ? 1 : 0;
}

if (import.meta.main) process.exitCode = await refreshAccount();

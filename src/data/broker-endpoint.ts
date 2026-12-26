import { createConnection, type Socket } from "node:net";
import { config, secret } from "../config";
import { requireProviderAccess } from "./access";

export const brokerEndpoint = () => ({ host: secret("IBKR_TWS_HOST") ?? "127.0.0.1", port: Number(secret("IBKR_TWS_PORT") ?? 4001) });
export type BrokerEndpointStatus = { status: "refused" | "connected" | "timeout" | "error"; code?: string };

/** The account client and both bar openers call this before they open a socket, and the site's price reader
 * checks the same switch. The paper-order writer has its own switch (`orders.enabled`) and its own endpoint. */
export function requireBrokerOn() {
  if (config().ibkr.enabled === false) throw new Error("broker is turned off in the configuration");
}

/** Plain TCP only. An accepted socket is closed immediately, without any API handshake.
 * With `ibkr.enabled: false` it answers `{ status: "refused", code: "OFF" }` without a socket, so callers
 * treat the broker as an absent gateway and use their other source. */
export async function probeBrokerEndpoint(): Promise<BrokerEndpointStatus> {
  if (config().ibkr.enabled === false) return { status: "refused", code: "OFF" };
  requireProviderAccess("IBKR");
  const endpoint = brokerEndpoint(), timeoutMs = Math.max(1, Math.min(1000, config().ibkr.timeoutMs));
  return new Promise(resolve => {
    let socket: Socket | undefined, finished = false;
    const finish = (result: BrokerEndpointStatus) => {
      if (finished) return;
      finished = true; clearTimeout(timer); socket?.destroy(); resolve(result);
    };
    const failure = (error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      // Multi-address errors can carry the first code despite another address timing out.
      const errors = (error as { errors?: unknown })?.errors;
      const refused = code === "ECONNREFUSED" && (!Array.isArray(errors) || (errors.length > 0
        && errors.every(part => part?.code === "ECONNREFUSED" && !Array.isArray(part.errors))));
      finish({ status: refused ? "refused" : "error", ...(typeof code === "string" ? { code } : {}) });
    };
    const timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs);
    try {
      socket = createConnection(endpoint);
      socket.once("connect", () => finish({ status: "connected" }));
      socket.on("error", failure);
    } catch (error) { failure(error); }
  });
}

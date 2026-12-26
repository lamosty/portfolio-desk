import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";

export type FlexPredecessor = { account: string; label: string };

/** Private allowlist, never inferred from an unfamiliar account in a provider response. */
export function flexPredecessors(dataDir = config().dataDir): FlexPredecessor[] {
  const file = join(dataDir, "flex", "predecessors.json");
  if (!existsSync(file)) return [];
  try {
    const rows: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(rows) || rows.some(r => !r || typeof r.account !== "string" || !r.account.trim()
      || typeof r.label !== "string" || !/^[A-Za-z][A-Za-z -]{0,47}$/.test(r.label) || ["current", "missing"].includes(r.label))
      || new Set(rows.map(r => r.account)).size !== rows.length || new Set(rows.map(r => r.label)).size !== rows.length) throw new Error();
    return rows;
  } catch {
    console.error("Private Flex predecessor list is invalid; using the current account only.");
    return [];
  }
}

/** Filenames supplied by old/manual imports may contain private account identities. */
export function publicFlexPath(path: string, accounts: string[]): string {
  let safe = path;
  for (const account of accounts.filter(Boolean)) safe = safe.split(account).join("account");
  return safe.replace(/\b[UFI]\d{4,}\b/gi, "account");
}

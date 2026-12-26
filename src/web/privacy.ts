import { existsSync, readFileSync } from "node:fs";
import { config, privateEnvFiles } from "../config";

/** Notes and provider error text are unstructured; keep private identifiers out of HTTP too. */
export function responseRedactor() {
  const sensitive = /KEY|TOKEN|SECRET|PASSWORD|ACCOUNT|USER_AGENT|COOKIE|AUTH|CHAT_ID/i;
  const values = new Set<string>();
  const remember = (key: string, value: string | undefined) => {
    if (sensitive.test(key) && value && value.length >= 4) values.add(value);
  };
  for (const [key, value] of Object.entries(process.env)) remember(key, value);
  for (const file of privateEnvFiles()) if (existsSync(file)) for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const raw = m[2] ?? "";
    remember(m[1]!, raw.match(/^(["'])(.*?)\1\s*(?:#.*)?$/)?.[2] ?? raw.replace(/\s+#.*$/, "").trim());
  }
  remember("ACCOUNT", config().ibkr.account);
  const tokens = [...values].sort((a, b) => b.length - a.length);
  const scrub = (value: unknown, key = ""): unknown => {
    if (typeof value !== "object" && /^(account(?:id|code|key|number)?|api[_-]?key|token|password|secret|authorization)$/i.test(key)) return "[private]";
    if (typeof value === "string") {
      let text = value;
      for (const token of tokens) text = text.split(token).join("[private]");
      return text.replace(/\b(?:DU|U|F|D)\d{5,}\b/g, "[private account]")
        .replace(/\/(?:home|Users)\/[^\s<>"'`]+/g, "[private path]");
    }
    if (Array.isArray(value)) return value.map((v) => scrub(v));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k)]));
    return value;
  };
  return scrub;
}

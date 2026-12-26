import { chmodSync, copyFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { config, secret } from "../src/config";

// Only names read by the desk's data sources. No CLI authentication or unrelated OML keys.
export const secretNames = ["MARKETDATA_API_TOKEN", "IBKR_TWS_HOST", "IBKR_TWS_PORT", "FLEX_TOKEN", "FLEX_QUERY_ID", "FLEX_TRADES_QUERY_ID", "FRED_API_KEY", "SEC_USER_AGENT", "X_BEARER_TOKEN"] as const;

/** One-time copy, never move/splice/overwrite an owned history or statement. No providers. */
export function importLegacy() {
  const cfg = config(), sharedUsage = join(cfg.omlDir, "data", "provider-usage", "marketdata-app"), ownedUsage = join(cfg.dataDir, "provider-usage", "marketdata-app");
  // A same-day snapshot is not synchronization. Refuse divergent collisions before any
  // private file writes, and keep the configured shared stream active during coexistence.
  if (existsSync(sharedUsage) && resolve(sharedUsage) !== resolve(ownedUsage)) {
    for (const name of readdirSync(sharedUsage).filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))) {
      const target = join(ownedUsage, name);
      if (existsSync(target) && !readFileSync(target).equals(readFileSync(join(sharedUsage, name))))
        throw new Error("Owned usage ledger differs from shared source; import refused before switching source.");
    }
  }
  const sharedActive = existsSync(join(cfg.omlDir, "data")) || existsSync(sharedUsage);
  const values = secretNames.flatMap(name => {
    const value = secret(name);
    if (!value) return [];
    const quote = value.includes('"') ? "'" : '"';
    if (/[\r\n]/.test(value) || value.includes(quote)) throw new Error(`Cannot represent ${name} in a single-line env file; no values printed.`);
    return [{ name, value, quote }];
  });
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const env = join(cfg.dataDir, ".env"), temp = `${env}.${process.pid}.tmp`;
  writeFileSync(temp, values.map(({ name, value, quote }) => `${name}=${quote}${value}${quote}`).join("\n") + "\n", { mode: 0o600 });
  renameSync(temp, env); chmodSync(env, 0o600);
  const copy = (source: string, target: string): number => {
    if (!existsSync(source) || resolve(source) === resolve(target)) return 0;
    mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
    try { copyFileSync(source, target, constants.COPYFILE_EXCL); return 1; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return 0; throw error; }
  };
  const tree = (source: string, target: string): number => {
    if (!existsSync(source)) return 0;
    return readdirSync(source, { withFileTypes: true }).reduce((n, f) => n + (f.isDirectory() ? tree(join(source, f.name), join(target, f.name)) : f.isFile() ? copy(join(source, f.name), join(target, f.name)) : 0), 0);
  };
  const historyFiles = tree(join(cfg.omlDir, "data", "market-history"), join(cfg.dataDir, "market-history"));
  const optionFiles = tree(join(cfg.omlDir, "data", "options-chain"), join(cfg.dataDir, "options-chain"));
  const usageFiles = tree(join(cfg.omlDir, "data", "provider-usage", "marketdata-app"), join(cfg.dataDir, "provider-usage", "marketdata-app"));
  let statements = 0;
  for (const name of ["latest.xml", "trades-latest.xml"]) {
    const own = join(cfg.dataDir, "flex", name);
    if (copy(join(cfg.omlDir, "data", name), own)) {
      chmodSync(own, 0o600); statements++;
      writeFileSync(`${own}.meta.json`, JSON.stringify({ importedAt: new Date().toISOString(), source: "legacy import; not a new Flex fetch" }), { mode: 0o600 });
    }
  }
  const localFile = join(cfg.dataDir, "desk.config.json");
  const local = existsSync(localFile) ? JSON.parse(readFileSync(localFile, "utf8")) : {};
  const outside = relative(cfg.dataDir, cfg.universesFile);
  const inLegacy = resolve(cfg.universesFile).startsWith(resolve(cfg.omlDir) + sep);
  if ((outside.startsWith("..") || inLegacy) && existsSync(cfg.universesFile)) {
    const owned = join(cfg.dataDir, "sources", "universes.json");
    if (existsSync(owned) && !readFileSync(owned).equals(readFileSync(cfg.universesFile))) throw new Error("Owned membership differs; retain the private override rather than silently replace it.");
    copy(cfg.universesFile, owned); local.universesFile = owned;
  }
  const empty = join(cfg.dataDir, "legacy-empty"); mkdirSync(empty, { recursive: true, mode: 0o700 });
  local.omlDir = sharedActive ? cfg.omlDir : empty;
  const temporary = `${localFile}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(local, null, 2) + "\n", { mode: 0o600 }); renameSync(temporary, localFile);
  return { secrets: values.map(({ name, value }) => ({ name, length: value.length })), missingNames: secretNames.filter(name => !values.some(v => v.name === name)), historyFiles, optionFiles, usageFiles, statements, legacyDisabled: !sharedActive };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(importLegacy())); }
  catch { console.error("Legacy import failed; credentials and account data withheld."); process.exitCode = 1; }
}

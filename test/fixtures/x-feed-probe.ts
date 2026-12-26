import { mkdtempXBudget as mkdtempSync } from "./x-budget";
// Synthetic-only fixture. Never selects installation files or real endpoints.
import {mkdirSync, writeFileSync, readFileSync, statSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2];
if (mode === "hold") {
  const { XFeedStore } = await import("../../src/data/x-feed-store");
  const store = new XFeedStore(process.argv[3]!);
  if (!await store.lock(new AbortController().signal)) throw new Error("Synthetic lock failed.");
  store.load(() => {}); store.append({ type: "reserve", reservation: { id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", kind: "user", maximum: 1, units: 100, months: ["2026-10"], at: Date.parse("2026-10-14T12:00:00Z") } }, () => {});
  process.stdout.write("READY\n"); await new Promise(() => {});
} else if (mode === "import-secrets") {
  const root = mkdtempSync(join(tmpdir(), "desk-x-import-")), data = join(root, "data"), legacy = join(root, "legacy"), selected = join(root, "selected.env");
  try {
    mkdirSync(data); mkdirSync(legacy);
    process.env.DESK_DATA_DIR = data; process.env.OML_DIR = legacy; process.env.DESK_ENV_FILE = selected;
    const names = ["MARKETDATA_API_TOKEN", "IBKR_TWS_HOST", "IBKR_TWS_PORT", "FLEX_TOKEN", "FLEX_QUERY_ID", "FLEX_TRADES_QUERY_ID", "FRED_API_KEY", "SEC_USER_AGENT", "X_BEARER_TOKEN"];
    for (const name of names) delete process.env[name];
    writeFileSync(selected, names.map(n => `${n}="synthetic-selected-${n}"`).join("\n"));
    writeFileSync(join(legacy, ".env"), names.map(n => `${n}="synthetic-legacy-${n}"`).join("\n"));
    const { importLegacy } = await import("../../scripts/import-legacy");
    const { secret } = await import("../../src/config");
    const first = importLegacy(), bytes = readFileSync(join(data, ".env"), "utf8"), second = importLegacy();
    console.log(JSON.stringify({ retainedAll: names.every(n => bytes.includes(`${n}="synthetic-selected-${n}"`)), noLegacyReplacement: !bytes.includes("synthetic-legacy-"), secretLookup: secret("X_BEARER_TOKEN") === "synthetic-selected-X_BEARER_TOKEN", repeatSame: bytes === readFileSync(join(data, ".env"), "utf8"), mode: statSync(join(data, ".env")).mode & 0o777, names: first.secrets.map(s => s.name), repeatedNames: second.secrets.map(s => s.name) }));
  } finally { rmSync(root, { recursive: true, force: true }); }
} else if (mode === "cli") {
  const root = mkdtempSync(join(tmpdir(), "desk-x-cli-"));
  try {
    process.env.HOME = root; process.env.DESK_DATA_DIR = root; process.env.DESK_ENV_FILE = join(root, ".env"); process.env.OML_DIR = root; delete process.env.X_BEARER_TOKEN;
    writeFileSync(join(root, ".env"), 'X_BEARER_TOKEN="synthetic-collector-token"\n', { mode: 0o600 });
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ xFeed: { enabled: true, handles: ["fixture_a"], monthlyBudgetUsd: 5, cadenceMinutes: 5 } }));
    globalThis.fetch = (async (input: any) => {
      const u = new URL(input);
      if (u.origin !== "https://api.x.com") throw Error("Synthetic forbidden request.");
      if (u.pathname === "/2/users/by/username/fixture_a") return Response.json({ data: { id: "9007199254740993", username: "fixture_a" } });
      return Response.json({ data: [{ id: "9007199254740995", text: "Synthetic raw material.", created_at: new Date(Date.parse(u.searchParams.get("end_time")!) - 1000).toISOString() }], meta: { result_count: 1 } });
    }) as unknown as typeof fetch;
    const { collectX } = await import("./x-provider"), { config } = await import("../../src/config");
    const c = config(), first = await collectX({ dataDir: root, settings: c.xFeed }), second = await collectX({ dataDir: root, settings: c.xFeed });
    const records = readdirSync(join(root, "x-feed/records")).map(n => readFileSync(join(root, "x-feed/records", n), "utf8"));
    console.log(JSON.stringify({ first, second, secretAbsent: records.every(s => !s.includes("synthetic-collector-token")), hasRaw: records.some(s => s.includes("Synthetic raw material.")), fileModes: readdirSync(join(root, "x-feed/records")).map(n => statSync(join(root, "x-feed/records", n)).mode & 0o777), directoryMode: statSync(join(root, "x-feed")).mode & 0o777 }));
  } finally { rmSync(root, { recursive: true, force: true }); }
} else if (mode === "mcp") {
  process.env.DESK_RELEASE_ROOT ??= join(import.meta.dir, "../..");
  const root = process.argv[3]!;
  process.env.DESK_DATA_DIR = root; process.env.OML_DIR = root; process.env.DESK_ENV_FILE = join(root, ".env");
  globalThis.fetch = (async () => { throw Error("Synthetic raw-read MCP must never fetch."); }) as unknown as typeof fetch;
  await import("../../src/server");
} else throw new Error("Synthetic fixture mode required.");

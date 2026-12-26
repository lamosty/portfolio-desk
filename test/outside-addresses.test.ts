import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkOutsideAddresses, extractHost, readmeSection, scanOutsideAddresses } from "../scripts/outside-addresses";

const repoRoot = resolve(import.meta.dir, "..");

function withTree(files: Record<string, string>, run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "oml-outside-"));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body, "utf8");
    }
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("extractHost normalizes contacted hosts and skips local, synthetic and XML hosts", () => {
  expect(extractHost("https://api.marketdata.app/v1/stocks/quotes?token=abc")).toBe("api.marketdata.app");
  expect(extractHost("https://user:pass@Feed.Example.ORG:8443/path")).toBe("feed.example.org");
  expect(extractHost("https://assets\\.globalxetfs\\.com/funds/holdings/")).toBe("assets.globalxetfs.com");
  expect(extractHost("wss://stream.venue.io/ws")).toBe("stream.venue.io");
  for (const skipped of [
    "http://localhost:3000/api",
    "http://127.0.0.1:4001",
    "http://[::1]:8080",
    "https://local.invalid/x",
    "https://demo.test/x",
    "https://example.com/demo",
    "http://www.w3.org/2000/svg",
    "http://www.xbrl.org/2003/instance",
    "https://...sec.gov/path",
    "not a url",
  ]) expect(extractHost(skipped)).toBeUndefined();
});

test("readmeSection reads only the What leaves this machine section", () => {
  const doc = [
    "# Project",
    "Intro naming hidden.outside.net.",
    "## What leaves this machine",
    "### Market feeds",
    "- api.alpha.org",
    "## Storage",
    "- api.beta.org",
  ].join("\n");
  const section = readmeSection(doc);
  expect(section).toContain("api.alpha.org");
  expect(section).not.toContain("hidden.outside.net");
  expect(section).not.toContain("api.beta.org");
  expect(readmeSection("# Only intro\n")).toBe("");
});

test("fails on unnamed hosts, boundary mismatches, enabled tables and unclassified calls", () => {
  withTree({
    "README.md": [
      "# Desk",
      "## What leaves this machine",
      "- api.alpha.org.",
      "- api.x.com",
      "- api.z.ai",
      "- Claude Code",
      "## Other",
      "- api.other.org",
    ].join("\n"),
    "src/feeds.ts": [
      'const API = "https://api.alpha.org/v1";',
      'const MISSING = "https://api.other.org/v1";',
      'const SUB = "https://x.com/status/1";',
      'const META = { link: "https://citation.only.org/page", terms: "https://terms.only.org" };',
      'const TABLE = [{ url: "https://disabled.issuer.org/csv", allowed: false }, { url: "https://enabled.issuer.org/csv", allowed: true }];',
      'export async function pull(cfg: { extra: string }, token: string) {',
      '  await fetch("http://localhost:8080/health");',
      '  await fetch("/relative");',
      '  await fetch(API);',
      '  await fetch(`https://api.alpha.org/bot${token}/send?secret=1`);',
      '  await fetch(cfg.extra);',
      '  return [MISSING, SUB, META, TABLE];',
      '}',
    ].join("\n"),
    "src/dynamic.ts": 'export const grab = (u: string) => politeFetch(u);\n',
    "scripts/run.sh": [
      "# codex exec in comment must be ignored",
      'URL="https://api.z.ai/v1"',
      'exec claude -p "hi"',
      'curl "$DYNAMIC_URL"',
    ].join("\n"),
  }, dir => {
    const res = checkOutsideAddresses(dir);
    expect([...res.contacts.keys()].sort()).toEqual([
      "Claude Code",
      "api.alpha.org",
      "api.other.org",
      "api.z.ai",
      "enabled.issuer.org",
      "x.com",
    ]);
    expect([...(res.contacts.get("api.alpha.org") ?? [])].some(p => p.includes("/bot{token}") && !p.includes("secret=1"))).toBe(true);
    expect(res.problems).toContain("README does not name: api.other.org");
    expect(res.problems).toContain("README does not name: enabled.issuer.org");
    expect(res.problems).toContain("README does not name: x.com");
    expect(res.problems).not.toContain("README does not name: api.alpha.org");
    expect(res.problems).not.toContain("README does not name: Claude Code");
    expect(res.problems.some(p => p.includes("src/feeds.ts") && p.includes("classify its destination"))).toBe(true);
    expect(res.problems.some(p => p.includes("src/dynamic.ts") && p.includes("classify its destination"))).toBe(true);
    expect(res.problems.some(p => p.includes("scripts/run.sh") && p.includes("shell HTTP"))).toBe(true);
  });
});

test("passes when every contacted address is named in the README section", () => {
  withTree({
    "README.md": "## What leaves this machine\n- `api.alpha.org`\n",
    "src/a.ts": 'export const run = () => fetch("https://api.alpha.org/v1");\n',
  }, dir => {
    expect(checkOutsideAddresses(dir).problems).toEqual([]);
  });
});

test("repository scan classifies every network call and lists expected destinations", () => {
  const { contacts, unknown } = scanOutsideAddresses(repoRoot);
  expect(unknown).toEqual([]);
  for (const expected of [
    "api.marketdata.app",
    "query1.finance.yahoo.com",
    "ndcdyn.interactivebrokers.com",
    "www.sec.gov",
    "data.sec.gov",
    "efts.sec.gov",
    "assets.globalxetfs.com",
    "api.stlouisfed.org",
    "api.exchange.coinbase.com",
    "mempool.space",
    "api.x.com",
    "pbs.twimg.com",
    "www.youtube.com",
    "api.telegram.org",
    "api.z.ai",
    "Claude Code",
    "Codex",
    "OpenCode",
    "Grok CLI",
    "IBKR TWS/Gateway",
    "coplora.url",
    "resultsIr",
    "newsletters.json",
    "builders/config.json",
    "first-mover-watch/list.json",
    "black-swan/config.json",
  ]) expect(contacts.has(expected), `missing ${expected}`).toBe(true);

  for (const excluded of [
    "www.cmegroup.com",
    "www.ishares.com",
    "www.w3.org",
    "www.xbrl.org",
    "example.com",
    "local.invalid",
    "x.com",
  ]) expect(contacts.has(excluded), `unexpected ${excluded}`).toBe(false);
});

test("README.md names every outside address contacted by src/ and scripts/", () => {
  const { problems } = checkOutsideAddresses(repoRoot);
  expect(problems).toEqual([]);
});

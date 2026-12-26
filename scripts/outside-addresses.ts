import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

export type ScanResult = { contacts: Map<string, Set<string>>; unknown: string[] };
const SKIP_DIRS = new Set(["fixtures", "assets", "res", "node_modules"]), SKIP_FILES = new Set(["scripts/outside-addresses.ts", "scripts/demo-data.ts"]);
const SKIP_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|www\.w3\.org|www\.xbrl\.org|xbrl\.org|example\.com)$/i, LOCAL_URL = /^(?:https?|wss?):\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?:[:/]|$)/i;
const NETWORK_CALLS = new Set(["fetch", "politeFetch", "secFetch", "createConnection", "IBApi", "WebSocket", "Socket", "http.request", "https.request"]);
const NON_CONTACT_PROP = new Set(["link", "source", "terms", "sourceUrl", "sourceLinks"]);

// Citation, methodology and display-only URL literals that never flow to a network request.
const NON_CONTACT: [string, string][] = [
  ["src/data/fed-path.ts", "www.cmegroup.com"], ["src/data/fed-path.ts", "finance.yahoo.com"], ["src/data/fed-path.ts", "fred.stlouisfed.org"],
  ["src/data/finra.ts", "www.finra.org"], ["src/data/fomc-calendar.ts", "www.federalreserve.gov"], ["src/data/earnings.ts", "www.marketdata.app"],
  ["src/data/fred.ts", "www.pbc.gov.cn"], ["src/calc/forced-flow.ts", "www.nyse.com"], ["src/calc/forced-flow.ts", "www.nasdaq.com"],
  ["scripts/archive-x.ts", "x.com"], ["src/data/voices.ts", "x.com"], ["src/data/grok-x-accounts.ts", "x.com"],
  ["src/leak-check.ts", "github.com"],
];

// Destinations selected at runtime, pinned by hostname, or contacted through a vendor CLI.
const DESTINATIONS: [string, RegExp, string][] = [
  ["src/data/x-feed-media.ts", /^politeFetch\(url\)/, "pbs.twimg.com"],
  ["src/results-ir.ts", /^politeFetch\(url\)/, "resultsIr"], ["src/data/news.ts", /^politeFetch\(url\)/, "resultsIr"],
  ["src/data/newsletters.ts", /^politeFetch\(feed\.url\)/, "newsletters.json"], ["src/builders/store.ts", /^politeFetch\(url\)/, "builders/config.json"],
  ["scripts/first-mover-watch.ts", /^politeFetch\(url\)/, "first-mover-watch/list.json"], ["src/black-swan/sources.ts", /^politeFetch\(url\)/, "black-swan/config.json"],
  ...["src/data/ibkr.ts", "src/data/ibkr-bars.ts", "src/data/ibkr-orders.ts", "src/web/prices.ts"].map((f): [string, RegExp, string] => [f, /^IBApi\(/, "IBKR TWS/Gateway"]),
  ["src/data/broker-endpoint.ts", /^createConnection\(/, "IBKR TWS/Gateway"],
  ["src/coplora-client.ts", /^Bun\.spawn\(/, "coplora.url"], ["scripts/board-usage-reader.ts", /^Bun\.spawn\(/, "coplora.url"],
  ["src/paste-sweep-source.ts", /^Bun\.spawn\(/, "Claude Code"], ["scripts/exam-engine.ts", /^Bun\.spawn\(/, "Claude Code"],
  ["scripts/exam-engine.ts", /^Bun\.spawn\(/, "Codex"], ["src/data/grok-x.ts", /^Bun\.spawn\(/, "Grok CLI"], ["src/data/grok-usage.ts", /^Bun\.spawnSync\(/, "Grok CLI"],
];

// Internal HTTP wrappers, local callbacks and disabled tables whose hosts are checked elsewhere.
const LOCAL: [string, RegExp][] = [
  ["src/data/sec.ts", /^politeFetch\(url\)/], ["src/data/btc-series.ts", /^politeFetch\(url\)/], ["src/data/collect-bars.ts", /^fetch\(/],
  ["scripts/build-themes.ts", /^fetch\(url\)/], ["src/data/forced-flow.ts", /^secFetch\(url\)/], ["src/data/whole-field-primary.ts", /^secFetch\(url\)/],
  ["scripts/sec-get.ts", /^secFetch\(url\.href\)/], ["src/data/bitcoin-funds.ts", /^\(o\.request \?\? politeFetch\)\(source\.url\)/],
];

const SHELL_CLIS: [RegExp, string][] = [[/\b(?:exec\s+claude|"claude")\b/, "Claude Code"], [/\b(?:codex\s+exec|"codex")\b/, "Codex"], [/\b(?:opencode\s+run|"opencode")\b/, "OpenCode"]];

export function extractHost(value: string): string | undefined {
  if (!/^(https?|wss?):\/\//.test(value)) return;
  const raw = value.match(/^(?:https?|wss?):\/\/([^/\s$?#]+)/)?.[1]?.replace(/\\\./g, ".");
  const host = (raw?.includes("@") ? raw.split("@").at(-1) : raw)?.replace(/:\d+$/, "");
  if (!host || SKIP_HOST.test(host) || /\.(invalid|test)$/.test(host) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host)) return;
  return host.toLowerCase();
}

export function readmeSection(text: string): string {
  const start = text.match(/^##\s+What leaves this machine\b[^\n]*\r?\n/m);
  if (!start || start.index === undefined) return "";
  const rest = text.slice(start.index + start[0].length), next = rest.search(/^##\s+/m);
  return next === -1 ? rest : rest.slice(0, next);
}

const cleanUrl = (u: string) => u.replace(/\/bot[^/]+/, "/bot{token}").split("?")[0];
const namedIn = (section: string, name: string) =>
  new RegExp(`(?<![A-Za-z0-9.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])(?!\\.[A-Za-z0-9])`).test(section);

function nonContactNode(node: ts.Node, source: ts.SourceFile, file: string, host: string): boolean {
  if (NON_CONTACT.some(([p, h]) => p === file && h === host)) return true;
  let cur: ts.Node = ts.isTemplateHead(node) ? node.parent : node;
  while (cur.parent && (ts.isConditionalExpression(cur.parent) || ts.isParenthesizedExpression(cur.parent)
    || ts.isArrayLiteralExpression(cur.parent) || ts.isAsExpression(cur.parent))) cur = cur.parent;
  if (!ts.isPropertyAssignment(cur.parent)) return false;
  if (NON_CONTACT_PROP.has(cur.parent.name.getText(source).replace(/^["']|["']$/g, ""))) return true;
  return ts.isObjectLiteralExpression(cur.parent.parent) && cur.parent.parent.properties.some(
    p => ts.isPropertyAssignment(p) && p.name.getText(source) === "allowed" && p.initializer.kind === ts.SyntaxKind.FalseKeyword);
}

export function scanOutsideAddresses(root: string): ScanResult {
  const contacts = new Map<string, Set<string>>(), unknown: string[] = [];
  const add = (name: string, file: string, line: number, call: string) =>
    (contacts.get(name) ?? contacts.set(name, new Set()).get(name)!).add(`${file}:${line} (${call})`);
  const scanShell = (file: string, text: string) => text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trimStart();
    if (!line || line.startsWith("#")) return;
    let sawUrl = false;
    for (const m of line.matchAll(/(?:https?|wss?):\/\/[^\s"'`)\\}]+/g)) {
      const host = extractHost(m[0]);
      if (host) { sawUrl = true; add(host, file, idx + 1, `URL ${cleanUrl(m[0])}`); }
    }
    for (const [pattern, name] of SHELL_CLIS) if (pattern.test(line)) add(name, file, idx + 1, pattern.source);
    if (!sawUrl && /\b(?:curl|wget)\b/.test(line)) unknown.push(`${file}:${idx + 1} (shell HTTP; classify its destination)`);
  });
  const scanTs = (file: string, text: string) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const calls: { line: number; callee: string; first: string; call: string; start: string }[] = [];
    let fileHasLiteral = false;
    const walk = (node: ts.Node) => {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
        const host = extractHost(node.text);
        if (host && !nonContactNode(node, source, file, host)) {
          fileHasLiteral = true;
          const literal = ts.isTemplateHead(node) && ts.isTemplateExpression(node.parent) ? node.parent.getText(source).slice(1, -1) : node.text;
          add(host, file, line, `URL ${cleanUrl(literal)}`);
        }
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression.getText(source), literal = node.arguments?.[0], first = literal?.getText(source) ?? "";
        const start = literal && (ts.isStringLiteralLike(literal) || ts.isTemplateExpression(literal))
          ? ts.isTemplateExpression(literal) ? literal.head.text : literal.text : "";
        calls.push({ line, callee, first, call: `${callee}(${first})`, start });
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
    for (const { line, callee, first, call, start } of calls) {
      const matched = DESTINATIONS.filter(([path, pattern]) => path === file && pattern.test(call));
      if (matched.length) { for (const [, , name] of matched) add(name, file, line, callee); continue; }
      const base = callee.replace(/^\([^?]+\?\?\s*|\)$/g, "").replace(/^(?:globalThis|window|net)\./, "");
      if (!NETWORK_CALLS.has(base)) continue;
      const sameFile = fileHasLiteral && !/(?:config|cfg|settings|options|env)\./i.test(first);
      if (extractHost(start) || LOCAL_URL.test(start) || start.startsWith("/") || sameFile || LOCAL.some(([path, pattern]) => path === file && pattern.test(call))) continue;
      unknown.push(`${file}:${line} (${callee}; classify its destination)`);
    }
  };
  const walkDir = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = join(dir, e.name), file = relative(root, full).replaceAll("\\", "/");
      if (e.isDirectory()) walkDir(full);
      else if (!SKIP_FILES.has(file) && !/\.(test|fixture|d)\./.test(e.name)) {
        if (/\.(ts|tsx|js)$/.test(e.name)) scanTs(file, readFileSync(full, "utf8"));
        else if (e.name.endsWith(".sh")) scanShell(file, readFileSync(full, "utf8"));
      }
    }
  };
  walkDir(join(root, "src")); walkDir(join(root, "scripts"));
  return { contacts, unknown };
}

export function checkOutsideAddresses(root: string, readmeText?: string) {
  const readme = readmeText ?? (existsSync(join(root, "README.md")) ? readFileSync(join(root, "README.md"), "utf8") : "");
  const result = scanOutsideAddresses(root), section = readmeSection(readme), problems = [...result.unknown];
  if (!section) problems.push("README.md is missing the '## What leaves this machine' section");
  for (const name of [...result.contacts.keys()].sort((a, b) => a.localeCompare(b)))
    if (section && !namedIn(section, name)) problems.push(`README does not name: ${name}`);
  return { ...result, problems };
}

if (import.meta.main) {
  const { contacts, problems } = checkOutsideAddresses(resolve(import.meta.dir, ".."));
  for (const [name, places] of [...contacts].sort(([a], [b]) => a.localeCompare(b)))
    console.log(`${name}\n${[...places].map(place => `  ${place}`).join("\n")}`);
  if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1; }
}

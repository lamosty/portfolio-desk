import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

// Require the guard at the assignment itself, rather than trusting names such as UA.
function unguardedHeaders(text: string, file = "sample.ts"): number[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, ts.Expression>();
  const headerBindings = new Set<string>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
    if (ts.isPropertyAssignment(node) && node.name.getText(source).replace(/["']/g, "").toLowerCase() === "headers" && ts.isIdentifier(node.initializer)) headerBindings.add(node.initializer.text);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const literal = (node: ts.Node | undefined, seen = new Set<string>()): string | undefined => {
    if (!node) return;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isComputedPropertyName(node)) return literal(node.expression, seen);
    if (ts.isIdentifier(node) && constants.has(node.text) && !seen.has(node.text)) { seen.add(node.text); return literal(constants.get(node.text), seen); }
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = literal(node.left, seen), right = literal(node.right, seen);
      if (left !== undefined && right !== undefined) return left + right;
    }
  };
  const identity = (name: string | undefined) => !!name && /^(?:user-agent|from)$|contact|label/i.test(name);
  const headerContext = (node: ts.Node): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isPropertyAssignment(parent) && literal(parent.name)?.toLowerCase() === "headers") return true;
      if (ts.isBinaryExpression(parent) && /(?:\.headers|\[["']headers["']\])$/i.test(parent.left.getText(source))) return true;
      if (ts.isVariableDeclaration(parent) && (/headers/i.test(parent.name.getText(source)) || headerBindings.has(parent.name.getText(source)))) return true;
      if (ts.isNewExpression(parent) && parent.expression.getText(source) === "Headers") return true;
      if (ts.isFunctionLike(parent)) break;
    }
    return false;
  };
  const violations: number[] = [];
  const check = (key: ts.Node | undefined, value: ts.Node | undefined, node: ts.Node, header = false) => {
    const name = literal(key);
    if (!(identity(name) && (header || /^user-agent$/i.test(name!) || name === "From"))) return;
    if (value && ts.isCallExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === "outboundIdentity") return;
    violations.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
  };
  const visit = (node: ts.Node) => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) && !file.endsWith("/data/outbound-identity.ts")) && node.name?.getText(source) === "outboundIdentity")
      violations.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    if (ts.isPropertyAssignment(node)) check(node.name, node.initializer, node, headerContext(node));
    if (ts.isShorthandPropertyAssignment(node)) check(node.name, undefined, node, headerContext(node));
    if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) check(node.name, undefined, node, headerContext(node));
    if (ts.isArrayLiteralExpression(node) && node.elements.length === 2) check(node.elements[0], node.elements[1], node, true);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(set|append)(Header)?$/i.test(node.expression.name.text))
      check(node.arguments[0], node.arguments[1], node, true);
    if (ts.isCallExpression(node) && ts.isElementAccessExpression(node.expression) && /^(set|append)(Header)?$/i.test(literal(node.expression.argumentExpression) ?? ""))
      check(node.arguments[0], node.arguments[1], node, true);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isElementAccessExpression(node.left)) check(node.left.argumentExpression, node.right, node, /headers/i.test(node.left.expression.getText(source)));
      if (ts.isPropertyAccessExpression(node.left)) check(node.left.name, node.right, node, /headers/i.test(node.left.expression.getText(source)));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

test("static header check rejects unguarded object, tuple, mutation and computed forms", () => {
  for (const code of [
    'fetch(url, {headers: {"User-Agent": ua}})',
    'fetch(url, {headers: {from: contact}})',
    'const headers = new Headers([["uSeR-aGeNt", ua]])',
    'headers.set("From", value)', 'headers.append("User-Agent", value)',
    'headers["set"]("User-Agent", value)',
    'request.setHeader("User-Agent", value)', 'options.headers = {from: value}',
    'headers["User-Agent"] = value', 'headers.From = value',
    'const key = "User-" + "Agent"; const headers = {[key]: value}',
    'fetch(url, {headers: {"X-Contact": value, "X-Label": value}})',
    'const identity = {from: value}; fetch(url, {headers: identity})',
    'function request(outboundIdentity) { return {"User-Agent": outboundIdentity(value)}; }',
    'fetch(url, {headers: {get "User-Agent"() {return value}}})',
  ]) expect(unguardedHeaders(code).length, code).toBeGreaterThan(0);
  expect(unguardedHeaders('fetch(url, {headers: {"User-Agent": outboundIdentity(ua, "test")}})')).toEqual([]);
});

test("every identifying header in src and scripts goes directly through outboundIdentity", () => {
  const root = join(import.meta.dir, "..");
  const failures: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.isFile()) continue;
      const text = readFileSync(path, "utf8");
      if (/\.[cm]?[jt]sx?$/.test(path)) {
        const lines = unguardedHeaders(text, path);
        failures.push(...lines.map(line => `${relative(root, path)}:${line}`));
        if (/\boutboundIdentity\s*\(/.test(text) && !path.endsWith("/outbound-identity.ts"))
          expect(text, relative(root, path)).toMatch(/import\s*\{[^}]*\boutboundIdentity\b[^}]*\}\s*from\s*["'][^"']*\/outbound-identity["']/);
      } else if (/user-agent|\bfrom\s*:|(?:curl|wget)\b[^\n]*(?:\s-A\s|--user-agent|--from)/i.test(text)) {
        // Shell/other languages cannot bypass the TypeScript guard with raw headers.
        failures.push(relative(root, path));
      }
    }
  };
  walk(join(root, "src")); walk(join(root, "scripts"));
  expect(failures).toEqual([]);
});

import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// The macro store, its sources and its collector are a plain data job: no module they load,
// directly or through others, may be able to send to the owner's phone or the board.
const root = join(import.meta.dir, "..");
const senders = [...readdirSync(join(root, "src")).filter(f => /^telegram.*\.ts$/.test(f)).map(f => `src/${f}`), "src/coplora-client.ts", "src/level-notify.ts", "src/orders-telegram.ts", "src/price-watch-runner.ts"];

function localImports(entries: string[]) {
  const transpiler = new Bun.Transpiler({ loader: "ts" }), parent = new Map<string, string | undefined>(entries.map(e => [resolve(root, e), undefined]));
  const queue = [...parent.keys()];
  while (queue.length) {
    const file = queue.shift()!;
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (!path.startsWith(".")) continue;
      const base = resolve(dirname(file), path), target = [base, `${base}.ts`, join(base, "index.ts")].find(c => c.endsWith(".ts") && existsSync(c));
      if (!target) throw new Error(`Unresolved import ${path} in ${relative(root, file)}`);
      if (!parent.has(target)) { parent.set(target, file); queue.push(target); }
    }
  }
  return parent;
}

test("the macro store, sources and collector reach no phone or board sender", () => {
  const reached = localImports(["src/data/macro-series.ts", "src/data/macro-sources.ts", "scripts/collect-macro-series.ts"]);
  expect(reached.has(resolve(root, "src/data/yahoo-chart.ts"))).toBe(true);
  const chain = (file: string) => { const out = [file]; for (let p = reached.get(file); p; p = reached.get(p)) out.push(p); return out.reverse().map(f => relative(root, f)).join(" -> "); };
  expect(senders.flatMap(s => reached.has(resolve(root, s)) ? [chain(resolve(root, s))] : [])).toEqual([]);
  expect(senders.filter(s => existsSync(join(root, s)))).toEqual(senders);
});

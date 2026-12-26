import { expect, test } from "bun:test";
import { partsFor, resultPart } from "../src/result-parts";

const SIZE = 32_000;
const CODEX = "codex-mcp-client";

function allParts(first: string) {
  const id = /\(id (r\d+)\)/.exec(first)?.[1];
  const count = Number(/^Part 1 of (\d+)/.exec(first)?.[1]);
  expect(id).toBeDefined();
  const parts = [first];
  for (let k = 2; k <= count; k++) parts.push(resultPart(id!, k));
  for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(SIZE);
  return { id: id!, parts, fragments: parts.map(part => part.slice(part.indexOf("\n") + 1)) };
}

test("a text that fits, or a client outside the table, comes back unchanged and nothing is stored", () => {
  const small = JSON.stringify({ a: 1, b: "two" });
  expect(partsFor(CODEX, small)).toBe(small);
  const large = JSON.stringify({ text: "x".repeat(100_000) });
  expect(partsFor("desk-test", large)).toBe(large);
  expect(partsFor(undefined, large)).toBe(large);
  const next = partsFor(CODEX, large);
  expect(next.startsWith("Part 1 of ")).toBe(true);
  // Only the last call stored anything, so its id is the first one issued.
  expect(next).toContain("(id r1)");
});

test("an object with many fields splits between top-level fields and names the fields by part", () => {
  const data: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) data[`field${i}`] = { note: `Fictional row ${i} `.repeat(150), n: i };
  const text = JSON.stringify(data);
  const first = partsFor(CODEX, text);
  const { id, parts, fragments } = allParts(first);
  expect(parts.length).toBeGreaterThan(2);
  expect(fragments.join("")).toBe(text);
  for (const fragment of fragments.slice(1)) expect(fragment).toMatch(/^"field\d+":/);
  const fieldsLine = /Fields by part: (.*)\.$/m.exec(first)![1]!;
  const listed = fieldsLine.split("; ").map(entry => entry.replace(/^\d+: /, "").split(", "));
  expect(listed.flat()).toEqual(Object.keys(data));
  fragments.forEach((fragment, i) => expect(listed[i]![0] && fragment.includes(`"${listed[i]![0]}":`)).toBeTruthy());
  expect(first).toContain(`call this server's result_part tool with id "${id}" and part 2, then each part up to ${parts.length}.`);
  expect(parts[1]!.split("\n")[0]).toBe(`Part 2 of ${parts.length} (id ${id}). Next: result_part with id "${id}" and part 3.`);
  expect(parts.at(-1)!.split("\n")[0]).toBe(`Part ${parts.length} of ${parts.length} (id ${id}). This is the last part.`);
});

test("one field larger than a part is cut after a line break, keeping multi-byte characters whole", () => {
  const line = "Fictional line with č, 株 and 🚀 inside, and a comma\n";
  const text = JSON.stringify({ head: 1, body: line.repeat(2_500), tail: "end" });
  const { fragments } = allParts(partsFor(CODEX, text));
  expect(fragments.length).toBeGreaterThan(3);
  expect(fragments.join("")).toBe(text);
  // Every cut inside the long string falls right after an escaped line break.
  for (const fragment of fragments.slice(0, -1)) if (fragment.includes("Fictional line")) expect(fragment.endsWith("\\n")).toBe(true);
});

test("a top-level array and a bare long string also split and rejoin", () => {
  const array = JSON.stringify(Array.from({ length: 3_000 }, (_, i) => ({ id: i, label: `Fictional item ${i} é` })));
  const fromArray = allParts(partsFor(CODEX, array));
  expect(fromArray.fragments.join("")).toBe(array);
  expect(fromArray.parts[0]).not.toContain("Fields by part");
  for (const fragment of fromArray.fragments.slice(1)) expect(fragment).toMatch(/^\{"id":\d+,/);

  const bare = JSON.stringify("🚀č".repeat(30_000));
  const fromString = allParts(partsFor(CODEX, bare));
  expect(fromString.fragments.join("")).toBe(bare);
  expect(JSON.parse(fromString.fragments.join(""))).toBe("🚀č".repeat(30_000));
});

test("the store keeps the last 8 split results", () => {
  const big = (n: number) => JSON.stringify({ n, text: "y".repeat(70_000) });
  const oldest = allParts(partsFor(CODEX, big(0)));
  expect(resultPart(oldest.id, 2)).toBe(oldest.parts[1]!);
  for (let i = 1; i <= 8; i++) partsFor(CODEX, big(i));
  expect(() => resultPart(oldest.id, 2)).toThrow("No such part. Call the original tool again for a fresh result.");
  const newest = allParts(partsFor(CODEX, big(9)));
  expect(() => resultPart(newest.id, newest.parts.length + 1)).toThrow("No such part.");
  expect(() => resultPart("r999", 2)).toThrow("No such part.");
});

// Large tool results for clients that drop the middle of a long reply. The reply carries part 1
// and the result_part tool returns the rest, all cut from one stored snapshot of the result.

// Part size in UTF-8 bytes, header included, by the client name sent in the MCP handshake.
const PART_SIZES: Record<string, number> = {
  // Bound each part below the client's truncation threshold so the middle of a result remains readable.
  "codex-mcp-client": 32_000,
};

const KEPT_RESULTS = 8;
const store = new Map<string, string[]>();
let counter = 0;

type Scan = {
  bytes: Float64Array; // bytes[i] = UTF-8 bytes of text.slice(0, i)
  unitEnds: number[]; // ends of top-level fields or elements; the last is text.length
  keys: { at: number; name: string }[]; // top-level object keys with their start index
  unsafe: Uint8Array; // 1 where a cut before index i would split an escape or a surrogate pair
  newlineEnds: Uint8Array; // 1 right after an escaped line break
  commaEnds: Uint8Array; // 1 right after a comma
};

function scan(text: string): Scan {
  const n = text.length;
  const bytes = new Float64Array(n + 1);
  const unsafe = new Uint8Array(n + 1);
  const newlineEnds = new Uint8Array(n + 1);
  const commaEnds = new Uint8Array(n + 1);
  const unitEnds: number[] = [];
  const keys: { at: number; name: string }[] = [];
  const top = text[0];
  const container = top === "{" || top === "[" ? top : null;
  let depth = 0, inString = false, keyNext = container === "{";
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    const high = c >= 0xd800 && c <= 0xdbff && i + 1 < n && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
    const low = (c & 0xfc00) === 0xdc00 && i > 0 && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800;
    bytes[i + 1] = bytes[i]! + (c < 0x80 ? 1 : c < 0x800 ? 2 : high ? 4 : low ? 0 : 3);
    if (high) unsafe[i + 1] = 1;
    if (inString) {
      if (c === 0x5c) {
        const len = text[i + 1] === "u" ? 6 : 2;
        for (let k = i + 1; k < i + len && k <= n; k++) unsafe[k] = 1;
        if (text[i + 1] === "n") newlineEnds[i + 2] = 1;
        for (let k = i + 1; k < i + len && k < n; k++) bytes[k + 1] = bytes[k]! + 1;
        i += len - 1;
        continue;
      }
      if (c === 0x22) inString = false;
      if (c === 0x2c) commaEnds[i + 1] = 1;
      continue;
    }
    if (c === 0x22) {
      if (container === "{" && depth === 1 && keyNext) {
        const end = keyEnd(text, i);
        keys.push({ at: i, name: JSON.parse(text.slice(i, end)) as string });
        keyNext = false;
      }
      inString = true;
    } else if (c === 0x7b || c === 0x5b) depth++;
    else if (c === 0x7d || c === 0x5d) depth--;
    else if (c === 0x2c) {
      commaEnds[i + 1] = 1;
      if (container && depth === 1) { unitEnds.push(i + 1); keyNext = container === "{"; }
    }
  }
  unitEnds.push(n);
  return { bytes, unitEnds, keys, unsafe, newlineEnds, commaEnds };
}

function keyEnd(text: string, start: number) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i + 1;
  }
  return text.length;
}

// Cuts text into fragments that join back to it exactly: whole top-level fields or elements
// packed greedily, and a field too large for a part cut after its last escaped line break,
// else its last comma, else at the limit.
function split(text: string, s: Scan, firstBudget: number, restBudget: number) {
  const fragments: string[] = [];
  let start = 0, unitStart = 0;
  const budget = () => (fragments.length === 0 ? firstBudget : restBudget);
  const size = (a: number, b: number) => s.bytes[b]! - s.bytes[a]!;
  const close = (end: number) => { fragments.push(text.slice(start, end)); start = end; };
  for (const unitEnd of s.unitEnds) {
    if (size(start, unitEnd) > budget() && start < unitStart) close(unitStart);
    while (size(start, unitEnd) > budget()) close(cutPoint(s, start, unitEnd, budget()));
    unitStart = unitEnd;
  }
  if (start < text.length || fragments.length === 0) close(text.length);
  const fieldsByPart = s.keys.length ? fragments.map(() => [] as string[]) : null;
  if (fieldsByPart) {
    let part = 0, partEnd = fragments[0]!.length;
    for (const key of s.keys) {
      while (key.at >= partEnd) partEnd += fragments[++part]!.length;
      fieldsByPart[part]!.push(key.name);
    }
  }
  return { fragments, fieldsByPart };
}

function cutPoint(s: Scan, start: number, end: number, budget: number) {
  let lo = start, hi = end;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (s.bytes[mid]! - s.bytes[start]! <= budget) lo = mid;
    else hi = mid - 1;
  }
  const limit = lo;
  for (const marks of [s.newlineEnds, s.commaEnds])
    for (let i = limit; i > start; i--) if (marks[i] && !s.unsafe[i]) return i;
  for (let i = limit; i > start; i--) if (!s.unsafe[i]) return i;
  throw new Error("Result part size is too small to split this result.");
}

function headers(id: string, count: number, fieldsByPart: string[][] | null) {
  return Array.from({ length: count }, (_, i) => {
    const k = i + 1;
    if (k > 1) return `Part ${k} of ${count} (id ${id}). ${k < count ? `Next: result_part with id "${id}" and part ${k + 1}.` : "This is the last part."}`;
    const rest = count > 2 ? `, then each part up to ${count}` : "";
    const fields = fieldsByPart
      ? ` Fields by part: ${fieldsByPart.flatMap((names, p) => (names.length ? [`${p + 1}: ${names.join(", ")}`] : [])).join("; ")}.`
      : "";
    return `Part 1 of ${count} of a result too large for one reply (id ${id}). Before you answer, call this server's result_part tool with id "${id}" and part 2${rest}. Joined in order, the parts are one JSON text.${fields}`;
  });
}

// The text unchanged for clients outside the table or when it fits one part; otherwise part 1.
export function partsFor(clientName: string | undefined, text: string): string {
  const partSize = clientName === undefined ? undefined : PART_SIZES[clientName];
  if (!partSize || typeof text !== "string" || Buffer.byteLength(text) <= partSize) return text;
  const id = `r${counter + 1}`;
  const s = scan(text);
  // Headers depend on the part count and the field list, so shrink the budgets until every part fits.
  let first = partSize - 512, rest = partSize - 128;
  for (;;) {
    const { fragments, fieldsByPart } = split(text, s, first, rest);
    const heads = headers(id, fragments.length, fieldsByPart);
    const parts = fragments.map((fragment, i) => `${heads[i]}\n${fragment}`);
    if (parts.every(part => Buffer.byteLength(part) <= partSize)) {
      counter++;
      store.set(id, parts);
      if (store.size > KEPT_RESULTS) store.delete(store.keys().next().value!);
      return parts[0]!;
    }
    first = Math.min(first, partSize - Buffer.byteLength(heads[0]!) - 1);
    rest = Math.min(rest, partSize - Math.max(...heads.slice(1).map(h => Buffer.byteLength(h))) - 1);
    if (first < 1 || rest < 1) throw new Error("Result headers leave no room for the result.");
  }
}

export function resultPart(id: string, part: number): string {
  const found = store.get(id)?.[part - 1];
  if (found === undefined || part < 2) throw new Error("No such part. Call the original tool again for a fresh result.");
  return found;
}

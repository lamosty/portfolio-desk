import { SaxesParser } from "saxes";

export type EvidenceContext = { id: string; cik: string; start?: string; end: string; dimensions: Record<string, string> };
export type EvidenceFact = { concept: string; context: string; unit?: string; value: number | string; decimals?: number; nil: boolean };
export type EvidenceMeasure = { namespace: string; name: string };
export type EvidenceUnit = { kind: "product" | "divide"; numerator: EvidenceMeasure[]; denominator: EvidenceMeasure[] };
export type EvidenceDocument = { contexts: Record<string, EvidenceContext>; units: Record<string, EvidenceUnit>; facts: EvidenceFact[] };
const XBRLI = "http://www.xbrl.org/2003/instance";
const date = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s).toISOString().slice(0, 10) === s;

/** Complete extracted instance only: unsupported inline transformations are not guessed. */
export function parseInstance(text: string, options: { acceptFact?: (concept: string, unit?: string) => boolean } = {}): EvidenceDocument {
  const result: EvidenceDocument = { contexts: {}, units: {}, facts: [] };
  const parser = new SaxesParser({ xmlns: true });
  let context: Partial<EvidenceContext> | undefined;
  let unit: (EvidenceUnit & { id: string; depth: number; numeratorSeen: boolean; denominatorSeen: boolean }) | undefined;
  let fact: { concept: string; context: string; unit?: string; nil: boolean; decimals?: number } | undefined;
  let factText = "", depth = 0, factDepth = 0, nodes = 0, root = false;
  const stack: { name: string; text: string; member?: string }[] = [];
  parser.on("doctype", () => { throw new Error("SEC evidence DTD refused"); });
  parser.on("opentag", tag => {
    if (++nodes > 100_000 || ++depth > 80) throw new Error("SEC evidence node limit");
    if (depth === 1) { if (tag.uri !== XBRLI || tag.local !== "xbrl") throw new Error("Complete extracted XBRL required"); root = true; }
    const attrs = Object.fromEntries(Object.values(tag.attributes).map(a => [a.name, a.value]));
    stack.push({ name: tag.local, text: "", ...(attrs.dimension ? { member: attrs.dimension } : {}) });
    if (tag.uri === XBRLI && tag.local === "identifier" && !/^https?:\/\/www\.sec\.gov\/CIK$/.test(attrs.scheme ?? "")) throw new Error("Unsupported entity identifier");
    if (tag.uri === XBRLI && tag.local === "context") {
      if (!attrs.id || result.contexts[attrs.id]) throw new Error("Duplicate context");
      context = { id: attrs.id, dimensions: {} };
    }
    if (tag.uri === XBRLI && tag.local === "unit") {
      if (unit || !attrs.id || result.units[attrs.id]) throw new Error("Duplicate or nested unit");
      unit = { id: attrs.id, depth, kind: "product", numerator: [], denominator: [], numeratorSeen: false, denominatorSeen: false };
    }
    if (unit && tag.uri === XBRLI && tag.local === "divide") {
      if (depth !== unit.depth + 1 || unit.kind === "divide" || unit.numerator.length) throw new Error("Invalid unit divide");
      unit.kind = "divide";
    }
    if (unit && tag.uri === XBRLI && ["unitNumerator", "unitDenominator"].includes(tag.local)) {
      if (unit.kind !== "divide" || depth !== unit.depth + 2 || stack.at(-2)?.name !== "divide") throw new Error("Invalid divided unit shape");
      if (tag.local === "unitNumerator") {
        if (unit.numeratorSeen || unit.denominatorSeen) throw new Error("Duplicate/out-of-order numerator");
        unit.numeratorSeen = true;
      } else {
        if (!unit.numeratorSeen || unit.denominatorSeen) throw new Error("Duplicate/out-of-order denominator");
        unit.denominatorSeen = true;
      }
    }
    if (attrs.contextRef && !context && !unit) {
      if (attrs.scale || attrs.sign || attrs.format) throw new Error("Unsupported transformed fact");
      if (fact || result.facts.length >= 20_000) throw new Error("SEC fact limit");
      const taxonomy = /^https?:\/\/xbrl\.sec\.gov\/dei\/\d{4}/.test(tag.uri) ? "dei"
        : /^https?:\/\/fasb\.org\/us-gaap\/\d{4}/.test(tag.uri) ? "us-gaap" : `unsupported:${tag.uri}`;
      // A compact filing reader can skip unrelated large narrative facts while
      // retaining the same validated contexts and units. Full evidence reads
      // keep their existing parser and size policy.
      if (options.acceptFact && !options.acceptFact(`${taxonomy}:${tag.local}`, attrs.unitRef)) return;
      fact = { concept: `${taxonomy}:${tag.local}`, context: attrs.contextRef, unit: attrs.unitRef,
        nil: Object.values(tag.attributes).some(a => a.uri === "http://www.w3.org/2001/XMLSchema-instance" && a.local === "nil" && /^(true|1)$/.test(a.value)),
        ...(attrs.decimals && /^-?\d+$/.test(attrs.decimals) ? { decimals: Number(attrs.decimals) } : {}) };
      factText = ""; factDepth = depth;
    }
  });
  const textValue = (t: string) => {
    if (stack.length) stack.at(-1)!.text += t;
    if (fact) { factText += t; if (factText.length > 512_000) throw new Error("SEC fact text limit"); }
  };
  parser.on("text", textValue);
  parser.on("cdata", textValue); // Text-block disclosures must not disappear in CDATA.
  parser.on("closetag", tag => {
    const top = stack.pop()!;
    if (context) {
      if (tag.local === "identifier") context.cik = top.text.trim().replace(/^0+/, "");
      if (tag.local === "instant" || tag.local === "endDate") context.end = top.text.trim();
      if (tag.local === "startDate") context.start = top.text.trim();
      if (tag.local === "explicitMember" || tag.local === "typedMember") {
        if (!top.member || context.dimensions![top.member]) throw new Error("Ambiguous context dimension");
        context.dimensions![top.member] = top.text.trim() || "unsupported";
      }
      if (tag.uri === XBRLI && tag.local === "context") {
        if (!context.id || !context.cik || !/^\d{1,10}$/.test(context.cik) || !context.end || !date(context.end) || context.start && (!date(context.start) || context.start > context.end)) throw new Error("Invalid context");
        result.contexts[context.id] = context as EvidenceContext; context = undefined;
      }
    }
    if (unit && tag.uri === XBRLI && tag.local === "measure") {
      const prefix = top.text.trim().split(":");
      const namespace = prefix.length === 2 ? parser.resolve(prefix[0]!) : parser.resolve("");
      const name = prefix.length === 2 ? prefix[1]! : prefix[0]!;
      if (!namespace || prefix.length > 2 || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) || namespace === XBRLI && !["shares", "pure"].includes(name) || namespace === "http://www.xbrl.org/2003/iso4217" && !/^[A-Z]{3}$/.test(name)) throw new Error("Invalid unit measure");
      const parent = stack.at(-1)?.name;
      if (unit.kind === "product" && parent === "unit") unit.numerator.push({ namespace, name });
      else if (unit.kind === "divide" && parent === "unitNumerator") unit.numerator.push({ namespace, name });
      else if (unit.kind === "divide" && parent === "unitDenominator") unit.denominator.push({ namespace, name });
      else throw new Error("Invalid unit measure position");
    }
    if (tag.uri === XBRLI && tag.local === "unit") {
      if (!unit || !unit.numerator.length || unit.kind === "divide" && (!unit.numeratorSeen || !unit.denominatorSeen || !unit.denominator.length || unit.numerator.some(n => unit!.denominator.some(d => d.namespace === n.namespace && d.name === n.name)))) throw new Error("Invalid complete unit");
      result.units[unit.id] = { kind: unit.kind, numerator: unit.numerator, denominator: unit.denominator }; unit = undefined;
    }
    if (fact && depth === factDepth) {
      const t = factText.trim(), n = Number(t);
      if (fact.unit && !fact.nil && (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(t) || !Number.isFinite(n))) throw new Error("Invalid numeric fact");
      result.facts.push({ ...fact, value: fact.unit && !fact.nil ? n : t }); fact = undefined;
    }
    depth--;
  });
  parser.write(text).close();
  if (!root || depth || fact || !Object.keys(result.contexts).length || result.facts.some(f => !result.contexts[f.context] || f.unit && !result.units[f.unit])) throw new Error("Incomplete XBRL instance");
  return result;
}

// Importing the pure parser does not install a listener in the MCP/main process.
if (!Bun.isMainThread) self.onmessage = event => {
  try {
    const { text, kind } = event.data;
    if (typeof text !== "string" || Buffer.byteLength(text) > 8 * 1024 * 1024) throw new Error("Parser input limit");
    const value = kind === "xml" ? parseInstance(text) : JSON.parse(text);
    const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }]; let nodes = 0;
    while (pending.length) {
      const item = pending.pop()!;
      if (++nodes > 500_000 || item.depth > 80 || typeof item.value === "string" && Buffer.byteLength(item.value) > 8 * 1024 * 1024) throw new Error("Parser output limit");
      if (item.value && typeof item.value === "object") {
        const values = Object.values(item.value);
        if (values.length + pending.length > 500_000) throw new Error("Parser output limit");
        for (const v of values) pending.push({ value: v, depth: item.depth + 1 });
      }
    }
    self.postMessage({ ok: true, value });
  } catch { self.postMessage({ ok: false, reason: "SEC evidence parse unavailable" }); }
};

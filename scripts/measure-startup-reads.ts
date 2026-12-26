import { readFileSync } from "node:fs";

const bytes = (value: unknown) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value) ?? "");
const textOf = (value: any): string => typeof value === "string" ? value : Array.isArray(value)
  ? value.filter(v => v?.type === "text").map(v => v.text ?? "").join("\n") : "";
function category(name: string, input: any) {
  if (/whats_new$/.test(name)) return "whats_new";
  if (/read_notes$/.test(name)) return input?.detail || input?.query ? "selected_notes" : "note_inventory";
  const path = String(input?.file_path ?? input?.path ?? ""), command = name === "Bash" ? String(input?.command ?? "") : "";
  if (/(?:^|\/)book\//.test(path) || /\bbook\b/.test(command)) return "book_files";
  if (/ownerContext/.test(command)) return "owner_context";
  if (/(?:^|\/)jobs\//.test(path) || /\bjobs\//.test(command)) return "job_briefs";
  if (/AGENTS\.md|README/.test(path + command)) return "instructions";
  return "other_tools";
}

/** Measure only observed transcript content. Provider input includes cached context and
 * tool definitions; summing it is repeated model input, not unique downloaded text.
 * Assistant fragments share an id, so count each model step and tool call once.
 * Never emit prompts, commands, result bodies or arbitrary tool arguments. */
export function measureStartupReads(source: string, limit = 10, readSpill?: (path: string) => string | undefined) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Positive integer step limit required.");
  const steps = new Map<string, { at: string; usage: any }>(), calls = new Map<string, any>(), results = new Map<string, any>();
  let initialPromptBytes = 0, startedAt: string | null = null;
  for (const line of source.split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line), m = r.message;
    if (!m) continue;
    if (r.type === "assistant") {
      const id = m.id ?? r.uuid;
      if (!steps.has(id)) steps.set(id, { at: r.timestamp, usage: m.usage ?? {} });
      for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "tool_use" && !calls.has(b.id))
        calls.set(b.id, { step: [...steps.keys()].indexOf(id) + 1, tool: b.name, category: category(b.name, b.input),
          ...(b.name?.endsWith("whats_new") ? { request: { peek: b.input?.peek === true, detail: b.input?.detail === true } } : {}) });
    } else if (r.type === "user") {
      const content = m.content;
      if (!startedAt && textOf(content)) { startedAt = r.timestamp; initialPromptBytes = bytes(textOf(content)); }
      for (const b of Array.isArray(content) ? content : []) if (b.type === "tool_result" && !results.has(b.tool_use_id))
        {
          const body = textOf(b.content), spill = body.match(/\/[^\s<>"']*\/tool-results\/[^\s<>"']+\.(?:json|txt)/)?.[0];
          let saved: { envelopeBytes: number; payloadBytes: number } | undefined;
          if (spill && readSpill) try {
            const raw = readSpill(spill);
            if (raw !== undefined) {
              let payload = JSON.parse(raw);
              if (Array.isArray(payload)) payload = JSON.parse(textOf(payload));
              else if (Array.isArray(payload?.content)) payload = JSON.parse(textOf(payload.content));
              saved = { envelopeBytes: bytes(raw), payloadBytes: bytes(payload) };
            }
          } catch { /* A missing/unparseable saved result remains unmeasured. */ }
          results.set(b.tool_use_id, { bytes: bytes(body), error: b.is_error === true, ...(saved ? { savedResult: saved } : {}) });
        }
    }
  }
  const rows = [...calls].map(([id, c], index) => ({ call: index + 1, ...c, ...(results.get(id) ?? { bytes: 0, missingResult: true }) }));
  const summarize = (selected: typeof rows) => ({ calls: selected.length, resultBytes: selected.reduce((n, r) => n + r.bytes, 0),
    byCategory: Object.fromEntries([...new Set(selected.map(r => r.category))].map(category => {
      const rs = selected.filter(r => r.category === category); return [category, { calls: rs.length, bytes: rs.reduce((n, r) => n + r.bytes, 0) }]; })), rows: selected });
  const usages = [...steps.values()].slice(0, limit).map(s => Number(s.usage.input_tokens ?? 0) + Number(s.usage.cache_creation_input_tokens ?? 0) + Number(s.usage.cache_read_input_tokens ?? 0));
  const usageSummary = (values: number[]) => ({ first: values[0] ?? null, peak: values.length ? Math.max(...values) : null, cumulative: values.reduce((a, b) => a + b, 0) });
  const firstCalls = rows.slice(0, limit), lastCallStep = firstCalls.at(-1)?.step ?? 0;
  return { startedAt, initialPromptBytes, limit, firstToolCalls: { ...summarize(firstCalls), providerInputTokens: usageSummary(usages.slice(0, lastCallStep)) }, firstModelSteps: { ...summarize(rows.filter(r => r.step <= limit)),
    observedSteps: usages.length, providerInputTokens: usageSummary(usages) },
    method: "UTF-8 text bytes actually present in tool_result content, no result envelopes or inferred attachments. First model steps deduplicate assistant message ids. Provider input is reported input plus cache creation/read, counted once per step; it includes repeated context and definitions, not a unique-text token count." };
}
if (import.meta.main) {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error("Usage: bun scripts/measure-startup-reads.ts <Claude transcript.jsonl> [...]");
  console.log(JSON.stringify(files.map(file => ({ transcript: file, ...measureStartupReads(readFileSync(file, "utf8"), 10, path => {
    const allowed = file.replace(/\.jsonl$/, "") + "/tool-results/";
    return path.startsWith(allowed) && !path.slice(allowed.length).includes("/") ? readFileSync(path, "utf8") : undefined;
  }) })), null, 2));
}

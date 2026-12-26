import { expect, test } from "bun:test";
import { measureStartupReads } from "../scripts/measure-startup-reads";

test("startup measurement counts UTF-8 results once across assistant fragments and parallel calls", () => {
  const assistant = (content: any[]) => ({ type: "assistant", timestamp: "2026-11-03T05:00:01Z", message: {
    id: "step-one", usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5 }, content } });
  const rows = [
    { type: "user", timestamp: "2026-11-03T05:00:00Z", message: { content: "Run the job." } },
    assistant([{ type: "tool_use", id: "a", name: "mcp__desk__whats_new", input: { peek: true } }]),
    assistant([{ type: "tool_use", id: "a", name: "mcp__desk__whats_new", input: { peek: true } },
      { type: "tool_use", id: "b", name: "Read", input: { file_path: "/private/book/portfolio.md" } }]),
    { type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "ž€" }] },
      { type: "tool_result", tool_use_id: "b", content: "abc" }] } },
  ];
  const r = measureStartupReads(rows.map(r => JSON.stringify(r)).join("\n"));
  expect(r.firstModelSteps).toMatchObject({ calls: 2, resultBytes: 8, observedSteps: 1,
    providerInputTokens: { first: 10, peak: 10, cumulative: 10 } });
  expect(r.firstToolCalls.byCategory).toEqual({ whats_new: { calls: 1, bytes: 5 }, book_files: { calls: 1, bytes: 3 } });
  expect(JSON.stringify(r)).not.toContain("/private");
});

test("saved payload bytes stay separate from what the model actually received", () => {
  const path = "/private/tool-results/result.json", preview = `Saved to ${path}`;
  const rows = [
    { type: "assistant", message: { id: "one", content: [{ type: "tool_use", id: "a", name: "mcp__desk__whats_new", input: {} }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: preview }] } },
  ];
  const raw = JSON.stringify([{ type: "text", text: JSON.stringify({ ownerContext: "ž€" }) }]);
  const r = measureStartupReads(rows.map(r => JSON.stringify(r)).join("\n"), 10, p => p === path ? raw : undefined);
  expect(r.firstToolCalls.resultBytes).toBe(Buffer.byteLength(preview));
  expect(r.firstToolCalls.rows[0].savedResult).toEqual({ envelopeBytes: Buffer.byteLength(raw), payloadBytes: Buffer.byteLength(JSON.stringify({ ownerContext: "ž€" })) });
  expect(JSON.stringify(r)).not.toContain("/private");
});

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { secFetch, secIdentificationConfigured } from "../../src/data/sec";
import { main } from "../../scripts/sec-get";

const mode = process.argv[2]!;
const owner = ["invented-owner", "example.invalid"].join("@");
const usable = "oml-desk/1.2 research@example.test";
process.env.OWNER_ADDRESSES = owner;
process.env.SEC_USER_AGENT = mode === "owner" ? `oml-desk/1.2 ${owner}` : mode === "personal" ? `oml-desk/1.2 ${["invented-reader", "gmail.com"].join("@")}` : usable;
if (mode === "placeholder") process.env.SEC_USER_AGENT = "oml-desk/1.2 sample-desk@example.com";
if (mode === "name-only") process.env.SEC_USER_AGENT = "oml-desk/1.2 Invented Reader";
if (mode === "made-up") { delete process.env.SEC_USER_AGENT; process.env.DESK_DEMO = "1"; }
if (mode === "other-public") writeFileSync(join(process.env.DESK_DATA_DIR!, "desk.config.json"), JSON.stringify({ sec: { contact: "other@private.test" } }));
let calls = 0, safe = true, manual = true;
const original = globalThis.fetch;
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  calls++;
  safe &&= new Headers(init?.headers).get("User-Agent") === usable;
  manual &&= init?.redirect === "manual";
  return new Response(new Uint8Array([0, 65, 255]), { status: 200 });
}) as typeof fetch;
const ordinary = () => secFetch("https://data.sec.gov/test");
const bounded = (publicIdentityOnly: boolean) => secFetch("https://www.sec.gov/test", { signal: new AbortController().signal, deadline: Date.now() + 5000, claim() {}, publicIdentityOnly });
try {
  if (mode === "cli") {
    const rejected: boolean[] = [];
    for (const url of ["https://sec.gov.evil.test/a", "https://evilsec.gov/a", "http://sec.gov/a", "https://sec.gov@evil.test/a", "https://example.test/a", "not a URL", "https://sec.gov:8443/a"])
      try { await main([url, process.argv[3]!]); rejected.push(false); } catch { rejected.push(true); }
    const before = calls;
    const status = await main(["https://www.sec.gov/test", process.argv[3]!]);
    console.log(JSON.stringify({ rejected, before, calls, safe, manual, status, bytes: [...await Bun.file(process.argv[3]!).bytes()] }));
  } else if (mode === "made-up") {
    let refused = "";
    try { await ordinary(); } catch (e) { refused = (e as Error).message; }
    console.log(JSON.stringify({ calls, refused }));
  } else if (mode === "safe") {
    await ordinary();
    await bounded(false);
    console.log(JSON.stringify({ calls, safe, configured: secIdentificationConfigured() }));
  } else {
    const messages: string[] = [];
    for (const read of mode.endsWith("-public") ? [() => bounded(true)] : [ordinary, () => bounded(true)])
      try { await read(); messages.push("sent"); } catch (e) { messages.push((e as Error).message); }
    console.log(JSON.stringify({ calls, messages, configured: secIdentificationConfigured(), paused: existsSync(join(process.env.HOME!, ".local", "state", "oml-desk", "http", "sec.gov.json")) }));
  }
} finally { globalThis.fetch = original; }

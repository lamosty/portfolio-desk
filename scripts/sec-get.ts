import { politeExitCode } from "../src/data/polite-http";
import { secFetch } from "../src/data/sec";

export async function main(args = process.argv.slice(2)) {
  const [input, output] = args;
  if (args.length !== 2 || !input || !output) throw new Error("Usage: bun scripts/sec-get.ts <https://...sec.gov/...> <output file>");
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("SEC URL required"); }
  if (url.protocol !== "https:" || !(url.hostname === "sec.gov" || url.hostname.endsWith(".sec.gov")) || url.username || url.password || url.port)
    throw new Error("Only HTTPS sec.gov URLs are allowed");
  // No implicit redirect may take a helper's request outside the permitted hosts.
  const response = await secFetch(url.href, { signal: new AbortController().signal, deadline: Date.now() + 30_000, claim() {} });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    console.log(`Status: ${response.status}; bytes: 0`);
    return politeExitCode();
  }
  const body = new Uint8Array(await response.arrayBuffer());
  await Bun.write(output, body);
  console.log(`Status: ${response.status}; bytes: ${body.byteLength}`);
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (e) {
    // Usage and URL errors carry no request data; show them so a helper can correct its call.
    const usage = e instanceof Error && /^(Usage:|SEC URL required|Only HTTPS)/.test(e.message);
    console.error(usage ? (e as Error).message : "Status: failed; bytes: 0"); process.exitCode = usage ? 2 : politeExitCode();
  }
}

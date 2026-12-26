import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outboundIdentity } from "../src/data/outbound-identity";

const domains = ["gmail.com", "googlemail.com", "outlook.com", "outlook.fr", "hotmail.co.uk", "live.it", "msn.com", "icloud.com", "me.com", "mac.com", "yahoo.co.uk", "proton.me", "protonmail.com", "gmx.de", "web.de", "t-online.de", "orange.fr", "laposte.net", "libero.it", "btinternet.com", "ziggo.nl", "wp.pl", "freemail.hu", "seznam.cz", "azet.sk", "aol.com", "yandex.ru"];
const places = ["SEC_USER_AGENT", "public SEC User-Agent", "SEC User-Agent", "Reddit User-Agent", "level watch User-Agent", "Flex User-Agent", "Flex history User-Agent", "From", "X-Contact", "X-Label"];

test("every personal-mail domain is refused at every identity boundary without echoing it", () => {
  for (const where of places) for (const domain of domains) {
    const address = ["invented-reader", domain].join("@");
    const value = `Example reader <${address.toUpperCase()}>`;
    let message = "";
    try { outboundIdentity(value, where); } catch (e) { message = (e as Error).message; }
    expect(message).toContain(where);
    expect(message).not.toContain(address);
    expect(message).not.toContain(value);
  }
});

test("private owner list is trimmed and case insensitive; generic and corporate identities pass", () => {
  const previous = process.env.OWNER_ADDRESSES;
  const address = ["invented-owner", "example.invalid"].join("@");
  try {
    process.env.OWNER_ADDRESSES = ` , ${address.toUpperCase()}, ${["second-owner", "example.test"].join("@")}, `;
    expect(() => outboundIdentity(`Reader ${address}`, "fixture contact")).toThrow("fixture contact");
    expect(() => outboundIdentity(["second-owner", "example.test"].join("@"), "fixture contact")).toThrow();
    for (const value of ["Mozilla/5.0", `Bun/${Bun.version}`, "oml-desk/0.1 sample-desk@example.com", "Research research@example.test", ["invented-reader", "gmail.com.example.test"].join("@")])
      expect(outboundIdentity(value, "fixture generic")).toBe(value);
  } finally { if (previous === undefined) delete process.env.OWNER_ADDRESSES; else process.env.OWNER_ADDRESSES = previous; }
});

async function probe(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "outbound-identity-"));
  try {
    const child = Bun.spawn([process.execPath, "test/fixtures/outbound-identity-probe.ts", mode, join(dir, "body")], {
      cwd: join(import.meta.dir, ".."), env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, TMPDIR: dir, DESK_DATA_DIR: dir, DESK_ENV_FILE: join(dir, "absent.env"), OML_DIR: join(dir, "absent") }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    return { result: JSON.parse(out.trim().split("\n").at(-1)!), lines: out.trim().split("\n") };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const mode of ["owner", "personal", "placeholder", "name-only"]) test(`SEC reads stop on ${mode} identification before fetch, without printing it`, async () => {
  const { result, lines } = await probe(mode);
  const message = expect.stringContaining("no request was sent, because SEC_USER_AGENT holds no usable contact");
  expect(result).toEqual({ calls: 0, messages: [message, message], configured: false, paused: false });
  expect(lines.join("\n")).not.toContain("@");
});
for (const [mode, state] of [["missing-public", "missing"], ["other-public", "different"]]) test(`a read that sends only the public contact stops when sec.contact is ${state}`, async () => {
  const { result, lines } = await probe(mode!);
  expect(result).toEqual({ calls: 0, messages: [expect.stringContaining("no request was sent, because sec.contact in desk.config.json is missing or is not the address in SEC_USER_AGENT")], configured: true, paused: false });
  expect(lines.join("\n")).not.toContain("@");
});
test("safe configured SEC identity keeps ordinary reads working", async () => {
  expect((await probe("safe")).result).toEqual({ calls: 2, safe: true, configured: true });
});
test("a made-up desk without a contact sends the SEC nothing", async () => {
  expect((await probe("made-up")).result).toEqual({ calls: 0, refused: "SEC EDGAR: a made-up desk without a contact sends no requests." });
});
test("SEC helper refuses other hosts before fetch and writes exact bytes with status-only output", async () => {
  const { result, lines } = await probe("cli");
  expect(result).toEqual({ rejected: Array(7).fill(true), before: 0, calls: 1, safe: true, manual: true, status: 0, bytes: [0, 65, 255] });
  expect(lines[0]).toBe("Status: 200; bytes: 3");
});

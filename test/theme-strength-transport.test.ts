import { expect, test } from "bun:test";

test("the registered MCP tool and real GET handler share complete paged cached rows without reads of accounts, network or writes", async () => {
  const child = Bun.spawn([process.execPath, "test/fixtures/theme-strength-read-probe.ts"], { cwd: `${import.meta.dir}/..`,
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit !== 0 || err) throw new Error(`Theme transport fixture failed (${exit}): ${err}`);
  expect(JSON.parse(out)).toEqual({ registered: true, retryUnchanged: true, sameApi: true, apiStatus: 200, cached: true, summaryPaged: true,
    completeMembers: true, breadthRetained: true, sourcesRetained: true, sameMcp: true, currentDistinct: true, invalidArgs: true, post: 405, foreign: 403,
    noApiWrites: true, noMcpWrites: true, firstIntact: true, malformedUnavailable: true, currentSurvivesBadHistory: true, fetches: 0, accountCalls: 0, brokerCalls: 0 });
}, 20000);

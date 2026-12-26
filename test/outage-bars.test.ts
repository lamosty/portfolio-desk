import { expect, test } from "bun:test";
async function probe(mode: string) {
  const p = Bun.spawn([process.execPath, "test/fixtures/outage-bars-probe.ts", mode], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text(), err = await new Response(p.stderr).text();
  expect(await p.exited).toBe(0); if (err) throw new Error(err); return JSON.parse(out);
}
test("an outage refills beyond 150 without spending the analysts' rolling allowance", async () => {
  const r = await probe("complete");
  expect(r.first.updatedSymbols).toBe(165); expect(r.firstRequests).toBe(165);
  expect(r.first.paidFallback).toMatchObject({ outageMode: true, spent: 165, limit: 2000, deferredSymbols: [] });
  expect(r.beforeAnalyst.usedLast24h).toBe(1); expect(r.collectionCharges).toBe(165);
  expect(r.analystOK).toBe(true); expect(r.afterAnalyst.usedLast24h).toBe(2);
});
test("outage collection preserves the provider reserve plus the full analyst budget", async () => {
  const r = await probe("floor");
  expect(r.firstRequests).toBe(2); expect(r.beforeAnalyst.providerRemaining).toBe(8);
  expect(r.first.paidFallback.deferredSymbols).toHaveLength(163); expect(r.first.newGaps).toEqual([]);
  expect(r.first.summary).toContain("provider reserve and full analyst allowance");
});
test("repeated sweeps and a crashed reservation share the durable 2000-credit provider-day ceiling", async () => {
  const r = await probe("repeat");
  expect(r.firstRequests).toBe(1); expect(r.requests).toBe(1);
  expect(r.first.paidFallback).toMatchObject({ outageMode: true, spent: 1, usedToday: 2000, limitReached: true });
  expect(r.second.paidFallback.spent).toBe(0); expect(r.second.paidFallback.usedToday).toBe(2000);
});
test("a new provider reset window releases the outage ceiling without charging analysts for old collection", async () => {
  const r = await probe("reset");
  expect(r.firstRequests).toBe(165); expect(r.first.paidFallback.usedToday).toBe(165);
  expect(r.beforeAnalyst.usedLast24h).toBe(1);
});
test("a usable broker retains the ordinary 150-credit fallback ceiling even with ample live balance", async () => {
  const r = await probe("normal");
  expect(r.firstRequests).toBe(150); expect(r.beforeAnalyst.usedLast24h).toBe(151);
  expect(r.first.paidFallback).toMatchObject({ outageMode: false, spent: 150, limit: 150 });
});

test("a known provider window cannot bootstrap merely because its balance is absent", async () => {
  const r = await probe("bootstrap");
  expect(r.firstRequests).toBe(0); expect(r.first.paidFallback.usedToday).toBe(1999);
  expect(r.beforeAnalyst.usedLast24h).toBe(1);
});

test("a lost provider balance stops expanded refill and retains its failed request debit", async () => {
  const r = await probe("unknown");
  expect(r.firstRequests).toBe(2); expect(r.beforeAnalyst.providerRemaining).toBeNull();
  expect(r.first.paidFallback).toMatchObject({ outageMode: true, usedToday: 2, reserveReached: true });
  expect(r.beforeAnalyst.usedLast24h).toBe(1);
  expect(r.first.paidFallback.deferredSymbols).toHaveLength(163);
});


test("legacy ordinary collection and subsequent outage sweeps share one 2000-credit ceiling", async () => {
  const r = await probe("prior-sweep");
  expect(r.firstRequests).toBe(1); expect(r.requests).toBe(1);
  expect(r.first.paidFallback.usedToday).toBe(2000); expect(r.second.paidFallback.usedToday).toBe(2000);
  expect(r.beforeAnalyst.usedLast24h).toBe(151);
});

test("an ordinary sweep followed by an outage retains ordinary charging and cannot restart the day ceiling", async () => {
  const r = await probe("transition");
  expect(r.firstRequests).toBe(1); expect(r.requests).toBe(2);
  expect(r.first.paidFallback.outageMode).toBe(false);
  expect(r.second.paidFallback).toMatchObject({ outageMode: true, spent: 1, usedToday: 2000 });
  expect(r.beforeAnalyst.usedLast24h).toBe(2);
});


test("a fresh collector cannot bootstrap past a lost final response in a known provider window", async () => {
  const r = await probe("lost-response");
  expect(r.firstRequests).toBe(1); expect(r.first.paidFallback.usedToday).toBe(2000);
  expect(r.restart.requests).toBe(0); expect(r.restart.first.paidFallback.usedToday).toBe(2000);
  expect(r.restart.beforeAnalyst.providerRemaining).toBeNull();
});

test("a known window with an unknown balance blocks outage retries even below its ceiling", async () => {
  const r = await probe("lost-reserve");
  expect(r.firstRequests).toBe(1); expect(r.first.paidFallback.usedToday).toBe(1999);
  expect(r.restart.requests).toBe(0); expect(r.restart.first.paidFallback.reserveReached).toBe(true);
});

test("a genuinely unknown initial window permits one bootstrap and retains its debit", async () => {
  const r = await probe("first-bootstrap");
  expect(r.firstRequests).toBe(1); expect(r.first.paidFallback).toMatchObject({ outageMode: true, usedToday: 1 });
  expect(r.beforeAnalyst.usedLast24h).toBe(1);
});

async function recoveredProbe(mode: string) {
  const p = Bun.spawn([process.execPath, "test/fixtures/recovered-bars-probe.ts", mode], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text(), err = await new Response(p.stderr).text();
  expect(await p.exited).toBe(0); if (err) throw new Error(err); return JSON.parse(out);
}
for (const mode of ["restore1101", "restore2106", "core-down", "farm-down", "core-with-farm-restored"]) {
  test(`an established broker connection retains the ordinary cap after ${mode}`, async () => {
    const r = await recoveredProbe(mode);
    expect(r.requests).toBe(150); expect(r.historicalCalls).toBe(0);
    expect(r.first.paidFallback).toMatchObject({ outageMode: false, spent: 150, limit: 150 });
    expect(r.beforeAnalyst.usedLast24h).toBe(151);
  });
}
test("a refused broker connection permits the separately reserved outage refill", async () => {
  const r = await recoveredProbe("no-connection");
  expect(r.requests).toBe(165); expect(r.historicalCalls).toBe(0);
  expect(r.first.paidFallback).toMatchObject({ outageMode: true, spent: 165, limit: 2000 });
  expect(r.beforeAnalyst.usedLast24h).toBe(1);
});
test("a connected broker serving history uses no paid fallback", async () => {
  const r = await recoveredProbe("healthy");
  expect(r.requests).toBe(0); expect(r.historicalCalls).toBe(2);
  expect(r.first.updatedSymbols).toBe(2);
  expect(r.first.paidFallback).toMatchObject({ outageMode: false, spent: 0, limit: 150 });
});

test("a successful account connection prevents expanded spending if the history connection fails", async () => {
  const r = await probe("live-account");
  expect(r.first.heldSource).toBe("ibkr_live"); expect(r.firstRequests).toBe(150);
  expect(r.first.paidFallback).toMatchObject({ outageMode: false, spent: 150, limit: 150 });
  expect(r.beforeAnalyst.usedLast24h).toBe(151);
});
test("a connected ordinary sweep reports an already exhausted provider-day collection ceiling", async () => {
  const r = await probe("connected-day-cap");
  expect(r.firstRequests).toBe(0);
  expect(r.first.paidFallback).toMatchObject({ outageMode: false, spent: 0, limit: 150, providerDayLimitReached: true });
  expect(r.first.summary).toContain("2000-credit provider-day collection cap");
  expect(r.first.newGaps).toEqual([]);
});

test("a listening gateway with an unfinished API handshake keeps the ordinary cap", async () => {
  const r = await recoveredProbe("listening-handshake");
  expect(r.requests).toBe(150); expect(r.first.paidFallback.outageMode).toBe(false);
  expect(r.tcpProbes).toBe(1); expect(r.socketsClosed).toBe(1);
  expect(r.endpoints).toEqual([{ host: "gateway.invalid", port: 4321 }]);
  expect(r.beforeAnalyst.usedLast24h).toBe(151);
});
for (const mode of ["tcp-timeout", "tcp-error"]) {
  test(`${mode} is not explicit refusal and cannot expand fallback`, async () => {
    const r = await recoveredProbe(mode);
    expect(r.requests).toBe(150); expect(r.first.paidFallback.outageMode).toBe(false);
    expect(r.socketsClosed).toBe(1); expect(r.beforeAnalyst.usedLast24h).toBe(151);
  });
}
test("a gateway ready after the first paid response stops expansion before credit 151", async () => {
  const r = await recoveredProbe("restart-before-cap");
  expect(r.requests).toBe(150); expect(r.historicalCalls).toBe(0); expect(r.apiConnections).toBe(0);
  expect(r.tcpProbes).toBe(2); expect(r.apiWrites).toBe(0); expect(r.socketsClosed).toBe(2);
  expect(r.first.paidFallback).toMatchObject({ mode: "expanded_stopped", spent: 150, expansionStopped: { spent: 150, endpoint: { status: "connected" } } });
  expect(r.savedStatus.paidFallback).toMatchObject({ mode: "expanded_stopped", expansionStopped: { spent: 150, endpoint: { status: "connected" } } });
  expect(r.first.paidFallback.deferredSymbols).toHaveLength(15); expect(r.first.newGaps).toEqual([]);
});
test("a gateway appearing after expanded spending begins stops all further paid spending", async () => {
  const r = await recoveredProbe("restart-after-cap");
  expect(r.requests).toBe(155); expect(r.historicalCalls).toBe(0); expect(r.apiConnections).toBe(0);
  expect(r.tcpProbes).toBe(7); expect(r.socketsClosed).toBe(7); expect(r.apiWrites).toBe(0);
  expect(r.first.paidFallback).toMatchObject({ mode: "expanded_stopped", spent: 155, expansionStopped: { spent: 155, endpoint: { status: "connected" } } });
  expect(r.first.summary).toContain("stopped after 155 credits because the broker endpoint accepted a TCP connection");
  expect(r.savedStatus.paidFallback).toMatchObject({ mode: "expanded_stopped", expansionStopped: { spent: 155, reason: "the broker endpoint accepted a TCP connection" } });
  expect(r.first.paidFallback.deferredSymbols).toHaveLength(10); expect(r.first.newGaps).toEqual([]);
  expect(r.beforeAnalyst.usedLast24h).toBe(1);
});
test("continued explicit refusal is checked before each paid request above 150", async () => {
  const r = await recoveredProbe("no-connection");
  expect(r.requests).toBe(165); expect(r.tcpProbes).toBe(16); expect(r.socketsClosed).toBe(16);
  expect(r.apiWrites).toBe(0); expect(r.apiConnections).toBe(0);
  expect(r.first.paidFallback.mode).toBe("expanded"); expect(r.beforeAnalyst.usedLast24h).toBe(1);
});

for (const [mode, status, reason] of [["restart-timeout", "timeout", "the broker endpoint check timed out"], ["restart-error", "error", "the broker endpoint could no longer be verified absent"]]) {
  test(`${mode} ends expanded spending permanently after credit 155`, async () => {
    const r = await recoveredProbe(mode!);
    expect(r.requests).toBe(155); expect(r.tcpProbes).toBe(7); expect(r.socketsClosed).toBe(7);
    expect(r.first.paidFallback).toMatchObject({ mode: "expanded_stopped", expansionStopped: { spent: 155, reason, endpoint: { status } } });
    expect(r.first.paidFallback.deferredSymbols).toHaveLength(10); expect(r.first.newGaps).toEqual([]);
    expect(r.beforeAnalyst.usedLast24h).toBe(1);
  });
}

test("a listener accepted before a failed account handshake keeps the whole run ordinary", async () => {
  const r = await probe("account-handshake");
  expect(r.firstRequests).toBe(150);
  expect(r.first.paidFallback).toMatchObject({ mode: "ordinary", outageMode: false, spent: 150 });
  expect(r.first.broker.endpoint).toEqual({ status: "connected" });
  expect(r.beforeAnalyst.usedLast24h).toBe(151);
});

test("a mixed-address refusal and timeout is ambiguous and keeps the ordinary cap", async () => {
  const r = await recoveredProbe("tcp-mixed-refusal");
  expect(r.requests).toBe(150); expect(r.first.broker.endpoint).toEqual({ status: "error", code: "ECONNREFUSED" });
  expect(r.first.paidFallback.mode).toBe("ordinary"); expect(r.beforeAnalyst.usedLast24h).toBe(151);
});
test("explicit refusals from every resolved address still permit expanded refill", async () => {
  const r = await recoveredProbe("tcp-all-refused");
  expect(r.requests).toBe(165); expect(r.tcpProbes).toBe(16); expect(r.socketsClosed).toBe(16);
  expect(r.first.paidFallback.mode).toBe("expanded"); expect(r.beforeAnalyst.usedLast24h).toBe(1);
});

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { freshnessFields } from "../src/data/freshness";

const cwd = join(import.meta.dir, "..");

test("public crypto adapter isolates outages, caches timestamps and market MCP exposes it without new credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-crypto-runtime-"));
  const env = { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") };
  const script = `import {cryptoMarket} from './src/data/crypto';let count=0;let authenticated=false;
    globalThis.fetch=async(url,options)=>{count++;const u=new URL(url);authenticated ||= [...new Headers(options?.headers).keys()].some(name => /authorization|cookie|key|token/i.test(name)) || /key|token/.test(u.search);
      if(u.pathname.endsWith('/ticker') && u.hostname.includes('coinbase')) return Response.json({price:'120',time:'2026-01-31T12:00:30.000Z'});
      if(u.pathname.endsWith('/candles')) {const end=Date.parse(u.searchParams.get('end'))/1000;return Response.json([[end,1,300,80,200],[end-60,1,300,80,100]]);}
      if(u.pathname.endsWith('/get_instruments')) return Response.json({result:[]});
      if(u.pathname.endsWith('/get_volatility_index_data')) return Response.json({error:{code:10000}});
      if(u.searchParams.get('instrument_name')==='ETH-PERPETUAL') return new Response('',{status:503});
      return Response.json({result:{instrument_name:'BTC-PERPETUAL',state:'open',timestamp:1767268830000,index_price:100,mark_price:102,funding_8h:-0.0001,current_funding:0}});
    };
    const a=await cryptoMarket();const b=await cryptoMarket();console.log(JSON.stringify({a,b,count,authenticated}));`;
  const client = new Client({ name: "crypto-test", version: "1" });
  try {
    const p = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd, env: { TMPDIR: process.env.TMPDIR!, ...env } });
    expect(p.exitCode).toBe(0);
    const r = JSON.parse(p.stdout.toString());
    expect(r.count).toBe(13); // 2 spot + 6 history + 2 perp + 2 instrument lists + 1 DVOL.
    expect(r.authenticated).toBe(false);
    expect(r.a.assets[0].spot.priceUsd).toEqual({ value: 120, asOf: "2026-01-31T12:00:30.000Z", source: "https://api.exchange.coinbase.com/products/BTC-USD/ticker" });
    expect(r.a.assets[0].spot.changes["30d"]).toMatchObject({ pct: 20, fromAsOf: "2026-01-01T12:00:00.000Z" });
    expect(r.a.assets[1].perpetual).toEqual({ unavailable: true, source: "https://www.deribit.com/api/v2/public/ticker?instrument_name=ETH-PERPETUAL", error: "Public market-data HTTP 503" });
    expect(r.a.btcDvolAnnualizedPct).toMatchObject({ unavailable: true, error: "Deribit returned no result" });
    expect(r.b).toEqual({ ...r.a, cached: true });
    await client.connect(new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd, env: { TMPDIR: process.env.TMPDIR!, ...env }, stderr: "pipe" }));
    const response = await client.callTool({ name: "market", arguments: {} });
    expect(response.isError).toBeFalsy();
    // The market tool adds each live spot price's time, and late during US hours (liveCryptoFreshness).
    const fresh = { ...r.b, assets: r.b.assets.map((a: any) => a.spot?.priceUsd ? { ...a, spot: { ...a.spot, ...freshnessFields(a.spot.priceUsd.asOf) } } : a) };
    expect(JSON.parse((response.content as { text: string }[])[0]!.text).crypto).toEqual(fresh);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

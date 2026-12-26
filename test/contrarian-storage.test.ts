import { useScoringConfig } from "./fixtures/scoring-settings";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeScoringConfig } from "./fixtures/scoring-config";

test("log_idea and scoreboard MCP retain shared per-call stances, enforce note evidence, and add no missing-voice warning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contrarian-store-"));
  try {
    writeScoringConfig(dir);
    mkdirSync(join(dir, "notes"));
    const history = join(dir, "sources/data/market-history"); mkdirSync(history, { recursive: true });
    for (const symbol of ["SYN", "SYNTWO", "SPY"]) writeFileSync(join(history, symbol.toLowerCase() + ".json"), JSON.stringify({ series: { TRADES: [
      { date: "2026-09-01", close: 100 }, { date: "2026-09-02", close: 100 }, { date: "2026-09-03", close: symbol === "SPY" ? 100 : 110 },
    ] } }));
    for (const [file, model] of [["check.md", "Synthetic writer"], ["review.md", "Synthetic reviewer"], ["opposition.md", "Synthetic opponent"]])
      writeFileSync(join(dir, "notes", file!), `---\ntitle: "Synthetic ${file}"\ncreatedAt: 2026-09-01T10:00:00Z\nsource: interactive\nsymbols: ["SYN", "SYNTWO"]\nsources: []\nmodel: "${model}"\n---\nSynthetic multi-call note. Each call has its own stance and portfolio size.\n`);
    const setup = `const NativeDate=Date;const now=NativeDate.parse("2026-09-01T13:00:00Z");globalThis.Date=new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now]),get:(t,k)=>k==="now"?()=>now:Reflect.get(t,k)});globalThis.fetch=async()=>{throw new Error("Synthetic network forbidden")};await import("./src/server.ts");`;
    const script = `import {Client} from '@modelcontextprotocol/sdk/client/index.js';import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
      const c=new Client({name:'Synthetic contrarian fixture',version:'1'});const t=new StdioClientTransport({command:process.execPath,args:['-e',${JSON.stringify(setup)}],env:process.env,stderr:'pipe'});
      try{await c.connect(t);const tools=(await c.listTools()).tools;const call=async(name,args)=>{const r=await c.callTool({name,arguments:args});return {error:!!r.isError,value:r.isError?r.content[0]?.text:r.content?.[0]?.text?JSON.parse(r.content[0].text):null}};
      const base={symbol:'SYN',action:'buy',horizonDays:2,source:'interactive',model:'Synthetic logger',thesis:'Synthetic thesis only.',check:'check.md',review:'review.md',verdict:'agree',price:100};
      const first=await call('log_idea',{...base,contrarian:{note:'opposition.md',stance:'flip',sizePct:1.7}});
      const second=await call('log_idea',{...base,symbol:'SYNTWO',contrarian:{note:'opposition.md',stance:'keep',sizePct:0}});
      const plain=await call('log_idea',base);
      const amended=await call('log_idea',{...base,check:undefined,review:undefined,verdict:undefined,amends:plain.value.logged,contrarian:{note:'opposition.md',stance:'keep'}});
      const absent=await call('log_idea',{...base,contrarian:{note:'absent.md',stance:'flip'}});
      const wrong=await call('log_idea',{...base,symbol:'OTHER',contrarian:{note:'opposition.md',stance:'flip'}});
      const reused=await call('log_idea',{...base,check:undefined,review:undefined,verdict:undefined,amends:first.value.logged,contrarian:{note:'check.md',stance:'keep'}});
      const badStance=await call('log_idea',{...base,contrarian:{note:'opposition.md',stance:'against'}});
      const badSize=await call('log_idea',{...base,contrarian:{note:'opposition.md',stance:'keep',sizePct:101}});
      const board=await call('scoreboard',{});
      console.log(JSON.stringify({schema:tools.find(t=>t.name==='log_idea').inputSchema.properties.contrarian,first,second,plain,amended,absent,wrong,reused,badStance,badSize,board}));}finally{await c.close()}`;
    const p = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const [text, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(await p.exited, err).toBe(0);
    const result = JSON.parse(text);
    expect(result.first.error).toBe(false); expect(result.second.error).toBe(false);
    expect(result.first.value.check.state).toBe("checked"); expect(result.plain.value.warning).toBeUndefined();
    expect(result.amended.error).toBe(false); expect(result.amended.value.check.state).toBe("checked");
    for (const key of ["absent", "wrong", "reused", "badStance", "badSize"]) expect(result[key].error).toBe(true);
    expect(result.schema.properties.stance.enum).toEqual(["flip", "keep"]);
    expect(result.board.error).toBe(false);
    expect(result.board.value.summary.voices.contrarian).toMatchObject({ n: 3, right: 2, hitRatePct: 66.7, sameModelAsWriter: 0 });
    expect(result.board.value.summary.voices.writer.n).toBe(3);
    const rows = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(4);
    expect(rows[0].contrarian).toEqual({ note: "opposition.md", stance: "flip", sizePct: 1.7 });
    expect(rows[1].contrarian).toEqual({ note: "opposition.md", stance: "keep", sizePct: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

useScoringConfig();

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("release dates request future no-data releases on every call", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-release-request-"));
  try {
    const script = `import {fredReleaseDates} from './src/data/fred';
      const calls=[]; globalThis.fetch=async(url)=>{const p=new URL(url).searchParams;calls.push({future:p.get('include_release_dates_with_no_data'),from:p.get('realtime_start'),through:p.get('realtime_end')});return Response.json({count:1,release_dates:[{release_id:50,date:'2026-10-02'}]});};
      const first=await fredReleaseDates(50,'2026-09-30','2026-10-14');const second=await fredReleaseDates(50,'2026-09-30','2026-10-14');console.log(JSON.stringify({first,second,calls}));`;
    const r = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), FRED_API_KEY: "synthetic-test-key" } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual({ first: [{ release_id: 50, date: "2026-10-02" }], second: [{ release_id: 50, date: "2026-10-02" }], calls: Array(2).fill({ future: "true", from: "2026-09-30", through: "2026-10-14" }) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("invalid or truncated release data is unavailable and errors do not expose authenticated URLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-release-errors-"));
  try {
    const script = `import {fredReleaseDates} from './src/data/fred';let data;globalThis.fetch=async()=>Response.json(data);const errors=[];
      for(const response of [{count:2,release_dates:[{release_id:50,date:'2026-10-02'}]},{count:1,release_dates:[{release_id:50,date:'2026-02-30'}]},{count:1,release_dates:[{release_id:54,date:'2026-10-02'}]}]){data=response;try{await fredReleaseDates(50,'2026-09-30','2026-10-14')}catch(e){errors.push(e.message)}}
      globalThis.fetch=async()=>{throw new Error('https://provider.invalid/?api_key=synthetic-test-key')};try{await fredReleaseDates(50,'2026-09-30','2026-10-14')}catch(e){errors.push(e.message)}console.log(JSON.stringify(errors));`;
    const r = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), FRED_API_KEY: "synthetic-test-key" } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual(["FRED incomplete release dates for release 50", "FRED invalid release dates for release 50", "FRED invalid release dates for release 50", "FRED request failed"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("macro MCP reports all six gaps despite saved series and dates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-calendar-mcp-"));
  const cache = join(dir, "cache", "fred");
  mkdirSync(cache, { recursive: true });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const through = new Date(Date.parse(`${today}T00:00:00Z`) + 14 * 864e5).toISOString().slice(0, 10);
  const recentFrom = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 864e5).toISOString().slice(0, 10);
  const datesFile = (id: number) => join(cache, `releasedates${id}${recentFrom.replaceAll("-", "")}${through.replaceAll("-", "")}.json`);
  const ids = ["DFF", "DGS2", "DGS10", "T10Y2Y", "T10YIE", "BAMLH0A0HYM2", "VIXCLS", "DTWEXBGS", "DCOILWTICO", "DCOILBRENTEU", "UNRATE", "PAYEMS", "CPIAUCSL", "PCEPILFE", "WALCL", "WTREGEN", "RRPONTSYD"];
  for (const id of ids) writeFileSync(join(cache, `${id}.json`), JSON.stringify({ at: Date.now(), start: "1900-01-01", data: { id, title: id, units: "Index", frequency: "Monthly", obs: [{ date: "2000-05-01", value: 1000 }, { date: "2000-06-01", value: 1010 }, { date: "2000-07-01", value: 1040 }] } }));
  // macro also reads global balance sheets; fixtures must not contact official feeds.
  for (const id of ["ECBASSETSW", "JPNASSETS", "DEXUSEU", "DEXJPUS", "DEXUSUK", "DEXCHUS"]) writeFileSync(join(cache, `${id}.json`), JSON.stringify({ at: Date.now(), start: "1900-01-01", data: { id, title: id, units: "Index", frequency: "Monthly", obs: [] } }));
  for (const id of ["BOERPQB75A", `PBOCASSETS${new Date().getUTCFullYear()}`]) writeFileSync(join(cache, `${id}.json`), JSON.stringify({ at: Date.now(), start: "1900-01-01", data: { id, title: id, units: "Index", frequency: "Monthly", obs: [] } }));
  for (const id of [10, 54, 50, 53, 192, 9]) writeFileSync(datesFile(id), JSON.stringify({ at: Date.now(), data: id === 50 ? [{ release_id: 50, date: today }] : [] }));
  const transport = new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, stderr: "pipe" });
  const client = new Client({ name: "calendar-test", version: "1" });
  try {
    await client.connect(transport);
    const call = async () => {
      const r = await client.callTool({ name: "macro", arguments: {} });
      expect(r.isError).toBeFalsy();
      return JSON.parse((r.content as { text: string }[])[0]!.text).releaseCalendar;
    };
    const r = await call();
    expect(r.coverage.map((x: any) => x.releaseId)).toEqual([9, 10, 50, 53, 54, 192]);
    expect(r.coverage.every((x: any) => x.status === "unavailable" && x.dates === 0 && x.error === "FRED API key missing")).toBe(true);
    expect(r.events).toEqual([]);
    expect(r.fomc.meetingCalendarAvailable).toBe(false);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

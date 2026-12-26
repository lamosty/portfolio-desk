/** Made-up prices for the demo. Every series is built backwards from a fixed last level and depends only
 * on how many closes before the end a day lies, never on the calendar, so the demo shows the same daily
 * moves whenever it starts. Related markets share one series of moves: an index, its fund and its future
 * can not disagree, and the whole demo has one euro rate. */

type Mix = { market?: number; tech?: number; bitcoin?: number; euro?: number; own: number; drift?: number };
// Daily moves: a share of the market's, the technology tilt's, bitcoin's and the euro's, plus the name's own.
const MIX: Record<string, Mix> = {
  AAA: { market: 1.2, tech: 0.8, own: 0.013, drift: 0.0004 }, BBB: { market: 1, tech: 0.4, own: 0.011 },
  CCC: { market: 0.9, own: 0.010, drift: 0.0003 }, DDD: { market: 1, own: 0.012 },
  SPY: { market: 1, own: 0.0008 }, QQQ: { market: 1.1, tech: 1, own: 0.001 }, IWM: { market: 1.1, own: 0.005 }, RSP: { market: 0.9, own: 0.002 },
  DIA: { market: 0.85, own: 0.002 }, SMH: { market: 1.4, tech: 2, own: 0.007 }, XLK: { market: 1.15, tech: 1.1, own: 0.002 },
  XLF: { market: 0.95, own: 0.004 }, XLE: { market: 0.5, own: 0.009 }, XLY: { market: 1.1, tech: 0.4, own: 0.004 }, XLP: { market: 0.4, own: 0.004 },
  TLT: { market: -0.15, own: 0.006, drift: 0 }, HYG: { market: 0.25, own: 0.001 }, GLD: { own: 0.008 }, SLV: { own: 0.015 }, USO: { market: 0.2, own: 0.016 },
  UNG: { own: 0.024, drift: 0 }, VIXY: { market: -3.2, own: 0.012, drift: 0 }, FXI: { market: 0.6, own: 0.010 }, EWY: { market: 0.8, own: 0.010 },
  EURUSD: { euro: 1, own: 0, drift: 0 }, "DX-Y.NYB": { euro: -0.85, own: 0.0008, drift: 0 }, "JPY=X": { euro: -0.5, own: 0.003, drift: 0 },
  "BTC-USD": { bitcoin: 1, own: 0 }, "ETH-USD": { bitcoin: 1.2, own: 0.012, drift: -0.0004 },
  "^STOXX50E": { market: 0.7, own: 0.005 }, "^N225": { market: 0.7, own: 0.007 }, "^KS11": { market: 0.7, own: 0.008 }, "^HSI": { market: 0.5, own: 0.009 },
  "^TNX": { own: 0.008, drift: 0 }, "^VIX": { market: -4.5, own: 0.02, drift: 0 }, "HG=F": { market: 0.4, own: 0.009 }, "BZ=F": { market: 0.2, own: 0.015 },
};
// These follow another name's moves exactly.
const SAME_AS: Record<string, string> = { "^GSPC": "SPY", "ES=F": "SPY", "^NDX": "QQQ", "NQ=F": "QQQ", "^RUT": "IWM", "RTY=F": "IWM", "^SPXEW": "RSP", "^DJI": "DIA", "YM=F": "DIA",
  "^SOX": "SMH", "GC=F": "GLD", "SI=F": "SLV", "CL=F": "USO", "NG=F": "UNG", "EURUSD=X": "EURUSD", IBIT: "BTC-USD" };
// These swing around a level instead of trending.
const SWINGS = new Set(["^VIX", "VIXY", "^TNX", "UNG", "NG=F"]);
const LAST: Record<string, number> = {
  AAA: 112, BBB: 52, CCC: 78, DDD: 145,
  SPY: 680, QQQ: 605, IWM: 230, RSP: 190, DIA: 470, SMH: 350, XLK: 280, XLF: 53, XLE: 90, XLY: 235, XLP: 79, TLT: 88, HYG: 80, GLD: 375, SLV: 45, USO: 110, UNG: 13, IBIT: 48, VIXY: 32, FXI: 38, EWY: 88,
  "^GSPC": 6800, "^NDX": 25000, "^RUT": 2300, "^SPXEW": 8500, "^DJI": 47000, "^SOX": 6200, "^STOXX50E": 5500, "^N225": 49000, "^KS11": 3400, "^HSI": 26000, "^TNX": 5.1, "^VIX": 18.4,
  "CL=F": 97.15, "BZ=F": 108.82, "NG=F": 3.1, "GC=F": 4100, "SI=F": 50, "HG=F": 6.5, "JPY=X": 149, "DX-Y.NYB": 103, "NQ=F": 25000, "ES=F": 6800, "RTY=F": 2300, "YM=F": 47000, "BTC-USD": 85000, "ETH-USD": 3200,
  EURUSD: 1 / 0.9, "EURUSD=X": 1 / 0.9,
  AAPL: 270, MSFT: 510, NVDA: 185, AMZN: 225, META: 700, GOOGL: 280, TSLA: 430, AVGO: 350,
};

/** The same normally spread numbers for the same name, on every machine. */
function draws(name: string) {
  let seed = 2166136261;
  for (const c of name) seed = Math.imul(seed ^ c.charCodeAt(0), 16777619);
  const uniform = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const made: number[] = [];
  return (back: number) => {
    while (made.length <= back) made.push(Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform()));
    return Math.max(-3, Math.min(3, made[back]!));
  };
}
// These names were picked so that the last day, week, month and year read like an ordinary market.
const market = draws("demo market 10"), tech = draws("demo technology 12"), bitcoin = draws("demo bitcoin"), euro = draws("demo euro 2");
const own = new Map<string, (back: number) => number>();

/** The move into the close that lies `back` closes before the last one. */
function move(name: string, back: number) {
  const mix = MIX[name] ?? { market: 1.05, tech: 0.7, own: 0.010 };
  let mine = own.get(name);
  if (!mine) own.set(name, mine = draws(name));
  return (mix.drift ?? 0.0002) + (mix.market ?? 0) * (0.0003 + 0.0075 * market(back)) + (mix.tech ?? 0) * (0.0001 + 0.0045 * tech(back))
    + (mix.bitcoin ?? 0) * (0.0004 + 0.021 * bitcoin(back)) + (mix.euro ?? 0) * 0.0032 * euro(back) + mix.own * mine(back);
}

/** `count` closes ending at the name's last level, oldest first. */
export function demoCloses(symbol: string, count: number): number[] {
  const name = SAME_AS[symbol] ?? symbol, last = LAST[symbol] ?? 150, digits = last < 10 ? 6 : 4;
  let logs = [0];
  if (SWINGS.has(symbol)) {
    const away = (back: number) => { let sum = 0; for (let j = 0; j < 80; j++) sum += 0.95 ** j * move(name, back + j); return sum; };
    const end = away(0);
    logs = Array.from({ length: count }, (_, back) => away(back) - end);
  } else for (let back = 0; logs.length < count; back++) logs.push(logs.at(-1)! - move(name, back));
  return logs.reverse().map(n => Number((last * Math.exp(n)).toFixed(digits)));
}

/** Daily bars with those closes. `volumes` is the usual volume and the last day's multiple of it. */
export function demoBars(symbol: string, dates: string[], volumes = { usual: 1_000_000, last: 1 }) {
  const closes = demoCloses(symbol, dates.length + 1);
  return dates.map((date, i) => {
    const open = closes[i]!, close = closes[i + 1]!, reach = 0.003 + Math.abs(Math.log(close / open)) * 0.25;
    return { date, open, high: Math.max(open, close) * (1 + reach), low: Math.min(open, close) * (1 - reach), close,
      volume: Math.round(volumes.usual * (i === dates.length - 1 ? volumes.last : 1 + Math.sin(i) * 0.2)) };
  });
}

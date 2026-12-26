import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { historyBars } from "../src/data/bars";
import { readSentimentHistory, saveImmutableSentiment, SENTIMENT_SOURCES, sentimentRoot } from "../src/data/sentiment";
import { sentimentRecord } from "../src/calc/sentiment-record";

const root = sentimentRoot(), now = new Date().toISOString();
// Never fetch missing bars or use paid quotes. The stored provenance follows each result.
const input = { SPY: historyBars("SPY"), QQQ: historyBars("QQQ"), NASDAQCOM: [], SP500: [] };
for (const source of SENTIMENT_SOURCES) {
  const readings = readSentimentHistory(root, source.id);
  if (!readings.length) { console.log(`${source.name}: untested; no permitted stored readings.`); continue; }
  const result = sentimentRecord(readings, input, now.slice(0, 10)), dir = join(root, "records", source.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  saveImmutableSentiment(join(dir, `${now.replace(/[:.]/g, "-")}-${crypto.randomUUID()}.json`), result);
  console.log(JSON.stringify({ gauge: source.id, observationWindow: result.observationWindow, instruments: result.instruments }));
}

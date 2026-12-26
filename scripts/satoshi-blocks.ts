#!/usr/bin/env bun
// Fetches the list of blocks believed mined by Satoshi (Sergio Lerner's ExtraNonce pattern, curated by Jameson Lopp)
// into the private data folder, where the old-coin watch reads it. The source carries no licence, so the list is
// read for the owner's own alarm and never copied into this repository. The commit and the hash pin the reviewed list.
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../src/config";
import { politeFetch } from "../src/data/polite-http";
import { parseSatoshiBlocks, SATOSHI_BLOCKS_FILE } from "../src/old-coin-watch";

export const SATOSHI_BLOCKS_SOURCE = "https://raw.githubusercontent.com/jlopp/bitcoin-utils/45b9eb0f0d71dc7dd66c51fd3058943c1f6df0cb/findPatoshiMiningStreaks.php";

export function extractSatoshiBlocks(php: string) {
  const list = php.match(/\$patoshiBlocks = array\(([\d,\s]+)\);/)?.[1];
  if (!list) throw new Error("The Satoshi block list was not found in the source file.");
  const heights = list.split(",").map(s => Number(s.trim()));
  const text = JSON.stringify({ version: 1, source: SATOSHI_BLOCKS_SOURCE, credit: "Sergio Demian Lerner (pattern), Jameson Lopp (list)", heights });
  parseSatoshiBlocks(text);
  return text;
}

if (import.meta.main) {
  // politeFetch sends the desk's generic User-Agent through outboundIdentity.
  const r = await politeFetch(SATOSHI_BLOCKS_SOURCE, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`The Satoshi block list source answered ${r.status}.`);
  const text = extractSatoshiBlocks(await r.text());
  const path = join(config().dataDir, SATOSHI_BLOCKS_FILE), temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 }); renameSync(temp, path);
  console.log(`Saved ${path}: ${JSON.parse(text).heights.length} blocks.`);
}

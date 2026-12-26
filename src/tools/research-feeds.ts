import { type XReadArgs } from "../data/x-feed-read";
import { releasedXFeedRead } from "../x-feed-child";
import { readReddit, type RedditArgs } from "../data/reddit";
import { readNewsletters, type ReadNewslettersArgs } from "../data/newsletters";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { newsFeed } from "../data/news";
import { readIdeas } from "../store";
import { accountView } from "./shared";
import { openIdeaFollowThrough } from "./follow-through";


// ---------- primary-source news ----------
export async function news(args: { symbols?: string[]; since?: string; limit?: number } = {}) {
  const receipts = join(config().dataDir, "logs", "runs.jsonl");
  // A note is saved after gathering; its timestamp can skip releases during that run.
  // Successful run starts give an overlapping observation window, including quiet runs.
  const baselines: string[] = [];
  if (existsSync(receipts)) for (const line of readFileSync(receipts, "utf8").split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r.job === "newswatch" && [0,3].includes(r.exitCode) && r.endedAt) baselines.push(r.startedAt);
    } catch { /* Ignore partial/failed run receipts. */ }
  }
  const baseline = baselines.filter(s => typeof s === "string" && Number.isFinite(Date.parse(s))).map(s => new Date(s).toISOString()).sort().at(-1);
  const since = args.since ?? baseline ?? new Date(Date.now()-864e5).toISOString();
  let symbols = args.symbols, accountUnavailable = false;
  if (!symbols) {
    const view = await accountView().catch(() => { accountUnavailable = true; return undefined; });
    symbols = [...(view?.holdings.map(h => h.option?.underlying || h.symbol) ?? []), ...openIdeaFollowThrough(readIdeas(), Date.now()).ideas.map(i => i.symbol)];
  }
  return {...await newsFeed(symbols,since,args.limit), sinceBasis: args.since ? "explicit" : baseline ? "last_newswatch" : "last_24h", ...(accountUnavailable ? {accountUnavailable:true} : {})};
}

// Raw local retrieval only. External posts can never supply owner evidence.
export function readXFeedTool(args: XReadArgs, signal?: AbortSignal) { return releasedXFeedRead(args, config().dataDir, signal); }

export function readRedditTool(args: RedditArgs, signal?: AbortSignal) { return readReddit(args, {}, signal); }

export function readNewslettersTool(args: ReadNewslettersArgs) { return readNewsletters(args, config().dataDir); }

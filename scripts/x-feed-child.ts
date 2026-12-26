import { readXFeed, xFeedSummary, readXImage } from "../src/data/x-feed-read";

// This script belongs to the selected release, never the long-lived caller.
const request = JSON.parse(await Bun.stdin.text());
if (typeof request.root !== "string") throw new Error("Invalid X helper request.");
const result = request.op === "read" && request.args?.purpose === undefined ? await readXFeed(request.args, request.root)
  : request.op === "summary" ? await xFeedSummary(request.root)
  : request.op === "image" ? await readXImage(request.args, request.root)
  : undefined;
if (!result) throw new Error("Invalid X helper operation.");
process.stdout.write(JSON.stringify(result));

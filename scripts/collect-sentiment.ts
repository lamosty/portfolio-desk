import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { collectSentiment, saveImmutableSentiment, sentimentRoot } from "../src/data/sentiment";
const root = sentimentRoot();
const crypto = await collectSentiment(root);
// Only sources with storage permission belong in this collection.
const result = { at: new Date().toISOString(), status: crypto.status, crypto,
  fred: { status: "unavailable", reason: "Live reads only" } };
mkdirSync(join(root, "runs"), { recursive: true, mode: 0o700 });
saveImmutableSentiment(join(root, "runs", `${result.at.replace(/[:.]/g, "-")}-${globalThis.crypto.randomUUID()}.json`), result);
console.log(JSON.stringify(result));
// Source gaps are recorded once, never retried by the wrapper.
if (result.status !== "ok") process.exitCode = 2;

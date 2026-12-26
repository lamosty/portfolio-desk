import { config } from "../src/config";
import { ingestArchiveParents } from "../src/archive-ingest";

const result = ingestArchiveParents(config().archiveDir);
console.log(JSON.stringify(result));
if (result.issues.length) process.exitCode = 1;

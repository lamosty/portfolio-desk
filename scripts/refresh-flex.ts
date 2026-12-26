// Detached, read-only Flex refresh. No provider response, credentials or book reaches logs.
import { join } from "node:path";
import { config } from "../src/config";
import { retryNotReadyRefresh, runFlexCollection, runFlexRefresh } from "../src/data/flex-refresh";
const mode = process.argv[2];
if (mode === "--collect-trades") {
  // The schedule invokes this mode; use exactly the morning worker's canonical lock.
  const child = Bun.spawn(["flock", "-n", join(config().dataDir, "flex/refresh.lock"), "timeout", "1320", process.execPath,
    import.meta.path, "--collect-trades-worker"], { stdout: "inherit", stderr: "inherit" });
  process.exitCode = await child.exited;
} else if (mode === "--collect-trades-worker") {
  // A morning refresh IBKR found not ready (1003) is retried once here. That retry requests trades too,
  // so it replaces this run's saved-reference collection.
  const retry = await retryNotReadyRefresh();
  console.log(JSON.stringify(retry.status === "not_needed" ? await runFlexCollection() : { retry }));
} else if (mode === "--retry") {
  await runFlexRefresh(process.argv[3]!, true);
} else {
  await runFlexRefresh(mode!);
}

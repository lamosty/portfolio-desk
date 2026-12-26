import { config } from "../src/config";
import { refreshCds } from "../src/data/dtcc-cds";

if (import.meta.main) {
  const view = await refreshCds(config().dataDir, new Date().toISOString(), AbortSignal.timeout(10 * 60_000));
  console.log(JSON.stringify(view, null, 2));
}

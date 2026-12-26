import { collectNewsletters } from "../src/data/newsletters";

if (import.meta.main) {
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort()); process.on("SIGTERM", () => controller.abort());
  try {
    if (process.argv.length > 2) throw new Error("Unexpected newsletter collector arguments.");
    const result = await collectNewsletters({ signal: controller.signal });
    if (result.status === "busy") console.log("Newsletter collection skipped: another collector is running.");
    else {
      console.log(`Newsletter collection ${result.status}: ${result.feeds.reduce((n, f) => n + f.appended, 0)} records appended across ${result.feeds.length} feeds.`);
      if (result.status === "partial") process.exitCode = 1;
    }
  } catch { console.error("Newsletter collection failed; inspect private configuration and storage."); process.exitCode = 1; }
}

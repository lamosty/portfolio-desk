import { collectVoices, readVoices } from "../src/data/voices";

if (import.meta.main) {
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--unread") {
      const result = await readVoices({}, { signal: controller.signal });
      if (result.xUnavailable) console.error("Stored X posts for watched voices were unavailable.");
      console.log(result.unreadCount);
    } else if (!args.length) {
      const result = await collectVoices({ signal: controller.signal });
      if (!("voices" in result)) console.log(`Watched voice collection ${result.status}.`);
      else {
        const failures = new Map<string, number>();
        let videos = 0, characters = 0;
        for (const voice of result.voices) {
          videos += voice.stored;
          characters += voice.transcriptCharacters;
          for (const [reason, count] of Object.entries(voice.failures)) failures.set(reason, (failures.get(reason) ?? 0) + count);
        }
        const details = [...failures].map(([reason, count]) => `${reason} ${count}`).join(", ");
        console.log(`Watched voice collection ${result.status}. Stored ${videos} videos with ${characters} transcript characters.${details ? ` Failures: ${details}.` : ""}`);
        if (result.status === "partial") process.exitCode = 1;
      }
    } else throw new Error();
  } catch {
    console.error("Watched voice collection or read failed. Inspect the private configuration and collector status.");
    process.exitCode = 1;
  }
}

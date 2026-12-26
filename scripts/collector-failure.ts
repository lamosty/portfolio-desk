/** MarketData 400/404 responses can reject a single unsupported symbol while
 * the remaining universe is usable. All other failures still stop collection. */
export function symbolFailureReason(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = /^MarketData\.app (?:error )?(400|404):\s*([^\r\n]*)/.exec(message);
  if (!match) return undefined;
  // Keep a short diagnostic, never request URLs or credential/header dumps.
  const detail = match[2]!
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "[URL omitted]")
    .replace(/\b(?:headers?|authorization|bearer|[\w-]*(?:token|secret|password|api[_-]?key)[\w-]*)\b.*$/i, "[credentials omitted]")
    .replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160);
  return `MarketData.app ${match[1]}: ${detail || "Symbol unavailable."}`;
}

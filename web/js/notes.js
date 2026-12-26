// Agent notes: classification by the job title conventions in jobs/*.md, report and call extraction.

export const isAlert = (n) => /^alert\s*:/i.test(n.title) || n.source === "alert";
export const isToolRequest = (n) => /^tool request\s*:/i.test(n.title);
export const isMorningReport = (n) => n.job ? n.job === "premarket" : /\bpre-?market\s+\d{4}-\d{2}-\d{2}/i.test(n.title);

/** Which job or persona wrote a note, from the documented title conventions. */
export function noteJob(n) {
  if (n.job) return n.job;
  const t = n.title.replace(/^alert\s*:\s*/i, "");
  const persona = /persona\s*[:·-]\s*([\w .@-]+)/i.exec(t) ?? /^persona:(.+)$/i.exec(n.source ?? "");
  if (persona) return `persona · ${persona[1].trim()}`;
  if (/^angles?\b/i.test(t)) return "angles";
  if (isToolRequest(n)) return "tool request";
  if (/^pre-?market\b/i.test(t)) return "premarket";
  if (/^post-?close\b/i.test(t)) return "postclose";
  if (/^newswatch\b/i.test(t)) return "newswatch";
  if (/^research\b/i.test(t)) return "research";
  if (/^weekly plan\b/i.test(t)) return "weekly";
  if (/^health/i.test(t)) return "healthcheck";
  return n.source === "interactive" ? "session" : n.source || "note";
}
export const noteModel = (n) => n.model ?? n.engine ?? null;

export function sortNotes(notes) {
  return [...notes].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

/** Lift the report's own call; legacy prose leads with its first sentence. */
export function splitReport(body) {
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").split("\n");
  let asOf = null, call = null;
  const first = lines.findIndex((l) => l.trim());
  if (first >= 0 && /\bas of\b/i.test(lines[first]) && lines[first].length < 400 && !/^\s*#/.test(lines[first])) {
    asOf = lines[first].trim();
    lines.splice(first, 1);
  }
  const prefix = /^\s*(?:[>*-]\s*)?(?:#{1,6}\s*)?(?:\*\*|__)?\s*(?:the\s+)?call\s*(?:\*\*|__)?\s*[:—–-]\s*(?:\*\*|__)?\s*/i;
  const lead = lines.findIndex((l) => l.trim());
  const boldAt = lead >= 0 && /^\s*(?:\*\*(.+)\*\*|__(.+)__)\s*$/.test(lines[lead]) ? lead : -1;
  const explicit = lines.findIndex((l) => prefix.test(l));
  const callAt = explicit >= 0 ? explicit : boldAt;
  if (callAt >= 0) {
    call = lines[callAt].replace(prefix, "").replace(/^\s*(?:\*\*|__)/, "").replace(/(?:\*\*|__)\s*$/, "").trim();
    lines.splice(callAt, 1);
  } else {
    const paragraph = lines.join("\n").trim().split(/\n\s*\n/)[0] ?? "";
    const text = excerpt(paragraph, Infinity);
    call = [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)][0]?.segment.trim() ?? "";
  }
  return { asOf, call, body: lines.join("\n").trim() };
}

/** Only timestamped alerts strictly newer than the latest morning report are current. */
export function reportAlerts(list, report) {
  const alerts = list.filter((n) => isAlert(n) && n !== report);
  if (!report) return { current: alerts, earlier: [] };
  const after = (n) => Date.parse(n.createdAt) > Date.parse(report.createdAt);
  return { current: alerts.filter(after), earlier: alerts.filter((n) => !after(n)) };
}

/** First sentence-ish excerpt without markdown punctuation. */
export function excerpt(body, max = 170) {
  const text = String(body ?? "").replace(/```[\s\S]*?```/g, " ").replace(/^\s*#+\s*/gm, "").replace(/\|/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`>]/g, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).replace(/\s\S*$/, "")}…` : text;
}

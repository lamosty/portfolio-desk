// Saves the macro read's world events (part 4 of jobs/macro-read.md) as the list the site shows.
// Reads one JSON object on standard input:
//   {"slot": "close" | "data", "date": "YYYY-MM-DD", "note": "<the note's title>",
//    "events": [{"id": "fed-decision-yyyy-mm", "title": "<plain words>",
//                "atCet": "YYYY-MM-DDTHH:MM:SS+01:00", "allDay": false, "status": "coming" | "landed",
//                "outcomes": [{"text": "<plain words>", "odds": 70, "oddsBy": "market", "oddsSource": "<where>"},
//                             {"text": "<plain words>", "odds": 30, "oddsBy": "desk"}],
//                "landed": {"outcome": "<what happened>", "source": "https://<primary source>", "at": "<time with zone>", "confirmed": true},
//                "holdings": ["<symbol>"], "shareOfPortfolio": 12.5, "source": "https://<where the date comes from>"}]}
// "landed" only on a landed event; its "confirmed" is false while only a report exists and no
// primary text, and then "source" is that report. Odds and shareOfPortfolio are percents; a coming event's two
// or three outcomes add to about 100, and market odds name their source. An event keeps its id
// from the previous list (--show prints it). allDay marks an event whose time is not known.
// --check validates and writes nothing; --show prints the newest saved list.
import { checkMacroEvents, readMacroEvents, saveMacroEvents } from "../src/data/macro-events";

if (process.argv.includes("--show")) {
  const saved = readMacroEvents();
  console.log(saved ? JSON.stringify(saved, null, 2) : "No saved list yet.");
  process.exit(0);
}
let input: unknown;
try { input = JSON.parse(await Bun.stdin.text()); } catch { console.error("Standard input must be one JSON object."); process.exit(1); }
const { value, errors } = checkMacroEvents(input);
if (!value) { console.error(errors.join("\n")); process.exit(1); }
const counts = `${value.events.filter(e => e.status === "landed").length} landed, ${value.events.filter(e => e.status === "coming").length} coming`;
if (process.argv.includes("--check")) { console.log(`Valid: ${counts}.`); process.exit(0); }
const saved = saveMacroEvents(value);
console.log(saved.latest
  ? `Saved ${counts} to ${saved.path}.`
  : `Saved ${counts} for ${value.date} ${value.slot}; a later slot's list stays the newest.`);

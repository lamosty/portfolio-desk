import { expect, spyOn, test } from "bun:test";
import { levelTransports } from "../src/level-notify";

const signal = new AbortController().signal;
const notice = { text: "Synthetic private watch", channels: { telegram: "suppressed" as const, lead: "pending" as const } };

test("explicit phone disable holds ordinary and event transports before settings or fallback", async () => {
  let attempts = 0, settings = 0;
  const errors: string[] = [];
  const log = spyOn(console, "error").mockImplementation(message => { errors.push(String(message)); });
  const run = async () => { attempts++; return { code: 0, text: '{"status":200,"replyLink":false}' }; };
  const ready = () => { settings++; throw Error("Settings must not be checked"); };
  try {
    for (const lead of ["", " \t\n"]) for (const kind of [undefined, "event"] as const)
      for (const channel of ["telegram", "lead"] as const) {
        // A triage link alone must not replace the missing board lead.
        const send = levelTransports(lead, "/unused", run, kind, "https://board.invalid/chat/42", undefined, ready);
        expect(await send(channel, { ...notice, phone: false }, signal)).toBe("failed");
      }
    expect(attempts).toBe(0);
    expect(settings).toBe(0);
    expect(errors).toHaveLength(8);
    expect(errors.every(message => message.includes("phone delivery is disabled") && !message.includes(notice.text))).toBe(true);
  } finally { log.mockRestore(); }
});

test("ordinary event fallback without an explicit mute remains accepted", async () => {
  let attempts = 0;
  const run = async (command: string[]) => {
    attempts++; expect(command.at(-1)).toBe("--receipt-json");
    return { code: 0, text: '{"status":200,"replyLink":false}' };
  };
  const send = levelTransports("", "/unused", run, "event", "", undefined, () => true);
  expect(await send("lead", notice, signal)).toBe("accepted");
  expect(attempts).toBe(1);
});

test("permitted normal prices keep the existing single-send behavior", async () => {
  let attempts = 0;
  const run = async () => { attempts++; return { code: 0, text: '{"status":200,"replyLink":false}' }; };
  const send = levelTransports("", "/unused", run, undefined, "", undefined, () => true);
  expect(await send("telegram", { ...notice, channels: { telegram: "pending", lead: "pending" } }, signal)).toBe("accepted");
  for (const state of ["accepted", "failed", "uncertain", "pending", "suppressed"] as const)
    expect(await send("lead", { ...notice, channels: { telegram: state, lead: "pending" } }, signal)).toBe("accepted");
  expect(attempts).toBe(1);
});

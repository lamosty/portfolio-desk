import { secret } from "./config";

export const DEFAULT_TELEGRAM_QUIET_SECONDS = 20;
export const DEFAULT_TELEGRAM_REPLY_MINUTES = 5;
const REPLY_MINUTES_ERROR = "DESK_TELEGRAM_REPLY_MINUTES must be an integer from 1 to 30.";

function boundedPositiveInteger(value: string | undefined, fallback: number, maximum: number, error: string): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number) || number > maximum) throw new Error(error);
  return number;
}

export function telegramQuietSeconds(value?: string): number {
  return boundedPositiveInteger(value, DEFAULT_TELEGRAM_QUIET_SECONDS, 180,
    "DESK_TELEGRAM_QUIET_SECONDS must be an integer from 1 to 180.");
}

export function telegramReplyMinutes(value?: string): number {
  return boundedPositiveInteger(value, DEFAULT_TELEGRAM_REPLY_MINUTES, 30, REPLY_MINUTES_ERROR);
}

export function configuredTelegramReplyMinutes(): number {
  return telegramReplyMinutes(process.env.DESK_TELEGRAM_REPLY_MINUTES ?? secret("DESK_TELEGRAM_REPLY_MINUTES"));
}

export function telegramReplyTimeoutText(minutes: number): string {
  const value = telegramReplyMinutes(String(minutes));
  return `The desk could not answer because it took longer than ${value === 5 ? "five" : value} minute${value === 1 ? "" : "s"}. Please try again.`;
}

// The shell job runner uses this same parser, rather than a second set of rules.
if (import.meta.main) {
  try {
    if (process.argv[2] !== "reply-minutes") throw new Error();
    process.stdout.write(String(configuredTelegramReplyMinutes()));
  } catch (error) {
    console.error(error instanceof Error && error.message === REPLY_MINUTES_ERROR ? REPLY_MINUTES_ERROR : "Telegram reply settings could not be read.");
    process.exitCode = 1;
  }
}

# Optional board allowance fallback

This is an optional feature for installations that run the desk on a Coplora board.
Without it, Telegram replies and other routed jobs keep their normal engine choice from
`DESK_JOB_ENGINE`, `DESK_JOB_MODEL` and `DESK_JOB_EFFORT`, plus any existing usage
reader and fallback settings described in [Telegram](telegram.md).

## What it does

Before a new Telegram conversation or an accepted-alarm read starts, the desk reads
the board's cached usage for the primary engine once. When the primary engine is
confirmed to be short of allowance and the fallback engine has proven room, the work
starts on the fallback engine instead. When usage is unknown, stale or malformed, the
primary engine is still tried. Existing conversations are never re-routed, and the
check never starts a schedule, a queue or a model run of its own.

The primary and fallback choices and the guard thresholds are defined in
`src/telegram-routing.ts`; change them there if your installation uses other engines.

## Turning it on

Set `DESK_BOARD_USAGE_READER` to the path of one executable that takes no arguments
and prints one JSON object (at most 16 KB, within 15 seconds) built from the board's
host usage cache. The installation writes that executable and the private mapping it
uses; neither ships with this repository. The reader must not trigger a fresh provider
quota read, and its raw output is held in memory only, never logged or saved.

The validation rules for the reader's output (freshness limits, required windows and
the applicability fields) are in `src/telegram-routing.ts` and its tests. Anything that
fails them counts as unknown usage, so the primary engine is used.

# Telegram (optional)

Create a bot with [BotFather](https://t.me/BotFather), then start your own private chat with it.
Use the numeric ID of that chat. Check the recipient before enabling any notices and
whenever you change your bot or chat. The sender checks the number’s format. It
cannot verify that the chat belongs to you.
Set `DESK_TELEGRAM_BOT_TOKEN` and the numeric `DESK_TELEGRAM_CHAT_ID` in your private
desk env file or process environment. The usual `secret()` lookup applies; the legacy
`OML_TELEGRAM_BOT_TOKEN` and `OML_TELEGRAM_CHAT_ID` names are fallbacks when desk names
are absent. Keep credentials outside the repository and command arguments.

Sending notices doesn't need the listener. The listener reads what you write to the bot, and it
sends the price alarms you agreed through `price_watch`. Before you start it:

- Answering you needs a Coplora board, which isn't public yet. Without one, the listener can only
  reply that its agent failed to start.
- A failed reply can stop the listener, and nothing in this repository restarts it.

Run `bun scripts/telegram-listen.ts`. It reads human messages from the configured chat:
text, captions, photos and image documents (JPEG, PNG or WebP, checked by their first
bytes), plus Ogg Opus, MP3 or M4A voice notes and audio, also checked from their bytes
before transcription. File names and declared MIME types do not establish the format.
Saved image/audio paths and any transcript travel with the batched messages. Other
media receive a short explanation; failed downloads or transcription do too. Other
chats, bot messages, edits and callbacks are ignored. Each file is limited to 10 MB,
each answer to six media files, and audio to five minutes.

The listener waits for the configured quiet window before answering a whole burst.
`DESK_TELEGRAM_QUIET_SECONDS` accepts 1–180 seconds (default 20; 150 batches for
two and a half minutes). Messages received during an answer wait for the next burst.
An ordinary reply goes to the Coplora conversation linked by the latest outgoing
notice. Its final message is forwarded as written, with an **Open** button; detailed
answers exceeding Telegram's limit are split into parts. Every accepted outgoing
button records its conversation in `thread.jsonl`. If the latest notice has no
conversation, or that conversation is closed or unreachable, the listener starts
`Telegram reply HH:MM` in the configured Coplora folder using `jobs/reply.md`, the recent
thread and the new messages. Old conversations stay idle; the listener does not close them.

`DESK_TELEGRAM_REPLY_MINUTES` accepts 1–30 minutes (default 5). For ordinary replies
it controls when to send one short still-working notice
with the Open button. The listener then keeps watching until the turn ends and
forwards a late final answer once; after four caps it stops watching and says so
with the Open button, so a stuck turn cannot hold later messages. It shows typing while waiting. Coplora sends are
immediate, omit `report`, and are never automatically replayed after an uncertain
response. Agents use the normal repository desk server and their ordinary board
tools; they do not send Telegram messages themselves. The installed MCP client
uses the existing tools-key file reference, bounded output and a per-call timeout;
key contents and raw failures never enter logs or model prompts.

New conversations keep the existing engine choice. With `DESK_BOARD_USAGE_READER`,
one Board-cache observation chooses the primary Claude model (configured Claude effort),
or the Codex fallback set in `src/telegram-routing.ts` when Claude is confirmed short and
the fallback has proven room. Unknown Claude usage still tries the primary. See
[Board allowance routing](astra-fallback-board.md) for evidence requirements.
Without that reader, `DESK_JOB_ENGINE`, `DESK_JOB_MODEL`, `DESK_JOB_EFFORT` and the
existing optional usage reader/fallback settings retain their preflight choice.
Partial or invalid fallback settings still stop startup. No quota read is needed
to continue an existing conversation. A failed send is not replaced with another
conversation, since the original input may already have arrived.

With private site Ask enabled, the same listener also claims the site's durable inbox.
These turns use the existing reply runner, conversation selection and hourly counter,
serialized with Telegram replies. Page questions and answers enter `thread.jsonl`, with
their source and saved context, but produce **no Telegram send**, typing action or waiting
notice. Ordinary Telegram messages retain their current delivery behavior. Page context
is reference material; exact owner words are stored separately. Page messages are excluded
from Telegram-only agreement witnesses. See [Ask from a page](site.md#ask-from-a-page) for
private configuration, limits, crash recovery and the separately approved activation.

Accepted-alarm reads and agreed-price alert preparation keep their existing job
routes, independent drafts, publication and run-evidence records. Their reply-minute
setting remains an engine deadline. Their recognized-limit fallback rules are unchanged.
Cancellation or a crash is never automatically replayed.

For voice/audio, set `DESK_TELEGRAM_TRANSCRIBER` in the private env file or process
environment to one installed executable's path (no shell command or extra arguments).
It receives the saved audio path as its only argument and prints the transcript to standard
output. It has 150 seconds; non-zero exit, empty output or output over 32 KB fails safely.
No transcriber is installed by the desk. Without this setting, the bot asks you to type.
Voice transcripts enter the conversation as your words. The reply brief asks the agent
to include a short “Heard:” line so you can spot a mishearing. Forwarded audio remains
quoted material.

`DESK_TELEGRAM_RUNS_PER_HOUR` sets the rolling hourly cap (default 20). Private offset,
pending messages and cap state live in `<dataDir>/telegram/state.json`; sent and received
text and media references are retained in `thread.jsonl` there (directory 0700, files 0600).
Saved media is kept as evidence under `<dataDir>/telegram/media/` (0700; files 0600),
including audio whose transcription failed. File names are generated locally; Telegram
names and download URLs are never stored. Media and failed reads count toward the same
hourly reply cap; capped bursts are not downloaded. Restarting preserves
the offset and pending burst. A run already started is never replayed, including one
interrupted by a crash; ask again if it did not finish. Recent memory is the last 40 messages.
The private state's `activeAnswer: true` marker covers the entire answer, including awaited
delivery of plain failures and read-error replies. It clears only after the answer settles.
Startup under the exclusive listener lock clears a stale crash marker without replaying
claimed work or dropping the retained next burst. Arrivals during an answer wait together
until the quiet time from their last arrival has elapsed, or until the current answer finishes
if that happens later. Deployment idle checks must include this marker, not just the job lock
or context file.
Use one listener per bot. A webhook or another poller causes a clear exit; the listener
never removes a webhook. `ops/systemd/desk-telegram.service` is an optional user-unit
example with paths to edit; nothing is installed by default.

To send one plain-text message, pipe standard input into `bun scripts/telegram-send.ts`.
Optional arguments are label/HTTPS-address pairs, for example
`printf 'Your report is ready.' | bun scripts/telegram-send.ts 'Open report' 'https://example.com/report'`.
In plain-text mode it prints the absolute HTTP status, or zero when no status is
available. Check the exit code as well. A printed 200 alone cannot prove delivery.
For a message with buttons, the sender makes one plain-text attempt after an unsuccessful
HTTP 400 response. Other failures do not trigger this fallback.

A failed ordinary reply can stop the listener. The example service sets `Restart=no`.
Check the saved thread and service log before restarting it. Leave an uncertain send
on hold to avoid a duplicate.

Scheduled
senders using this script share the listener's thread record. Existing senders must be
switched separately; messages sent outside these scripts are not part of its memory.

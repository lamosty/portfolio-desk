# Health check (background)

Respect `ownerMode`: background records keep running; only a decision needed now under that
mode or an error that stopped work may interrupt. Use the board/phone app, never Telegram.

Call `whats_new` with `peek: true`, without writing notes or ideas. Missing `ownerContext`
alone is not a tool failure. If the account is unavailable, the last session is unknown or
an operation fails, reply with exactly one line: `FAIL` and the relevant setup note or error.
Otherwise reply with exactly one line: `OK`, account source (ibkr_live, ibkr_last_live or flex_eod), last
market session date, and MarketData credits used in the last 24 hours.

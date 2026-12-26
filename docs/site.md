# Private site login

The web server serves the desk pages and API from one port. With no private site config, it accepts loopback connections and loopback Host headers only, with no login. Demo mode (`DESK_DEMO=1`) ignores private site config and stays login-free and loopback-only.

The recording view (`?view=recording`, off with `?view=normal`) masks euro amounts and share or contract counts for six hours in that browser. It is a partial mask: dollar figures, names and dates stay visible, so published captures come from the demo on made-up data; see [recording.md](recording.md).

## Configure the site

Create `<dataDir>/private/site.json`, where `<dataDir>` is `DESK_DATA_DIR` or the default `~/.oml-desk`:

```json
{
  "origin": "https://desk.example.org",
  "login": "passkey"
}
```

Use the exact HTTPS origin, without a trailing slash or path. Its hostname becomes the passkey relying party. Changing the hostname requires fresh enrollment. Invalid config prevents startup. Treat this file and the whole data directory as private; never commit them.

Run the existing server with `bun run src/web/server.ts`. `DESK_WEB_HOST` defaults to `127.0.0.1`; `DESK_WEB_PORT` selects the port. A non-loopback bind requires login config. Config changes take effect on the next server start.

Set `DESK_SITE_LOGIN=required` for a server behind a public reverse proxy, even when it binds to loopback. Startup then fails unless a valid passkey config is present. This also prevents demo mode from bypassing a managed private site's login requirement.

## Enroll and revoke

After configuring HTTPS and starting the server, run:

```sh
bun scripts/site-enroll.ts
```

It sends a one-use invitation to the same private Telegram chat as `scripts/telegram-send.ts`. Both use `DESK_TELEGRAM_BOT_TOKEN` and `DESK_TELEGRAM_CHAT_ID`, with the legacy `OML_` names as fallbacks, through the existing private settings loader. Enrollment does not save its invitation in the research conversation history. Open it on your trusted device and create a passkey. It expires after 15 minutes; creating another invitation invalidates the previous one. The invitation is a bearer credential: keep it private.

For installations without Telegram, run `bun scripts/site-enroll.ts --print` yourself on your own machine. This intentionally prints the private invitation. Never paste it into logs or issue reports.

To remove every passkey, session and outstanding invitation immediately, including from a running server:

```sh
bun scripts/site-enroll.ts --revoke
```

Then run enrollment again. The CLI only enrolls the first passkey; replacing it requires revocation. Public keys, counters, sessions, one-use challenges, invitations and rate limits live in `private/site/auth.sqlite`. Enrollment, counter updates and revocation commit together with their session changes. The server creates `private/site/session.key` with mode `600`. Back up these private files together, and never publish them.

On upgrade, stop old-version web/CLI writers before starting the new code. The first new process imports an existing `private/site/passkeys.json` into SQLite in one transaction. Invalid or duplicate entries stop startup without a partial import. A migration marker is saved even if that file is absent. The legacy file is left untouched as a private backup and is ignored thereafter, so restarting after revocation cannot restore its stale keys. Existing session secrets and session rows are retained.

## Reverse proxy

Terminate HTTPS at your proxy and forward requests to the loopback Bun port. Preserve the public Host header (`proxy_set_header Host $http_host` in nginx). The server uses the configured origin, never forwarded headers or the connection's source address, to validate the site and passkey responses. Do not cache pages or API responses. Redirect HTTP to HTTPS at the proxy.

All pages and API routes require login, including requests from local agents. Only the login page, its two assets and the login handshake are public. Cookies are Secure, HttpOnly and SameSite=Strict, and expire after 30 days without sliding renewal.

Passkeys cannot feasibly be guessed. Application limits protect resources: the login handshake has one high ceiling of 600 requests per minute, and each browser can request 20 new challenges per minute. Reopening bootstrap retains a valid browser's allowance. Its last issued challenge can still be verified after that allowance is exhausted. These are not client-IP limits: the Bun server never trusts forwarded addresses. A sufficiently large flood can still reach the shared resource ceiling.

Apply per-client limits at nginx, using the actual connection address. Put this zone in the `http` context:

```nginx
limit_req_zone $binary_remote_addr zone=site_auth:10m rate=10r/m;
```

Inside the existing HTTPS `server` block, give `/auth/` its own proxying location. Adjust the upstream port to your Bun server:

```nginx
location ^~ /auth/ {
    limit_req zone=site_auth burst=20 nodelay;
    limit_req_status 429;
    proxy_set_header Host $http_host;
    proxy_pass http://127.0.0.1:3000;
}
```

This syntax is checked by the focused nginx-config test without starting a proxy. Requests from one connection address share its allowance; other addresses keep theirs. Keep the normal proxy location for pages and other API routes. If another proxy sits in front of nginx, configure trusted real-IP handling explicitly there; never accept arbitrary client-supplied forwarding headers as identity. TLS, Secure/SameSite browser behavior and a hardware passkey still need a smoke test against the final proxy configuration at cutover.

Browser writes must send the CSRF token returned by `GET /auth/session` in `X-CSRF-Token`, plus the configured origin in the browser's Origin header. Login uses its own short-lived CSRF token from `GET /auth/bootstrap`. `POST /auth/logout` ends the current session and requires the session's CSRF token. The existing page's refresh button handles this automatically. Direct desk tools and scheduled jobs do not use the HTTP server and need no login exception.

## Ask from a page

Ask uses the existing Telegram listener and Coplora reply flow. A question asked on the
site gets its answer on the site only: no Telegram message, typing action or waiting
notice is sent. Both the question and answer enter the shared private transcript, so
a later Telegram reply has that context and can continue the same conversation.
The public repository contains the entire adapter; only installation values are private.

To enable it, add `"ask": { "enabled": true }` to the existing private `site.json`,
alongside `origin` and `login`. The web server and listener must use the same data directory.
The listener retains its existing private bot/chat settings and private Coplora settings;
there is no second bot, agent service or public session binding. Missing Ask configuration,
missing passkey login or demo mode disables Ask. A listener heartbeat must be fresh before
the site accepts a question. Changing configuration takes effect on the next process start.

The browser submits exact owner words and saved page references to `POST /api/ask`.
The server resolves company, odds-card, note and Plan-question context from saved data.
Plan answer chips use this same endpoint; stale questions/options are rejected. Excerpts
are reference material, not owner instructions. Card choices are recorded by the replying
agent only from explicit owner words, never inferred from opening a card or asking about it.
Page input is not a Telegram transport witness for order or alarm agreement.

`GET /api/ask` returns the bounded shared conversation and recent page-turn states.
`GET /api/ask/events` sends these full snapshots over authenticated SSE: queued, working,
then the final answer. The existing Coplora flow provides final answers rather than token
deltas. Reconnecting replays the current snapshot, including completed answers; closing
the sheet does not cancel or resend a question. No transcript is put in browser storage,
the service worker or a public cache. Chat ids, Coplora ids/links and media paths are omitted.
Revocation and session expiry close active streams as well as blocking new requests.

Every write uses the existing session CSRF and exact-Origin check. Bodies are limited to
24 KB and questions to 4,000 characters. Durable owner-wide admission permits five page
submissions per minute and at most five outstanding turns. Execution spends the listener's
existing rolling hourly allowance, shared with Telegram and alarms, not another allowance.
The site conservatively reserves available execution slots for outstanding page questions.
At most four Ask event streams are open per web process. Duplicate send keys reuse the
original turn; an uncertain agent send is never automatically retried.

Queue/claim state is in `private/site/ask.sqlite` (directory 0700, file 0600), and shared
history/bindings remain in `telegram/thread.jsonl`. Only the listener claims work and writes
its existing `telegram/state.json`; it handles one answer at a time. A restart marks claimed
page turns interrupted rather than replaying them. Unclaimed questions remain queued.

Activation is an operator step after review: enable the private setting, load this web
build through the normal site release, then restart the configured reply listener through
the installation's approved service-management path in its approved maintenance window. First check
that its active-answer marker is clear and that neither Telegram bursts nor page turns
are pending. The build and tests never restart the installation. Afterwards, check the
authenticated Ask view says Ready; with approval for a real smoke question, confirm its
working state and final page answer, zero Telegram notification, and continuation in the
shared conversation. The code suite proves that route with fake Telegram and Coplora clients;
it does not prove the installed bot/board binding until that smoke check.

## Price stream

`GET /api/prices` is one authenticated server-sent event stream per page. A server-wide
poller serves all tabs, starts with the first connected client, and cancels its socket,
requests and timer when the last client leaves. The login gate also checks each batch;
revoked or expired sessions lose the stream. Closing the web server closes its streams.
No running installation is changed by adding the endpoint.

After-close collection can use paid credits. During regular and extended US hours, the price stream requests a short batch of
IBKR equity ticks when configured. If you [enable Yahoo](setup.md#configuration-and-data-sources),
it can fill missing prices. Those prices carry the Delayed label and retain their original
times when reused for up to one minute. With Yahoo off, some prices may be missing.
Bitcoin and ether use public Coinbase prices at all hours. Outside US hours,
equities retain their saved close and Snapshot label. After each US regular close the
shared loop also reads the first page's 11 US funds once from MarketData's live prices
endpoint with `extended=false`, through the polite transport and existing daily budget.
Each fund is claimed on disk before the read, so tabs, reconnects and server restarts
cannot repeat the paid request that evening, including on failure. The close and its
session date are retained separately from the provider's later observation clock.
Indices and other rows without that source keep their actual daily-bar date. This small
collector has a separate, prices-only access scope; the ordinary stream still cannot
make paid reads. Other page/API reads retain their cache-only policy.
Every price includes its symbol, currency, observation time, source and Live / Delayed /
Snapshot label. Stale observations stay Snapshot even when their connection is healthy.
A live price changes displayed prices and distances, never account weights, cash, returns,
watcher consent or executions. Historical sparklines retain their closing-date basis.

To enable IBKR, allocate an unused dedicated client ID in the existing private
`<dataDir>/desk.config.json` loader's optional `sitePrices.ibkr` object, with `clientId`,
`host` and `port`. Host and port default to loopback and 4001. There is deliberately no
default client ID and no `DESK_IBKR_CLIENT_ID` override for this socket. Missing allocation,
a conflict with the configured account/order client, or a phone login dropping the
broker session falls back without breaking the page. Reserve the allocation exclusively
for this web process; do not run another web process with it. No credential file is
needed by this price adapter.

`web/calendar.json` is a sample schedule whose last listed event is 9 December 2026;
refresh it yourself before relying on future calendar coverage. The demo never reads it: it makes
up its own dates in its data folder.

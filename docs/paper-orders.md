# Agreed paper orders

This optional writer transmits only a delivered order proposal that the owner explicitly
accepts in their private Telegram chat. It supports USD shares/ETFs, standard US options
(100 shares per contract), and two to four option legs on one underlying as a SMART BAG.
It refuses live accounts, live gateway ports, unbounded short calls and uncovered stock
sales. Other currencies, adjusted options and stock-option combos are refused in v1.
No placement, modification or cancellation MCP tool is installed.

## Owner setup: a second gateway

1. In IBKR Client Portal, open Settings → Paper Trading Account. Activate paper trading
   if needed and obtain its separate paper username/password. Keep credentials outside
   the repository. Use the paper login, never a live login with a different socket port.
2. Launch a separate IB Gateway instance with its own settings directory. On a standard
   Linux install, create `~/Jts-paper` and launch the installed `ibgateway` with
   `-J-DjtsConfigDir="$HOME/Jts-paper"`; this install4j VM argument overrides the settings
   directory without editing the live launcher's options. Confirm the separate **Settings
   directory** on the login screen. Choose **Paper Trading** and use the paper credentials. Keep the live gateway running with its
   existing settings directory and port. Gateway/service provisioning and credentials
   remain the owner's work; this CLI never starts or manages a gateway or service.
3. In the **paper** gateway, Configure → Settings → API → Settings: enable socket clients,
   set socket port **4002**, allow localhost, and turn off **Read-Only API** there. Leave the
   live gateway unchanged. Confirm the paper account in the gateway's account selector.
   The writer requires its exact private paper account ID, checks the managed account
   response, and refuses every account outside the supported paper prefix. Neither the
   CLI nor notifications print account IDs. The API does not expose its read-only setting;
   the first approved paper order is the write-permission test.
4. Give the paper login real-time US equity and OPRA market-data permissions, using IBKR's
   paper-data sharing setting if available for this account. Delayed/frozen data cannot
   trigger or price an order. Live and paper market-data sharing has IBKR session restrictions;
   check permissions in the paper gateway rather than assuming the live login's feed is shared.
5. Merge this object into private `~/.oml-desk/desk.config.json`, retaining existing settings.
   Replace the placeholder account privately and reserve client **87** for this writer only:

   ```json
   {
     "orders": {
       "enabled": true,
       "allowedMode": "paper",
       "maxOrderPctPortfolio": 10,
       "maxTransmittedPerDay": 20,
       "maxSpreadPct": 10,
       "connection": {
         "host": "127.0.0.1",
         "port": 4002,
         "clientId": 87,
         "account": "<paper account ID, supplied privately>"
       }
     }
   }
   ```

   These defaults live in code; no private installation is enabled by a checkout. The
   writer never falls back to `IBKR_TWS_HOST`, `IBKR_TWS_PORT`, the live account, or the
   analyst's process-specific client ID. Keep the writer's client ID stable across runs:
   IBKR only permits cancellation by the API client that owns the order. A foreign client's
   tagged order produces an explicit unconfirmed-cancellation notice and needs manual
   cancellation in the paper gateway. Never use a global cancel that touches other orders.

6. From the repository run `bun scripts/orders.ts check`. It reads managed accounts,
   open/completed orders, executions and the portfolio, without placing an order. A
   successful check reports paper identity and portfolio availability without account IDs.
   A paper gateway that is absent, logged out, read-only, missing a feed, or refusing a
   contract is never silently replaced by a live connection.
7. The installation owner restarts the existing Telegram listener after adopting the code.
   For the documented `desk-telegram` user unit the owner's command is
   `systemctl --user restart desk-telegram.service`. The agent does not run it.

[IBKR API setup](https://www.interactivebrokers.com/campus/trading-lessons/installing-configuring-tws-for-the-api/)
documents the separate paper port and read-only setting.
[IBKR combinations](https://www.interactivebrokers.com/docs/tws-api/contracts/combos-spreads)
documents BAG leg contracts, ratios and directions.

## Prepare, agree, run

The installation prepares a private JSON file against a **current** idea ID. For example, with
a made-up symbol, quantity, price bound and end date that the real file replaces with the
agreed terms:

```json
{
  "ideaId": "<current idea ID>",
  "mode": "paper",
  "instrument": { "kind": "stock", "symbol": "SYN", "currency": "USD" },
  "side": "BUY",
  "quantity": 2,
  "bound": 100,
  "tif": "GTD",
  "endDate": "2027-02-12",
  "allowOpening30Minutes": false,
  "conditions": [
    { "kind": "time", "after": "10:00" },
    { "kind": "price", "op": "<=", "value": 100 },
    { "kind": "change", "op": "<", "value": 0 }
  ]
}
```

An option instrument additionally has `expiry`, `right` (`C`/`P`), and `strike`, and
`kind: "option"`. A combo has `kind: "combo"` and a `legs` array instead, each with
`expiry`, `right`, `strike`, integer `ratio`, and `side` (`BUY`/`SELL`). Every leg uses the
same underlying, currency and standard multiplier. Leg directions describe a BUY combo;
a SELL combo reverses them. Quantity is shares or whole contracts/combo units. The bound
is a positive share price or premium per share, excluding fees. The order summary repeats
the direction convention. `DAY` validity ends that New York day; `GTD` may retry through
the explicit end date. No option may expire before that end date.

```sh
bun scripts/orders.ts prepare "$HOME/.oml-desk/paper-order.json"
```

The existing trusted listener delivers the exact proposal, execution policy and a unique
`yes ORDER …` approval line. The owner types that line in the private bot chat. Ordinary
“yes”, alarm agreement, notes, forwarded posts, images, captions, voice transcripts and
LLM output cannot arm an order. Input witnesses use the existing retained Telegram consent
verification. Telegram replay is idempotent. Offers with uncertain delivery cannot be agreed.
Every idea amendment, including quote-only repricing, retires the order consent and requests
cancellation of its open attempt. A new ORDER agreement is required.

The manager installs a Coplora interval schedule **each minute**, with no model invocation
(replace `/path/to/checkout`):

```sh
env DESK_DATA_DIR="$HOME/.oml-desk" bun /path/to/checkout/scripts/orders.ts tick
```

The CLI holds a kernel `flock` during broker work; overlapping runs exit without sending.
There is no new service and no local long-running quote loop. It fetches live quotes only
in the US regular session while an armed consent is eligible. The first 30 minutes are
excluded unless the offer explicitly allows them. Time conditions are New York wall-clock
times that apply each eligible day; price and percent-change conditions all join with AND.
Percent change is the fresh last price against the previous close.

Bid and ask must both be present, live, no more than 60 seconds old, uncrossed, and within
the private spread cap (default 10% of midpoint). Underlying price/change triggers also
require a fresh exchange trade timestamp. A BAG uses its own bid/ask when available;
otherwise it uses simultaneous live leg quotes to construct bid/ask and their midpoint.
Missing IBKR tick information refuses a combo rather than guessing an increment.
Single-contract prices use IBKR market rules, including price tiers.

The first limit is the tick-rounded midpoint, clamped inside the agreed buy cap or sell
floor. Later polls move one tick toward the far side, no sooner than 30 seconds apart and
never through the bound. A minute schedule normally means one step each minute. Failed
conditions or missing/wide prices cancel the current attempt; polling cannot prevent a
fill between checks. IBKR holds a GTD limit expiring at the earlier of 10 minutes or the
regular session close, even if the runner crashes. Each attempt uses that short GTD life;
the offer's DAY/GTD and end date govern whether a later day may try the remaining quantity.

There is at most one attempt per US trading day and one live attempt per consent. A later
attempt requires a confirmed terminal cancellation/rejection and reconciled fills; missing
orders or an uncertain response never prove absence. Partial fills reduce the remaining
quantity across all attempts; full fills close the consent. Each attempt has a durable,
unique `oml-desk:<consentId>:<n>` reference. SQLite FULL transactions claim before sending;
unknown acceptance freezes that attempt for reconciliation, never automatic replacement.
Open orders, completed orders and executions are reconciled before placement.

The portfolio cap uses USD portfolio value from the paper account, converting its base
currency using IBKR's account FX rate. Shares use gross value, short puts use full strike
collateral, and options use conservative premium/expiry exposure. Existing and newly
submitted stock sells reserve held shares, including manual open sells. The daily cap
counts durable transmission attempts (including uncertain sends) by desk calendar day;
modifications do not consume another slot.

## Stop and recover

The owner's typed `stop orders` disables transmission immediately and asks the serialized
runner to cancel all open desk-tagged orders. It bypasses analyst rate caps and burst timers.
The owner can also run `touch "$HOME/.oml-desk/orders.stop"`; the next tick cancels desk
orders and latches the stopped state. Remove that file and type `resume orders` to resume.
Neither switch touches manual orders. A stop ends today's attempt; resuming cannot create
another attempt on the same US day.

The trusted listener sends concise transmitted, filled, cancelled and rejected notices;
broker disconnection is reported once until a successful reconciliation. Uncertain Telegram
delivery is retained and never automatically resent. With no broker connection, cancellation
cannot be confirmed; open limits retain their short broker expiry. Inspect the paper gateway
if a notice says cancellation is unconfirmed. Never clear the durable ledger to retry an
uncertain send, and never change account/client identity while orders remain unresolved.

## Validation

`bun run test test/orders.test.ts test/ibkr-orders.test.ts test/orders-telegram.test.ts`
uses fake brokers, fake IBKR event streams and fake Telegram APIs; it sends no real order
or message. Run the existing listener regression tests after listener changes. The full
suite must use the installation's heavy-test wrapper. A real paper fill trial remains
separate: start/configure the paper gateway, pass `check`, obtain a fresh exact ORDER assent,
and inspect paper transmission, fill/expiry and stop behavior in the gateway.

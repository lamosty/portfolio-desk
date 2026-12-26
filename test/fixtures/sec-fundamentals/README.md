Recorded public SEC Companyfacts, 2026-09-30 (UTC). These are selected standard
concepts/units/observations ending on or after 2023-07-01, retained as filed,
including duplicates, comparative contexts, dates, fiscal metadata and accessions.
Labels/descriptions and unrelated concepts are omitted. No account data or quotes.

- microsoft.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0000789019.json
- jpmorgan.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0000019617.json
- figma.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0001579878.json
- circle.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0001876042.json
- apple.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json

Tests use explicit synthetic prices. The adapter/cache/tool probes use synthetic
ticker aliases mapped to public issuer CIKs; no holdings or private defaults.

Weekday additions, copied from already recorded public responses on 2026-10-12;
selected USD standard facts ending on/after 2025-01-01 and filed by 2026-10-12:

- ice.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0001571949.json
- sailpoint.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0002030781.json

Software deductions use cash PaymentsToDevelopSoftware, not asset additions or
amortization. ICE reports DebtLongtermAndShorttermCombinedAmount separately from
its overlapping short-term and current-maturity presentations. No live fetch.

Added 2026-11-02 for the revenue-series and stale share-count checks, trimmed the same way:

- aaoi.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0001158114.json
- lite.json: https://data.sec.gov/api/xbrl/companyfacts/CIK0001633978.json

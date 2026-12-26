# Daily bitcoin fund observations

Daily flows are estimates of net share creations, calculated from issuer observations supplied in a local file. No issuer downloads run automatically. The terms review is in [Jobs](jobs.md#daily-bitcoin-fund-source-review).

Obtain data that you have permission to use, then import a JSON file:

```sh
DESK_DATA_DIR=/path/to/desk-data bun scripts/import-btc-issuer-flows.ts --file /path/to/observations.json
```

This command requires an explicit data folder, reads only the named local input, and writes `btc-issuer-observations.json` there. It does not load installation settings, contact an issuer, or change historical `btc-fund-flows.json`. The market tool reads these observations directly; collection and a model call are unnecessary. Stored files have mode 600 and are replaced atomically.

A manually prepared CSV is also accepted, with this exact unquoted header:

```csv
fund,date,sharesOutstanding,navUsd,sharesAsOf,navAsOf,splitNewPerOld,sourceName,sourceUrl
EXAMPLE,2026-03-02,100000,40,2026-03-02,2026-03-02,1,Example issuer,https://example.com/fund.csv
EXAMPLE,2026-03-03,101000,42,2026-03-03,2026-03-03,1,Example issuer,https://example.com/fund.csv
```

Blank numeric cells are null. Blank date cells are null. Use JSON for source labels containing commas or quotes, or to declare a fund that has no rows at all. CSV coverage is the union of fund keys present; include explicit null rows for missing observations. Export calculated flows to a new file, in dollars, with:

```sh
DESK_DATA_DIR=/path/to/desk-data bun scripts/import-btc-issuer-flows.ts --file /path/to/issuer-observations.csv --output /path/to/expected-flows.csv
```

The export contains a date, each supplied fund's flow, the number reporting, the complete total and the five-session total. Unavailable cells are empty. Output files must not already exist. Replaying a duplicate input changes no observations; a late row or correction recomputes the following session and totals. The regression test checks all twelve fictional expectations over the initial, late and corrected datasets, including zero on price-only moves and a two-for-one split. Its five-session total is unavailable across the missing session, then 4,550,000 dollars after arrival, then 4,510,000 dollars after correction.

## File format

The import file and stored file use the same schema. This example uses a fictional fund and invented numbers:

```json
{
  "version": 1,
  "funds": ["EXAMPLE"],
  "observations": [
    {
      "fund": "EXAMPLE",
      "date": "2026-03-02",
      "sharesOutstanding": 100000,
      "navUsd": 40,
      "sharesAsOf": "2026-03-02",
      "navAsOf": "2026-03-02",
      "splitNewPerOld": 1,
      "source": { "name": "Example issuer daily file", "url": "https://example.com/fund.csv" }
    },
    {
      "fund": "EXAMPLE",
      "date": "2026-03-03",
      "sharesOutstanding": 101000,
      "navUsd": 42,
      "sharesAsOf": "2026-03-03",
      "navAsOf": "2026-03-03",
      "splitNewPerOld": 1,
      "source": { "name": "Example issuer daily file", "url": "https://example.com/fund.csv" }
    }
  ]
}
```

`funds` is the complete coverage denominator you intend to supply, including funds with missing observations. Declare every US spot bitcoin fund if you want to measure that group. A subset is always labelled as supplied funds, never the entire market. ARKB is normalized to its successor ticker TBIT; supplying both names in the denominator is rejected to prevent double counting.

Each observation has its own fund, session date, issuer dates and source. Shares are the actual outstanding share count, not assets, bitcoin holdings, basket size or units in thousands. NAV is US dollars per share. Use `null` for a missing shares, NAV, issuer date or split figure. Missing fields are invalid; missing cells are never filled or carried forward. The source URL is provenance only and is never fetched.

`splitNewPerOld` is the number of new shares for each old share on that session: 1 for no split, 2 for a two-for-one split, 0.1 for a one-for-ten reverse split, or null if unknown. Supply actual counts and the matching unadjusted NAV. Do not mix adjusted share history with unadjusted split factors.

Imports merge by fund and session. A later observation replaces that cell, including explicit nulls. Omitted observations remain stored. The fund denominator is the union of imported lists, so a correction cannot silently reduce coverage. Adding a newly launched fund therefore makes earlier aggregate history incomplete; this conservative file format has no date-dependent membership model. Do not remove a retired fund by leaving it out of an update. A new complete dataset belongs in a separate data folder until reviewed.

## Calculation and market wording

For two consecutive US trading sessions, estimated dollars are:

```text
(today's shares - previous session's shares × today's split ratio) × today's NAV
```

The example produces 42,000 dollars of estimated net creations. A NAV move with unchanged shares produces exactly zero. Shares multiplied by NAV is assets, not flow. Matching issuer dates are required for today's shares and NAV and the preceding share count. The first observation, missing cells, a session gap or an unknown split leave the estimate null. The existing exchange holiday calendar covers 2026 and 2027; estimates outside those years remain unavailable until the calendar is extended. Publication time and the date of the underlying observations can differ; never label a download date as the issuer's date.

Raw observations are retained and estimates recomputed on every read. A corrected count therefore changes that day and the following session; a late missing observation can repair both. A day missing any supplied fund has no full figure and names how many reported. A five-session figure requires five complete, consecutive sessions for the same coverage and source. It never bridges a missing session or includes historical post figures.

The newest issuer session supersedes historical posts only when its date catches up with them. Older historical rows retain their Farside attribution; an old file without per-row attribution is interpreted as Farside on read and is never rewritten by this import. Historical coverage uses the union of fund columns in that file, so an omitted column cannot certify a full day. Historical figures are unverified posts, not issuer estimates. Quarterly SEC reports remain a separate source and never stand in for daily figures.

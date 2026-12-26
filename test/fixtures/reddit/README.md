# Synthetic Reddit reader fixtures

These files are authored test data. No posts, authors, identifiers, text, prices,
counts or sentiment scores were captured from Reddit or Tradestie. Tests replay
these invented responses and never request live Reddit or Tradestie data.

- `wsb-search.atom` has three fictional posts in Reddit Atom format. Invented
  authors, post identifiers and links exercise author parsing, UTC dates, HTML
  decoding, long excerpt clipping and conservative ticker matching. One post uses
  the invented symbol FICC as a lowercase word (“ficc flip”) without naming the
  company; another names the invented FICX only to test matching.
  The deliberately unsorted dates also exercise source order and time filtering.
- `tradestie.json` has 50 fictional ticker-count and sentiment rows in the provider's
  response shape. The invented tickers, counts, labels and scores are test cases,
  not a provider snapshot or an investment signal.

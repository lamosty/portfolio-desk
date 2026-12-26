# Publishing a snapshot

Everything tracked by Git is public. Keep owner information and installation specifics in the
configured data directory (`DESK_DATA_DIR`, default `~/.oml-desk`), its `private/` folder,
the private environment file, or Coplora. That includes private configuration, account details,
conversation links, owner notes and publication settings. The development repository and its
old Git history stay private.

The test suite checks the paths and contents of every tracked file for private keys, common
token shapes, personal home paths, email addresses, broker account numbers and files larger
than 512 KiB. Example identities and domains are allowed. The explicit exemptions in
`src/leak-check.ts` have exact paths and reasons; synthetic account exemptions also restrict
the allowed value. Public SEC fixtures contain published corporate contact emails. The large
file allowlist is explicit and currently empty.

Public prose rules read the contents of text files (`ts tsx js mjs sh md json txt toml yml yaml
service timer html css`, tests included) and commit messages, never path names or data files.
They refuse a masculine pronoun anywhere (public text writes "the owner" and "they"), and a
month-and-day date or a decimal dollar price that has "the owner" or "owner's" on its own line
or on the line directly before or after. A comment explains a constraint in general words,
never as a story about a day.

Installation fingerprints live one per line in `private/leak-patterns.txt` under the data
directory. Blank lines and `#` comments are ignored. Literals match whole words without regard
to case; `re:` introduces a regular expression. Reports identify the pattern's line number,
never its text. Set `DESK_LEAK_PATTERNS` to use another file. Without a patterns file, public
clones still run every generic rule. Unreadable or invalid pattern files block the check.

Three more private rules derive from the data directory and do nothing when their files are
absent, as in a public clone:

- `owner-prose:quote` and `owner-prose:figure` read `private/owner-prose-sources.txt`: one
  file per line (absolute, `~/` or relative to the data directory), with blank lines and `#`
  comments ignored. A listed file that is missing blocks the check. Every double-quoted stretch
  of 18 characters or more in those files is a passage; a tracked file leaks it when the file's
  text contains it, ignoring case, curly quotes, line breaks and trailing punctuation. Dollar
  amounts with thousands separators, cents or four or more digits are figures and match exactly.
- `owner-fund` reads the private `desk.config.json` and `standing-plans.json` for fund symbols
  and names: wealth comparators, the ladder hurdle, trade proxies and their labels, pence-priced
  listings, non-dollar twins, instrument factors, daily-page entries of kind `fund`, and each
  standing plan's name, id, score symbol and instruments. They match as whole words, with case
  when they have no lower-case letter. Identifiers that the tracked `desk.config.json` or
  `config/standing-plans.example.json` already contains are public vocabulary and skipped.

`private/leak-allow.txt` lists, one per line with `#` comments, passages, figures and fund
identifiers that are public after all; it never touches `leak-patterns.txt`. An exemption in
`src/leak-check.ts` is different: it is public, names one path, rule and reason, and applies only
to public rules. No private rule can be exempted there.

Every finding names only a path, a line and a rule, never the matched text. The tree test also
checks every commit message, reporting a commit by its short id. `DESK_LEAK_BASELINE` names the last
commit to skip when a private checkout keeps an older history that is never published.

After reviewing and committing the tracked tree, make a public snapshot with:

```sh
bun scripts/publish-snapshot.ts --out ../oml-desk-public --author "Public Maintainer <maintainer@example.org>"
```

The output must be outside this checkout. Instead of passing the destination and identity,
you can store `dir` and `author` in the data directory's `private/publish.json`. Choose the
public identity deliberately; the script sets both author and committer through environment
variables and does not write identity settings to Git configuration.

The script archives `HEAD` (or `--commit`) into a temporary directory, then checks every
exported path, file and the publication message. Untracked and ignored development files
cannot enter the archive. `--dry-run` checks the export without creating or modifying the
public repository. `--message` overrides the default `Snapshot YYYY-MM-DD`.

A publication replaces the output repository's working tree, preserving only `.git`, then
makes one snapshot commit. Use a dedicated output repository: its working files are replaced.
An unchanged export makes no commit. The script prints the public commit and file counts,
and records successful publications in the private `publish-log.jsonl`. It never copies
private history, adds a remote, or pushes; review the public repository before publishing it.

-- Each event leaves only a digest and UTC day, with no item or source in this table.
CREATE TABLE IF NOT EXISTS seen (
  digest BLOB PRIMARY KEY CHECK (length(digest) = 32),
  day INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS seen_day ON seen(day);

CREATE TABLE IF NOT EXISTS totals (
  item TEXT PRIMARY KEY,
  total INTEGER NOT NULL CHECK (total > 0)
) WITHOUT ROWID;

-- Public catalogue data, refreshed independently of reports.
CREATE TABLE IF NOT EXISTS catalogues (
  source TEXT PRIMARY KEY,
  items TEXT NOT NULL
) WITHOUT ROWID;

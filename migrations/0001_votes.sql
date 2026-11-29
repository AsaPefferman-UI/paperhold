-- Feedback votes (functions/api/vote.ts): daily totals only, nothing per person.
CREATE TABLE IF NOT EXISTS votes (
  day TEXT NOT NULL,            -- UTC date, e.g. 2026-11-29
  tool TEXT NOT NULL,           -- e.g. /merge
  version TEXT NOT NULL,        -- app version, e.g. 1.0.1
  vote TEXT NOT NULL,           -- up | down
  error TEXT NOT NULL DEFAULT '', -- error code when the vote followed a failure
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, tool, version, vote, error)
);

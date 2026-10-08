-- One row per uptime probe (every 5 minutes per target). Pruned after 35 days.
CREATE TABLE uptime_checks (
    target TEXT NOT NULL,
    checked_at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    status INTEGER,
    latency_ms INTEGER
);
CREATE INDEX uptime_checks_target_at ON uptime_checks (target, checked_at);

-- Daily rollups of the headline numbers, overwritten each hour of the day.
CREATE TABLE daily (
    day TEXT NOT NULL,
    metric TEXT NOT NULL,
    value REAL,
    PRIMARY KEY (day, metric)
);

-- When the PR behind a deployed commit was opened (NULL: direct push), so
-- lead time needs one API call per commit, ever.
CREATE TABLE pr_opened (
    repo TEXT NOT NULL,
    sha TEXT NOT NULL,
    opened_at INTEGER,
    PRIMARY KEY (repo, sha)
);

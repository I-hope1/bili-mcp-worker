-- Versioned counters and roam history, seeded from the existing KV keys on first use.
CREATE TABLE IF NOT EXISTS bili_action_state (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);

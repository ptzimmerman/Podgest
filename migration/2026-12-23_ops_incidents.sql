-- Durable error incidents for digest/pipeline failures. The ops monitor
-- classifies each fingerprint as a user-key problem or a product bug.
-- Product bugs can dispatch a Cursor cloud agent once per fingerprint.
CREATE TABLE IF NOT EXISTS ops_incidents (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('user_key', 'product')),
  source TEXT NOT NULL,
  user_id TEXT,
  error_message TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  agent_id TEXT,
  agent_url TEXT,
  agent_dispatched_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'notified', 'agent_dispatched', 'ignored'))
);

CREATE INDEX IF NOT EXISTS idx_ops_incidents_status_seen
  ON ops_incidents (status, last_seen_at);

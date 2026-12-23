-- Owner emails for SRE agent start and finish. SQLite ADD COLUMN is
-- applied once; re-running this file fails if the columns already exist.
ALTER TABLE ops_incidents ADD COLUMN start_email_sent_at TEXT;
ALTER TABLE ops_incidents ADD COLUMN finish_email_sent_at TEXT;
ALTER TABLE ops_incidents ADD COLUMN agent_summary TEXT;
ALTER TABLE ops_incidents ADD COLUMN pr_url TEXT;
ALTER TABLE ops_incidents ADD COLUMN deploy_status TEXT;
ALTER TABLE ops_incidents ADD COLUMN finished_at TEXT;

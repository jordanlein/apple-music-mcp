-- Preserve every historical row in listen_events. Allow marking upstream
-- stale-replica rollback duplicate batches so analytics exclude them without
-- deleting data.
ALTER TABLE listen_events ADD COLUMN suppressed_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_listen_events_active_observed
  ON listen_events(observed_at ASC, id DESC)
  WHERE suppressed_reason IS NULL;

-- Null means there is no reliable polling interval.
-- Never infer playback from timestamps alone, including pre-migration rows.
ALTER TABLE listen_events ADD COLUMN timing_segment TEXT;
ALTER TABLE listen_events ADD COLUMN poll_start_ms INTEGER;
ALTER TABLE listen_events ADD COLUMN poll_end_ms INTEGER;
ALTER TABLE listen_events ADD COLUMN batch_size INTEGER;

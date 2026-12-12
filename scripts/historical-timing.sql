-- Read-only evidence report for a bounded UTC interval [start, end).
-- Bind ?1 and ?2 to ISO timestamps. A boundary always starts a fresh segment.
-- Only accept one-minute cadence, intact diagnostics and complete v2 batches.
WITH attempts AS (
  SELECT rowid AS attempt_order, *, LAG(started_at) OVER w AS prior_at,
    LAG(status) OVER w AS prior_status, LAG(fetched_count) OVER w AS prior_count
  FROM collector_runs WHERE started_at >= ?1 AND started_at < ?2
  WINDOW w AS (ORDER BY started_at, rowid)
), checked AS (
  SELECT *, CASE WHEN status = 'succeeded' AND prior_status = 'succeeded'
    AND prior_count > 0 AND fetched_count > 0 AND previous_poll_at = prior_at
    AND poll_interval_ms BETWEEN 1 AND 90000 AND initial_snapshot = 0
    AND gap_detected = 0 AND overlap_count > 0 AND inferred_new_count BETWEEN 0 AND 29
    AND inserted_count = inferred_new_count AND duplicate_event_count = 0
    AND ROUND((julianday(started_at) - julianday(prior_at)) * 86400000) = poll_interval_ms
    THEN 1 ELSE 0 END AS healthy
  FROM attempts
), positions AS (
  SELECT 0 AS pos UNION ALL SELECT pos + 1 FROM positions WHERE pos < 28
), matches AS (
  SELECT e.id AS event_id, s.id AS run_id, p.pos, s.inserted_count AS batch_size,
    s.previous_poll_at, s.started_at,
    substr(e.event_key, 4, instr(substr(e.event_key, 4), ':') - 1) AS transition_id
  FROM checked s JOIN positions p ON p.pos < s.inserted_count
  JOIN listen_events e ON e.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ', s.previous_poll_at,
    '+' || (((s.poll_interval_ms * (s.inserted_count - p.pos)) / (s.inserted_count + 1)) / 1000.0) || ' seconds')
  WHERE s.healthy = 1 AND e.suppressed_reason IS NULL
    AND substr(e.event_key, 1, 3) = 'v2:'
    AND substr(e.event_key, 4 + instr(substr(e.event_key, 4), ':'), length(p.pos) + 1) = p.pos || ':'
), complete AS (
  SELECT run_id FROM matches GROUP BY run_id
  HAVING COUNT(*) = MAX(batch_size) AND COUNT(DISTINCT pos) = MAX(batch_size)
    AND COUNT(DISTINCT transition_id) = 1 AND MIN(length(transition_id)) > 0
), segments AS (
  SELECT id AS run_id, SUM(CASE WHEN healthy = 0 OR (inserted_count > 0 AND complete.run_id IS NULL)
    THEN 1 ELSE 0 END) OVER (ORDER BY started_at, attempt_order) AS segment
  FROM checked LEFT JOIN complete ON complete.run_id = checked.id
)
SELECT event_id, 'legacy:' || ?1 || ':' || segment AS timing_segment, previous_poll_at, started_at, batch_size
FROM matches JOIN complete USING (run_id) JOIN segments USING (run_id);

import type { ResolvedTimeframe } from "./timeframe";

// Two adjacent observations have possible start intervals [a,b] and [c,d].
// Under continuous playback their separation lies in [max(0,c-b), d-a].
// Within a batch the intervals coincide. Never treat interpolated offsets as
// measurements, or divide a shared interval equally to assign individual plays.
export function scoredEventsCte(window: ResolvedTimeframe & {observations?: boolean}): { cte: string; values: unknown[] } {
  // Observation rankings use the original ledger without running timing windows.
  if (window.observations === true) return {
    cte: `WITH listen_metrics AS (
      SELECT *, 1 AS is_counted_play, 0 AS effective_duration_ms
      FROM listen_events WHERE suppressed_reason IS NULL
    )`, values: []
  };
  const values: unknown[] = [];
  const startFilter = window.startIso ? "AND observed_at >= ?" : "";
  if (window.startIso) values.push(window.startIso);
  values.push(window.endIso, window.endIso);
  const cte = `WITH active_events AS (
    SELECT
      id, track_id, resource_type, name, artist_name, album_name, duration_ms,
      genre_names_json, artwork_url, apple_url, observed_at, raw_json, resource_hash, timing_segment,
      poll_start_ms, poll_end_ms, batch_size,
      LEAD(poll_start_ms) OVER (ORDER BY observed_at ASC, id DESC) AS next_start,
      LEAD(poll_end_ms) OVER (ORDER BY observed_at ASC, id DESC) AS next_end,
      LEAD(batch_size) OVER (ORDER BY observed_at ASC, id DESC) AS next_batch,
      LEAD(timing_segment) OVER (ORDER BY observed_at ASC, id DESC) AS next_segment,
      LEAD(observed_at) OVER (ORDER BY observed_at ASC, id DESC) AS next_observed_at
    FROM listen_events
    WHERE suppressed_reason IS NULL ${startFilter}
      AND observed_at <= COALESCE(
        (SELECT observed_at FROM listen_events
         WHERE suppressed_reason IS NULL AND observed_at >= ?
         ORDER BY observed_at ASC, id DESC LIMIT 1),
        ?
      )
  ),
  intervals AS (
    SELECT *, ROUND((julianday(next_observed_at) - julianday(observed_at)) * 86400000.0) AS elapsed,
      CASE WHEN timing_segment = next_segment AND duration_ms > 0
        AND poll_end_ms > poll_start_ms AND next_end > next_start
        THEN MAX(0, next_start - poll_end_ms) END AS lower_ms,
      CASE WHEN timing_segment = next_segment AND duration_ms > 0
        AND poll_end_ms > poll_start_ms AND next_end > next_start
        THEN next_end - poll_start_ms END AS upper_ms
    FROM active_events
  ),
  bounds AS (
    SELECT *,
      CASE WHEN lower_ms > duration_ms OR elapsed > duration_ms + 300000 THEN 1 ELSE 0 END AS session_end,
      CASE WHEN lower_ms <= duration_ms THEN lower_ms END AS min_ms,
      CASE WHEN lower_ms <= duration_ms THEN MIN(duration_ms, upper_ms) END AS max_ms
    FROM intervals
  ),
  classified AS (
    SELECT *, CASE
      WHEN timing_segment IS NULL OR duration_ms IS NULL OR duration_ms <= 0 OR session_end THEN 'unknown'
      WHEN next_observed_at IS NULL THEN 'pending'
      WHEN next_segment IS NOT timing_segment OR elapsed <= 0 THEN 'unknown'
      WHEN min_ms * 2 >= duration_ms THEN 'played'
      WHEN max_ms * 4 < duration_ms THEN 'skipped_early'
      WHEN min_ms * 4 >= duration_ms AND max_ms * 2 < duration_ms THEN 'skipped_partial'
      WHEN max_ms * 2 < duration_ms THEN 'skipped_unspecified'
      WHEN batch_size > 1 OR next_batch > 1 THEN 'unknown'
      ELSE 'probable' END AS classification
    FROM bounds
  ),
  scored_events AS (
    SELECT *,
      CASE WHEN classification IN ('unknown','pending') THEN 'unknown'
           WHEN classification = 'probable' THEN 'probable' ELSE 'high_confidence' END AS evidence,
      CASE WHEN classification IN ('unknown','pending','skipped_unspecified') THEN NULL
           WHEN classification = 'probable' AND ${window.highConfidenceOnly === true ? 1 : 0} THEN NULL
           WHEN batch_size > 1 OR next_batch > 1 THEN (min_ms + max_ms) / (2.0 * duration_ms)
           ELSE MIN(1.0, elapsed / CAST(duration_ms AS REAL)) END AS listened_ratio
    FROM classified
  ),
  listen_metrics AS (
    SELECT *,
      CASE WHEN classification = 'skipped_unspecified' THEN 0
           WHEN listened_ratio IS NOT NULL THEN listened_ratio >= 0.50 END AS is_counted_play,
      CASE WHEN listened_ratio IS NOT NULL THEN listened_ratio >= 0.25 END AS is_counted_listen_time,
      CASE WHEN listened_ratio IS NULL THEN NULL WHEN listened_ratio < 0.25 THEN 0
           ELSE CAST(ROUND(listened_ratio * duration_ms) AS INTEGER) END AS effective_duration_ms,
      CASE WHEN classification IN ('pending','skipped_unspecified') THEN classification
           WHEN listened_ratio IS NULL THEN 'unknown'
           WHEN listened_ratio >= 0.50 THEN 'played'
           WHEN listened_ratio >= 0.25 THEN 'skipped_partial'
           ELSE 'skipped_early' END AS play_status
    FROM scored_events
  )`;
  return { cte, values };
}

// Only earlier range-supported labels for the same track train this estimate.
// Apply pagination after the window so page boundaries do not reset the model.
export const priorTrackEvidence = `, prior_evidence AS (
  SELECT *,
    COUNT(*) FILTER (WHERE evidence = 'high_confidence') OVER history AS prior_samples,
    SUM(is_counted_play) FILTER (WHERE evidence = 'high_confidence') OVER history AS prior_plays
  FROM listen_metrics
  WINDOW history AS (PARTITION BY resource_type, track_id ORDER BY observed_at, id DESC
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
)`;

export function predictPlay(samples: number, plays: number) {
  if (samples < 5) return undefined;
  return { priorObservations: samples, estimatedPlayProbability: Number(((plays + 1) / (samples + 2)).toFixed(3)) };
}

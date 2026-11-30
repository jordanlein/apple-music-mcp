import { resolveTimeframe } from "./timeframe";

const DAY_MS = 86_400_000;
const MAX_WINDOW_DAYS = 366;
const MAX_COMPARISON_EVENTS = 5_000;
const MAX_REDISCOVERY_EVENTS = 10_000;
export const MAX_INSIGHT_RESULTS = 25;

type DateRange = { start: string; end: string };
type ComparisonKind = "tracks" | "artists";

const COVERAGE = `
  (SELECT observed_at FROM listen_events WHERE suppressed_reason IS NULL
   ORDER BY observed_at ASC, id DESC LIMIT 1) AS first_observed_at,
  (SELECT started_at FROM collector_runs WHERE status = 'succeeded'
   ORDER BY started_at DESC LIMIT 1) AS last_successful_poll_at`;

const COVERAGE_NOTE = "Counts are collector observations with estimated timestamps. The collector can miss activity, so a zero does not prove nothing played.";

function resolveRange(range: DateRange, now: Date) {
  const window = resolveTimeframe({ ...range, timeZone: "UTC" }, now);
  return { start: window.startIso!, end: window.endIso };
}

function enforceWindowLength(start: string, end: string) {
  if (Date.parse(end) - Date.parse(start) > MAX_WINDOW_DAYS * DAY_MS) {
    throw new Error(`Use a range of ${MAX_WINDOW_DAYS} days or less to keep the query within the D1 budget.`);
  }
}

function coverage(row: CoverageRow, start: string) {
  return {
    firstObservedAt: row.first_observed_at,
    lastSuccessfulPollAt: row.last_successful_poll_at,
    startsBeforeFirstObservation: row.first_observed_at === null || start < row.first_observed_at,
    isCompleteHistory: false,
    note: COVERAGE_NOTE
  };
}

type CoverageRow = {
  first_observed_at: string | null;
  last_successful_poll_at: string | null;
};

type ComparisonRow = CoverageRow & {
  baseline_total: number;
  target_total: number;
  key: string | null;
  name: string | null;
  artist_name: string | null;
  baseline_count: number;
  target_count: number;
  baseline_share: number | null;
  target_share: number | null;
  share_change: number | null;
};

export async function compareListeningPeriods(db: D1Database, options: {
  baseline: DateRange;
  target: DateRange;
  kind: ComparisonKind;
  key?: string;
  limit: number;
}) {
  const now = new Date();
  const baseline = resolveRange(options.baseline, now);
  const target = resolveRange(options.target, now);
  enforceWindowLength(baseline.start, baseline.end);
  enforceWindowLength(target.start, target.end);

  // Both indexed scans stop after the extra row needed to detect an over-budget range.
  const keyColumn = options.kind === "tracks" ? "track_id" : "NULLIF(artist_name, '')";
  const nameColumn = options.kind === "tracks" ? "name" : "artist_name";
  const query = `WITH baseline_events AS (
    SELECT ${keyColumn} AS key, ${nameColumn} AS name, artist_name
    FROM listen_events WHERE suppressed_reason IS NULL AND observed_at >= ?1 AND observed_at < ?2
    ORDER BY observed_at ASC, id DESC LIMIT ?5
  ), target_events AS (
    SELECT ${keyColumn} AS key, ${nameColumn} AS name, artist_name
    FROM listen_events WHERE suppressed_reason IS NULL AND observed_at >= ?3 AND observed_at < ?4
    ORDER BY observed_at ASC, id DESC LIMIT ?5
  ), grouped AS MATERIALIZED (
    SELECT key, MAX(name) AS name, MAX(artist_name) AS artist_name,
      COUNT(*) FILTER (WHERE period = 0) AS baseline_count,
      COUNT(*) FILTER (WHERE period = 1) AS target_count
    FROM (SELECT 0 AS period, * FROM baseline_events UNION ALL SELECT 1, * FROM target_events)
    GROUP BY key
  ), totals AS MATERIALIZED (
    SELECT COALESCE(SUM(baseline_count), 0) AS baseline_total,
      COALESCE(SUM(target_count), 0) AS target_total
    FROM grouped
  ), ranked AS (
    SELECT key, name, artist_name, baseline_count, target_count,
      100.0 * baseline_count / NULLIF(baseline_total, 0) AS baseline_share,
      100.0 * target_count / NULLIF(target_total, 0) AS target_share,
      (100.0 * target_count / NULLIF(target_total, 0)) -
        (100.0 * baseline_count / NULLIF(baseline_total, 0)) AS share_change
    FROM totals CROSS JOIN grouped
    WHERE key IS NOT NULL AND (?6 IS NULL OR key = ?6)
      AND baseline_total < ?5 AND target_total < ?5
    ORDER BY ABS(share_change) DESC, (baseline_count + target_count) DESC, key
    LIMIT ?7
  )
  SELECT totals.*, ranked.*, ${COVERAGE} FROM totals LEFT JOIN ranked ON TRUE
  ORDER BY ABS(share_change) DESC, (baseline_count + target_count) DESC, key`;

  const { results } = await db.prepare(query)
    .bind(baseline.start, baseline.end, target.start, target.end, MAX_COMPARISON_EVENTS + 1, options.key ?? null, options.limit)
    .all<ComparisonRow>();
  const totals = results[0];
  if (totals.baseline_total > MAX_COMPARISON_EVENTS || totals.target_total > MAX_COMPARISON_EVENTS) {
    const period = totals.baseline_total > MAX_COMPARISON_EVENTS ? "baseline" : "target";
    throw new Error(`The ${period} period exceeds ${MAX_COMPARISON_EVENTS} observed events. Use a shorter ${period} period.`);
  }

  return {
    kind: options.kind,
    metric: "observed_events",
    baseline: { ...baseline, events: totals.baseline_total, coverage: coverage(totals, baseline.start) },
    target: { ...target, events: totals.target_total, coverage: coverage(totals, target.start) },
    sharesAvailable: totals.baseline_total > 0 && totals.target_total > 0,
    items: results.filter(row => row.key !== null).map(row => ({
      key: row.key,
      name: row.name,
      artist: options.kind === "tracks" ? row.artist_name : undefined,
      baselineEvents: row.baseline_count,
      targetEvents: row.target_count,
      eventChange: row.target_count - row.baseline_count,
      baselineSharePercent: row.baseline_share,
      targetSharePercent: row.target_share,
      shareChangePercentagePoints: row.share_change
    }))
  };
}

type RediscoveryRow = CoverageRow & {
  total: number;
  source_total: number;
  quiet_total: number;
  track_id: string | null;
  name: string;
  artist_name: string | null;
  catalog_id: string | null;
  source_count: number;
  last_observed_at: string;
};

export async function rediscoverTracks(db: D1Database, options: {
  source: DateRange;
  quietDays: number;
  minObservations: number;
  limit: number;
  asOf?: string;
}) {
  const { endIso: asOf } = resolveTimeframe({ preset: "all_time", asOf: options.asOf, timeZone: "UTC" });
  const source = resolveRange(options.source, new Date(asOf));
  const quietStart = new Date(Date.parse(asOf) - options.quietDays * DAY_MS).toISOString();
  if (source.start >= quietStart) {
    throw new Error("Use a source period that starts before the quiet period, or choose fewer quiet days.");
  }
  enforceWindowLength(source.start, asOf);

  const { results } = await db.prepare(`WITH events AS (
    SELECT track_id, resource_type, name, artist_name, observed_at
    FROM listen_events WHERE suppressed_reason IS NULL AND observed_at >= ?1 AND observed_at < ?2
    ORDER BY observed_at ASC, id DESC LIMIT ?3
  ), grouped AS MATERIALIZED (
    SELECT track_id, MAX(name) AS name, MAX(artist_name) AS artist_name,
      MAX(CASE WHEN resource_type = 'songs' AND track_id <> '' AND track_id NOT GLOB '*[^0-9]*'
        THEN track_id END) AS catalog_id,
      COUNT(*) AS event_count, COUNT(*) FILTER (WHERE observed_at < ?4) AS source_count,
      COUNT(*) FILTER (WHERE observed_at >= ?5) AS quiet_count, MAX(observed_at) AS last_observed_at
    FROM events
    GROUP BY track_id
  ), totals AS MATERIALIZED (
    SELECT COALESCE(SUM(event_count), 0) AS total, COALESCE(SUM(source_count), 0) AS source_total,
      COALESCE(SUM(quiet_count), 0) AS quiet_total
    FROM grouped
  ), candidates AS (
    SELECT track_id, name, artist_name, catalog_id, source_count, last_observed_at
    FROM totals CROSS JOIN grouped
    WHERE total < ?3 AND source_count >= ?6 AND last_observed_at < ?5
    ORDER BY source_count DESC, last_observed_at DESC, track_id
    LIMIT ?7
  )
  SELECT totals.*, candidates.*, ${COVERAGE} FROM totals LEFT JOIN candidates ON TRUE
  ORDER BY source_count DESC, last_observed_at DESC, track_id`)
    .bind(source.start, asOf, MAX_REDISCOVERY_EVENTS + 1, source.end, quietStart, options.minObservations, options.limit)
    .all<RediscoveryRow>();
  const totals = results[0];
  if (totals.total > MAX_REDISCOVERY_EVENTS) {
    throw new Error(`The history from the source start through asOf exceeds ${MAX_REDISCOVERY_EVENTS} observed events. Choose a later source start or an earlier asOf.`);
  }

  return {
    source: { ...source, events: totals.source_total },
    quietPeriod: { start: quietStart, end: asOf, events: totals.quiet_total },
    minObservations: options.minObservations,
    coverage: coverage(totals, source.start),
    matching: "Tracks are matched by recorded Apple Music track ID. Library and catalog versions can have different IDs.",
    tracks: results.filter(row => row.track_id !== null).map(row => ({
      trackId: row.track_id,
      name: row.name,
      artist: row.artist_name,
      sourceEvents: row.source_count,
      lastObservedAt: row.last_observed_at,
      playlistTrack: row.catalog_id ? { id: row.catalog_id } : row.artist_name ? { name: row.name, artist: row.artist_name } : undefined
    }))
  };
}

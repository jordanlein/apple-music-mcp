import { scoredEventsCte, priorTrackEvidence, predictPlay } from "./playback-evidence";
import { AppleMusicApi } from "./apple";
import { compactResource } from "./format";
import { classifyCollectorError } from "./collector-diagnostics";
import { AppleMusicApiError } from './apple-transport';
import { acquireLease, COLLECTION_CONTROL, collectionFence, DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  expectedPollIntervalMs, recordRateLimitCooldown, releaseCollectionLease } from './collector-control';
import {
  decodeHistoryCursor,
  diffRecentSnapshots,
  encodeHistoryCursor,
  estimateObservedTimes,
  parseRecentSnapshot,
  RECENTLY_PLAYED_LIMIT,
  resourceFingerprint
} from "./recent-history";
import { resolveTimeframe, type ResolvedTimeframe, type TimeframeOptions } from "./timeframe";
import type { AppleResource, Env } from "./types";

const RECENT_SNAPSHOT_STATE_KEY = "recent_snapshot_v2";
const HISTORY_DEFAULT_LIMIT = 50;
const HISTORY_MAX_LIMIT = 200;
const RESOURCE_ARCHIVE_CHUNK_SIZE = 20;

export async function refreshRecentListeningAnalytics(
  env: Env,
  options: { limit?: number; trigger?: "scheduled" | "mcp" } = {}
): Promise<AnalyticsRefreshResult> {
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const lease = await acquireLease(env.DB, COLLECTION_CONTROL, runId, Date.now());
  if (!lease.acquired) {
    return { source: 'recently_played', runId, startedAt, fetched: 0, inserted: 0, skipped: 0,
      duplicateEvents: 0, latestCursorUpdated: false, inferredNewItems: 0, overlapItems: 0,
      initialSnapshot: false, gapDetected: false, deferred: lease.reason, retryAt: lease.retryAt };
  }
  try {
    await env.DB.prepare(
      "INSERT INTO collector_runs (id, trigger_source, status, started_at) VALUES (?, ?, 'running', ?)"
    ).bind(runId, options.trigger ?? "mcp", startedAt).run();
    return await collectRecentListening(env, runId, startedAt);
  } catch (error) {
    if (error instanceof AppleMusicApiError && error.status === 429) {
      await recordRateLimitCooldown(env.DB, error.retryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS);
    }
    const diagnostic = classifyCollectorError(error);
    try {
      await env.DB.prepare(
        "UPDATE collector_runs SET status = 'failed', finished_at = ?, error_kind = ?, apple_http_status = ? WHERE id = ?"
      ).bind(new Date().toISOString(), diagnostic.errorKind, diagnostic.appleHttpStatus, runId).run();
    } catch {
      console.error(JSON.stringify({ event: "collector_diagnostics_write_failed", runId }));
    }
    console.error(JSON.stringify({ event: "collector_failed", runId, ...diagnostic }));
    throw error;
  } finally {
    try { await releaseCollectionLease(env.DB, runId); }
    catch { console.error(JSON.stringify({ event: 'collector_lease_release_failed', runId })); }
  }
}

async function collectRecentListening(
  env: Env,
  runId: string,
  startedAt: string
): Promise<AnalyticsRefreshResult> {
  const api = new AppleMusicApi(env);
  // Snapshot reconciliation must always compare the complete available window.
  // A client's display limit must not shrink the saved collector snapshot.
  const limit = RECENTLY_PLAYED_LIMIT;
  const resources = await api.recentlyPlayed(limit);
  // The collection lease serializes attempts. Seek immediately before this run
  // in insertion order. Sorting by started_at DESC, rowid DESC forced a full
  // scan because the timestamp index breaks ties in ascending rowid order.
  // A failed, empty or stale attempt breaks continuity even on a quick retry.
  const state = await env.DB.prepare(`SELECT
    (SELECT value FROM analytics_state WHERE key = ?) AS snapshot,
    (SELECT value FROM analytics_state WHERE key = 'recent_cursor_event_key') AS cursor,
    (SELECT CASE WHEN status = 'succeeded' AND fetched_count > 0 THEN started_at END
     FROM collector_runs
     WHERE rowid < (SELECT rowid FROM collector_runs WHERE id = ?)
     ORDER BY rowid DESC LIMIT 1) AS prior`)
    .bind(RECENT_SNAPSHOT_STATE_KEY, runId)
    .first<{snapshot: string | null; cursor: string | null; prior: string | null}>();
  const snapshotValue = state?.snapshot ?? undefined;
  const previousCursor = state?.cursor;
  const storedSnapshot = parseRecentSnapshot(snapshotValue);
  const previousFingerprints = storedSnapshot?.fingerprints ?? (previousCursor ? [previousCursor] : []);
  const fingerprints = resources.map(resourceFingerprint);
  const diff = diffRecentSnapshots(fingerprints, previousFingerprints);
  const newlyObserved = resources.slice(0, diff.newCount);
  const observedTimes = estimateObservedTimes(newlyObserved.length, startedAt, storedSnapshot?.capturedAt);
  const transitionId = newlyObserved.length
    ? await snapshotTransitionId(storedSnapshot?.capturedAt, previousFingerprints, fingerprints)
    : undefined;
  const latestKey = fingerprints[0];
  const previousPollAt = storedSnapshot?.capturedAt ?? null;
  const pollIntervalMs = previousPollAt && Number.isFinite(Date.parse(previousPollAt))
    ? Math.max(0, Date.parse(startedAt) - Date.parse(previousPollAt))
    : null;
  // Allow scheduling jitter but break the chain after a missed tick.
  const continuous = previousPollAt !== null && state?.prior === previousPollAt
    && pollIntervalMs !== null && pollIntervalMs > 0 && pollIntervalMs <= 1.5 * expectedPollIntervalMs(env)
    && !diff.initialSnapshot && !diff.gapDetected && diff.overlapCount > 0;
  const timingSegment = continuous && storedSnapshot?.timingSegment ? storedSnapshot.timingSegment : runId;

  let inserted = 0;
  let skipped = 0;

  // Keep every listen event and every distinct Apple payload version, while
  // deduplicating byte-identical payloads across repeated future plays.
  const resourcesWithTimes = await Promise.all(newlyObserved.map(async (resource, index) => {
    const rawJson = JSON.stringify(resource);
    return {
      resource,
      rawJson,
      resourceHash: await sha256Hex(rawJson),
      observedAt: observedTimes[index] ?? startedAt
    };
  }));
  const resourceStatements = chunk(resourcesWithTimes, RESOURCE_ARCHIVE_CHUNK_SIZE).map((resourceChunk) => {
    const placeholders = resourceChunk.map(() => "(?, ?, ?, ?, ?)").join(", ");
    const values = resourceChunk.flatMap(({ resource, rawJson, resourceHash, observedAt }) => [
      resourceHash,
      resource.id,
      resource.type,
      rawJson,
      observedAt
    ]);
    return env.DB.prepare(
      `INSERT OR IGNORE INTO track_resource_versions (resource_hash, track_id, resource_type, raw_json, first_observed_at)
       VALUES ${placeholders}`
    ).bind(...values);
  });

  const insertStatements = newlyObserved.map((resource, index) => {
    const eventKey = `v2:${transitionId}:${index}:${fingerprints[index]}`;
    const event = listenEventFromResource(resource, eventKey, observedTimes[index] ?? startedAt);
    return env.DB.prepare(
      `INSERT OR IGNORE INTO listen_events
        (event_key, track_id, resource_type, name, artist_name, album_name, duration_ms, genre_names_json, artwork_url, apple_url, source, observed_at, resource_hash, timing_segment, poll_start_ms, poll_end_ms, batch_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recently_played', ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        event.eventKey,
        event.trackId,
        event.resourceType,
        event.name,
        event.artistName,
        event.albumName,
        event.durationMs,
        JSON.stringify(event.genreNames),
        event.artworkUrl,
        event.appleUrl,
        event.observedAt,
        resourcesWithTimes[index]?.resourceHash ?? null,
        continuous ? timingSegment : null,
        continuous ? Date.parse(previousPollAt!) : null,
        continuous ? Date.parse(startedAt) : null,
        newlyObserved.length
      );
  });
  const stateStatements: D1PreparedStatement[] = [];
  // An unexpectedly empty response or a stale upstream replica rollback must
  // not erase the preceding snapshot and turn its returning window into new plays.
  if (!diff.staleSnapshotIgnored && (resources.length || !previousFingerprints.length)) {
    stateStatements.push(env.DB.prepare(
      "INSERT INTO analytics_state (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP"
    ).bind(RECENT_SNAPSHOT_STATE_KEY, JSON.stringify({ capturedAt: startedAt, fingerprints, timingSegment })));
  }
  const updateCursor = Boolean(!diff.staleSnapshotIgnored && latestKey && latestKey !== previousCursor);
  if (updateCursor) {
    stateStatements.push(
      env.DB.prepare(
        "INSERT INTO analytics_state (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP"
      ).bind("recent_cursor_event_key", latestKey)
    );
  }
  const diagnostics = () => [
    env.DB.prepare(
      "INSERT INTO analytics_ingest_runs (source, fetched_count, inserted_count, skipped_count, started_at) VALUES ('recently_played', ?, ?, ?, ?)"
    ).bind(resources.length, inserted, skipped, startedAt),
    env.DB.prepare(
      `UPDATE collector_runs SET status = 'succeeded', finished_at = ?, previous_poll_at = ?, poll_interval_ms = ?,
       fetched_count = ?, inserted_count = ?, duplicate_event_count = ?, inferred_new_count = ?, overlap_count = ?,
       initial_snapshot = ?, gap_detected = ? WHERE id = ?`
    ).bind(
      new Date().toISOString(),
      previousPollAt,
      pollIntervalMs,
      resources.length,
      inserted,
      skipped,
      diff.newCount,
      diff.overlapCount,
      Number(diff.initialSnapshot),
      Number(diff.gapDetected),
      runId
    )
  ];
  // With no inserts the final counts are already known. Include diagnostics
  // in the fenced transaction and avoid a separate D1 call on idle polls.
  if (!insertStatements.length) stateStatements.push(...diagnostics());
  // D1 batch is transactional: do not advance the snapshot if any event or
  // payload insert fails. That allows the next poll to retry the same window.
  const results = await env.DB.batch([collectionFence(env.DB, runId, Date.now()), ...resourceStatements, ...insertStatements, ...stateStatements]);
  for (const result of results.slice(1 + resourceStatements.length, 1 + resourceStatements.length + insertStatements.length)) {
    if (result.meta.changes > 0) inserted += 1;
    else skipped += 1;
  }
  if (insertStatements.length) await env.DB.batch(diagnostics());

  return {
    source: "recently_played",
    fetched: resources.length,
    inserted,
    skipped,
    duplicateEvents: skipped,
    runId,
    startedAt,
    latestCursorUpdated: updateCursor,
    inferredNewItems: diff.newCount,
    overlapItems: diff.overlapCount,
    initialSnapshot: diff.initialSnapshot,
    gapDetected: diff.gapDetected,
    ...(diff.staleSnapshotIgnored ? { staleSnapshotIgnored: true } : {})
  };
}

export async function recentListeningHistory(
  env: Env,
  options: TimeframeOptions & { limit?: number; cursor?: string; includePredictions?: boolean } = {}
): Promise<RecentListeningHistory> {
  const cursor = decodeHistoryCursor(options.cursor);
  // A cursor carries the original resolved bounds so rolling presets do not
  // shift between pages and accidentally skip or repeat events.
  const includePredictions = cursor ? cursor.includePredictions === true : options.includePredictions === true;
  const window = cursor ? { ...cursor.timeframe, observations: false } : { ...resolveTimeframe(options), highConfidenceOnly: options.highConfidenceOnly === true };
  const limit = Math.max(1, Math.min(options.limit ?? HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT));
  const cte = scoredEventsCte(window);
  const where = buildWindowWhere(window, undefined, cursor);
  const rowsStatement = env.DB.prepare(
    `${cte.cte}${includePredictions ? priorTrackEvidence : ""}
     SELECT ${includePredictions ? "prior_samples, prior_plays," : ""} id, track_id, resource_type, name, artist_name, album_name, duration_ms,
       effective_duration_ms, listened_ratio, is_counted_play, is_counted_listen_time, play_status, evidence, min_ms, max_ms, session_end, batch_size,
       genre_names_json, artwork_url, apple_url, observed_at
     FROM ${includePredictions ? "prior_evidence" : "listen_metrics"}
     WHERE ${where.clause}
     ORDER BY observed_at DESC, id DESC
     LIMIT ?`
  ).bind(...cte.values, ...where.values, limit + 1);
  const firstStatement = env.DB.prepare(
    "SELECT observed_at FROM listen_events WHERE suppressed_reason IS NULL ORDER BY observed_at ASC, id DESC LIMIT 1"
  );
  const statements = [rowsStatement, firstStatement];
  if (!cursor) {
    const countWhere = buildWindowWhere(window);
    statements.push(
      env.DB.prepare(`SELECT COUNT(*) AS count FROM listen_events WHERE suppressed_reason IS NULL AND ${countWhere.clause}`).bind(...countWhere.values)
    );
  }
  const results = await env.DB.batch<Record<string, unknown>>(statements);
  const fetched = (results[0]?.results ?? []) as unknown as ListenEventRow[];
  const firstRow = (results[1]?.results?.[0] ?? undefined) as { observed_at?: string } | undefined;
  const countRow = (results[2]?.results?.[0] ?? undefined) as { count?: number } | undefined;
  const hasMore = fetched.length > limit;
  const rows = hasMore ? fetched.slice(0, limit) : fetched;
  const last = rows.at(-1);
  const nextCursor = hasMore && last
    ? encodeHistoryCursor({ observedAt: last.observed_at, id: last.id, timeframe: window, includePredictions })
    : undefined;
  return {
    source: "cloudflare_d1_observed_history",
    query: {
      limit,
      timeframe: serializeTimeframe(window),
      cursorApplied: Boolean(cursor)
    },
    coverage: {
      matched: cursor ? undefined : Number(countRow?.count ?? 0),
      returned: rows.length,
      hasMore,
      collectorFirstObservedAt: firstRow?.observed_at,
      isExactPlayHistory: false,
      retention: "indefinite",
      note: coverageNote()
    },
    nextCursor,
    tracks: rows.map(rowToTrack)
  };
}

export async function listeningSummary(env: Env, options: TimeframeOptions = {}): Promise<ListeningSummary> {
  const window = { ...resolveTimeframe(options), highConfidenceOnly: options.highConfidenceOnly === true };
  const statements = [
    windowStatement(env, `SELECT COUNT(*) AS plays,
      COUNT(DISTINCT track_id) AS unique_tracks,
      COUNT(DISTINCT artist_name) AS unique_artists,
      COUNT(DISTINCT album_name) AS unique_albums
      FROM listen_metrics`, window, "AND is_counted_play = 1"),
    windowStatement(env, `SELECT COUNT(*) AS observed_events,
      COUNT(*) FILTER (WHERE evidence = 'high_confidence') AS high_events,
      COUNT(*) FILTER (WHERE evidence = 'probable') AS probable_events,
      COUNT(*) FILTER (WHERE play_status = 'skipped_unspecified') AS unspecified_skips,
      COUNT(*) FILTER (WHERE play_status = 'unknown') AS unknown_events,
      COUNT(*) FILTER (WHERE play_status = 'pending') AS pending_events,
      COALESCE(SUM(effective_duration_ms), 0) AS duration_ms,
      COALESCE(SUM(CASE WHEN is_counted_play = 0 THEN 1 ELSE 0 END), 0) AS skipped_tracks,
      COALESCE(SUM(CASE WHEN play_status = 'skipped_early' THEN 1 ELSE 0 END), 0) AS early_skips,
      COALESCE(SUM(CASE WHEN play_status = 'skipped_partial' THEN 1 ELSE 0 END), 0) AS partial_skips,
      MIN(observed_at) AS first_observed_at,
      MAX(observed_at) AS last_observed_at
      FROM listen_metrics`, window),
    rankedStatement(env, "tracks", window, 10),
    rankedStatement(env, "artists", window, 10),
    rankedStatement(env, "albums", window, 10),
    rankedStatement(env, "genres", window, 10),
    windowStatement(env, `SELECT id, track_id, resource_type, name, artist_name, album_name, duration_ms,
      effective_duration_ms, listened_ratio, is_counted_play, is_counted_listen_time, play_status, evidence, min_ms, max_ms, session_end, batch_size,
      genre_names_json, artwork_url, apple_url, observed_at
      FROM listen_metrics`, window, "ORDER BY observed_at DESC, id DESC LIMIT 10")
  ];
  const results = await env.DB.batch<Record<string, unknown>>(statements);
  const playTotals = (results[0]?.results?.[0] ?? {}) as TotalsRow;
  const windowTotals = (results[1]?.results?.[0] ?? {}) as TotalsRow;
  const totalPlays = Number(playTotals.plays ?? 0);
  return {
    timeframe: serializeTimeframe(window),
    coverage: {
      eventCount: totalPlays,
      observedEvents: Number(windowTotals.observed_events ?? 0),
      skippedTracks: Number(windowTotals.skipped_tracks ?? 0),
      firstObservedAt: stringOrUndefined(windowTotals.first_observed_at),
      lastObservedAt: stringOrUndefined(windowTotals.last_observed_at),
      isCompletePeriod: false,
      retention: "indefinite",
      note: summaryCoverageNote()
    },
    totals: {
      plays: totalPlays,
      highConfidenceEvents: Number(windowTotals.high_events ?? 0),
      probableEvents: Number(windowTotals.probable_events ?? 0),
      unspecifiedSkips: Number(windowTotals.unspecified_skips ?? 0),
      unknownEvents: Number(windowTotals.unknown_events ?? 0),
      pendingEvents: Number(windowTotals.pending_events ?? 0),
      unscoredEvents: Number(windowTotals.unknown_events ?? 0) + Number(windowTotals.pending_events ?? 0),
      listeningMinutes: Math.round(Number(windowTotals.duration_ms ?? 0) / 60000),
      uniqueTracks: Number(playTotals.unique_tracks ?? 0),
      uniqueArtists: Number(playTotals.unique_artists ?? 0),
      uniqueAlbums: Number(playTotals.unique_albums ?? 0),
      skippedTracks: Number(windowTotals.skipped_tracks ?? 0),
      earlySkipsUnder25Percent: Number(windowTotals.early_skips ?? 0),
      partialSkips25To50Percent: Number(windowTotals.partial_skips ?? 0),
      observedEvents: Number(windowTotals.observed_events ?? 0)
    },
    topTracks: rankedRows(results[2], totalPlays, 'tracks'),
    topArtists: rankedRows(results[3], totalPlays, 'artists'),
    topAlbums: await enrichAlbumRankings(env, rankedRows(results[4], totalPlays, 'albums')),
    topGenres: rankedRows(results[5], totalPlays, 'genres'),
    recentTracks: ((results[6]?.results ?? []) as unknown as ListenEventRow[]).map(rowToTrack)
  };
}

export async function appleReplaySummary(env: Env): Promise<AppleReplaySummary> {
  const api = new AppleMusicApi(env);
  const response = await api.replaySummary();
  const summary = response.data?.[0];
  const topSongs = replayView(summary, 'top-songs', 'song');
  const missing = topSongs.filter(row => row.resource?.type === 'songs' &&
    (!row.resource.name || !row.resource.artistName || !row.resource.url));
  let lookupFailed = false;
  let catalog: AppleResource[] = [];
  if (missing.length) {
    try { catalog = await api.catalogSongs(missing.map(row => String(row.resource!.id)).slice(0, 300)); }
    catch { lookupFailed = true; }
  }
  const byId = new Map(catalog.map(song => [song.id, song]));
  for (const row of topSongs) {
    const song = byId.get(String(row.resource?.id));
    if (song) row.resource = {...compactResource(song), ...Object.fromEntries(Object.entries(row.resource ?? {}).filter(([,value]) => value !== undefined))};
    row.metadataStatus = row.resource?.name && row.resource?.artistName && row.resource?.url
      ? song ? 'catalog_enriched' : 'provided_by_apple' : 'unavailable';
  }
  const totals = extractReplayMetrics(summary?.attributes);
  const year = numberOrNull(summary?.attributes?.year);
  const now = new Date();
  return {
    source: "apple_music_replay",
    coverage: {
      isOfficialAppleReplay: true,
      period: stringOrNull(summary?.attributes?.period),
      year,
      asOf: now.toISOString(),
      periodState: year === now.getUTCFullYear() ? 'in_progress' : year !== null && year < now.getUTCFullYear() ? 'past_period' : 'unknown',
      note: "Official Apple Music Replay rankings for the latest eligible year. Current-year rankings can change. Account-wide totals are available only when explicitly supplied by Apple; do not substitute album track counts or observed-ledger estimates."
    },
    totals,
    totalsAvailable: totals.length > 0,
    totalsNote: totals.length ? 'Metrics explicitly supplied in summary attributes; preserve their original names and units.' : 'Apple did not supply account-wide listening totals. Album track counts are not listening totals.',
    topArtists: replayView(summary, "top-artists", "artist"),
    topAlbums: replayView(summary, "top-albums", "album"),
    topSongs,
    songMetadata: {lookupFailed, requested: missing.length, enriched: topSongs.filter(row => row.metadataStatus === 'catalog_enriched').length,
      unavailable: topSongs.filter(row => row.metadataStatus === 'unavailable').length},
    rankingInfo: Object.fromEntries(['top-songs','top-artists','top-albums'].map(view => [view, {
      returned: summary?.views?.[view]?.data?.length ?? 0,
      continuationProvided: Boolean(summary?.views?.[view]?.next)
    }])),
    rankingNote: 'List lengths and ordering come from Apple and may differ between songs, artists, and albums; these are selected top lists, not all listening activity.',
    rawSummary: summary ? {
      id: summary.id,
      type: summary.type,
      href: summary.href,
      attributes: summary.attributes,
      meta: summary.meta
    } : null
  };
}

export async function topListeningStats(
  env: Env,
  options: TimeframeOptions,
  kind: TopKind,
  limit: number,
  metric: "estimated_plays" | "observations" = "estimated_plays"
): Promise<TopStatsResult> {
  const observations = metric === "observations";
  if (observations && options.highConfidenceOnly) throw new Error("Choose estimated_plays for highConfidenceOnly.");
  const window = { observations, ...resolveTimeframe(options), highConfidenceOnly: options.highConfidenceOnly === true };
  const capped = Math.max(1, Math.min(limit, 50));
  const totalsStatement = windowStatement(
    env,
    `SELECT COUNT(*) AS observed_events, COUNT(*) FILTER (WHERE is_counted_play = 1) AS plays,
       COUNT(*) FILTER (WHERE is_counted_play = 0) AS skipped_tracks,
       MIN(observed_at) AS first_observed_at, MAX(observed_at) AS last_observed_at FROM listen_metrics`,
    window
  );
  const results = await env.DB.batch<Record<string, unknown>>([
    totalsStatement,
    rankedStatement(env, kind, window, capped)
  ]);
  const totals = (results[0]?.results?.[0] ?? {}) as TotalsRow;
  const totalPlays = Number(totals.plays ?? 0);
  const ranked = rankedRows(results[1], totalPlays, kind);
  const items = kind === 'albums' ? await enrichAlbumRankings(env, ranked) : ranked;
  return {
    metric,
    kind,
    timeframe: serializeTimeframe(window),
    items: observations ? items.map(({plays, listeningMinutes, ...item}) => ({...item, observations: plays})) : items,
    coverage: {
      eventCount: totalPlays,
      observedEvents: Number(totals.observed_events ?? 0),
      skippedTracks: observations ? undefined : Number(totals.skipped_tracks ?? 0),
      firstObservedAt: stringOrUndefined(totals.first_observed_at),
      lastObservedAt: stringOrUndefined(totals.last_observed_at),
      isCompletePeriod: false,
      retention: "indefinite",
      note: observations ? "Counts all unsuppressed observations, including older history without timing evidence. Completion and listening time are unknown." : summaryCoverageNote()
    }
  };
}

export async function analyticsStatus(env: Env): Promise<AnalyticsStatus> {
  const results = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT COUNT(*) AS count FROM listen_events"),
    env.DB.prepare("SELECT observed_at FROM listen_events ORDER BY observed_at ASC, id ASC LIMIT 1"),
    env.DB.prepare("SELECT observed_at FROM listen_events ORDER BY observed_at DESC, id DESC LIMIT 1"),
    env.DB.prepare("SELECT source, fetched_count, inserted_count, skipped_count, started_at, finished_at FROM analytics_ingest_runs ORDER BY id DESC LIMIT 5"),
    env.DB.prepare("SELECT value FROM analytics_state WHERE key = 'recent_cursor_event_key'"),
    env.DB.prepare("SELECT COUNT(*) AS count FROM track_resource_versions"),
    env.DB.prepare("SELECT * FROM collector_runs ORDER BY started_at DESC LIMIT 20"),
    env.DB.prepare("SELECT started_at FROM collector_runs WHERE status = 'succeeded' ORDER BY started_at DESC LIMIT 1"),
    env.DB.prepare("SELECT lease_until_ms, cooldown_until_ms FROM collector_control WHERE name = 'recently_played'")
  ]);
  const countRow = results[0]?.results?.[0] as { count?: number } | undefined;
  const firstRow = results[1]?.results?.[0] as { observed_at?: string } | undefined;
  const lastRow = results[2]?.results?.[0] as { observed_at?: string } | undefined;
  const runRows = (results[3]?.results ?? []) as unknown as IngestRunRow[];
  const cursor = results[4]?.results?.[0] as { value?: string } | undefined;
  const archivedRow = results[5]?.results?.[0] as { count?: number } | undefined;
  const control = results[8]?.results?.[0] as {lease_until_ms?: number; cooldown_until_ms?: number} | undefined;
  return {
    retention: "indefinite",
    listenEvents: countRow?.count ?? 0,
    archivedResourceVersions: archivedRow?.count ?? 0,
    firstObservedAt: firstRow?.observed_at,
    lastObservedAt: lastRow?.observed_at,
    hasRecentCursor: Boolean(cursor?.value),
    recentIngestRuns: runRows,
    recentCollectorRuns: results[6]?.results ?? [],
    collector: {
      expectedPollIntervalMs: expectedPollIntervalMs(env),
      collectionInProgress: (control?.lease_until_ms ?? 0) > Date.now(),
      cooldownUntil: (control?.cooldown_until_ms ?? 0) > Date.now() ? new Date(control!.cooldown_until_ms!).toISOString() : undefined,
      lastSuccessfulPollAt: results[7]?.results?.[0]?.started_at,
      timestampsAreEstimated: true,
      skippedCountMeaning: "Duplicate database events, not skipped songs.",
      note: "Legacy ingest runs record successful polls only. Missing polls and gaps between song observations do not prove listening activity or lost songs. A full window without overlap flags possible lost coverage; it does not count missing tracks."
    }
  };
}

export type TopKind = "tracks" | "artists" | "albums" | "genres";

interface ListenEventRow {
  id: number;
  track_id: string;
  resource_type: string;
  name: string;
  artist_name: string | null;
  album_name: string | null;
  duration_ms: number | null;
  effective_duration_ms?: number | null;
  prior_samples?: number;
  prior_plays?: number;
  min_ms?: number | null;
  max_ms?: number | null;
  session_end?: number;
  batch_size?: number;
  evidence?: string;
  listened_ratio?: number | null;
  is_counted_play?: number | null;
  is_counted_listen_time?: number | null;
  play_status?: string | null;
  genre_names_json: string | null;
  artwork_url: string | null;
  apple_url: string | null;
  observed_at: string;
}

interface IngestRunRow {
  source: string;
  fetched_count: number;
  inserted_count: number;
  skipped_count: number;
  started_at: string;
  finished_at: string;
}

interface TotalsRow extends Record<string, unknown> {
  plays?: number;
  unknown_events?: number;
  pending_events?: number;
  observed_events?: number;
  skipped_tracks?: number;
  early_skips?: number;
  partial_skips?: number;
  duration_ms?: number;
  unique_tracks?: number;
  unique_artists?: number;
  unique_albums?: number;
  first_observed_at?: string | null;
  last_observed_at?: string | null;
}

interface RankedSqlRow extends Record<string, unknown> {
  album_source_url?: string;
  catalog_song_id?: string;
  key?: string;
  plays?: number;
  duration_ms?: number;
  track_id?: string;
  name?: string;
  artist_name?: string;
  album_name?: string;
  artwork_url?: string;
  apple_url?: string;
}

interface AnalyticsRefreshResult {
  deferred?: 'busy' | 'cooldown';
  retryAt?: string;
  source: "recently_played";
  fetched: number;
  inserted: number;
  skipped: number;
  duplicateEvents: number;
  runId: string;
  startedAt: string;
  latestCursorUpdated: boolean;
  inferredNewItems: number;
  overlapItems: number;
  initialSnapshot: boolean;
  gapDetected: boolean;
  staleSnapshotIgnored?: boolean;
}

interface RecentListeningHistory {
  source: "cloudflare_d1_observed_history";
  query: {
    limit: number;
    timeframe: ReturnType<typeof serializeTimeframe>;
    cursorApplied: boolean;
  };
  coverage: {
    matched?: number;
    returned: number;
    hasMore: boolean;
    collectorFirstObservedAt?: string;
    isExactPlayHistory: boolean;
    retention: "indefinite";
    note: string;
  };
  nextCursor?: string;
  tracks: Array<Record<string, unknown>>;
}

interface ListeningSummary {
  timeframe: ReturnType<typeof serializeTimeframe>;
  coverage: SummaryCoverage;
  totals: {
    plays: number;
    listeningMinutes: number;
    uniqueTracks: number;
    uniqueArtists: number;
    uniqueAlbums: number;
    skippedTracks?: number;
    highConfidenceEvents: number;
    probableEvents: number;
    unspecifiedSkips: number;
    unknownEvents: number;
    pendingEvents: number;
    unscoredEvents: number;
    earlySkipsUnder25Percent?: number;
    partialSkips25To50Percent?: number;
    observedEvents?: number;
  };
  topTracks: RankedItem[];
  topArtists: RankedItem[];
  topAlbums: RankedItem[];
  topGenres: RankedItem[];
  recentTracks: Array<Record<string, unknown>>;
}

interface SummaryCoverage {
  eventCount: number;
  observedEvents?: number;
  skippedTracks?: number;
  firstObservedAt?: string;
  lastObservedAt?: string;
  isCompletePeriod: boolean;
  retention: "indefinite";
  note: string;
}

interface AppleReplaySummary {
  source: "apple_music_replay";
  coverage: {
    isOfficialAppleReplay: true;
    period: string | null;
    year: number | null;
    asOf: string;
    periodState: string;
    note: string;
  };
  totals: Array<{ path: string; value: number | string }>;
  totalsAvailable: boolean;
  totalsNote: string;
  songMetadata: {lookupFailed: boolean; requested: number; enriched: number; unavailable: number};
  rankingInfo: Record<string, {returned: number; continuationProvided: boolean}>;
  rankingNote: string;
  topArtists: ReplayRankedItem[];
  topAlbums: ReplayRankedItem[];
  topSongs: ReplayRankedItem[];
  rawSummary: Record<string, unknown> | null;
}

interface ReplayRankedItem {
  metadataStatus?: string;
  rank: number;
  periodSummaryId: string;
  periodSummaryType: string;
  resource?: Record<string, unknown>;
  periodSummaryAttributes?: Record<string, unknown>;
  periodSummaryMeta?: Record<string, unknown>;
}

interface TopStatsResult {
  metric: "observations" | "estimated_plays";
  kind: TopKind;
  timeframe: ReturnType<typeof serializeTimeframe>;
  items: (RankedItem | (Omit<RankedItem, "plays" | "listeningMinutes"> & { observations: number }))[];
  coverage: SummaryCoverage;
}

interface AnalyticsStatus {
  retention: "indefinite";
  listenEvents: number;
  archivedResourceVersions: number;
  firstObservedAt?: string;
  lastObservedAt?: string;
  hasRecentCursor: boolean;
  recentIngestRuns: IngestRunRow[];
  recentCollectorRuns: Record<string, unknown>[];
  collector: {
    expectedPollIntervalMs: number;
    collectionInProgress: boolean;
    cooldownUntil?: string;
    lastSuccessfulPollAt?: unknown;
    timestampsAreEstimated: boolean;
    skippedCountMeaning: string;
    note: string;
  };
}

interface RankedItem {
  rank: number;
  key: string;
  name: string;
  id?: string;
  url?: string;
  plays: number;
  listeningMinutes: number;
  share: number;
  sample?: Record<string, unknown>;
}

function buildWindowWhere(
  window: ResolvedTimeframe,
  alias?: string,
  cursor?: { observedAt: string; id: number }
): { clause: string; values: unknown[] } {
  const prefix = alias ? `${alias}.` : "";
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (window.startIso) {
    conditions.push(`${prefix}observed_at >= ?`);
    values.push(window.startIso);
  }
  conditions.push(`${prefix}observed_at < ?`);
  values.push(window.endIso);
  if (cursor) {
    conditions.push(`(${prefix}observed_at < ? OR (${prefix}observed_at = ? AND ${prefix}id < ?))`);
    values.push(cursor.observedAt, cursor.observedAt, cursor.id);
  }
  return { clause: conditions.join(" AND "), values };
}

function windowStatement(
  env: Env,
  select: string,
  window: ResolvedTimeframe,
  suffix = "",
  alias?: string,
  extraValues: unknown[] = []
): D1PreparedStatement {
  const cte = scoredEventsCte(window);
  const where = buildWindowWhere(window, alias);
  return env.DB.prepare(`${cte.cte} ${select} WHERE ${where.clause} ${suffix}`).bind(...cte.values, ...where.values, ...extraValues);
}

function rankedStatement(env: Env, kind: TopKind, window: ResolvedTimeframe, limit: number): D1PreparedStatement {
  if (kind === "genres") {
    const cte = scoredEventsCte(window);
    const where = buildWindowWhere(window, "e");
    return env.DB.prepare(
      `${cte.cte}
       SELECT CAST(j.value AS TEXT) AS key, COUNT(*) AS plays, COALESCE(SUM(e.effective_duration_ms), 0) AS duration_ms
       FROM listen_metrics e, json_each(COALESCE(e.genre_names_json, '[]')) j
       WHERE ${where.clause} AND e.is_counted_play = 1 AND CAST(j.value AS TEXT) <> '' AND lower(CAST(j.value AS TEXT)) <> 'music'
       GROUP BY CAST(j.value AS TEXT)
       ORDER BY plays DESC, duration_ms DESC, key ASC
       LIMIT ?`
    ).bind(...cte.values, ...where.values, limit);
  }
  const nonNull = kind === "artists" ? "AND is_counted_play = 1 AND artist_name IS NOT NULL" : kind === "albums" ? "AND is_counted_play = 1 AND album_name IS NOT NULL" : "AND is_counted_play = 1";
  const groupBy = kind === "tracks" ? "track_id" : kind === "artists" ? "artist_name" : "album_name, artist_name";
  if (kind === "albums") {
    const cte = scoredEventsCte(window);
    const where = buildWindowWhere(window);
    return env.DB.prepare(
      `${cte.cte}
       SELECT
         grouped.key,
         grouped.plays,
         grouped.duration_ms,
         grouped.album_name,
         grouped.artist_name,
         grouped.artwork_url,
         grouped.album_source_url,
         COALESCE(
           grouped.direct_catalog_song_id,
           (SELECT json_extract(v.raw_json, '$.attributes.playParams.catalogId') FROM track_resource_versions v WHERE v.resource_hash = grouped.sample_resource_hash)
         ) AS catalog_song_id
       FROM (
         SELECT
           album_name || '||' || COALESCE(artist_name, '') AS key,
           COUNT(*) AS plays,
           COALESCE(SUM(effective_duration_ms), 0) AS duration_ms,
           MAX(album_name) AS album_name,
           MAX(artist_name) AS artist_name,
           MAX(artwork_url) AS artwork_url,
           MAX(apple_url) AS album_source_url,
           MAX(COALESCE(
             CASE WHEN resource_type = 'songs' AND track_id <> '' AND track_id NOT GLOB '*[^0-9]*' THEN track_id END,
             json_extract(raw_json, '$.attributes.playParams.catalogId')
           )) AS direct_catalog_song_id,
           MAX(resource_hash) AS sample_resource_hash
         FROM listen_metrics
         WHERE ${where.clause} ${nonNull}
         GROUP BY ${groupBy}
         ORDER BY plays DESC, duration_ms DESC, key ASC
         LIMIT ?
       ) grouped`
    ).bind(...cte.values, ...where.values, limit);
  }
  const select = kind === "tracks"
    ? `SELECT track_id AS key, COUNT(*) AS plays, COALESCE(SUM(effective_duration_ms), 0) AS duration_ms,
       track_id, MAX(name) AS name, MAX(artist_name) AS artist_name, MAX(album_name) AS album_name,
       MAX(artwork_url) AS artwork_url, MAX(apple_url) AS apple_url
       FROM listen_metrics`
    : `SELECT artist_name AS key, COUNT(*) AS plays, COALESCE(SUM(effective_duration_ms), 0) AS duration_ms,
       MAX(artist_name) AS artist_name
       FROM listen_metrics`;
  return windowStatement(
    env,
    select,
    window,
    `${nonNull} GROUP BY ${groupBy} ORDER BY plays DESC, duration_ms DESC, key ASC LIMIT ?`,
    undefined,
    [limit]
  );
}

function rankedRows(result: D1Result<Record<string, unknown>> | undefined, totalPlays: number, kind: TopKind): RankedItem[] {
  return ((result?.results ?? []) as RankedSqlRow[]).map((row, index) => {
    const plays = Number(row.plays ?? 0);
    const album = kind === 'albums' ? albumReference(row.album_source_url) : undefined;
    const name = String(kind === 'tracks' ? row.name ?? row.key ?? 'Unknown' : kind === 'albums' ? row.album_name ?? 'Unknown' : row.key ?? 'Unknown');
    const sample = row.track_id || row.name || row.artist_name || row.album_name || row.artwork_url || row.apple_url
      ? {
          id: kind === 'albums' ? album?.id : row.track_id,
          name,
          artistName: row.artist_name,
          albumName: row.album_name,
          catalogSongId: kind === 'albums' ? row.catalog_song_id : undefined,
          artworkUrl: row.artwork_url,
          url: kind === 'albums' ? album?.url : row.apple_url,
          metadataStatus: kind === 'albums' ? album ? 'album_reference_from_recorded_song_url' : 'unavailable_in_observed_history' : undefined
        }
      : undefined;
    return {
      rank: index + 1,
      key: String(row.key ?? "Unknown"),
      name,
      id: kind === 'albums' ? album?.id : row.track_id,
      url: kind === 'albums' ? album?.url : row.apple_url,
      plays,
      listeningMinutes: Math.round(Number(row.duration_ms ?? 0) / 60000),
      share: totalPlays ? Number((plays / totalPlays).toFixed(3)) : 0,
      sample
    };
  });
}

function albumReference(value: string | undefined): {id: string; url: string} | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'music.apple.com') return;
    const match = url.pathname.match(/\/album\/(?:[^/]+\/)?(\d+)\/?$/);
    if (!match) return;
    url.search = ''; url.hash = '';
    return {id:match[1],url:url.toString()};
  } catch { return; }
}

async function enrichAlbumRankings(env: Env, items: RankedItem[]): Promise<RankedItem[]> {
  const missing = items.filter(item => !item.id && /^\d+$/.test(String(item.sample?.catalogSongId ?? '')));
  if (!missing.length) return items;
  try {
    const api = new AppleMusicApi(env);
    const songs = new Map((await api.catalogSongs(missing.map(item => String(item.sample!.catalogSongId)))).map(song => [song.id,song]));
    const matches = missing.flatMap(item => {
      const song = songs.get(String(item.sample!.catalogSongId));
      const album = song?.relationships?.albums?.data?.[0];
      if (!album || song?.attributes?.albumName !== item.name || song?.attributes?.artistName !== item.sample?.artistName) return [];
      return [{item, albumId:album.id}];
    });
    const albums = new Map((await api.catalogAlbums(matches.map(match => match.albumId))).map(album => [album.id,album]));
    for (const {item,albumId} of matches) {
      const album = albums.get(albumId);
      if (!album || album.attributes?.name !== item.name || typeof album.attributes?.url !== 'string') continue;
      item.id = album.id; item.url = album.attributes.url;
      item.sample = {...item.sample,id:item.id,url:item.url,metadataStatus:'catalog_enriched'};
    }
  } catch {
    for (const item of missing) item.sample = {...item.sample,metadataStatus:'catalog_lookup_failed'};
  }
  return items;
}

function serializeTimeframe(window: ResolvedTimeframe) {
  return {
    highConfidenceOnly: window.highConfidenceOnly === true,
    asOf: window.asOf,
    mode: window.mode,
    preset: window.preset,
    label: window.label,
    startIso: window.startIso,
    endIso: window.endIso,
    timeZone: window.timeZone
  };
}

function listenEventFromResource(resource: AppleResource, key: string, observedAt: string) {
  const compact = compactResource(resource);
  const attributes = resource.attributes ?? {};
  const genreNames = Array.isArray(attributes.genreNames) ? attributes.genreNames.map(String) : [];
  return {
    eventKey: key,
    trackId: resource.id,
    resourceType: resource.type,
    name: String(attributes.name ?? resource.id),
    artistName: stringOrNull(attributes.artistName),
    albumName: stringOrNull(attributes.albumName),
    durationMs: numberOrNull(attributes.durationInMillis),
    genreNames,
    artworkUrl: stringOrNull(compact.artworkUrl),
    appleUrl: stringOrNull(attributes.url),
    observedAt
  };
}

function rowToTrack(row: ListenEventRow): Record<string, unknown> {
  const ratio = typeof row.listened_ratio === "number" ? Number(row.listened_ratio.toFixed(3)) : null;
  return {
    id: row.track_id,
    name: row.name,
    artistName: row.artist_name,
    albumName: row.album_name,
    durationInMillis: row.duration_ms,
    effectiveDurationInMillis: row.effective_duration_ms ?? null,
    estimatedListenedRatio: ratio,
    estimatedListenedPercent: ratio === null ? null : Math.round(ratio * 100),
    ...(row.play_status === "unknown" && row.prior_samples && row.prior_samples >= 5
      ? { prediction: predictPlay(row.prior_samples, row.prior_plays ?? 0) } : {}),
    evidence: row.evidence ?? "unknown",
    estimatedRangeMs: row.min_ms == null ? null : { min: row.min_ms, max: row.max_ms },
    sessionEndLikely: Boolean(row.session_end),
    observationBatchSize: row.batch_size ?? null,
    playStatus: row.play_status ?? "unknown",
    countedAsPlay: row.is_counted_play !== undefined && row.is_counted_play !== null ? Boolean(row.is_counted_play) : null,
    countedTowardsListeningTime: row.is_counted_listen_time !== undefined && row.is_counted_listen_time !== null ? Boolean(row.is_counted_listen_time) : null,
    artworkUrl: row.artwork_url,
    url: row.apple_url,
    observedAt: row.observed_at,
    timestampKind: "estimated_from_polling"
  };
}

function replayView(summary: AppleResource | undefined, viewName: string, relationshipName: string): ReplayRankedItem[] {
  const rows = summary?.views?.[viewName]?.data ?? [];
  return rows.map((row, index) => {
    const related = row.relationships?.[relationshipName]?.data?.[0];
    return {
      rank: index + 1,
      periodSummaryId: row.id,
      periodSummaryType: row.type,
      resource: related ? compactResource(related) : undefined,
      periodSummaryAttributes: row.attributes,
      periodSummaryMeta: row.meta
    };
  });
}

function extractReplayMetrics(value: unknown): Array<{ path: string; value: number | string }> {
  const metrics: Array<{ path: string; value: number | string }> = [];
  const interesting = /^(?:total)?(?:plays|playCount|listeningMinutes|listeningTime(?:InMillis|InMinutes)?|minutesListened|hoursListened|duration(?:InMillis|InMinutes)?|minutes|hours)$/i;
  // Never walk views/relationships: their catalog trackCount is not listening.
  walkMetricValues(value, "$.summary.attributes", interesting, metrics);
  return metrics.slice(0, 50);
}

function walkMetricValues(value: unknown, path: string, interesting: RegExp, metrics: Array<{ path: string; value: number | string }>): void {
  if (!value || metrics.length >= 50) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkMetricValues(item, `${path}[${index}]`, interesting, metrics));
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (/^(views|relationships|data|top[-_]?.*|songs|albums|artists)$/i.test(key)) continue;
    const childPath = `${path}.${key}`;
    if (interesting.test(key) && (typeof child === "number" || typeof child === "string" && child.trim() !== '' && Number.isFinite(Number(child)))) {
      metrics.push({ path: childPath, value: child });
    }
    walkMetricValues(child, childPath, interesting, metrics);
  }
}

async function snapshotTransitionId(
  previousCapturedAt: string | undefined,
  previous: string[],
  current: string[]
): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify({ previousCapturedAt, previous, current }));
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return Array.from(new Uint8Array(digest))
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function coverageNote(): string {
  return "Unknown and pending observations are unscored. This collector reads a 30-track Apple recently played window and retains every newly observed event indefinitely. Plays require at least 50% estimated track completion; listening time includes tracks with at least 25% estimated completion weighted by the percentage listened. Initial snapshots have no known play-time bounds, collection cannot backfill earlier activity, and a replaced window can lose coverage.";
}

function summaryCoverageNote(): string {
  return "For older history without timing evidence use apple_music_top_stats with metric observations. Ranges assume timely reporting and continuous playback. Ambiguous batches and long idle gaps are unscored. Unspecified skips contribute no minutes. Unknown and pending observations contribute neither plays, skips nor minutes. Observed-only indefinite ledger from Apple Music recently played. Plays and rankings require at least 50% estimated track completion; total listening minutes include tracks with at least 25% estimated completion weighted by the percentage of the song listened to. Use apple_music_replay_summary for official latest-year rankings and only the totals Apple explicitly supplies. Counts are live snapshots; asOf aligns query bounds, not an immutable database snapshot.";
}

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

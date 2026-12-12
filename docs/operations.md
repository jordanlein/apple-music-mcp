# Operations and limits

## What history means

The standalone Cloudflare example polls Apple's recently played window (up to 30 tracks) every minute. Apple does not supply exact play timestamps here. `observedAt` values are estimates, and repeated plays, late upstream updates, downtime, or more than 30 changes between polls can make coverage incomplete. It cannot reconstruct unobserved activity or infer exactly which songs were skipped.

Use `apple_music_replay_summary` for Apple's official latest eligible year Replay rankings. Check `totalsAvailable`: Apple may omit account-wide plays/minutes, and catalog album track counts must never be treated as listening totals. Use the D1 history tools for the ledger observed since collection began. A gap between song timestamps does not establish collector downtime. A full new window without overlap flags possible coverage loss, not a known number of missing plays. `skipped_count` refers to duplicate event inserts, not skipped songs.

Listening events and distinct raw payload versions have no automatic retention cutoff. That policy is bounded by finite database storage. Future identical raw payloads are deduplicated by hash; this does not remove their separate listening events.

## Collection health

Call `apple_music_analytics_status` to inspect the latest successful poll, expected interval, recent durable attempts, overlap/failure diagnostics, and active cooldown. Confirm actual scheduled runs rather than relying on the cron configuration alone.

The 180-second fenced lease prevents two writers from advancing history simultaneously. Snapshot changes and event inserts commit in one D1 transaction; failed or stale writers cannot silently advance the snapshot. An unexpectedly empty Apple window does not erase a previous nonempty snapshot.

Manual refresh and Cron share the same lease. `busy` and `cooldown` are intentional deferrals that do not contact Apple or advance history. Their temporary run IDs are not persisted collector rows. Apple 429 responses persist a shared cooldown based on `Retry-After`, with a minimum minute and a default five minutes. Respect that retry time rather than repeatedly forcing refreshes.

## Upgrade and verify

1. Confirm the Worker name, D1 binding, service binding and cron in the private configuration. Record the active Worker version and review pending migrations.
2. Run the [deployment checks](../README.md#4-apply-migrations-validate-deploy). Apply the additive schema change before serving code that writes timing fields. Keep existing dashboard variables when deploying.
3. Confirm the intended version serves all traffic. Check two successive scheduled successes in `apple_music_analytics_status` and compare their timestamps to the configured interval. A manual refresh cannot verify cron delivery.
4. Test [observation rankings and estimated results](clients.md#query-history-without-starting-another-poll) over a short known period. An older period can legitimately return observations and zero estimated plays.

If the new Worker fails, restore the previous Worker version while retaining the nullable columns. Do not restore an old database over newly collected events. Check cron delivery again after rollback.

## Estimated playback

Apply migration `0012_timing_evidence.sql` before upgrading the collector or analytics queries. It adds nullable poll bounds, batch size and a continuity identifier. Existing rows stay unchanged. The first snapshot, a missing duration or a transition without overlap cannot establish playback duration. Empty, stale and failed responses or delays above 1.5 times the configured interval break continuity. At one-minute cadence the cutoff is 90 seconds.

### Reading the estimates

If successive track starts fall in intervals [a,b] and [c,d], their separation ranges from max(0,c−b) to d−a. The upper bound is capped at track duration. Tracks from a shared batch have the same start interval. Their interpolated timestamps establish order only. A lower bound beyond the track duration or an observation gap longer than the duration plus five minutes flags a likely session end and prevents a full-play assumption.

- `high_confidence` means the whole range supports a play (at least 50%) or a skip. Under 25% is an early skip. From 25% to below 50% is a partial skip. If the range spans 25% but stays below 50%, `skipped_unspecified` counts as a skip with unknown listening time.
- `probable` uses the midpoint estimate for ambiguous single additions. Set `highConfidenceOnly: true` to exclude these from minutes, counts and rankings. History cursors retain the chosen mode.
- `unknown` covers unsupported transitions, ambiguous batches and suspected session ends. The latest eligible track remains pending. Neither contributes to plays, skips or minutes.

Listening time starts at 25%. These ranges assume continuous playback and timely Apple updates. Pauses, delayed updates and repeats can invalidate the assumptions. No Apple feed observation is labeled measured.

On `apple_music_recently_played`, `includePredictions: true` adds an optional probability for unknown classifications. Only earlier high-confidence examples with the same resource type and track ID in the selected range qualify. At least five examples are required. The estimate is (plays + 1) / (examples + 2), a smoothed historical rate that can be biased toward easily classified tracks. Predictions never train future predictions or affect totals. Use a bounded timeframe to limit sorting work and `refreshFirst: false` to avoid initiating a poll.

### Offline historical review

Run against a local SQLite copy with migration 0011 or later and retained collector diagnostics. Use explicit UTC bounds of at most 31 days. The report contains private event IDs.

```sh
node --experimental-strip-types scripts/reconstruct-history.mjs /path/to/copy.sqlite 2026-12-01T00:00:00Z 2026-12-08T00:00:00Z
```

The script opens the source read-only. It matches complete single and multi-track batches using exact v2 timestamps, positions and transition IDs, then runs the same scoring rules in memory. It assumes a one-minute schedule, starts fresh at the range boundary and leaves incomplete matches unscored. It makes no network requests or historical writes. Results do not automatically populate live rankings.

## Cost and maintenance

A one-minute cron schedules **1,440 ticks/day**. Keep `COLLECTOR_POLL_INTERVAL_SECONDS` aligned with the cron expression (60 for `* * * * *`). The variable sets the expected interval for diagnostics and timing checks. It does not schedule polls. Collection uses D1 and Apple, not KV. OAuth client registration, grants, token handling, revocation, and garbage collection use KV.

Check per-invocation CPU time and CPU limit errors separately from daily request and D1 usage. The [Workers Free CPU limit](https://developers.cloudflare.com/workers/platform/limits/) is 10 ms per cron invocation. Polling less often reduces daily volume but does not increase that allowance.

Standalone Cloudflare claims a durable maintenance lease once per day, then:

- Runs the OAuth library's bounded expired-data cleanup (normally two KV list scans before pagination).
- Deletes audit rows older than `AUDIT_RETENTION_DAYS`, default 90.
- Prunes operational ingestion diagnostics older than 30 days through an indexed predicate.
- Deletes expired catalog-cache rows using an expiry index.

Maintenance runs after collection returns and uses a separate daily lease. This avoids thousands of KV scans or repeated full diagnostic-table scans. If maintenance fails, it does not retry on every tick; inspect the logs and repair the cause. The durable maintenance gate remains held for its full day.

### Preventing daily read spikes

The collector looks up the prior attempt by seeking the current run ID and stepping back one row in insertion order. Keep failed and empty attempts in that sequence because they break timing continuity. Adding a secondary sort to a timestamp query can force SQLite to scan and sort the entire run history even with `LIMIT 1`.

When changing the poll path, run the collector query-plan regression with populated fixtures and `ANALYZE`. Check the statement’s own D1 `meta.rows_read` on a local database with a large run history. A successful poll or a cheap status query alone cannot verify its cost. After a quota reset, confirm two new scheduled successes and inspect per-query read analytics before doing broader history checks.

An unchanged poll skips the snapshot hash and saves diagnostics in the same fenced transaction as the snapshot. If D1 reports daily free-tier exhaustion, the affected Worker instance defers scheduled polls until midnight UTC. This in-memory delay resets on instance replacement and does not enforce an account-wide cap.

Successful catalog searches are cached for 24 hours on Cloudflare when `CATALOG_RESOLVER` is bound. Developer JWTs are reused while unexpired, and storefront/user-token reads are memoized within a request. Catalog resolution splits large batches into private RPC calls of at most ten inputs, preserving each original input index. Keep the service binding in your configuration: an unbounded sequence of name lookups is not safe within a single free-tier invocation's request budget.

Cloudflare's documented Workers Free limits include 100,000 requests/day, 10 ms CPU per invocation, and 50 external subrequests per invocation. D1 Free includes 5 million rows read/day, 100,000 rows written/day, and a 500 MB per-database limit. KV Free includes 100,000 reads/day and 1,000 each of writes, deletes, and lists/day. These allowances are account-wide where applicable and can be used by other applications. Limits may change; check the current sources below. Index maintenance and scans affect D1 row accounting.

Small deployments can fit free allowances, but free service is not unlimited and burst flexibility is not a guarantee. Heavy or cold MCP calls may exceed the nominal CPU target. Measure real invocation outcomes, CPU, database rows, KV operations, and storage growth for your own workload. Do not enable paid services or disable useful warnings just to hide a failing check. Cloudflare quota emails about daily KV operations do not necessarily mean storage is full.

Migration imports/exports and validation scans add one-time usage. Preserve all listening data and required historical evidence; estimate import/index writes before a large migration. The `migration_archive` table can hold checksummed compressed diagnostic snapshots. It is not populated automatically for an ordinary fresh installation. Multiple archive snapshots may overlap, so summed archive row counts are not unique record counts.

Period comparison and rediscovery each execute one read-only D1 statement using the indexed observation date. They perform aggregation in D1, return up to 25 items, and skip Apple API calls and collector refreshes. Comparison scans up to 5,001 active events per period. Rediscovery scans up to 10,001 active events from source start through the end of the quiet period. The extra event detects an oversized request and returns a narrower-range error before presenting any results. These are input-row bounds; inspect D1 query metrics for billed rows and Worker analytics for CPU.

## Playlist write outcomes

GETs use bounded timeouts/retries for transient failures. POST writes have a longer timeout and **one attempt**. A dropped connection cannot prove whether Apple accepted a write. Inspect `writeOutcome`, `doNotRetry`, `verifiedAdded`, and `pendingVerification`; do not treat unknown or propagation-pending results as confirmed failure and blindly repeat them.

For an append, resolution completes before mutation; `allowPartial=false` blocks the entire append if any match is unresolved or ambiguous. Readback checks the resulting playlist. If the verification read itself fails, a successful write can remain pending rather than being mislabeled as rejected. Creation can return an unknown outcome with no playlist ID, requiring library inspection before another create.

## Routes

| Route | Access / purpose |
| --- | --- |
| `/` | Minimal public descriptor; does not reveal the capability. |
| `/mcp` | Streamable HTTP with OAuth, raw shared bearer, or derived capability bearer. |
| `/mcp/<CAPABILITY_TOKEN>` | Streamable HTTP; the complete private URL grants access. |
| `/sse` | Legacy route name using the same POST transport; raw `MCP_API_KEY` required. |
| `/authorize` | OAuth owner approval with CSRF checks and `OAUTH_CONSENT_TOKEN`. |
| `/oauth/register`, `/oauth/token` | OAuth registration, exchange, refresh. |
| `/setup`, `/auth/apple/token` | Session-protected Apple Music authorization. |

MCP bodies are bounded to 1 MiB, and a 2,048-element tool-input budget rejects excessive object keys/array elements before schema validation while allowing the full 100-track workflow. Stateful SSE sessions are not required, and GET/DELETE at an authorized MCP route return 405. Cross-origin browser requests are rejected. Setup uses a signed ten-minute HttpOnly/SameSite session and one-time browser-bound authorization state. Client audit attribution is derived from authenticated server context, not a caller-supplied identity header.

The current lockfile has no known production-dependency audit findings. Development-only Drizzle Kit dependencies still include a legacy esbuild loader flagged for a development-server advisory; that loader is not part of the deployed Worker. Do not apply an automatic forced downgrade of Drizzle Kit to clear the warning without testing schema tooling. Check `npm audit --omit=dev` and `npm audit` separately when updating dependencies.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| MCP Unauthorized | Exact `/mcp` URL and bearer key, or full capability URL. Check whether `POKE_MCP_API_KEY` overrides capability derivation. Restart an expired OAuth flow. |
| Client vault still gets 401 | Put its stored credential in a bearer header; a URL-path surrogate may not be substituted. Do not use the whole endpoint URL as a key. |
| HTTP Not Acceptable | Send `Accept: application/json, text/event-stream`. |
| Browser visit shows 405 | Expected for a POST-only MCP route; use an actual MCP client. |
| No/old history | Inspect real collector runs, cooldowns, cron propagation, and the selected authoritative database. No historical backfill is available. |
| Apple Music disconnected/401 | Reauthorize through `/setup`; verify server signing secrets without printing them. |
| Large song batch fails | Apply every migration and retain the private `CatalogResolver` service binding matching the Worker name. Check Apple cooldowns and client timeouts. |
| Write timed out | Read the library/playlist and saved outcome before considering another write. Never blindly replay a create or append. |
| Sites plugin has stale data | Confirm proxy environment revision is deployed, owner checks remain enabled, and `CLOUDFLARE_MCP_URL` targets the canonical Worker. |

Useful commands:

```sh
npm test
npm run typecheck
npx wrangler d1 migrations list apple-music-mcp --remote
npx wrangler secret list
npx wrangler deploy --dry-run
npx wrangler tail
```

Tail/debug tools can display sensitive URLs or payloads even when invocation logging is disabled. Keep diagnostic output private and redact it before posting an issue. Never paste real token values into example commands.

## Backups and migration

Keep database exports, original encryption material, OAuth KV state/expirations, saved deployment versions, and private configuration outside Git. An ignored `work/` directory is available for local artifacts. For example, with your own database name:

```sh
mkdir -p work/backups
npx wrangler d1 export apple-music-mcp --remote --output work/backups/database.sql
```

Protect backups with restrictive filesystem permissions and suitable encrypted storage. Restore privately to check integrity; verify complete row content, stable IDs, raw payload hashes, token metadata, and sequence state, not just counts. Keep source schema migration bookkeeping separate from a destination platform's migration registry.

During a move, prepare/import the destination while the source remains authoritative. Pause source collection briefly for a final delta, verify the latest state, then enable the destination's single collector. After cutover, rollback must first transfer all new destination data back. Pointing a Worker at a stale backup or enabling two independent collectors can lose or duplicate observations. Do not delete the former environment during initial acceptance.

The Sites entrypoint has separate migration/service controls. Keep import access disabled after a move; the public repository must not contain actual exports or account-specific migration receipts. See [Sites migration](sites-migration.md) and [proxy mode](clients.md#optional-owner-private-sites-proxy).

## Comparing queries

Preset queries return `timeframe.asOf`. Pass that timestamp as `asOf` to history, summary, and top-stat tools to align rolling/calendar boundaries across calls. Custom start/end bounds are another option. This fixes the range, not the ledger version: subsequent collection and inferred observations can still change counts. Estimated `observedAt` timestamps remain estimates.

Replay and observed-album metadata hydration use batched, storefront-scoped 24-hour catalog caching. Observed counts/ranks stay SQL-derived; optional album display metadata can use Apple catalog reads and remains unavailable when those reads fail. Failed or unavailable song lookups leave the official rank/ID intact with explicit metadata status. Different top-list lengths are reported as supplied by Apple; no entries or listening totals are invented to make the lists uniform.

## Sources

- [Workers limits and CPU burst behavior](https://developers.cloudflare.com/workers/platform/limits/)
- [D1 pricing and row accounting](https://developers.cloudflare.com/d1/platform/pricing/)
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
- [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)
- [Apple recently played tracks](https://developer.apple.com/documentation/applemusicapi/get-v1-me-recent-played-tracks)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

// Production uses Worker bundler resolution for extensionless TS imports.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  }
});
const { refreshRecentListeningAnalytics, analyticsStatus } = await import("../src/analytics.ts");
const { AppleMusicApi } = await import("../src/apple.ts");

function database() {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of ["0001_init", "0002_listening_analytics", "0003_indefinite_history", "0004_resource_versions", "0005_generic_audit_log", "0006_collector_diagnostics", "0007_collector_control", "0008_efficient_maintenance", "0009_migration_archive", "0010_catalog_cache", "0011_skip_and_rollback_detection", "0012_timing_evidence"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  let failEventInsert = false;
  const db = {
    prepare(sql: string) {
      const statement = {
        sql, values: [] as any[],
        bind(...values: any[]) { this.values = values; return this; },
        async first() { return sqlite.prepare(sql).get(...this.values) ?? null; },
        async run() { return execute(this); }
      };
      return statement;
    },
    async batch(statements: any[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(execute);
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  function execute(statement: any) {
    if (failEventInsert && statement.sql.includes("INSERT OR IGNORE INTO listen_events")) throw new Error("simulated storage failure");
    const prepared = sqlite.prepare(statement.sql);
    if (/^(SELECT|WITH)/i.test(statement.sql)) return { results: prepared.all(...statement.values), meta: { changes: 0 } };
    const result = prepared.run(...statement.values);
    return { results: [], meta: { changes: result.changes } };
  }
  return { sqlite, env: { DB: db } as any, failInserts: () => { failEventInsert = true; } };
}

function tracks(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, type: "songs", attributes: { name: `Song ${i}`, durationInMillis: 180_000 } }));
}

test("collector records empty and successful scheduled polls with a complete snapshot", async (t) => {
  const { sqlite, env } = database();
  t.after(() => sqlite.close());
  let response = tracks("old", 30);
  t.mock.method(AppleMusicApi.prototype, "recentlyPlayed", async (limit: number) => {
    assert.equal(limit, 30);
    return response;
  });
  const initial = await refreshRecentListeningAnalytics(env, { limit: 1, trigger: "scheduled" });
  assert.equal(initial.inserted, 30);
  assert.equal(initial.initialSnapshot, true);
  assert.equal(initial.latestCursorUpdated, true);
  const digest = t.mock.method(crypto.subtle, "digest", () => assert.fail("unchanged poll hashed a snapshot"));
  const batch = t.mock.method(env.DB, "batch");
  const unchanged = await refreshRecentListeningAnalytics(env);
  assert.equal(batch.mock.callCount(), 1);
  assert.equal(sqlite.prepare("SELECT status FROM collector_runs WHERE id = ?").get(unchanged.runId)!.status, "succeeded");
  digest.mock.restore();
  batch.mock.restore();
  assert.equal(unchanged.inserted, 0);
  assert.equal(unchanged.overlapItems, 30);
  assert.equal(unchanged.latestCursorUpdated, false);
  response = tracks("new", 30);
  const replaced = await refreshRecentListeningAnalytics(env);
  assert.equal(replaced.gapDetected, true);
  const run = sqlite.prepare("SELECT * FROM collector_runs WHERE id = ?").get(replaced.runId)!;
  assert.equal(run.status, "succeeded");
  assert.equal(run.gap_detected, 1);
  assert.equal(run.overlap_count, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM listen_events").get()!.n, 60);
  const status = await analyticsStatus(env);
  assert.equal(status.recentCollectorRuns.length, 3);
  assert.equal(status.collector.timestampsAreEstimated, true);
});

test("an empty response does not erase a snapshot or duplicate its returning tracks", async (t) => {
  const { sqlite, env } = database();
  t.after(() => sqlite.close());
  let response = tracks("a", 3);
  t.mock.method(AppleMusicApi.prototype, "recentlyPlayed", async () => response);
  await refreshRecentListeningAnalytics(env);
  const previous = sqlite.prepare("SELECT value FROM analytics_state WHERE key = 'recent_snapshot_v2'").get()!.value;
  response = [];
  await refreshRecentListeningAnalytics(env);
  assert.equal(sqlite.prepare("SELECT value FROM analytics_state WHERE key = 'recent_snapshot_v2'").get()!.value, previous);
  response = tracks("a", 3);
  const result = await refreshRecentListeningAnalytics(env);
  assert.equal(result.inserted, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM listen_events").get()!.n, 3);
});

test("a stale upstream rollback snapshot neither inserts fake plays nor overwrites the newer snapshot", async (t) => {
  const { sqlite, env } = database();
  t.after(() => sqlite.close());
  const latestWindow = tracks("t", 30);
  const staleWindow = [...latestWindow.slice(12), ...tracks("older", 12)];
  let response = latestWindow;
  t.mock.method(AppleMusicApi.prototype, "recentlyPlayed", async () => response);
  const initial = await refreshRecentListeningAnalytics(env);
  assert.equal(initial.inserted, 30);
  const savedSnapshot = sqlite.prepare("SELECT value FROM analytics_state WHERE key = 'recent_snapshot_v2'").get()!.value;

  response = staleWindow;
  const stalePoll = await refreshRecentListeningAnalytics(env);
  assert.equal(stalePoll.inserted, 0);
  assert.equal(stalePoll.staleSnapshotIgnored, true);
  assert.equal(stalePoll.gapDetected, false);
  assert.equal(sqlite.prepare("SELECT value FROM analytics_state WHERE key = 'recent_snapshot_v2'").get()!.value, savedSnapshot);

  response = latestWindow;
  const catchupPoll = await refreshRecentListeningAnalytics(env);
  assert.equal(catchupPoll.inserted, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM listen_events").get()!.n, 30);
});

test("Apple failures persist safe diagnostics and leave the snapshot intact", async (t) => {
  const { sqlite, env } = database();
  t.after(() => sqlite.close());
  const { AppleMusicApiError } = await import("../src/apple-transport.ts");
  t.mock.method(AppleMusicApi.prototype, "recentlyPlayed", async () => { throw new AppleMusicApiError(401, "private token must never be logged"); });
  await assert.rejects(refreshRecentListeningAnalytics(env), /Apple Music API 401/);
  const run = sqlite.prepare("SELECT * FROM collector_runs").get()!;
  assert.equal(run.status, "failed");
  assert.equal(run.apple_http_status, 401);
  assert.equal(run.error_kind, "apple_api_error");
  assert.doesNotMatch(JSON.stringify(run), /private token/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM analytics_state").get()!.n, 0);
});

test("a failed event write rolls back payloads and snapshot advancement", async (t) => {
  const db = database();
  t.after(() => db.sqlite.close());
  t.mock.method(AppleMusicApi.prototype, "recentlyPlayed", async () => tracks("a", 3));
  db.failInserts();
  await assert.rejects(refreshRecentListeningAnalytics(db.env), /simulated storage failure/);
  for (const table of ["listen_events", "track_resource_versions", "analytics_state"]) {
    assert.equal(db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0);
  }
  assert.equal(db.sqlite.prepare("SELECT status FROM collector_runs").get()!.status, "failed");
});

test('concurrent scheduled and MCP requests share one durable collection lease', async (t) => {
  const {sqlite, env} = database(); t.after(() => sqlite.close());
  let finish!: (value: any[]) => void;
  let called!: () => void;
  const started = new Promise<void>(resolve => { called = resolve; });
  let calls = 0;
  t.mock.method(AppleMusicApi.prototype, 'recentlyPlayed', async () => {
    calls++; called(); return new Promise<any[]>(resolve => { finish = resolve; });
  });
  const first = refreshRecentListeningAnalytics(env, {trigger: 'scheduled'});
  await started;
  const second = await refreshRecentListeningAnalytics(env, {trigger: 'mcp'});
  assert.equal(second.deferred, 'busy');
  assert.equal(calls, 1);
  finish(tracks('a', 3));
  assert.equal((await first).inserted, 3);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM collector_runs').get()!.n, 1);
  assert.equal(sqlite.prepare("SELECT lease_until_ms FROM collector_control WHERE name='recently_played'").get()!.lease_until_ms, 0);
});

test('Apple 429 persists its complete cooldown across requests without advancing the snapshot', async (t) => {
  const {sqlite, env} = database(); t.after(() => sqlite.close());
  const {AppleMusicApiError} = await import('../src/apple-transport.ts');
  let calls = 0;
  t.mock.method(AppleMusicApi.prototype, 'recentlyPlayed', async () => { calls++; throw new AppleMusicApiError(429, 'private body', '900'); });
  const before = Date.now();
  await assert.rejects(refreshRecentListeningAnalytics(env), /429/);
  const row = sqlite.prepare("SELECT * FROM collector_control WHERE name='recently_played'").get()!;
  assert.ok(Number(row.cooldown_until_ms) >= before + 900_000);
  assert.equal((await refreshRecentListeningAnalytics(env)).deferred, 'cooldown');
  assert.equal(calls, 1);
  const status = await analyticsStatus({...env, COLLECTOR_POLL_INTERVAL_SECONDS: '120'});
  assert.equal(status.collector.expectedPollIntervalMs, 120_000);
  assert.ok(status.collector.cooldownUntil);
  assert.equal(status.collector.collectionInProgress, false);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM analytics_state').get()!.n, 0);
  assert.equal(sqlite.prepare('SELECT apple_http_status FROM collector_runs').get()!.apple_http_status, 429);
});

test('an expired writer cannot commit after a successor takes the lease or release its lease', async (t) => {
  const {sqlite, env} = database(); t.after(() => sqlite.close());
  t.mock.method(AppleMusicApi.prototype, 'recentlyPlayed', async () => {
    sqlite.prepare("UPDATE collector_control SET owner='successor', lease_until_ms=? WHERE name='recently_played'").run(Date.now()+180_000);
    return tracks('stale', 3);
  });
  await assert.rejects(refreshRecentListeningAnalytics(env), /CHECK constraint failed/);
  for (const table of ['listen_events', 'track_resource_versions', 'analytics_state']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0);
  }
  assert.equal(sqlite.prepare("SELECT owner FROM collector_control WHERE name='recently_played'").get()!.owner, 'successor');
});

test('leases recover after crashes and standalone KV maintenance is claimed only once a day', async (t) => {
  const {sqlite, env} = database(); t.after(() => sqlite.close());
  const {acquireLease, claimScheduledMaintenance, recordRateLimitCooldown, COLLECTION_CONTROL} = await import('../src/collector-control.ts');
  const now = Date.now();
  assert.equal((await acquireLease(env.DB, COLLECTION_CONTROL, 'old', now)).acquired, true);
  assert.equal((await acquireLease(env.DB, COLLECTION_CONTROL, 'other', now + 10)).acquired, false);
  assert.equal((await acquireLease(env.DB, COLLECTION_CONTROL, 'new', now + 180_000)).acquired, true);
  await recordRateLimitCooldown(env.DB, 300_000, now);
  assert.equal((await acquireLease(env.DB, COLLECTION_CONTROL, 'retry', now + 200_000)).acquired, false);
  assert.equal((await acquireLease(env.DB, COLLECTION_CONTROL, 'retry', now + 400_000)).acquired, true);
  assert.equal(await claimScheduledMaintenance(env.DB, now), true);
  assert.equal(await claimScheduledMaintenance(env.DB, now + 120_000), false);
  assert.equal(await claimScheduledMaintenance(env.DB, now + 3_600_000), false);
  assert.equal(await claimScheduledMaintenance(env.DB, now + 86_400_000), true);
});


test('a missing lease row prevents history and snapshot writes', async (t) => {
  const {sqlite, env} = database(); t.after(() => sqlite.close());
  t.mock.method(AppleMusicApi.prototype, 'recentlyPlayed', async () => {
    sqlite.prepare("DELETE FROM collector_control WHERE name='recently_played'").run();
    return tracks('stale', 3);
  });
  await assert.rejects(refreshRecentListeningAnalytics(env), /CHECK constraint failed/);
  for (const table of ['listen_events', 'track_resource_versions', 'analytics_state']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0);
  }
});

test('healthy polls bound batch skips while initial snapshots and outages stay unknown', async t => {
  const {sqlite,env}=database();
  t.after(()=>sqlite.close());
  env.COLLECTOR_POLL_INTERVAL_SECONDS='60';
  t.mock.timers.enable({apis:['Date'], now: Date.UTC(2026,0,10)});
  const {listeningSummary}=await import('../src/analytics.ts');
  let response=tracks('initial',30);
  t.mock.method(AppleMusicApi.prototype,'recentlyPlayed',async()=>response);
  const poll=async(prefix:string,count:number,elapsed=60000)=>{
    t.mock.timers.tick(elapsed);
    response=[...tracks(prefix,count),...response].slice(0,30);
    await refreshRecentListeningAnalytics(env);
  };
  const summary=()=>listeningSummary(env,{preset:'all_time',asOf:new Date().toISOString()});
  await refreshRecentListeningAnalytics(env);
  const initial=await summary();
  assert.equal(initial.totals.unknownEvents,30);
  assert.equal(initial.totals.skippedTracks,0);
  assert.equal(initial.totals.plays,0);
  await poll('single',1);
  await poll('unchanged',0);
  await poll('next',1);
  const healthy=await summary();
  assert.equal(healthy.totals.plays,1);
  assert.equal(healthy.totals.pendingEvents,1);
  await poll('batch',2);
  await poll('before-outage',1);
  await poll('late',0,180000);
  await poll('after-outage',1);
  await poll('replaced',30);
  const final=await summary();
  assert.equal(final.totals.observedEvents,66);
  assert.equal(final.totals.unknownEvents,64);
  assert.equal(final.totals.unspecifiedSkips,1);
  assert.equal(final.totals.plays,1);
  assert.equal(final.totals.skippedTracks,1);
});

test('previous poll lookup seeks by insertion order even with tied timestamps and a failed retry', async t => {
  const {sqlite,env}=database();
  t.after(()=>sqlite.close());
  sqlite.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<10000)
    INSERT INTO collector_runs(id,trigger_source,status,started_at,fetched_count)
    SELECT n,'scheduled','succeeded',datetime('2025-01-01','+'||n||' minutes'),30 FROM seq;
    ANALYZE;`);
  const prepare=env.DB.prepare;
  let checked=false;
  env.DB.prepare=(sql:string)=>{
    if(sql.includes('AS prior') && sql.includes('FROM collector_runs')){
      const plan=sqlite.prepare('EXPLAIN QUERY PLAN '+sql).all('snapshot','10000').map(r=>r.detail).join('\n');
      assert.doesNotMatch(plan,/SCAN collector_runs|USE TEMP B-TREE/);
      assert.match(plan,/SEARCH collector_runs USING INTEGER PRIMARY KEY/);
      const query=sqlite.prepare(sql);
      assert.equal(query.get('snapshot','10000')!.prior,sqlite.prepare("SELECT started_at FROM collector_runs WHERE id='9999'").get()!.started_at);
      sqlite.exec("UPDATE collector_runs SET status='failed', started_at=(SELECT started_at FROM collector_runs WHERE id='9998') WHERE id='9999'");
      assert.equal(query.get('snapshot','10000')!.prior,null);
      checked=true;
    }
    return prepare(sql);
  };
  t.mock.method(AppleMusicApi.prototype,'recentlyPlayed',async()=>tracks('fixture',3));
  await refreshRecentListeningAnalytics(env);
  assert.equal(checked,true);
});

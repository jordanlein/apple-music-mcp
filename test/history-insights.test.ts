import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); }
  catch (error) {
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
} });
const { handleMcp } = await import("../src/mcp-http.ts");

function fixture(testContext: TestContext) {
  const sqlite = new DatabaseSync(":memory:");
  testContext.after(() => sqlite.close());
  const migrations = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  const insert = sqlite.prepare(`INSERT INTO listen_events
    (event_key, track_id, resource_type, name, artist_name, observed_at, suppressed_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  let index = 0;
  let queries = 0;
  return {
    sqlite,
    add(id: string, name: string, artist: string | null, at: string, type = "songs", suppressed: string | null = null) {
      insert.run(`event-${index++}`, id, type, name, artist, new Date(at).toISOString(), suppressed);
    },
    async call(name: string, args: object, expectedQueries = 1) {
      const previousQueries = queries;
      const DB = { prepare(sql: string) {
        queries++;
        return { bind(...values: (string | number | null)[]) {
          const parameters = Object.fromEntries(values.map((value, index) => [`?${index + 1}`, value]));
          return { async all() { return { results: sqlite.prepare(sql).all(parameters) }; } };
        } };
      } };
      const request = new Request("https://example.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      });
      const response = await handleMcp(request, { env: { DB } as any, clientId: "test" });
      const { result } = await response.json() as any;
      assert.equal(queries - previousQueries, expectedQueries);
      const text = result.content[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    }
  };
}

const january = { start: "2025-01-01T00:00:00Z", end: "2025-02-01T00:00:00Z" };
const february = { start: january.end, end: "2025-03-01T00:00:00Z" };
const may31 = "2025-05-31T00:00:00Z";

test("comparison reports changes and shares from both full periods before its result limit", async (t) => {
  const music = fixture(t);
  music.add("1", "Faded", "Old Artist", january.start);
  music.add("1", "Faded", "Old Artist", "2025-01-08T12:00:00Z");
  music.add("2", "Growing", "New Artist", "2025-01-15T12:00:00Z");
  music.add("3", "Untagged", null, "2025-01-20T12:00:00Z");
  music.add("2", "Growing", "New Artist", february.start);
  music.add("2", "Growing", "New Artist", "2025-02-08T12:00:00Z");
  music.add("2", "Growing", "New Artist", "2025-02-15T12:00:00Z");
  music.add("3", "Untagged", null, "2025-02-20T12:00:00Z");
  music.add("1", "Faded", "Old Artist", february.end);
  music.add("1", "Faded", "Old Artist", "2025-02-01T00:05:00Z", "songs", "rollback");
  const result = await music.call("apple_music_compare_periods", { baseline: january, target: february, limit: 1 });
  assert.equal(result.error, undefined);
  assert.equal(result.baseline.events, 4);
  assert.equal(result.target.events, 4);
  assert.equal(result.baseline.coverage.startsBeforeFirstObservation, false);
  assert.deepEqual(result.items, [{
    key: "New Artist", name: "New Artist", baselineEvents: 1, targetEvents: 3, eventChange: 2,
    baselineSharePercent: 25, targetSharePercent: 75, shareChangePercentagePoints: 50
  }]);
  const drilldown = await music.call("apple_music_compare_periods", {
    baseline: january, target: february, kind: "tracks", key: "1"
  });
  assert.deepEqual(drilldown.items.map((row: any) => [row.key, row.targetEvents, row.shareChangePercentagePoints]), [["1", 0, -50]]);
  assert.equal(drilldown.target.events, 4);

  const noBaseline = await music.call("apple_music_compare_periods", {
    baseline: { start: "2024-12-01T00:00:00Z", end: january.start }, target: february
  });
  assert.equal(noBaseline.baseline.coverage.startsBeforeFirstObservation, true);
  assert.equal(noBaseline.sharesAvailable, false);
  assert.equal(noBaseline.items[0].shareChangePercentagePoints, null);
});

test("rediscovery uses the last sighting, excludes tracks seen in the quiet period and returns safe playlist inputs", async (t) => {
  const music = fixture(t);
  for (const [id, name, type] of [["1", "Forgotten", "songs"], ["i.library", "Library Track", "library-songs"], ["2", "Still Played", "songs"]]) {
    music.add(id, name, "Artist", january.start, type);
    music.add(id, name, "Artist", "2025-01-02T01:00:00Z", type);
  }
  music.add("1", "Forgotten", "Artist", "2025-04-15T12:00:00Z");
  music.add("1", "Forgotten", "Artist", "2025-05-02T00:00:00Z", "songs", "rollback");
  music.add("1", "Forgotten", "Artist", may31);
  music.add("2", "Still Played", "Artist", "2025-05-01T00:00:00Z");
  music.add("3", "Below Threshold", "Artist", january.start);
  music.add("3", "Below Threshold", "Artist", january.end);
  const result = await music.call("apple_music_rediscover_tracks", {
    source: january, asOf: may31, quietDays: 30, minObservations: 2
  });
  assert.equal(result.error, undefined);
  assert.equal(result.source.events, 7);
  assert.equal(result.quietPeriod.events, 1);
  assert.deepEqual(result.tracks.map((track: any) => [track.sourceEvents, track.lastObservedAt, track.playlistTrack]), [
    [2, "2025-04-15T12:00:00.000Z", { id: "1" }],
    [2, "2025-01-02T01:00:00.000Z", { name: "Library Track", artist: "Artist" }]
  ]);
});

test("large ranges are rejected without reporting partial comparison or rediscovery results", async (t) => {
  const music = fixture(t);
  music.sqlite.exec(`WITH RECURSIVE sequence(n) AS (
    VALUES (1) UNION ALL SELECT n+1 FROM sequence WHERE n < 10001
  ) INSERT INTO listen_events (event_key, track_id, resource_type, name, observed_at)
    SELECT 'event-' || n, '1', 'songs', 'Synthetic Track', '2025-01-15T00:00:00.000Z' FROM sequence`);
  const comparison = await music.call("apple_music_compare_periods", { baseline: january, target: february });
  assert.match(comparison.error, /baseline period exceeds 5000 observed events/);
  const rediscovery = await music.call("apple_music_rediscover_tracks", { source: january, asOf: may31, quietDays: 30 });
  assert.match(rediscovery.error, /exceeds 10000 observed events/);
  const tooLong = await music.call("apple_music_compare_periods", {
    baseline: { start: "2024-01-01T00:00:00Z", end: january.end }, target: february
  }, 0);
  assert.match(tooLong.error, /366 days or less/);
});

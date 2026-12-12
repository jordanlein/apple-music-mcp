// Explicit local SQLite input only. Never open a remote binding or mutate the input.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { scoredEventsCte, priorTrackEvidence, predictPlay } from '../src/playback-evidence.ts';

export function reconstruct(source, start, end) {
  const startIso = new Date(start).toISOString();
  const endIso = new Date(end).toISOString();
  if (startIso >= endIso || Date.parse(endIso) - Date.parse(startIso) > 31 * 86400000)
    throw new Error('Choose a positive range of at most 31 days.');
  const report = readFileSync(new URL('./historical-timing.sql', import.meta.url), 'utf8');
  const evidence = new Map(source.prepare(report).all({'?1':startIso,'?2':endIso}).map(r=>[r.event_id,r]));
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE listen_events(id INTEGER PRIMARY KEY, track_id, resource_type, duration_ms,
      observed_at, timing_segment, poll_start_ms, poll_end_ms, batch_size, suppressed_reason,
      name, artist_name, album_name, genre_names_json, artwork_url, apple_url, raw_json, resource_hash)`);
    const insert = db.prepare(`INSERT INTO listen_events(id,track_id,resource_type,duration_ms,observed_at,
      timing_segment,poll_start_ms,poll_end_ms,batch_size) VALUES(?,?,?,?,?,?,?,?,?)`);
    const events = source.prepare(`SELECT id,track_id,resource_type,duration_ms,observed_at FROM listen_events
      WHERE suppressed_reason IS NULL AND observed_at >= ? AND observed_at < ?`);
    for (const r of events.iterate(startIso,endIso)) {
      const e = evidence.get(r.id);
      insert.run(r.id,r.track_id,r.resource_type,r.duration_ms,r.observed_at,e?.timing_segment ?? null,
        e ? Date.parse(e.previous_poll_at) : null,e ? Date.parse(e.started_at) : null,e?.batch_size ?? null);
    }
    const {cte,values} = scoredEventsCte({startIso,endIso});
    return db.prepare(`${cte}${priorTrackEvidence}
      SELECT id, play_status, evidence, min_ms, max_ms, session_end, prior_samples, prior_plays
      FROM prior_evidence ORDER BY observed_at, id DESC`).all(...values).map(({prior_samples,prior_plays,...r})=>({
        ...r, prediction: r.play_status === 'unknown' ? predictPlay(prior_samples,prior_plays) : undefined
      }));
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, start, end] = process.argv;
  if (!file || !start || !end) throw new Error('Expected local.sqlite start-ISO end-ISO');
  const source = new DatabaseSync(file,{readOnly:true});
  try {
    const rows = reconstruct(source,start,end);
    console.log(JSON.stringify({observations:rows.length,rows}));
  } finally { source.close(); }
}

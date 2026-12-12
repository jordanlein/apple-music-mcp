import assert from 'node:assert/strict';
import test from 'node:test';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
registerHooks({resolve(s,c,next){try{return next(s,c);}catch(e){if(s.startsWith('.')&&!/\.[a-z]+$/i.test(s))return next(s+'.ts',c);throw e;}}});
const {appleReplaySummary,listeningSummary,recentListeningHistory,topListeningStats}=await import('../src/analytics.ts');
const {AppleMusicApi}=await import('../src/apple.ts');

function replay(){return{data:[{id:'summary',type:'music-summaries',attributes:{year:new Date().getUTCFullYear(),period:'year'},views:{
 'top-songs':{data:['3','1','404'].map(id=>({id:'period-'+id,type:'song-period-summaries',attributes:{playCount:5},relationships:{song:{data:[{id,type:'songs',attributes:id==='3'?{name:'Original title'}:undefined}]}}}))},
 'top-albums':{data:[{id:'album-period',type:'album-period-summaries',relationships:{album:{data:[{id:'123',type:'albums',attributes:{name:'Synthetic album',trackCount:19}}]}}}]},
 'top-artists':{data:[]}
}}]};}

test('Replay resolves missing song metadata in a batch without altering ranks or making album counts into totals',async(t)=>{
 t.mock.method(AppleMusicApi.prototype,'replaySummary',async()=>replay());
 let lookups=0;t.mock.method(AppleMusicApi.prototype,'catalogSongs',async(ids)=>{lookups++;assert.deepEqual(ids,['3','1','404']);return ['1','3'].map(id=>({id,type:'songs',attributes:{name:'Catalog '+id,artistName:'Synthetic artist',url:'https://music.apple.com/us/song/'+id}}));});
 const result=await appleReplaySummary({} as any);
 assert.equal(lookups,1);assert.deepEqual(result.topSongs.map(x=>x.resource?.id),['3','1','404']);assert.deepEqual(result.topSongs.map(x=>x.rank),[1,2,3]);
 assert.equal(result.topSongs[0].resource?.name,'Original title');assert.equal(result.topSongs[0].resource?.artistName,'Synthetic artist');assert.equal(result.topSongs[1].metadataStatus,'catalog_enriched');assert.equal(result.topSongs[2].metadataStatus,'unavailable');
 assert.deepEqual(result.totals,[]);assert.equal(result.totalsAvailable,false);assert.equal(result.songMetadata.unavailable,1);assert.equal(result.coverage.periodState,'in_progress');assert.equal(result.rankingInfo['top-albums'].returned,1);assert.equal(result.rankingInfo['top-artists'].returned,0);
});

test('Replay catalog failure keeps official ranks and reports unavailable metadata without exposing the error',async(t)=>{
 t.mock.method(AppleMusicApi.prototype,'replaySummary',async()=>replay());
 t.mock.method(AppleMusicApi.prototype,'catalogSongs',async()=>{throw new Error('private upstream diagnostics');});
 const result=await appleReplaySummary({} as any);assert.equal(result.topSongs.length,3);assert.equal(result.songMetadata.lookupFailed,true);assert.equal(result.songMetadata.unavailable,3);assert.doesNotMatch(JSON.stringify(result),/private upstream/);
});

test('Replay totals are limited to explicit summary listening metrics',async(t)=>{
 const response=replay();Object.assign(response.data[0].attributes,{totalPlays:250,totalListeningMinutes:90,trackCount:700,updateTime:'2026-01-01T00:00:00Z'});
 t.mock.method(AppleMusicApi.prototype,'replaySummary',async()=>response);t.mock.method(AppleMusicApi.prototype,'catalogSongs',async()=>[]);
 const result=await appleReplaySummary({} as any);assert.equal(result.totalsAvailable,true);assert.deepEqual(result.totals.map(x=>x.value),[250,90]);assert.ok(result.totals.every(x=>x.path.startsWith('$.summary.attributes.')));
});

function database(){
 const sqlite=new DatabaseSync(':memory:');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const db={prepare(sql:string){return{values:[] as any[],bind(...v:any[]){this.values=v;return this;},async first(){return sqlite.prepare(sql).get(...this.values)??null;},async run(){const r=sqlite.prepare(sql).run(...this.values);return{meta:{changes:r.changes}};},sql};},async batch(stmts:any[]){return stmts.map(s=>({results:sqlite.prepare(s.sql).all(...s.values)}));}};
 return{sqlite,env:{DB:db} as any};
}

// A final, unscored observation supplies the end of the preceding interval.
function closeTimingSegment(sqlite: DatabaseSync, at: string) {
 sqlite.exec("UPDATE listen_events SET timing_segment='test-segment'");
 sqlite.prepare("INSERT INTO listen_events(event_key,track_id,resource_type,name,duration_ms,observed_at,timing_segment) VALUES('end','end','songs','Pending',180000,?,'test-segment')").run(at);
}

test('all observed ranking categories expose names, album references are real, and anchored queries align',async(t)=>{
 const {sqlite,env}=database();t.after(()=>sqlite.close());
 const insert=sqlite.prepare('INSERT INTO listen_events(event_key,track_id,resource_type,name,artist_name,album_name,duration_ms,genre_names_json,apple_url,observed_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
 insert.run('event-1','1','songs','Synthetic song','Synthetic artist','Synthetic album',180000,'["Synthetic genre"]','https://music.apple.com/us/album/synthetic/123?i=1','2026-01-10T00:00:00Z');
 insert.run('event-2','2','songs','Other song','Other artist','Other album',180000,'["Other genre"]','https://other.example/album/456?i=2','2026-01-10T00:03:00Z');
 closeTimingSegment(sqlite,'2026-01-10T00:06:00Z');
 const options={preset:'30d' as const,asOf:'2026-01-15T00:00:00Z'};const summary=await listeningSummary(env,options);
 for(const list of [summary.topTracks,summary.topArtists,summary.topAlbums,summary.topGenres])assert.ok(list.every(x=>typeof x.name==='string'&&x.name.length));
 const album=summary.topAlbums.find(x=>x.name==='Synthetic album')!;assert.equal(album.id,'123');assert.equal(album.url,'https://music.apple.com/us/album/synthetic/123');assert.equal(album.sample?.id,'123');assert.equal(summary.topAlbums.find(x=>x.name==='Other album')?.id,undefined);
 const top=await topListeningStats(env,options,'genres',10);assert.deepEqual(top.timeframe,summary.timeframe);assert.equal(top.items[0].name,top.items[0].key);
});

test('catalog hydration deduplicates 100 IDs into one read and uses the storefront-scoped cache',async(t)=>{
 const {sqlite,env}=database();t.after(()=>sqlite.close());env.CATALOG_RESOLVER={};let requests=0;
 class Api extends AppleMusicApi{async userStorefront(){return'us';}protected async request(path:string,options:any){requests++;assert.equal(options.user,false);const ids=new URL('https://example.test'+path).searchParams.get('ids')!.split(',');assert.equal(ids.length,100);return{data:ids.map(id=>({id,type:'songs',attributes:{name:'Synthetic '+id}}))};}}
 const api=new Api(env);const ids=Array.from({length:100},(_,i)=>String(i));assert.equal((await api.catalogSongs([...ids,'0'])).length,100);assert.equal((await api.catalogSongs([...ids].reverse())).length,100);assert.equal(requests,1);await assert.rejects(api.catalogSongs(Array.from({length:301},(_,i)=>String(i))),/300/);
});

test('album references can be enriched from archived catalog IDs, while mismatches stay unavailable',async(t)=>{
 const {sqlite,env}=database();t.after(()=>sqlite.close());
 const raw=JSON.stringify({id:'i.synthetic',type:'library-songs',attributes:{playParams:{catalogId:'111'}}});
 sqlite.prepare('INSERT INTO track_resource_versions(resource_hash,track_id,resource_type,raw_json,first_observed_at) VALUES(?,?,?,?,?)').run('synthetic-hash','i.synthetic','library-songs',raw,'2026-01-10T00:00:00Z');
 sqlite.prepare('INSERT INTO listen_events(event_key,track_id,resource_type,name,artist_name,album_name,resource_hash,observed_at) VALUES(?,?,?,?,?,?,?,?)').run('archive-event','i.synthetic','library-songs','Synthetic song','Synthetic artist','Synthetic album','synthetic-hash','2026-01-10T00:00:00Z');
 sqlite.exec('UPDATE listen_events SET duration_ms=180000');
 closeTimingSegment(sqlite,'2026-01-10T00:03:00Z');
 t.mock.method(AppleMusicApi.prototype,'catalogSongs',async(ids)=>{assert.deepEqual(ids,['111']);return[{id:'111',type:'songs',attributes:{albumName:'Synthetic album',artistName:'Synthetic artist'},relationships:{albums:{data:[{id:'222',type:'albums'}]}}}];});
 t.mock.method(AppleMusicApi.prototype,'catalogAlbums',async(ids)=>{assert.deepEqual(ids,['222']);return[{id:'222',type:'albums',attributes:{name:'Synthetic album',url:'https://music.apple.com/us/album/synthetic/222'}}];});
 const result=await topListeningStats(env,{preset:'all_time'},'albums',5);assert.equal(result.items[0].id,'222');assert.equal(result.items[0].url,'https://music.apple.com/us/album/synthetic/222');assert.equal(result.items[0].sample?.metadataStatus,'catalog_enriched');
 t.mock.method(AppleMusicApi.prototype,'catalogSongs',async()=>[{id:'111',type:'songs',attributes:{albumName:'Different edition',artistName:'Synthetic artist'},relationships:{albums:{data:[{id:'222',type:'albums'}]}}}]);
 const mismatch=await topListeningStats(env,{preset:'all_time'},'albums',5);assert.equal(mismatch.items[0].id,undefined);
});

test('skip thresholds require 50% for plays/rankings and 25% with proportional duration for listening time',async(t)=>{
 const {sqlite,env}=database();t.after(()=>sqlite.close());
 const insert=sqlite.prepare('INSERT INTO listen_events(event_key,track_id,resource_type,name,artist_name,album_name,duration_ms,genre_names_json,observed_at) VALUES(?,?,?,?,?,?,?,?,?)');
 // 1. Early skip: 2s out of 240s (<25%) -> 0 plays, 0ms
 insert.run('ev-1','skip-early','songs','Early Skip Song','Skip Artist','Skip Album',240000,'["Pop"]','2026-01-10T12:00:00.000Z');
 // 2. Partial skip: 60s out of 200s (30%, in [25%, 50%)) -> 0 plays, 30% * 200000 = 60000ms (1 min)
 insert.run('ev-2','skip-partial','songs','Partial Skip Song','Partial Artist','Partial Album',200000,'["Rock"]','2026-01-10T12:00:02.000Z');
 // 3. Counted partial play: 120s out of 200s (60%, >=50%) -> 1 play, 60% * 200000 = 120000ms (2 min)
 insert.run('ev-3','play-60pct','songs','Sixty Percent Song','Played Artist','Played Album',200000,'["Indie"]','2026-01-10T12:01:02.000Z');
 // 4. Counted full play: 240s out of 240s (100%, >=50%) -> 1 play, 100% * 240000 = 240000ms (4 min)
 insert.run('ev-4','play-full','songs','Full Play Song','Played Artist','Played Album',240000,'["Indie"]','2026-01-10T12:03:02.000Z');
 closeTimingSegment(sqlite,'2026-01-10T12:07:02.000Z');

 const options={preset:'30d' as const,asOf:'2026-01-15T00:00:00Z'};
 const summary=await listeningSummary(env,options);
 assert.equal(summary.totals.plays,2);
 assert.equal(summary.totals.uniqueTracks,2);
 assert.equal(summary.totals.uniqueArtists,1);
 assert.equal(summary.totals.skippedTracks,2);
 assert.equal(summary.totals.earlySkipsUnder25Percent,1);
 assert.equal(summary.totals.partialSkips25To50Percent,1);
 assert.equal(summary.totals.observedEvents,5);
 // Total listening minutes = (0 + 60000 + 120000 + 240000) / 60000 = 7 minutes
 assert.equal(summary.totals.listeningMinutes,7);
 assert.deepEqual(summary.topTracks.map(x=>x.id),['play-full','play-60pct']);

 const history=await recentListeningHistory(env,options);
 assert.equal(history.tracks.length,5);
 const byId=new Map(history.tracks.map(x=>[x.id,x]));
 assert.equal(byId.get('end')?.playStatus,'pending');
 assert.equal(byId.get('end')?.estimatedListenedRatio,null);
 assert.equal(summary.totals.pendingEvents,1);
 assert.equal(byId.get('skip-early')?.playStatus,'skipped_early');
 assert.equal(byId.get('skip-early')?.countedAsPlay,false);
 assert.equal(byId.get('skip-early')?.countedTowardsListeningTime,false);
 assert.equal(byId.get('skip-early')?.effectiveDurationInMillis,0);

 assert.equal(byId.get('skip-partial')?.playStatus,'skipped_partial');
 assert.equal(byId.get('skip-partial')?.countedAsPlay,false);
 assert.equal(byId.get('skip-partial')?.countedTowardsListeningTime,true);
 assert.equal(byId.get('skip-partial')?.effectiveDurationInMillis,60000);

 assert.equal(byId.get('play-60pct')?.playStatus,'played');
 assert.equal(byId.get('play-60pct')?.countedAsPlay,true);
 assert.equal(byId.get('play-60pct')?.effectiveDurationInMillis,120000);
});

test('exact cutoffs, broken continuity and missing evidence stay distinct', async t => {
 const {sqlite,env}=database(); t.after(()=>sqlite.close());
 const add=sqlite.prepare("INSERT INTO listen_events(event_key,track_id,resource_type,name,duration_ms,observed_at,timing_segment) VALUES(?,?,'songs','Synthetic',?,?,?)");
 for(const [id,seconds,segment,duration] of [
   ['legacy',0,null,180000], ['quarter',1,'a',180000], ['half',46,'a',180000],
   ['before-gap',136,'a',180000], ['missing-duration',196,'b',null], ['latest',256,'b',180000]
 ] as const) add.run(id,id,duration,new Date(Date.UTC(2026,0,10,0,0,seconds)).toISOString(),segment);
 const options={preset:'30d' as const,asOf:'2026-01-15T00:00:00Z'};
 const summary=await listeningSummary(env,options);
 assert.deepEqual(summary.recentTracks.map(r=>r.playStatus),
   ['pending','unknown','unknown','played','skipped_partial','unknown']);
 assert.equal(summary.totals.plays,1);
 assert.equal(summary.totals.skippedTracks,1);
 assert.equal(summary.totals.unscoredEvents,4);
 assert.equal(summary.totals.unknownEvents,3);
 assert.equal(summary.recentTracks.at(-1)?.countedAsPlay,null);
 assert.equal(summary.recentTracks.at(-1)?.effectiveDurationInMillis,null);
 assert.deepEqual(summary.topTracks.map(r=>r.id),['half']);
});

test('historical evidence accepts only exact single-track midpoints across successful polls', t=>{
 const {sqlite}=database(); t.after(()=>sqlite.close());
 const at=(ms:number)=>new Date(Date.UTC(2026,0,1)+ms).toISOString();
 const run=sqlite.prepare(`INSERT INTO collector_runs
 (id,trigger_source,status,started_at,previous_poll_at,poll_interval_ms,fetched_count,
 inserted_count,duplicate_event_count,inferred_new_count,overlap_count,initial_snapshot,gap_detected)
 VALUES(?,'scheduled',?,?,?,60001,30,?,0,?,29,0,0)`);
 const add=sqlite.prepare("INSERT INTO listen_events(event_key,track_id,resource_type,name,observed_at) VALUES(?,'track','songs','Synthetic',?)");
 for(let i=0;i<8;i++){
   const count=i===3?2:1;
   run.run(String(i),i===5?'failed':'succeeded',at(i*60001),at((i-1)*60001),count,count);
   add.run('v2:'+i+':0:track',at(i*60001-30001));
 }
 const sql=readFileSync(new URL('../scripts/historical-timing.sql',import.meta.url),'utf8');
 const rows=sqlite.prepare(sql).all({'?1':at(0),'?2':at(600000)});
 assert.deepEqual(rows.map(r=>r.event_id).sort(),[2,3,5,8]);
 assert.equal(new Set(rows.map(r=>r.timing_segment)).size,3);
});

test('ranges, session breaks, confidence filtering and predictions survive paging',async t=>{
 const {sqlite,env}=database(); t.after(()=>sqlite.close());
 const insert=sqlite.prepare(`INSERT INTO listen_events(event_key,track_id,resource_type,name,duration_ms,
   observed_at,timing_segment,poll_start_ms,poll_end_ms,batch_size)
   VALUES(?,'repeat','songs','Synthetic',180000,?,'one',?,?,1)`);
 const base=Date.UTC(2026,0,10);
 for(const seconds of [0,180,360,540,720,900,1020,3000]){
   const ms=base+seconds*1000;
   insert.run(String(seconds),new Date(ms).toISOString(),ms-30000,ms+30000);
 }
 const opts={preset:'30d' as const,asOf:'2026-01-15T00:00:00Z'};
 const result=await listeningSummary(env,opts);
 assert.equal(result.totals.highConfidenceEvents,5);
 assert.equal(result.totals.probableEvents,1);
 assert.equal(result.totals.plays,6);
 assert.equal(result.recentTracks[1].sessionEndLikely,true);
 assert.equal(result.recentTracks[1].playStatus,'unknown');
 assert.deepEqual(result.recentTracks[3].estimatedRangeMs,{min:120000,max:180000});
 assert.equal(result.recentTracks[1].prediction,undefined);
 const strict={...opts,highConfidenceOnly:true};
 assert.equal((await listeningSummary(env,strict)).totals.plays,5);
 assert.equal((await topListeningStats(env,strict,'tracks',5)).items[0].plays,5);
 const first=await recentListeningHistory(env,{...strict,includePredictions:true,limit:1});
 const second=await recentListeningHistory(env,{cursor:first.nextCursor,limit:2});
 assert.deepEqual(second.tracks[0].prediction,{priorObservations:5,estimatedPlayProbability:0.857});
 assert.equal(second.tracks[1].playStatus,'unknown');
 assert.equal(second.tracks[1].evidence,'probable');
 assert.equal(second.tracks[1].countedAsPlay,null);
});

test('offline reconstruction matches complete batches and leaves source data untouched',async t=>{
 const {reconstruct}=await import('../scripts/reconstruct-history.mjs');
 const {sqlite}=database(); t.after(()=>sqlite.close());
 const at=(seconds:number)=>new Date(Date.UTC(2026,0,10,0,0,seconds)).toISOString();
 const run=sqlite.prepare(`INSERT INTO collector_runs(id,trigger_source,status,started_at,previous_poll_at,
   poll_interval_ms,fetched_count,inserted_count,duplicate_event_count,inferred_new_count,overlap_count,
   initial_snapshot,gap_detected) VALUES(?,'scheduled','succeeded',?,?,60000,30,?,0,?,28,0,0)`);
 run.run('a',at(0),at(-60),0,0);
 run.run('b',at(60),at(0),2,2);
 const add=sqlite.prepare("INSERT INTO listen_events(event_key,track_id,resource_type,name,duration_ms,observed_at) VALUES(?,'song','songs','Synthetic',300000,?)");
 add.run('v2:batch:1:first',at(20));
 add.run('v2:batch:0:second',at(40));
 sqlite.exec('PRAGMA query_only=ON');
 const rows=reconstruct(sqlite,at(0),at(120));
 assert.deepEqual(rows.map(r=>r.play_status),['skipped_early','pending']);
 assert.equal(rows[0].max_ms,60000);
 assert.equal(rows[0].min_ms,0);
 assert.equal(rows[0].evidence,'high_confidence');
 assert.throws(()=>reconstruct(sqlite,at(0),at(32*86400)),/31 days/);
});

test('legacy observations stay rankable without claiming plays or minutes',async t=>{
 const {sqlite,env}=database();t.after(()=>sqlite.close());
 sqlite.exec(`INSERT INTO listen_events(event_key,track_id,resource_type,name,artist_name,album_name,genre_names_json,observed_at,suppressed_reason)
 VALUES ('a','1','songs','Track','Artist','Album','["Jazz"]','2026-01-01T00:00:00Z',NULL),
 ('b','1','songs','Track','Artist','Album','["Jazz"]','2026-01-02T00:00:00Z','rollback')`);
 const opts={preset:'all_time' as const};
 for(const kind of ['tracks','artists','albums','genres'] as const){
   assert.equal((await topListeningStats(env,opts,kind,5)).items.length,0);
   const result=await topListeningStats(env,opts,kind,5,'observations');
   assert.equal(result.items[0].observations,1);
   assert.equal(result.items[0].plays,undefined);
   assert.equal(result.items[0].listeningMinutes,undefined);
   assert.equal(result.coverage.observedEvents,1);
 }
});

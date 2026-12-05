import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { ExternalMediaConnection } from '../src/external_player/external-media.ts';
import { NeteaseSession } from '../src/netease_music/connector/session.ts';
import { MusicPresentation } from '../src/music-presentation.ts';
const native = {id:'fixture',name:'Fixture',kind:'smtc',player:'netease',title:'Song',artist:'Artist',album:'Album',
  playback:'playing',capabilities:{toggle:true,previous:true,next:true,seek:false,stop:false}};
const preferred = {id:'netease',name:'Fixture',match:s=>s.player==='netease'};
function connectionFixture(grace=5000) {
  let snapshot={sources:[native]};
  const reports=[],controls=[];
  const connection = new ExternalMediaConnection({
    snapshot:async()=>{if(snapshot instanceof Error)throw snapshot;return snapshot},
    control:async(...args)=>controls.push(args),
  },{players:[preferred],fallback:preferred},{absenceGraceMs:grace,report:event=>reports.push(event)});
  return {connection,reports,controls,set:value=>{snapshot=value}};
}
test('transient absence holds the view identity but never offers stale controls or another player', async t=>{
  let now=100;t.mock.method(performance,'now',()=>now);
  const f=connectionFixture();await f.connection.refresh();
  const session=new NeteaseSession({media:f.connection,preferences:{playlistColumns:false}},{
    queue:{read:async()=>({status:'queue',stamp:'q',tracks:[{id:'1',title:'Song'}],truncated:false})},
    playlists:{read:async()=>{throw new Error('not requested')}},
    debug:{state:async()=>({available:true,trackId:'1',mode:'playOrder'}),setMode:async()=>f.controls.push('mode'),seek:async()=>f.controls.push('seek')},
  });
  await session.refresh();
  assert.equal(session.playbackModeControl().reason,'');
  session.seekTarget(1);
  f.set({sources:[{...native,id:'other',player:undefined}]});await f.connection.refresh();await session.refresh();
  assert.equal(f.connection.selected,undefined);
  assert.equal(f.connection.unreadable,true);
  assert.equal(f.connection.disconnected,false);
  assert.ok(session.shownQueue());
  assert.equal(await f.connection.control('toggle'),false);
  assert.ok(session.playbackModeControl().reason);
  await session.setPlaybackMode('playCycle');
  await session.sendSeeks();
  assert.deepEqual(f.controls,[]);
  now+=3000;f.set({sources:[native]});await f.connection.refresh();
  assert.equal(f.connection.selected.id,'fixture');
  assert.deepEqual(f.reports,['source_gap','source_recovered']);
});
test('sustained absence expires, explicit disconnect is immediate, and a connection can opt out of the grace period', async t=>{
  let now=0;t.mock.method(performance,'now',()=>now);
  const f=connectionFixture();await f.connection.refresh();
  f.set({sources:[]});await f.connection.refresh();
  now=4999;await f.connection.refresh();assert.equal(f.connection.disconnected,false);
  now=5000;await f.connection.refresh();assert.equal(f.connection.disconnected,true);
  assert.deepEqual(f.reports,['source_gap','source_absent']);
  f.set({sources:[native]});await f.connection.refresh();
  f.set({sources:[]});await f.connection.refresh();f.connection.disconnect();
  assert.equal(f.connection.selectedId,null);
  f.set({sources:[native]});await f.connection.refresh();assert.equal(f.connection.selected,undefined);
  const immediate=connectionFixture(0);await immediate.connection.refresh();immediate.set({sources:[]});
  await immediate.connection.refresh();assert.equal(immediate.connection.disconnected,true);
});
test('timeouts do not reset a missing-source deadline or reconnect an explicitly disconnected source', async t=>{
  let now=10;t.mock.method(performance,'now',()=>now);
  const f=connectionFixture();await f.connection.refresh();f.set({sources:[]});await f.connection.refresh();
  now=4000;f.set(new Error('fixture timeout'));await f.connection.refresh();
  now=6000;f.set({sources:[]});await f.connection.refresh();assert.equal(f.connection.disconnected,true);
  f.connection.disconnect();f.set(new Error('timeout'));await f.connection.refresh();
  assert.equal(f.connection.selectedId,null);
});

const app=fs.readFileSync(new URL('../src/music-app.ts',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const start=app.indexOf('    const reopen = presentation.openingOrDetail;');
const end=app.indexOf('\n  }\n  if (!albums.length)',start);
assert.ok(start>=0&&end>start);
const branch=app.slice(start,end);
const simulate=new Function(ts.transpile(`async function simulate(presentation,fail,requested,initialMenu) {
  let menu=initialMenu,libraryRebuilding=false,libraryIntent,selected=0,detailKeepFocus=false,detailMediaFocus;
  let libraryRenderRetry=false,libraryRetryAt=0,libraryRebuildFailures=0;
  const events=[],sceneFocus=false,mediaFocus=undefined,albums=[{}];
  const cancelSearchTrack=()=>{},setMenu=value=>{menu=value},select=()=>{},showBrowseSurface=()=>{},songsAvailable=()=>true;
  const detailTransition={hide(){}},songTransition={hide(){}},browseTransition={hide(){}};
  const runtimeEvent=event=>events.push(event),notify=()=>{};
  const scene={async refreshLibrary(){if(requested)libraryIntent=requested;if(fail)throw new Error('fixture failure')},setMode(){}};
  ${branch}
  return {menu,detail:presentation.openingOrDetail,retry:libraryRenderRetry,retryAt:libraryRetryAt,events,rebuilding:libraryRebuilding};
}`,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None})+';return simulate')();
test('the real rebuild branch restores details and song view on failure, but respects Esc',async()=>{
  for(const menu of ['detail','song']) {
    const view=new MusicPresentation({archiveReady:()=>false,hideBrowse:()=>{},mode:()=>{}});
    view.open();view.phase='detail';
    const result=await simulate(view,true,undefined,menu);
    assert.equal(result.detail,true);assert.equal(result.menu,menu);
    assert.equal(result.retry,true);assert.ok(result.retryAt>performance.now());
    assert.equal(result.rebuilding,false);
    assert.deepEqual(result.events,['rebuild_start','rebuild_failed']);
  }
  const view=new MusicPresentation({archiveReady:()=>false,hideBrowse:()=>{},mode:()=>{}});
  view.open();view.phase='detail';
  assert.equal((await simulate(view,true,{mode:'archive'},'detail')).detail,false);
  assert.match(app,/nextVisual !== externalVisual \|\| libraryRenderRetry/);
  assert.match(app,/nextVisual === externalVisual && performance\.now\(\) < libraryRetryAt/);
});
test('shelf play area provides header-style previous and next track controls around #shelf-play', () => {
  assert.match(app, /<div class="shelf-transport" role="group" aria-label="播放控制">\$\{playerCurrent \? `<button data-media-action="previous" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("prev"\)\}<\/button>` : `<button data-action="previous-track" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("prev"\)\}<\/button>`\}<button data-action="shelf-play" id="shelf-play" class="play-ring play-ring-big"[^>]*>.*?<\/button>\$\{playerCurrent \? `<button data-media-action="next" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("next"\)\}<\/button>` : `<button data-action="next-track" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("next"\)\}<\/button>`\}<\/div>/);
});

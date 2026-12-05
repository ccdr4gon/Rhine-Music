import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { ExternalMediaConnection } from '../src/external_player/external-media.ts';
import { NeteaseSession } from '../src/netease_music/connector/session.ts';
import { MusicPresentation } from '../src/music-presentation.ts';
import { CoverMipTexture, coverMipmaps } from '../src/cover-filtering.ts';
import { CardAppearance } from '../src/appearance.ts';
import { CanvasTexture, Group, Mesh, MeshBasicMaterial, PlaneGeometry } from 'three';

const native = {id:'fixture',name:'Fixture',kind:'native',player:'netease',title:'Song',artist:'Artist',album:'Album',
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
    debug:{state:async()=>({available:true,trackId:'1'})},
  });
  await session.refresh();
  f.set({sources:[{...native,id:'other',player:undefined}]});await f.connection.refresh();await session.refresh();
  assert.equal(f.connection.selected,undefined);
  assert.equal(f.connection.unreadable,true);
  assert.equal(f.connection.disconnected,false);
  assert.ok(session.shownQueue());
  assert.equal(await f.connection.control('toggle'),false);
  assert.deepEqual(f.controls,[]);
  now+=3000;f.set({sources:[native]});await f.connection.refresh();
  assert.equal(f.connection.selected.id,'fixture');
  assert.deepEqual(f.reports,['source_gap','source_recovered']);
});
test('sustained absence expires, explicit disconnect is immediate, and Windows keeps its policy', async t=>{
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
  const windows=connectionFixture(0);await windows.connection.refresh();windows.set({sources:[]});
  await windows.connection.refresh();assert.equal(windows.connection.disconnected,true);
});
test('timeouts do not reset a missing-source deadline or reconnect an explicitly disconnected source', async t=>{
  let now=10;t.mock.method(performance,'now',()=>now);
  const f=connectionFixture();await f.connection.refresh();f.set({sources:[]});await f.connection.refresh();
  now=4000;f.set(new Error('fixture timeout'));await f.connection.refresh();
  now=6000;f.set({sources:[]});await f.connection.refresh();assert.equal(f.connection.disconnected,true);
  f.connection.disconnect();f.set(new Error('timeout'));await f.connection.refresh();
  assert.equal(f.connection.selectedId,null);
});

const app=fs.readFileSync(new URL('../src/music-app.ts',import.meta.url),'utf8');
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
  assert.match(app,/performance\.now\(\) < libraryRetryAt/);
});
test('retired cover textures release CPU mip storage even if old JS objects are retained',()=>{
  const retired=[];
  let texture=new CoverMipTexture(2,2,16);
  const activeBytes=()=>texture.mipmaps.reduce((n,m)=>n+m.data.byteLength,0);
  const expected=activeBytes();
  for(let i=0;i<200;i++){
    const next=texture.resized(2);texture.dispose();retired.push(texture);texture=next;
    assert.equal(activeBytes(),expected);
  }
  assert.ok(retired.every(t=>t.mipmaps.length===0&&t.image.data.byteLength===0));
  texture.dispose();
});
test('returning labels release only their owned canvas, never the current label',()=>{
  const old={width:512,height:400},live={width:512,height:400};
  const group=new Group(),material=new MeshBasicMaterial({map:new CanvasTexture(old)});
  const mesh=new Mesh(new PlaneGeometry(1,1),material);mesh.userData.printedLabel=true;group.add(mesh);
  new CardAppearance().dispose(group);
  assert.equal(old.width*old.height,0);assert.equal(live.width*live.height,512*400);
  mesh.geometry.dispose();
});
test('fallback cover painting reserves no canvas during network waits and releases pixels on errors',async()=>{
  const source=fs.readFileSync(new URL('../src/cover-tiles.ts',import.meta.url),'utf8');
  const begin=source.indexOf('export async function paintCoverTile('),finish=source.indexOf('\n}\n',begin)+2;
  const code=ts.transpile(source.slice(begin,finish).replace('export async','async'),{target:ts.ScriptTarget.ES2022});
  const pending=[],canvases=[];let peak=0,released=0;
  const fakeDocument={createElement:()=>{
    let w=0,h=0;
    const c={get width(){return w},set width(v){w=v;sample()},get height(){return h},set height(v){h=v;sample()},
      getContext:()=>({getImageData:(_x,_y,w,h)=>({data:new Uint8Array(w*h*4)})})};
    function sample(){peak=Math.max(peak,canvases.reduce((n,x)=>n+x.width*x.height,0))}
    canvases.push(c);return c;
  }};
  const paint=new Function('loadImage','paintCoverArt','coverMipmaps','coverTint','document',code+';return paintCoverTile')(
    ()=>new Promise(resolve=>pending.push(resolve)),(_c,_s,r)=>{if(r.title==='fail')throw new Error('fixture');return [1,1]},
    coverMipmaps,()=>undefined,fakeDocument);
  const jobs=Array.from({length:20},(_,i)=>paint({size:32,url:'fixture',title:i===0?'fail':'ok'}));
  const done=Promise.allSettled(jobs);
  assert.equal(canvases.length,0);
  pending.forEach(resolve=>resolve({source:{removeAttribute(){released++}},width:32,height:32}));
  const results=await done;
  assert.equal(results.filter(r=>r.status==='rejected').length,1);
  assert.equal(released,20);assert.equal(peak,32*32);
  assert.ok(canvases.every(c=>c.width*c.height===0));
});
test('cover worker reuses one canvas and releases backing storage, including failed paints/decodes',async()=>{
  let made=0,closed=0;
  const canvases=[],replies=[];
  class Canvas {
    constructor(w,h){this.width=w;this.height=h;made++;canvases.push(this)}
    getContext(){return {getImageData:(_x,_y,w,h)=>({data:new Uint8Array(w*h*4)})}}
  }
  const source=fs.readFileSync(new URL('../src/cover-worker.ts',import.meta.url),'utf8');
  const js=ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext})
    .replace(/^import .*;\n/gm,'').replace(/export \{\};?/g,'');
  const scope={postMessage:r=>replies.push(r)};
  new Function('self','OffscreenCanvas','fetch','createImageBitmap','coverMipmaps','paintCoverArt','coverTint',js)(
    scope,Canvas,async()=>({ok:true,blob:async()=>({})}),
    async(_x,opts)=>{if(opts)throw new Error('resize failed');return {width:2048,height:2048,close(){closed++}}},
    coverMipmaps,(_c,_s,r)=>{if(r.title==='fail')throw new Error('paint failed');return [1,1]},()=>undefined);
  for(let id=0;id<250;id++)scope.onmessage({data:{id,size:id%2?16:32,title:id===2?'fail':'fixture',...(id===3?{url:'https://example.invalid/fixture'}:{})}});
  for(let i=0;i<500&&replies.length<250;i++)await new Promise(setImmediate);
  assert.equal(replies.length,250);assert.equal(made,1);
  assert.equal(canvases[0].width*canvases[0].height,0);
  assert.equal(closed,1,'large bitmap closes even when its resize rejects');
  assert.ok(replies.some(r=>r.id===2&&r.error));
});

test('cover worker caches compressed blobs within byte cap, deduplicates NetEase hosts, prefetches concurrently, and ranks nearby covers first', async () => {
  const source = fs.readFileSync(new URL('../src/cover-worker.ts', import.meta.url), 'utf8');
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })
    .replace(/^import .*;\n/gm, '').replace(/export \{\};?/g, '');
  const replies = [], fetched = [], painted = [], pendingFetches = [];
  let activeFetches = 0, peakFetches = 0, closedBitmaps = 0;
  class Canvas {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() { return { getImageData: (_x, _y, w, h) => ({ data: new Uint8Array(w * h * 4) }) }; }
  }
  const scope = { postMessage: (r) => replies.push(r) };
  const fetch = (url) => {
    fetched.push(url);
    activeFetches++;
    peakFetches = Math.max(peakFetches, activeFetches);
    return new Promise((resolve) => {
      pendingFetches.push(() => {
        activeFetches--;
        resolve({ ok: true, blob: async () => ({ size: 12000, url }) });
      });
    });
  };
  const createImageBitmap = async (blob) => ({ width: 256, height: 256, url: blob.url, close() { closedBitmaps++; } });
  const paintCoverArt = (_c, _s, req) => { painted.push(req.image?.source?.url ?? req.title); return [1, 1]; };
  new Function('self', 'OffscreenCanvas', 'fetch', 'createImageBitmap', 'coverMipmaps', 'paintCoverArt', 'coverTint', js)(
    scope, Canvas, fetch, createImageBitmap, coverMipmaps, paintCoverArt, () => undefined,
  );
  // Enqueue distant covers first and close covers later while the first fetch is pending.
  for (let i = 0; i < 12; i++) {
    scope.onmessage({ data: { id: i + 1, size: 16, url: `https://p1.music.126.net/hash/${i}.jpg?param=256y256`, rank: 100 - i } });
  }
  scope.onmessage({ data: { id: 99, size: 16, url: 'https://p1.music.126.net/hash/near.jpg?param=256y256', rank: 1 } });
  assert.ok(peakFetches >= 2 && peakFetches <= 6, `bounded concurrent prefetch (${peakFetches})`);
  while (pendingFetches.length || replies.length < 13) {
    const next = pendingFetches.shift();
    if (next) next();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(replies.length, 13);
  assert.equal(painted[1], 'https://p1.music.126.net/hash/near.jpg?param=256y256', 'closest rank paints ahead of distant queued slots');
  assert.ok(closedBitmaps >= 5, 'evicted uncompressed ImageBitmaps are closed promptly');
  // Requesting the same cover from another NetEase CDN host hits the compressed blob cache with zero network fetch.
  const fetchedBefore = fetched.length;
  scope.onmessage({ data: { id: 200, size: 16, url: 'https://p3.music.126.net/hash/0.jpg?param=256y256', rank: 0 } });
  for (let i = 0; i < 50 && replies.length < 14; i++) await new Promise((r) => setImmediate(r));
  assert.equal(replies.length, 14);
  assert.equal(fetched.length, fetchedBefore, 'revisiting an evicted cover from another NetEase host hits the compressed blob cache');
});

test('shelf play area provides header-style previous and next track controls around #shelf-play', () => {
  assert.match(app, /<div class="shelf-transport" role="group" aria-label="播放控制">\$\{playerCurrent \? `<button data-media-action="previous" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("prev"\)\}<\/button>` : `<button data-action="previous-track" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("prev"\)\}<\/button>`\}<button data-action="shelf-play" id="shelf-play" class="play-ring play-ring-big"[^>]*>.*?<\/button>\$\{playerCurrent \? `<button data-media-action="next" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("next"\)\}<\/button>` : `<button data-action="next-track" class="transport-skip shelf-skip"[^>]*>\$\{skipGlyph\("next"\)\}<\/button>`\}<\/div>/);
});

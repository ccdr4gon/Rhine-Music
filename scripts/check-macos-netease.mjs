import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const base = new URL('../src-tauri/src/netease_music/', import.meta.url);
const queueCode = readFileSync(new URL('data/macos-queue.js', base), 'utf8');
const sourceCode = readFileSync(new URL('connector/macos-now-playing.js', base), 'utf8');
const controlCode = readFileSync(new URL('connector/macos-control.js', base), 'utf8');
const playlistsCode = readFileSync(new URL('data/macos-playlists.js', base), 'utf8');
const runQueue = state => new Function('findStore', queueCode)(() => ({ getState: () => state }));
const lyricPrepare = readFileSync(new URL('connector/macos-lyrics-prepare.js', base), 'utf8');
const debugSource = readFileSync(new URL('connector/debug_port.rs', base), 'utf8');
const lyricBody = debugSource.match(/const LYRICS_BODY: &str = r#"([\s\S]*?)"#;/)[1];
const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
const readMacLyrics = new AsyncFunction('id','load','findStore','setTimeout','clearTimeout',lyricPrepare+lyricBody);
const lyricState = () => ({
  playing:{resourceTrackId:'1',onlineResourceId:'1',playId:'session-1'},
  'async:lyric':{displayType:'default',isLoading:false,lyricLines:[{time:1,lyric:'Fixture lyric'}],tlyricLines:[],yrcInfo:{}},
});
const macLyrics = (state, dispatch, load=true, timers=[setTimeout,clearTimeout]) =>
  readMacLyrics('1',load,()=>({getState:()=>state,dispatch}),...timers);

test('Mac lyrics without an owner ID wait for the native loader then return bounded current lyrics', async () => {
  const state=lyricState(), calls=[], before=JSON.stringify(state);
  const reply=await macLyrics(state,async action=>{calls.push(action)});
  assert.deepEqual(calls,[{type:'async:lyric/fetchLyric',payload:{force:true}}]);
  assert.equal(reply.status,'ready');
  assert.deepEqual(reply.lines,[[1,'Fixture lyric']]);
  assert.equal(JSON.stringify(state),before,'no owner field or probe state is written into NetEase');
});
test('Mac lyrics do not cache loading, unknown ownership, rejected or non-awaitable loads as no lyrics', async () => {
  const state=lyricState();
  let calls=0;
  const dispatch=()=>{calls++;return Promise.resolve()};
  assert.equal((await macLyrics(state,dispatch,false)).status,'loading');
  state['async:lyric'].isLoading=true;
  assert.equal((await macLyrics(state,dispatch)).status,'loading');
  assert.equal(calls,0);
  state['async:lyric'].isLoading=false;
  assert.equal((await macLyrics(state,()=>undefined)).status,'loading');
  assert.equal((await macLyrics(state,()=>Promise.reject(new Error('fixture')))).status,'loading');
  const immediate=[callback=>{queueMicrotask(callback);return 1},()=>{}];
  assert.equal((await macLyrics(state,()=>new Promise(()=>{}),true,immediate)).status,'loading');
});
test('Mac lyrics reject a changed song, a replayed session, or changed online identity during load', async () => {
  for(const change of [
    state=>{state.playing.resourceTrackId='2'},
    state=>{state.playing.playId='session-2'},
    state=>{state.playing.onlineResourceId='2'},
  ]) {
    const state=lyricState();
    const reply=await macLyrics(state,async()=>change(state));
    assert.equal(reply.status,'changed');
    assert.equal(reply.lines,undefined);
  }
  const state=lyricState();state.playing.resourceTrackId='2';
  assert.equal((await macLyrics(state,()=>{throw new Error('must not load')})).status,'changed');
});
test('Mac lyrics preserve genuine no-lyrics/failure outcomes and explicit-owner compatibility', async () => {
  const state=lyricState();
  state['async:lyric'].displayType='pure';
  assert.equal((await macLyrics(state,async()=>{})).status,'none');
  state['async:lyric'].isLyricFetchFailed=true;
  assert.equal((await macLyrics(state,async()=>{})).status,'failed');
  state['async:lyric']=lyricState()['async:lyric'];
  state['async:lyric'].resourceTrackId='1';
  assert.equal((await macLyrics(state,()=>{throw new Error('already owned')},false)).status,'ready');
  const readWindows=new Function('id','load','findStore',lyricBody);
  delete state['async:lyric'].resourceTrackId;
  assert.equal(readWindows('1',false,()=>({getState:()=>state})).status,'none','Windows does not use the Mac fallback');
});
test('Mac ownership confirmation applies only to the exact model returned after the loader', async () => {
  const state=lyricState();
  let finished=false, postReads=0;
  const store={getState:()=>{
    if(finished && ++postReads===2) state['async:lyric']={...state['async:lyric']};
    return state;
  },dispatch:async()=>{finished=true}};
  const reply=await readMacLyrics('1',true,()=>store,setTimeout,clearTimeout);
  assert.notEqual(reply.status,'ready','a model replaced after the verified read is not trusted');
});

test('Mac directory contains only created-playlist display fields, not account, favorite or history data', () => {
  const host={createPlaylist:Array.from({length:201},(_,i)=>({
    id:String(i+1),name:'Example',trackCount:5,specialType:0,coverImgUrl:'https://p1.music.126.net/a.jpg',
    userId:'SECRET',creator:{name:'SECRET'},description:'SECRET'
  })),starPlaylistId:'1',favPlaylist:['SECRET'],likeTrackIds:['SECRET'],voicePlayRecordMap:{SECRET:1}};
  const read=h=>new Function('findStore',playlistsCode)(()=>({getState:()=>({'async:hostResource':h})}));
  const result=read(host);
  assert.equal(result.data.createPlaylist.length,200);
  assert.equal(result.truncated,true);
  assert.equal(result.data.starPlaylistId,'1');
  assert.doesNotMatch(JSON.stringify(result),/SECRET|creator|userId|favPlaylist|likeTrackIds|voicePlayRecordMap/);
  assert.deepEqual(read(undefined),{store:false});
  assert.equal(read({createPlaylist:[]}).store,true);
});
test('Mac queue source identifies a whole playlist, never guesses mixed or partial queues', () => {
  const item=id=>({scene:'playlist',href:`/playlist/${id}`,fromInfo:{sourceData:{id,name:'Example',userId:'SECRET'}},track:{id:'1',name:'One'}});
  const run=(raw,enabled)=>new Function('findStore','withSource',queueCode)(
    ()=>({getState:()=>({playingList:{curPlayingList:raw}})}),enabled);
  assert.deepEqual(run([item('10'),item('10')],true).source,{id:'10',name:'Example'});
  assert.equal(run([item('10')],false).source,undefined);
  assert.equal(run([item('10'),item('20')],true).source,undefined);
  assert.equal(run([item('10'),{track:{id:'2'}}],true).source,undefined);
  assert.doesNotMatch(JSON.stringify(run([item('10')],true)),/SECRET|userId/);
});
test('Mac queue projects only display fields, preserves display order, and bounds its size', () => {
  const entries = Array.from({length:3002}, (_,i)=>({
    resourceId:String(i),displayOrder:3002-i,localTrack:{path:'/private/music'},cookie:'secret',
    track:{id:String(i),name:`Fixture ${i}`,duration:180000,
      artists:[{name:'Artist',accountId:'secret'}],
      album:{id:'9',name:'Album',picUrl:'https://p1.music.126.net/test.jpg',user:'secret'}}
  }));
  const result=runQueue({playingList:{curPlayingList:entries},account:{password:'secret'}});
  assert.equal(result.list.length,3000);
  assert.equal(result.list[0].track.id,'3001');
  assert.equal(result.truncated,true);
  assert.doesNotMatch(JSON.stringify(result),/secret|accountId|localTrack|cookie|private\/music/);
  assert.equal(result.list[0].track.duration,180000);
});
test('Mac queue distinguishes an unreadable store from a real empty queue and cleans text', () => {
  assert.deepEqual(runQueue({}),{store:false});
  assert.deepEqual(runQueue({playingList:{curPlayingList:[]}}),{store:true,truncated:false,list:[]});
  const result=runQueue({playingList:{curPlayingList:[{track:{id:1,name:'a\ud800b'}}]}});
  assert.equal(result.list[0].track.name,'a\ufffdb');
});
test('Mac current track projection never transfers arbitrary player state', () => {
  const state={playing:{resourceTrackId:'1',resourceName:'Track',resourceArtists:[{name:'Artist',accountId:'secret'}],
    resourceCoverUrl:'https://p1.music.126.net/a.jpg',curTrack:{album:{name:'Album'},localPath:'secret'},
    playingState:1,playingMode:'playOrder',resourceDuration:123,account:'secret'}};
  const result=new Function('findStore','document',sourceCode)(
    ()=>({getState:()=>state}),{querySelector:()=>({querySelector:()=>({value:'12'})})});
  assert.equal(result.title,'Track');
  assert.equal(result.position,12);
  assert.equal(result.album,'Album');
  assert.doesNotMatch(JSON.stringify(result),/secret|accountId|localPath/);
});
test('Mac controls dispatch exactly the native UI action, block empty and special-mode skips', () => {
  const sent=[];
  const playing={resourceTrackId:'1',playingMode:'playRandom'};
  const run=action=>new Function('findStore','action',controlCode)(()=>({
    getState:()=>({playing}),dispatch:a=>sent.push(a)
  }),action);
  assert.equal(run('toggle'),'sent');
  assert.equal(sent.pop().type,'playing/switchResumeOrPause');
  run('previous'); assert.equal(sent.pop().payload.flag,-1);
  run('next'); assert.equal(sent.pop().payload.flag,1);
  playing.playingMode='playFm';
  assert.equal(run('next'),'special');
  assert.equal(sent.length,0);
  playing.resourceTrackId='';
  assert.equal(run('toggle'),'empty');
  assert.equal(sent.length,0);
});

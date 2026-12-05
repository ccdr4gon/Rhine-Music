const store = findStore();
if (!store) return {store:false};
const host = store.getState()['async:hostResource'];
if (!host || !Array.isArray(host.createPlaylist)) return {store:false};
const text = v => typeof v === 'string'
  ? Array.from(v.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, u => u.length === 2 ? u : '\uFFFD')).slice(0,300).join('') : '';
const id = v => v == null ? '' : text(String(v));
// Never enumerate/copy this model: it also contains accounts, liked tracks and history.
return {store:true,truncated:host.createPlaylist.length>200,data:{
  starPlaylistId:id(host.starPlaylistId),
  createPlaylist:host.createPlaylist.slice(0,200).map(p=>({
    id:id(p?.id),name:text(p?.name),coverImgUrl:text(p?.coverImgUrl),
    trackCount:typeof p?.trackCount==='number' ? p.trackCount : 0,
    specialType:typeof p?.specialType==='number' ? p.specialType : 0
  }))
}};

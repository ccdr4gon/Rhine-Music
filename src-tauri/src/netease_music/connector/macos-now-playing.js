const store = findStore();
if (!store) return { store: false };
const p = store.getState().playing || {};
const clean = value => typeof value === 'string'
  ? Array.from(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, u => u.length === 2 ? u : '\uFFFD')).slice(0, 300).join('') : '';
const bar = document.querySelector('div[aria-label="播放进度调节"]');
const input = bar && bar.querySelector('input[type="range"]');
return {
  store: true, hasTrack: p.resourceTrackId != null && p.resourceTrackId !== '',
  title: clean(p.resourceName),
  artist: Array.isArray(p.resourceArtists) ? p.resourceArtists.slice(0, 20).map(a => clean(a.name)).filter(Boolean).join(' / ') : '',
  album: clean(p.curTrack && p.curTrack.album && p.curTrack.album.name),
  cover: clean(p.resourceCoverUrl), state: p.playingState, mode: p.playingMode,
  duration: p.resourceDuration, position: input ? Number(input.value) : null,
};

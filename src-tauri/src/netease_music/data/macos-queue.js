const store = findStore();
if (!store) return { store: false };
const raw = store.getState().playingList?.curPlayingList;
if (!Array.isArray(raw)) return { store: false };
const text = v => typeof v === 'string'
  ? Array.from(v.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, u => u.length === 2 ? u : '\uFFFD')).slice(0, 300).join('') : '';
// Project only display fields while still inside NetEase: never transfer the raw records.
const items = raw.map((item, index) => ({ item, index }))
  .sort((a, b) => (Number.isFinite(a.item?.displayOrder) ? a.item.displayOrder : a.index)
    - (Number.isFinite(b.item?.displayOrder) ? b.item.displayOrder : b.index));
let source;
if (typeof withSource !== 'undefined' && withSource && raw.length) {
  for (const item of raw) {
    const data = item?.fromInfo?.sourceData;
    const id = data?.id == null ? '' : String(data.id);
    if (item?.scene !== 'playlist' || !/^\d{1,20}$/.test(id) || item.href !== '/playlist/' + id
      || (source && source.id !== id)) { source = undefined; break; }
    if (!source) source = {id, name:text(data.name)};
  }
}
return { store: true, truncated: raw.length > 3000,
  ...(source ? {source} : {}),
  list: items.slice(0, 3000).map(({item}, index) => {
    const t = item?.track || {}, album = t.album || {};
    return { displayOrder: index, track: {
      id: t.id == null ? '' : text(String(t.id)), name: text(t.name),
      duration: typeof t.duration === 'number' ? t.duration : null,
      artists: Array.isArray(t.artists) ? t.artists.slice(0, 20).map(a => ({name:text(a?.name)})) : [],
      album: {id: album.id == null ? '' : text(String(album.id)), name:text(album.name),picUrl:text(album.picUrl)}
    }};
  })
};

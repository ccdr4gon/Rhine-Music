// Mac 3.1.x does not expose the lyric model's resourceTrackId. Its own fetchLyric
// effect validates/loads the current song (or returns its existing cached lyrics).
// Await that effect, then bind ONLY the resulting model to an unchanged playback
// session. Never add fields to NetEase's state or persist anything in its page.
let macOwnerConfirmed;
const macStore = findStore();
if (!macStore) return { status: 'store' };
const macBefore = macStore.getState().playing || {};
const macPlayId = macBefore.playId, macOnlineId = macBefore.onlineResourceId;
if (macBefore.resourceTrackId == null || String(macBefore.resourceTrackId) !== id)
  return { status: 'changed' };
const macLyric = macStore.getState()['async:lyric'];
if (!macLyric || typeof macLyric !== 'object') return { status: 'store' };
if (macLyric.resourceTrackId == null) {
  // Unknown ownership is loading, not a definitive "no lyrics" to cache forever.
  if (macLyric.isLoading || !load) return { status: 'loading' };
  const pending = macStore.dispatch({ type: 'async:lyric/fetchLyric', payload: { force: true } });
  if (!pending || typeof pending.then !== 'function') return { status: 'loading' };
  let timer;
  let completed;
  try {
    completed = await Promise.race([
      pending.then(() => true, () => false),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 2200); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const after = macStore.getState();
  const playingAfter = after.playing || {};
  if (playingAfter.resourceTrackId == null || String(playingAfter.resourceTrackId) !== id
    || playingAfter.playId !== macPlayId
    || playingAfter.onlineResourceId !== macOnlineId)
    return { status: 'changed' };
  if (!completed) return { status: 'loading' };
  const lyricAfter = after['async:lyric'];
  if (!lyricAfter || typeof lyricAfter !== 'object') return { status: 'store' };
  if (lyricAfter.isLoading) return { status: 'loading' };
  if (lyricAfter.isLyricFetchFailed) return { status: 'failed' };
  macOwnerConfirmed = lyricAfter;
}

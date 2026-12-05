const store = findStore();
if (!store) return 'store';
const p = store.getState().playing || {};
if (p.resourceTrackId == null || p.resourceTrackId === '') return 'empty';
if (action === 'toggle') {
  store.dispatch({ type: 'playing/switchResumeOrPause', payload: { triggerScene: 'miniBar' } });
} else {
  if (!['playOrder', 'playCycle', 'playRandom', 'playOneCycle'].includes(p.playingMode)) return 'special';
  store.dispatch({ type: 'playingList/jump2Track',
    payload: { flag: action === 'previous' ? -1 : 1, type: 'call', triggerScene: 'miniBar' } });
}
return 'sent';

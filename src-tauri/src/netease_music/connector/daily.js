// Runs in the connected NetEase player. The date and optional song ID are checked by Rust.
const store = findStore();
if (!store) return { error: "store" };
const history = date !== "today";
const page = history ? "historyRecommend" : "dailyRecommend";
const namespace = "page:" + page;
const model = () => store.getState()[namespace];
const historyAllowed = () => {
  const host = store.getState().host || {};
  return !!(host.isVinylVip || host.isPlusVip || host.isMusicPackage);
};
if (history && !historyAllowed()) return { error: "membership" };
if (trackId && !model()) return { error: "changed" };
// NetEase registers the page's actions when its router opens that page for the first time.
if (!model()) {
  store.dispatch({ type: "@@router/CALL_HISTORY_METHOD", payload: { method: "push", args: ["/" + page] } });
  for (let i = 0; i < 60 && !model(); i++) await new Promise(resolve => setTimeout(resolve, 75));
  if (!model()) return { error: "store" };
}
const ask = (action, payload) => store.dispatch({ type: namespace + "/" + action, payload });
let dates = [], selected = date, songs;
// Sets the day's songs from what NetEase's page holds; `fresh`: it is asked to load them first.
const load = async fresh => {
  if (!history) {
    if (fresh && (await ask("getDailyRecommend", {}))?.error) return "load";
    songs = model()?.result?.records;
    return "";
  }
  const offered = fresh ? await ask("getDates", {}) : model()?.dates;
  if (!Array.isArray(offered)) return "load";
  dates = [...new Set(offered.filter(day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)))].sort().reverse();
  if (date === "history") selected = dates[0] || "";
  if (selected && !dates.includes(selected)) return "date";
  songs = [];
  if (!selected) return "";
  const index = offered.indexOf(selected);
  if (fresh) await ask("getHistorySongs", { date: selected, index });
  const data = model();
  if (data?.dates?.[index] !== selected) return "date";
  songs = data.trackList?.[index];
  return "";
};
const chosen = () => Array.isArray(songs) ? songs.find(item => String(item?.id) === trackId) : undefined;
let failed = await load(!trackId);
// NetEase empties its page's list as the user moves about in it: a song chosen from the list shown
// here is looked for once more in the list loaded again, before it is said to be gone.
if (trackId && !chosen()) failed = await load(true);
if (failed) return { error: failed };
if (!Array.isArray(songs)) return { error: "load" };
if (trackId) {
  const song = chosen();
  if (!song) return { error: "changed" };
  if (store.getState().playing?.playingMode === "playFm") return { error: "fm" };
  // What NetEase's own page of today's list hands over (without the account's id, which it adds):
  // the time, saved with the queue, tells which day's list it is, and 35 is its trial mode for the
  // daily list. Its page of past days hands over neither; the day is given here (its noon, so that
  // it is that day whenever the list is started).
  const day = history ? new Date(selected + "T12:00:00") : new Date();
  const from = { scene: page, text: history ? "历史日推" : "每日歌曲推荐", href: "/" + page,
    sourceData: { day: day.toISOString() }, ...(history ? {} : { trialMode: 35 }),
    listData: songs, assignedPlayId: song.id };
  store.dispatch({ type: "async:action/doAction", payload: {
    actionId: "playAll", data: { resource: {}, resourceType: "dailyRecommend", from }, parentData: {}
  } });
  return { played: true };
}
const tracks = [];
for (const song of songs.slice(0, 300)) {
  if (!song || !/^\d{1,16}$/.test(String(song.id)) || typeof song.name !== "string") continue;
  const artists = song.artists || song.ar || [];
  tracks.push({ id: String(song.id), title: song.name.slice(0, 300),
    artist: Array.isArray(artists) ? artists.map(a => a?.name).filter(Boolean).join(" / ").slice(0, 300) : "" });
}
return { date: selected, dates, tracks, historyAvailable: historyAllowed() };

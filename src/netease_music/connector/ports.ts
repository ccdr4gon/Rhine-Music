import type { PlaybackMode } from "../../playback-mode";
import type { DebugLyrics } from "../data/lyrics";
import type { DebugState, PlaylistsReply, QueueReply } from "../data/queue";

// How Rhine reaches NetEase, through the native side: its saved play queue and playlists
// (each read only after the user switched it on) and its local debugging port. The command
// names are the client's own (src-tauri/src/main.rs, src-tauri/permissions/music.toml).
export interface QueuePort {
  /** `source` asks for the playlist or daily list the queue came from as well (playlist columns are on). */
  read(stamp?: string, source?: boolean): Promise<QueueReply>;
}
export interface PlaylistPort {
  read(stamp?: string): Promise<PlaylistsReply>;
}
export const nativePlaylistPort: PlaylistPort = {
  async read(stamp) {
    if (!window.__TAURI__) throw new Error("读取网易云歌单需要 Windows 客户端。");
    return window.__TAURI__.core.invoke<PlaylistsReply>("netease_playlists", { stamp: stamp ?? null });
  },
};

export const nativeQueuePort: QueuePort = {
  async read(stamp, source = false) {
    if (!window.__TAURI__) throw new Error("读取网易云播放队列需要 Windows 客户端。");
    return window.__TAURI__.core.invoke<QueueReply>("netease_queue", { stamp: stamp ?? null, source });
  },
};

/**
 * What the native side says when NetEase's port is open but did not answer in time (debug_port.rs
 * ERR_NO_REPLY, ERR_UNANSWERED, the same words): NetEase busy, e.g. loading a playlist, not a closed
 * port. A play request that reached it may still be carried out, and is waited for as any.
 */
export const PORT_NO_REPLY = "网易云调试端口没有及时回应";
export const PLAY_UNANSWERED = "网易云还没有回应这次请求";

export interface DebugPort {
  /** A day's recommendations as NetEase's own page has them; only when the 每日推荐 panel asks. */
  daily?(date: string): Promise<DailyRecommendations>;
  /** Ask NetEase to play that day's list from one of its songs: its queue becomes the list. */
  playDaily?(date: string, trackId: string): Promise<void>;
  state(): Promise<DebugState>;
  setMode?(mode: PlaybackMode): Promise<void>;
  /** Ask NetEase to play a song that is already in its queue; the queue order is untouched. */
  play(trackId: string): Promise<void>;
  /**
   * Ask NetEase to play one of the user's playlists from one of its songs, as its own 播放全部
   * does: its queue becomes the playlist (the owner, 2026-10-10). `name` goes with it as the
   * queue's source.
   */
  playPlaylist(playlistId: string, trackId: string, name: string): Promise<void>;
  /**
   * Move to `position` seconds in `trackId`, which must still be the song NetEase plays.
   * Resolves with the position NetEase was sent to (a trial clip limits the range).
   */
  seek(trackId: string, position: number): Promise<number>;
  /**
   * The lyrics NetEase has loaded for `trackId`, which must still be the song it plays. With
   * `load`, while it holds none for that song and loads none, NetEase is first asked to load them
   * as its playing page does (the reply is then "asked"; the owner, 2026-10-17).
   */
  lyrics(trackId: string, load: boolean): Promise<DebugLyrics>;
  /** Close NetEase and start it again with the debugging port. Only from an explicit button. */
  restart(): Promise<void>;
}
export interface DailyRecommendations {
  date: string;
  dates: string[];
  historyAvailable: boolean;
  tracks: { id: string; title: string; artist: string }[];
}
export const nativeDebugPort: DebugPort = {
  async daily(date) {
    if (!window.__TAURI__) throw new Error("每日推荐需要 Windows 客户端。");
    return window.__TAURI__.core.invoke<DailyRecommendations>("netease_daily", { date, trackId: null });
  },
  async playDaily(date, trackId) {
    if (!window.__TAURI__) throw new Error("播放每日推荐需要 Windows 客户端。");
    await window.__TAURI__.core.invoke("netease_daily", { date, trackId });
  },
  async state() {
    if (!window.__TAURI__) return { available: false };
    return window.__TAURI__.core.invoke<DebugState>("netease_debug_state");
  },
  async setMode(mode) {
    if (!window.__TAURI__) throw new Error("切换网易云播放模式需要 Windows 客户端。");
    await window.__TAURI__.core.invoke("netease_debug_set_mode", { mode });
  },
  async play(trackId) {
    if (!window.__TAURI__) throw new Error("让网易云切歌需要 Windows 客户端。");
    await window.__TAURI__.core.invoke("netease_debug_play", { trackId });
  },
  async playPlaylist(playlistId, trackId, name) {
    if (!window.__TAURI__) throw new Error("让网易云播放歌单需要 Windows 客户端。");
    await window.__TAURI__.core.invoke("netease_debug_play_playlist", { playlistId, trackId, name });
  },
  async seek(trackId, position) {
    if (!window.__TAURI__) throw new Error("调整网易云的播放进度需要 Windows 客户端。");
    return window.__TAURI__.core.invoke<number>("netease_debug_seek", { trackId, position });
  },
  async lyrics(trackId, load) {
    if (!window.__TAURI__) throw new Error("读取网易云的歌词需要 Windows 客户端。");
    return window.__TAURI__.core.invoke<DebugLyrics>("netease_debug_lyrics", { trackId, load });
  },
  async restart() {
    if (!window.__TAURI__) throw new Error("重新启动网易云需要 Windows 客户端。");
    await window.__TAURI__.core.invoke("netease_debug_restart");
  },
};

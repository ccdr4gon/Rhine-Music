import { playbackMode, type PlaybackMode } from "../../playback-mode";
import type { ExternalMediaConnection, ExternalMediaSource } from "../../external_player/external-media";
import {
  dailyDate, laneGenre, laneLibrary, laneTrackKey, playingQueueTrack, queueLanes, queueLibrary, queueName, queueTrackKey,
  type DebugState, type NeteasePlaylist, type QueueDaily, type QueueLane, type QueueSource, type QueueTrack,
} from "../data/queue";
import { NeteaseLyrics } from "./lyrics";
import {
  PLAY_UNANSWERED, PORT_NO_REPLY, nativeDebugPort, nativePlaylistPort, nativeQueuePort, type DebugPort, type PlaylistPort, type QueuePort,
} from "./ports";
import { PlaybackClock } from "./playback-clock";
import { NETEASE_NAME, isNeteaseSource } from "./player";
import { playlistSummary, queueControlStatus, type PortState, type QueueControl } from "./settings";

/** NetEase's switches, saved with the app's other preferences (rhine-music-preferences). */
export interface NeteasePreferences {
  // (▶ asking NetEase through its debugging port is no switch: the owner, 2026-10-09, "do not make
  // this a setting option". An earlier build's saved `neteaseControl` is ignored.)
  /** One shelf column per NetEase playlist, read once the queue is shown. */
  playlistColumns: boolean;
}

/**
 * What the app lends the NetEase session. The session keeps what NetEase reported and what
 * Rhine asked of it; the app keeps the shelf, the selection, the page and the poll.
 */
export interface NeteaseSessionHost {
  /** The connection to the external players; undefined unless a player is the current source. */
  readonly media: ExternalMediaConnection | undefined;
  readonly preferences: NeteasePreferences;
  /** A case of the shelf: its record ID, and its column's (genre) ID. */
  recordId(index: number): string | undefined;
  genreId(index: number): string | undefined;
  /** The case with this record ID; -1 when there is none. */
  indexOf(recordId: string): number;
  /** The selected case, and the case the selection is moving to (during a glide). */
  selected(): number;
  navigationSelection(): number;
  /** Whether the scene is ready to move its selection. */
  canFollow(): boolean;
  /** Move the selection to `index`, the shorter way round its column from `from`. */
  follow(index: number, from: number): void;
  /** NetEase's song changed (or the song asked for arrived): the rows and the selection's words. */
  songChanged(): void;
  /** A request to play a song was sent or failed: the rows and the play button. */
  jumpChanged(): void;
  /** Read again within a few hundred milliseconds until NetEase's state changes. */
  confirmSoon(): void;
  /** Read NetEase again now. */
  refresh(): Promise<void>;
  notify(message: string): void;
  /** The lyrics of a song NetEase plays became known (lyrics), or stopped being read. */
  lyricsChanged?(): void;
}

/** The native readers and the debugging port (ports.ts); a check can lend stand-ins. */
export interface NeteasePorts {
  queue: QueuePort;
  playlists: PlaylistPort;
  debug: DebugPort;
}
const NATIVE_PORTS: NeteasePorts = { queue: nativeQueuePort, playlists: nativePlaylistPort, debug: nativeDebugPort };

// The database is not watched (NetEase rewrites it every few minutes for other reasons): read
// it again when the queue changes, which is when NetEase saves a playlist it started, and
// otherwise at this interval.
const PLAYLIST_REFRESH_MS = 30_000;
const QUEUE_JUMP_TIMEOUT_MS = 6000;
// NetEase loads a playlist (from its server, or offline its local database) before it plays it.
const PLAYLIST_JUMP_TIMEOUT_MS = 15_000;
// How long NetEase's new queue is looked for after it went on by itself to a song the queue read last
// does not have (it saves the queue 0.3 to 1 s after the song starts).
const QUEUE_DUE_MS = 2500;
// NetEase's ids as its pages take them: decimal, exact as JavaScript numbers.
const scriptId = (id: string) => /^\d{1,16}$/.test(id) && Number.isSafeInteger(Number(id)) && Number(id) > 0;
/**
 * How long the timeline keeps NetEase's last reading through readings its port does not answer in
 * time (PORT_NO_REPLY; NetEase busy, e.g. loading a playlist), while the same song plays by its media
 * session: as long as the details keep that song's lyrics (music-app.ts LYRICS_PORT_GRACE_MS).
 */
export const PORT_GRACE_MS = 5000;

/**
 * What ▶ (and every way of playing a chosen song) asks NetEase for: a song of its queue (`key` is
 * its case), or since 2026-10-10 (the owner: "Play that playlist from the song you picked") a song
 * of one of the user's other playlists, which NetEase plays with the whole playlist as its own
 * 播放全部 does (`playlist`): its queue becomes the playlist. `key` is then the case the song has
 * once the playlist is NetEase's queue, and `from` the case it was asked from.
 */
export interface QueuePlay {
  key: string;
  song: QueueTrack;
  playlist?: { id: string; name: string };
  from?: string;
}

/**
 * A list NetEase was asked to play from one of its songs, so that its queue becomes that list: one of
 * the user's playlists (its id), or a day's recommendations with the song chosen. `stamp`: its queue
 * as it was read then.
 */
interface ListAsked {
  playlist?: string;
  daily?: { history: boolean; date?: string; song: string };
  stamp?: string;
  at: number;
}

/** Why the port may not be used now (NeteaseSession.portBlock): each a reason the user can change. */
export type PortBlock = "probing" | "port" | "error" | "fm";
/**
 * What the page says when ▶ (or anything that plays the selection) meets a PortBlock: a few words,
 * an error notice (the owner, 2026-10-07: errors stay, descriptions go); the way to change it is the
 * 播放器 panel, where the port's status and its restart are. (There is no switch for it: the owner,
 * 2026-10-09, "do not make this a setting option".)
 */
export const PORT_BLOCK_NOTICE: Record<PortBlock, string> = {
  probing: "正在检测网易云调试端口，请稍候再试",
  port: "网易云没有开启调试端口，不能切到这首歌",
  error: "网易云调试端口没有回应，不能切到这首歌",
  fm: "网易云正在播放私人 FM，不能切到这首歌",
};

/**
 * NetEase as the current source, between two polls: its saved queue and the user's playlists (each
 * read only with its switch on), what its debugging port reports, the song Rhine asked it to
 * play, whether the shelf follows the song it plays, and seeking. Moved out of music-app.ts
 * (2026-10-06) without changing what is read, sent or shown.
 */
export class NeteaseSession {
  externalQueue: { tracks: QueueTrack[]; truncated: boolean; source?: QueueSource; daily?: QueueDaily } | undefined;
  queueStamp: string | undefined;
  queueStatus = "";
  // The user's NetEase playlists, read while playlist columns are enabled.
  externalPlaylists: NeteasePlaylist[] | undefined;
  playlistStamp: string | undefined;
  playlistStatus = "";
  // Whether the last playlists read met the reader's limits.
  private playlistsCut = false;
  private playlistsReadAt = -Infinity;
  private playlistsReadFor: string | undefined;
  /** The shelf's columns while they are playlists; empty for the single queue column. */
  queueLanesShown: QueueLane[] = [];
  // The queue song the player reports, and whether the user browsed away from it. Following
  // resumes when NetEase changes song by itself or the user returns to the playing song.
  queuePlaying = "";
  private lastKnownPlaying = "";
  queueFollowPaused = false;
  // NetEase's debugging port: the exact playing song, and the way to make it play another.
  debugState: DebugState = { available: false };
  private modeBusy = false;
  get modeChanging() { return this.modeBusy; }
  playbackModeControl(): { mode?: PlaybackMode; reason: string } {
    const mode = playbackMode(this.debugState.mode);
    const reason = !this.host.media?.selected || !this.current() ? "当前播放器未提供播放模式控制"
      : !this.debugState.available ? "需要连接网易云调试端口"
      : this.debugState.mode === "playFm" ? "私人 FM 的播放模式请在网易云中调整"
      : this.debugState.mode === "playAi" ? "心动模式请在网易云中调整"
      : !mode || !this.ports.debug.setMode ? "当前播放模式不支持切换"
      : this.modeBusy ? "正在切换…" : "";
    return { mode, reason };
  }
  async setPlaybackMode(mode: PlaybackMode): Promise<void> {
    if (!playbackMode(mode) || this.playbackModeControl().reason) return;
    this.modeBusy = true;
    this.host.confirmSoon();
    try {
      await this.ports.debug.setMode!(mode);
      await this.host.refresh();
    } catch (error) {
      this.host.notify(`播放模式未确认：${String(error instanceof Error ? error.message : error)}`);
    } finally {
      this.modeBusy = false;
    }
  }
  // NetEase's position, kept running between the once-a-second readings.
  readonly playbackClock = new PlaybackClock();
  // The lyrics of the songs NetEase plays, read for their details (the owner, 2026-10-17).
  readonly lyrics = new NeteaseLyrics(() => this.ports.debug, () => this.host.lyricsChanged?.());
  // Whether the port has been asked since it was last wanted, and what it answered if not a state.
  private debugProbed = false;
  private debugError = "";
  debugRestarting = false;
  // The last reading the port answered, with the song the media session named then: the timeline
  // keeps it through readings that come too late (portGrace).
  private portSeen: { at: number; title?: string; trackId?: string; playback?: string } | undefined;
  // The NetEase source the user is connected to, as last seen: kept while a snapshot of the media
  // sessions cannot be read (current).
  private heldSource: string | undefined;
  // The song Rhine asked NetEase to play and NetEase has not reported yet (with the case a
  // playlist was asked from, how long NetEase may take, and the song NetEase played when asked),
  // and earlier requests the user moved on from before NetEase reported them (song -> time asked).
  // `song` is the song's own id; `answered` once NetEase plays it for a playlist's 播放全部 whose
  // queue it has not saved yet (followQueue). `daily`: a song of a daily list, asked for in the
  // 每日推荐 panel and not from a case, so the selection goes to it wherever the user was (playDaily).
  queueJump: { key: string; song: string; at: number; from?: string; timeout: number; fromTrack?: string; answered?: boolean; daily?: boolean } | undefined;
  private readonly queueJumpsSuperseded = new Map<string, number>();
  // A list asked to play from one of its songs (a playlist's 播放全部, a daily list), until NetEase's
  // queue is read as coming from it: NetEase saves its new queue a moment after the song starts
  // (2026-10-17, measured on the owner's NetEase: 0.3 to 1 s later), and only then does its column show it.
  private listAsked: ListAsked | undefined;
  // The song NetEase was last seen to play, and when it went on by itself to one its queue, as read,
  // does not have: it started another list (in its own window), whose queue it is about to save.
  private trackSeen: string | undefined;
  private queueDueAt: number | undefined;
  // The newest place the user moved NetEase's timeline to and that has not been sent yet, with the
  // song it was moved in; and the song a drag or a held key began in (beginSeek).
  private pendingSeek: { position: number; trackId?: string } | undefined;
  private seekTrack: string | undefined;
  private seekSending = false;

  constructor(private readonly host: NeteaseSessionHost, private readonly ports: NeteasePorts = NATIVE_PORTS) {}

  /**
   * Whether NetEase is the current source: its media session is selected, or it was and the last
   * snapshot of the media sessions could not be read (that is no proof it disappeared, and what was
   * read for it stays: one unreadable snapshot emptied the shelf and closed the details).
   */
  private current() {
    const media = this.host.media;
    if (!media) return false;
    // The source seen last is held at once (a player just chosen, before any poll of the session's).
    if (media.selected) {
      this.heldSource = isNeteaseSource(media.selected) ? media.selected.id : undefined;
      return !!this.heldSource;
    }
    return media.unreadable && !!this.heldSource && this.heldSource === media.selectedId;
  }
  /**
   * NetEase is the selected source, or was while a snapshot cannot be read (current): the 播放器
   * panel keeps its 网易云 section through one unreadable read.
   */
  get isCurrent() {
    return this.current();
  }
  async daily(date: string) {
    if (!isNeteaseSource(this.host.media?.selected) || !this.ports.debug.daily) throw new Error("请先连接网易云音乐。");
    return this.ports.debug.daily(date);
  }
  /**
   * Play a song chosen in the 每日推荐 panel with its day's whole list, as NetEase's own page does: its
   * queue becomes that list. Waited for as a playlist's 播放全部 is (request): read again soon until the
   * new queue is there, the shelf kept through a queue file that is missing meanwhile, previous / next
   * not refused, and a song NetEase does not play said to be so (2026-12-25: none of it was; the shelf
   * sat still for a second or more, then was built anew). What NetEase or its port refuses is thrown,
   * for the panel to say.
   */
  async playDaily(date: string, id: string) {
    if (!isNeteaseSource(this.host.media?.selected) || !this.ports.debug.playDaily) throw new Error("请先连接网易云音乐。");
    const history = date !== "today", day = history ? date : dailyDate(Date.now());
    const key = queueTrackKey({ id }), asked = this.listAsked?.daily;
    // Pressed again while NetEase has not answered.
    if (this.queueJump?.key === key && asked?.date === day && asked?.history === history) return;
    this.expect({ key, song: id, timeout: PLAYLIST_JUMP_TIMEOUT_MS, daily: true }, { daily: { history, date: day, song: id } });
    const jump = this.queueJump;
    const refused = await this.request(key, () => this.ports.debug.playDaily!(date, id));
    if (refused) throw new Error(refused);
    // NetEase has the list at hand once the port answered: from here on as for a song of its queue.
    if (jump && this.queueJump === jump) Object.assign(jump, { at: performance.now(), timeout: QUEUE_JUMP_TIMEOUT_MS });
  }
  /** What the column of NetEase's queue is called where it is the one column (data/queue.ts queueName). */
  queueName() {
    return queueName(this.externalQueue ?? {});
  }
  /** NetEase's queue is always shown while NetEase is the selected source. */
  shownQueue() {
    const media = this.host.media;
    return media && this.current() && this.externalQueue?.tracks.length
      ? this.externalQueue : undefined;
  }
  /** The playlist column a case stands in, when the columns are playlists. */
  laneAt(index = this.host.selected()) {
    const genre = this.queueLanesShown.length ? this.host.genreId(index) : undefined;
    return genre ? this.queueLanesShown.find((lane) => laneGenre(lane) === genre) : undefined;
  }
  /** The song a case shows: in its playlist column, or in NetEase's queue. */
  laneSong(index = this.host.selected()) {
    const lane = this.laneAt(index), id = this.host.recordId(index);
    return lane ? lane.tracks.find((track) => laneTrackKey(lane, track) === id) : this.queueSong(id);
  }
  /** A song of NetEase's own queue. (Another playlist's song is asked for with its playlist: songRequest.) */
  queueSong(boxId?: string) {
    return boxId ? this.shownQueue()?.tracks.find((track) => queueTrackKey(track) === boxId) : undefined;
  }
  /** The key the user gave 播放选中的歌, as the port's status names it (设置 → 快捷键; "" for none). */
  playKey = "P";
  queueControl(): QueueControl {
    const control = { available: this.debugState.available };
    const status = this.debugRestarting ? "正在以调试端口重新启动网易云…"
      : !this.debugProbed ? "正在检测网易云调试端口…"
      : this.debugError || queueControlStatus(control, this.debugState, this.playKey);
    // The same states in a word or two, for the port's row (its sentence is under 说明).
    const state: PortState = this.debugRestarting ? "restarting"
      : !this.debugProbed ? "probing"
      : this.debugError ? (this.debugError === PORT_NO_REPLY ? "noreply" : "error")
      : !control.available ? "closed"
      : this.debugState.mode === "playFm" ? "fm" : "on";
    // Offer a restart only once a probe has really found the port closed.
    return { ...control, status, state, restart: this.debugProbed && !control.available && !this.debugError && !this.debugRestarting };
  }
  forgetQueueJumps() {
    this.queueJump = undefined;
    this.queueJumpsSuperseded.clear();
    this.listAsked = undefined;
  }
  /**
   * Whether a play request of the user's still waits for NetEase (the owner, 2026-10-17: switching to
   * another playlist and playing a song in it took longer than it should): a song NetEase has not yet
   * been seen playing where it was asked for, or a list (a playlist's 播放全部, a daily list) not yet read
   * as NetEase's queue. The poll then reads again soon (music-app.ts refreshExternal) instead of a second
   * later; the same reads. Ends with the request's own time (QUEUE_JUMP_TIMEOUT_MS, PLAYLIST_JUMP_TIMEOUT_MS).
   */
  awaiting(now = performance.now()) {
    return !!this.queueJump || this.listWaiting(now) || this.queueDue(now);
  }
  /** Whether NetEase has just started another list by itself and its new queue is not read yet. */
  private queueDue(now = performance.now()) {
    return this.queueDueAt !== undefined && now - this.queueDueAt <= QUEUE_DUE_MS;
  }
  /** A list asked to play that is not yet read as NetEase's queue, nor lapsed. */
  private listWaiting(now = performance.now()) {
    const asked = this.listAsked;
    if (!asked) return false;
    if (now - asked.at > PLAYLIST_JUMP_TIMEOUT_MS) this.listAsked = undefined;
    else if (!this.listRead(asked)) return true;
    // (A daily list asked for while it is the queue already: its file is still written again, so the
    // shelf is kept through a missing one until it is, changingList.)
    else if (this.queueStamp !== asked.stamp) this.listAsked = undefined;
    return false;
  }
  /**
   * Whether NetEase's queue, as last read, is the list asked for. A daily list has no id: it is a queue
   * read since, or one that has the song already; where the queue's origin is read too (playlist
   * columns), it must also be that day's.
   */
  private listRead({ playlist, daily, stamp }: ListAsked) {
    const queue = this.externalQueue;
    if (!daily) return !!queue?.source && queue.source.id === playlist;
    return !!queue && (this.queueStamp !== stamp || queue.tracks.some((track) => track.id === daily.song))
      && (!this.host.preferences.playlistColumns ||
        (queue.daily?.history === daily.history && (dailyDate(queue.daily.day) ?? daily.date) === daily.date));
  }

  /** NetEase's playback as its own player reports it when the port answers, else as Windows does. */
  playback(source?: ExternalMediaSource) {
    return isNeteaseSource(source) && this.debugState.available && this.debugState.playback ? this.debugState.playback : source?.playback;
  }
  /**
   * Position and length for the timeline while NetEase's debugging port answers (its media
   * session has neither); the timeline can then be dragged. Undefined otherwise.
   */
  timeline(source?: ExternalMediaSource) {
    const now = performance.now(), position = this.playbackClock.position(now);
    const grace = this.portGrace(now);
    if (isNeteaseSource(source) && (this.debugState.available || grace) && position !== undefined && this.playbackClock.duration)
      // A stopped or finished song has nothing loaded to seek in.
      return { position, duration: this.playbackClock.duration, seekable: (grace ? this.portSeen?.playback : this.debugState.playback) !== "stopped", debug: true };
    return undefined;
  }
  /**
   * A reading the port did not answer in time (NetEase busy) after one it did, while the media
   * session still names the song it named then: the timeline keeps that reading, up to PORT_GRACE_MS
   * (one late reading blanked the timeline and the rings for a poll). The reasons the port may not
   * be used now are the last reading's all the same (portBlock).
   */
  private portGrace(now = performance.now()) {
    const seen = this.portSeen;
    return !this.debugState.available && this.debugError === PORT_NO_REPLY && !!seen && now - seen.at < PORT_GRACE_MS
      && this.host.media?.selected?.title === seen.title;
  }
  /** The song the timeline shows: the one NetEase reports, or through a late reading the one it last did. */
  private timelineTrack() {
    return this.debugState.available ? this.debugState.trackId : this.portGrace() ? this.portSeen?.trackId : undefined;
  }
  /**
   * A drag of the timeline, or a held key on it, begins: its target belongs to the song it began in,
   * also when NetEase moves on to the next song before it is let go (the target is then not sent to
   * that one: the port answers that NetEase changed song). Ends with endSeek, once it is sent.
   */
  beginSeek() {
    this.seekTrack ??= this.timelineTrack();
  }
  endSeek() {
    this.seekTrack = undefined;
  }
  /** The user moved the timeline: the target shows at once; sendSeeks asks NetEase. */
  seekTarget(position: number) {
    const trackId = this.seekTrack ?? this.timelineTrack();
    this.pendingSeek = { position, trackId };
    // Not over another song's timeline.
    if (trackId === this.timelineTrack()) this.playbackClock.seek(position, performance.now());
  }
  /** One request at a time, always the newest target: a held arrow key is one seek, not thirty. */
  async sendSeeks() {
    if (this.seekSending) return;
    this.seekSending = true;
    try {
      while (this.pendingSeek !== undefined) {
        const seek = this.pendingSeek;
        this.pendingSeek = undefined;
        await this.seekNetease(seek);
      }
    } finally {
      this.seekSending = false;
    }
  }
  private async seekNetease({ position, trackId }: { position: number; trackId?: string }) {
    if (!this.host.media?.selected || !trackId || (!this.debugState.available && !this.portGrace())) return this.playbackClock.release();
    try {
      const sent = await this.ports.debug.seek(trackId, position);
      // A trial clip limits the range: show where NetEase really went.
      if (this.pendingSeek === undefined && Number.isFinite(sent) && Math.abs(sent - position) > 0.5) this.playbackClock.seek(sent, performance.now());
    } catch (error) {
      this.playbackClock.release();
      this.host.notify(String(error instanceof Error ? error.message : error));
    }
    void this.host.refresh();
  }

  /** A poll's reads after the media session's: the queue, the playlists, the debugging port. */
  async refresh() {
    if (this.host.media?.confirmingAbsence) return;
    const selected = this.host.media?.selected;
    if (selected) this.heldSource = isNeteaseSource(selected) ? selected.id : undefined;
    await this.refreshQueue();
    await this.refreshPlaylists();
    await this.refreshDebug();
  }
  /** Retain known display data only while a replacement of the queue, ours or NetEase's own, is in flight. */
  private changingList(now = performance.now()) {
    return (!!this.listAsked && now - this.listAsked.at <= PLAYLIST_JUMP_TIMEOUT_MS) || this.queueDue(now);
  }
  private async refreshQueue() {
    if (!this.current()) {
      this.externalQueue = undefined;
      this.queueStamp = undefined;
      this.trackSeen = this.queueDueAt = undefined;
      return;
    }
    try {
      // The playlist or daily list the queue came from is asked for only with playlist columns on.
      const reply = await this.ports.queue.read(this.queueStamp, this.host.preferences.playlistColumns);
      // playingList may be absent or empty between the old and new queue. Do not replace all
      // playlist columns with one media card for that intermediate read, then rebuild them again.
      if (this.externalQueue && this.changingList() &&
        (reply.status === "missing" || (reply.status === "queue" && !reply.tracks.length))) {
        this.queueStatus = "网易云正在切换歌单，等待新的播放队列…";
        return;
      }
      if (reply.status === "missing") {
        this.externalQueue = undefined;
        this.queueStamp = undefined;
        this.queueStatus = "没有找到网易云保存的播放队列。请先在网易云中播放歌曲。";
      } else if (reply.status === "queue") {
        this.queueStamp = reply.stamp;
        this.queueDueAt = undefined;
        this.externalQueue = reply.tracks.length
          ? { tracks: reply.tracks, truncated: reply.truncated, source: reply.source, daily: reply.daily } : undefined;
        this.queueStatus = reply.tracks.length
          ? `已读取播放队列 ${reply.tracks.length} 首${reply.truncated ? "（只显示前 3000 首）" : ""}，随网易云更新。`
          : "网易云的播放队列为空。";
      }
    } catch (error) {
      // A file being rewritten keeps the queue already shown; the next poll reads it again.
      this.queueStatus = String(error instanceof Error ? error.message : error);
    }
  }
  /** The user's playlists from NetEase's local database, only with playlist columns on. */
  private async refreshPlaylists() {
    if (!this.host.preferences.playlistColumns || !this.current()) {
      this.externalPlaylists = undefined;
      this.playlistStamp = undefined;
      this.playlistsCut = false;
      this.playlistsReadAt = -Infinity;
      return;
    }
    const now = performance.now();
    if (now - this.playlistsReadAt < PLAYLIST_REFRESH_MS && this.playlistsReadFor === this.queueStamp) return;
    this.playlistsReadAt = now;
    this.playlistsReadFor = this.queueStamp;
    try {
      const reply = await this.ports.playlists.read(this.playlistStamp);
      if (reply.status === "missing") {
        this.externalPlaylists = undefined;
        this.playlistStamp = undefined;
        this.playlistsCut = false;
        this.playlistStatus = "没有找到网易云的本机歌单数据。";
      } else {
        if (reply.status === "playlists") {
          this.playlistStamp = reply.stamp;
          this.externalPlaylists = reply.playlists;
          this.playlistsCut = reply.truncated;
        }
        // Also for "unchanged": a read that failed before left its error in the status.
        // (An answer to a read from before the switch was toggled finds nothing held.)
        if (this.externalPlaylists) this.playlistStatus = playlistSummary(this.externalPlaylists, this.playlistsCut);
      }
    } catch (error) {
      // A database being written keeps the playlists already shown; the next read tries again.
      this.playlistStatus = String(error instanceof Error ? error.message : error);
      this.playlistsReadAt = now - PLAYLIST_REFRESH_MS + 3000;
    }
  }
  private async refreshDebug() {
    if (!this.current()) {
      this.debugState = { available: false };
      this.debugProbed = false;
      this.debugError = "";
      this.portSeen = undefined;
      this.playbackClock.update(this.debugState, performance.now());
      this.lyrics.stop();
      return;
    }
    try {
      this.debugState = await this.ports.debug.state();
      this.debugError = "";
    } catch (error) {
      // Polled every second: e.g. NetEase's page is still starting. Report a change once.
      this.debugState = { available: false };
      const message = String(error instanceof Error ? error.message : error);
      if (message !== this.debugError) console.warn(message);
      this.debugError = message;
    }
    this.debugProbed = true;
    const now = performance.now();
    const track = this.debugState.available ? this.debugState.trackId : undefined;
    if (track && track !== this.trackSeen) {
      if (this.trackSeen && this.debugState.mode !== "playFm" && this.externalQueue && !this.externalQueue.tracks.some((song) => song.id === track))
        this.queueDueAt = now;
      this.trackSeen = track;
    }
    if (this.debugState.available)
      this.portSeen = { at: now, title: this.host.media?.selected?.title, trackId: this.debugState.trackId, playback: this.debugState.playback };
    else if (!this.portGrace(now)) this.portSeen = undefined;
    // A late reading leaves the clock as it was: it stops a second past the last reading, as between
    // any two, and invents nothing.
    if (this.debugState.available || !this.portSeen) this.playbackClock.update(this.debugState, now);
  }

  /**
   * The shelf NetEase's queue makes, with a key that changes only with the queue (a new song
   * just moves the selection): one column per playlist once the playlists are read, else the
   * queue as the one column. Undefined while no queue is shown.
   */
  shelf(source?: ExternalMediaSource) {
    const queue = this.shownQueue();
    if (!queue || !source) return undefined;
    const lanes = this.host.preferences.playlistColumns && this.externalPlaylists ? queueLanes(queue, this.externalPlaylists) : [];
    return {
      key: JSON.stringify(["queue", source.id, source.name, this.queueStamp, ...(lanes.length ? [this.playlistStamp] : [])]),
      lanes,
      library: () => (lanes.length ? laneLibrary(lanes) : queueLibrary(queue.tracks, NETEASE_NAME)),
    };
  }
  /** The case of the song NetEase plays, asked of the queue as it is now; "" when it is not in it. */
  playingKey() {
    const queue = this.shownQueue();
    return queue ? queueTrackKey(playingQueueTrack(queue.tracks, this.host.media?.selected, this.debugState)) : "";
  }

  /**
   * Whether Rhine may ask NetEase to play a song (of its queue, or a playlist from one of its songs):
   * the debugging port answers and NetEase is not in private FM (where it plays no queue). There is no switch for it (the owner, 2026-10-09:
   * "do not make this a setting option"): the port is open only once the user has restarted NetEase
   * with it.
   */
  portPlays() {
    return this.debugState.available && this.debugState.mode !== "playFm";
  }
  /**
   * Whether NetEase plays a song that is not in its queue, as its port reports it (it restored a
   * song from an earlier session, say): NetEase's own previous / next look for the playing song in
   * the queue and do nothing then, from its own buttons, its media session or the media keys
   * (2026-10-12: Rhine's previous / next went to its media session and nothing happened). Private
   * FM has no queue, and previous / next of its own. False whenever it cannot be told: the port
   * does not answer, the queue is not shown or was cut at its limit, or a list asked to play is not
   * read as its queue yet (NetEase's queue is that list by then, saved a moment after the song), nor
   * one NetEase has just started by itself (queueDue).
   */
  outsideQueue() {
    const queue = this.shownQueue(), id = this.debugState.trackId;
    return !!queue && !queue.truncated && this.debugState.available && this.debugState.mode !== "playFm" && !this.listWaiting() && !this.queueDue()
      && !!id && !queue.tracks.some((track) => track.id === id);
  }
  /**
   * Why Rhine may not ask NetEase to play a song now (portPlays is false), as a reason
   * the user can change (the owner, 2026-10-09: a click that played nothing said nothing): the port
   * has not been asked yet, it does not answer (closed, or answering with an error) or NetEase is in
   * private FM. Undefined while it may be used. Nothing is read or sent for it: it is what the last
   * poll found.
   */
  portBlock(): PortBlock | undefined {
    if (!this.debugState.available) return !this.debugProbed ? "probing" : this.debugError ? "error" : "port";
    if (this.debugState.mode === "playFm") return "fm";
    return undefined;
  }
  /**
   * What NetEase can be asked to play for the case at `index` (by default the selection, or the
   * case it is moving to during a glide), however the port is now (QueuePlay): a song of its
   * queue, or a song of another of the user's playlists, played with the playlist (the owner,
   * 2026-10-10; until then such a column was only for browsing). Undefined for any other case.
   * Nothing is read or sent for it.
   */
  songRequest(index = this.host.navigationSelection()): QueuePlay | undefined {
    const key = this.host.recordId(index);
    // Nothing is offered while the media sessions cannot be read (no controls while retrying).
    if (!key || !this.shownQueue() || this.host.media?.unreadable) return undefined;
    const lane = this.laneAt(index);
    if (lane && !lane.live) {
      const song = lane.tracks.find((track) => laneTrackKey(lane, track) === key);
      if (!song || !scriptId(lane.id) || !scriptId(song.id)) return undefined;
      // The name NetEase stores (its own 播放全部 hands over the same), not the one shown.
      return { key: queueTrackKey(song), song, playlist: { id: lane.id, name: lane.sourceName }, from: key };
    }
    const song = this.queueSong(key);
    return song ? { key, song } : undefined;
  }
  /**
   * The song ▶ (or P) asks NetEase to play (songRequest) for the case at `index`, while the
   * debugging port may be used: a song of its queue when it is not the one playing, or a song of
   * another playlist (also the one playing: NetEase's queue becomes that playlist and the song
   * plays on). `current`: also the playing song of the queue, which the port's action can start
   * (never pause), for when NetEase offers no play / pause of its own.
   */
  queueSongToPlay(current = false, index = this.host.navigationSelection()) {
    const request = this.songRequest(index);
    if (!request || (!request.playlist && request.key === this.queuePlaying && !current)) return undefined;
    if (!this.portPlays()) return undefined;
    return request;
  }
  /**
   * The case that shows a request NetEase has not answered yet (正在切换…): the song asked for,
   * or for a playlist asked to play from one of its songs, the case it was asked from while it
   * is there (once the playlist is NetEase's queue the song's case of the queue shows it).
   */
  pendingKey() {
    const jump = this.queueJump;
    if (!jump) return undefined;
    return jump.from && this.host.indexOf(jump.from) >= 0 ? jump.from : jump.key;
  }
  isPending(key?: string) {
    return !!key && this.pendingKey() === key;
  }
  /** A daily song asked for whose list is not on the shelf yet: no case can show that it is on its way. */
  get pendingOffShelf() {
    return !!this.queueJump?.daily && this.host.indexOf(this.queueJump.key) < 0;
  }
  /**
   * Ask NetEase to play a song of its queue, or a playlist from one of its songs (its queue
   * becomes the playlist); the poll confirms it (quickly: confirmSoon).
   */
  async playQueueSong({ key, song, playlist, from }: QueuePlay) {
    if (this.queueJump?.key === key) return;
    this.expect({ key, song: song.id, from, timeout: playlist ? PLAYLIST_JUMP_TIMEOUT_MS : QUEUE_JUMP_TIMEOUT_MS },
      playlist && { playlist: playlist.id });
    const refused = await this.request(key, () => playlist
      ? this.ports.debug.playPlaylist(playlist.id, song.id, playlist.name) : this.ports.debug.play(song.id));
    if (refused) this.host.notify(refused);
  }
  /** What a play request about to be sent waits for: the song, and the list that becomes NetEase's queue with it. */
  private expect(jump: Omit<NonNullable<NeteaseSession["queueJump"]>, "at" | "fromTrack" | "answered">, list?: Omit<ListAsked, "at" | "stamp">) {
    const at = performance.now();
    // The playing song itself (NetEase offers no play / pause, or its playlist is asked for): not
    // a switch the poll can see. Its playlist's 播放全部 is answered as it is asked, and waits
    // (正在切换… where it was asked) until the playlist is read as NetEase's queue, as for any song.
    if (jump.key !== this.queuePlaying || list) {
      if (this.queueJump) this.queueJumpsSuperseded.set(this.queueJump.key, this.queueJump.at);
      this.queueJumpsSuperseded.delete(jump.key);
      this.queueJump = {
        ...jump, at, fromTrack: this.debugState.available ? this.debugState.trackId : undefined,
        ...(jump.key === this.queuePlaying ? { answered: true } : {}),
      };
    }
    this.listAsked = list && { ...list, stamp: this.queueStamp, at };
    this.host.confirmSoon();
    this.host.jumpChanged();
  }
  /** Send a play request; why it was refused, if it was, and then nothing is waited for any more. */
  private async request(key: string, send: () => Promise<void>): Promise<string | undefined> {
    const list = this.listAsked;
    try {
      await send();
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error);
      // It reached NetEase, which did not answer in time (busy): it may still do it, and the poll sees
      // whether it does, as for any request; its time says so if it never does.
      if (message !== PLAY_UNANSWERED) {
        if (this.queueJump?.key === key) this.queueJump = undefined;
        if (this.listAsked === list) this.listAsked = undefined;
        this.host.jumpChanged();
        return message;
      }
    }
    void this.host.refresh();
    return undefined;
  }
  /** Follow a new song while allowing free browsing between song changes. */
  followQueue() {
    const key = this.playingKey();
    const songChanged = !!key && key !== this.lastKnownPlaying;
    if (key || !this.current()) this.lastKnownPlaying = key;
    const now = performance.now();
    for (const [asked, at] of this.queueJumpsSuperseded) if (now - at > QUEUE_JUMP_TIMEOUT_MS) this.queueJumpsSuperseded.delete(asked);
    if (this.queueJump && now - this.queueJump.at > this.queueJump.timeout) {
      // (NetEase played the song of a 播放全部 whose queue it never saved: nothing to say.)
      if (!this.queueJump.answered) this.host.notify("网易云没有切换到选中的歌曲。");
      this.queueJump = undefined;
    }
    // A playlist's 播放全部 or a daily list: NetEase plays the song a moment before it saves the list as
    // its queue (0.3 to 1 s on the owner's NetEase). The song is not in the queue as read yet, or is in
    // it only as the old queue had it; the request is answered, and stands until the queue is read.
    const waitingList = this.listWaiting(now);
    if (this.queueJump && waitingList && this.debugState.available && this.debugState.trackId === this.queueJump.song)
      this.queueJump.answered = true;
    if (key !== this.queuePlaying) {
      this.queuePlaying = key;
      // NetEase still plays the song it played when Rhine asked: the case changed because the queue
      // did (a playlist's 播放全部 replaced it, and the song is not in the new one), not because NetEase
      // answered. The request keeps waiting, and the timeout above says so if NetEase never plays the
      // song (2026-10-12: NetEase replaced its queue but went on with the old song, and the request
      // vanished silently). Nor can a reading the port did not give (late, or an error) tell it did.
      const unanswered = !!this.queueJump?.fromTrack
        && (this.debugState.available ? this.debugState.trackId === this.queueJump.fromTrack : !!this.debugError);
      if (this.queueJump?.answered) {
        // The song asked for plays, its playlist is not read as the queue yet.
        this.queueJumpsSuperseded.clear();
      } else if (this.queueJump?.key === key) {
        // NetEase reports the song Rhine asked for.
        if (this.queueJump.daily) this.queueFollowPaused = false;
        this.queueJump = undefined;
        this.queueJumpsSuperseded.clear();
      } else if (!unanswered && !this.queueJumpsSuperseded.delete(key)) {
        // A missing reading followed by the same song leaves manual browsing alone.
        if (songChanged) this.queueFollowPaused = false;
        this.queueJump = undefined;
        this.queueJumpsSuperseded.clear();
      }
      // Otherwise an earlier request landed after the user had moved on: the newer request,
      // or the box the user rests on, still stands.
      this.host.songChanged();
    }
    // The list of an answered request is read as NetEase's queue now: the request is over.
    if (this.queueJump?.answered && !waitingList) {
      if (this.queueJump.daily) this.queueFollowPaused = false;
      this.queueJump = undefined;
      this.queueJumpsSuperseded.clear();
      this.host.jumpChanged();
    }
    if (!key || !this.host.canFollow()) return;
    const index = this.host.indexOf(key);
    const cursor = this.host.navigationSelection();
    if (index < 0) return;
    if (index === cursor) {
      this.queueFollowPaused = false;
      return;
    }
    if (this.queueFollowPaused) return;
    this.host.follow(index, cursor);
  }


  /** The playlist-columns switch changed: what was read goes, and the next poll reads again. */
  playlistsSwitched(on: boolean) {
    this.externalPlaylists = undefined;
    this.playlistStamp = undefined;
    this.playlistsCut = false;
    this.playlistsReadAt = -Infinity;
    this.playlistStatus = on ? "正在读取网易云的本机歌单…" : "";
  }
  /** Close NetEase and start it again with the debugging port; only from the user's confirmed button. */
  async restart() {
    this.debugRestarting = true;
    try {
      await this.ports.debug.restart();
    } finally {
      this.debugRestarting = false;
      this.debugProbed = false;
    }
  }
}

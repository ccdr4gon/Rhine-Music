interface DailyList {
  date: string;
  dates: string[];
  historyAvailable: boolean;
  tracks: { id: string; title: string; artist: string }[];
}

/**
 * Each opening owns its controls. Late reads cannot replace a newer date or a reopened panel.
 * `failed` says why a song was not played when the panel it was chosen in is gone by then.
 */
export function showDailyPanel(
  select: HTMLSelectElement, body: HTMLElement, read: (date: string) => Promise<DailyList>,
  play: (date: string, track: string) => Promise<void>, finished: () => void, failed: (message: string) => void,
) {
  let request = 0;
  let dates: string[] = [];
  const status = document.createElement("p");
  status.className = "external-note";
  status.setAttribute("role", "status");
  const rows = document.createElement("div");
  body.replaceChildren(status, rows);
  const current = (ticket: number) => select.isConnected && request === ticket;

  async function load(date: string) {
    const ticket = ++request;
    status.textContent = "正在读取每日推荐…";
    rows.replaceChildren();
    try {
      const list = await read(date);
      if (!current(ticket)) return;
      if (date !== "today" || !list.historyAvailable) dates = list.dates;
      const historyOption = new Option(list.historyAvailable ? "历史日推…" : "历史日推（当前账号不可用）", "history");
      historyOption.disabled = !list.historyAvailable;
      select.replaceChildren(new Option("今天", "today"), ...(dates.length ? dates.map(day => new Option(day, day)) : [historyOption]));
      select.value = list.date || "history";
      status.textContent = list.tracks.length ? `共 ${list.tracks.length} 首`
        : date !== "today" && !dates.length ? "网易云暂未提供历史日期。" : "网易云暂未提供这一天的推荐歌曲。";
      for (const [i, track] of list.tracks.entries()) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "daily-track";
        row.setAttribute("aria-label", `播放 ${track.title} ${track.artist}`);
        const number = document.createElement("span"), name = document.createElement("strong"), artist = document.createElement("small");
        number.textContent = String(i + 1).padStart(2, "0");
        name.textContent = track.title;
        artist.textContent = track.artist;
        row.append(number, name, artist);
        row.onclick = async () => {
          if (select.disabled || !current(ticket)) return;
          select.disabled = true;
          status.textContent = `正在请求播放 ${track.title}…`;
          try {
            await play(list.date, track.id);
            if (current(ticket)) finished();
          } catch (error) {
            const message = String(error instanceof Error ? error.message : error);
            if (current(ticket)) status.textContent = message;
            else failed(message);
          } finally {
            if (current(ticket)) select.disabled = false;
          }
        };
        rows.append(row);
      }
    } catch (error) {
      if (!current(ticket)) return;
      status.textContent = String(error instanceof Error ? error.message : error);
      const retry = document.createElement("button");
      retry.className = "settings-link";
      retry.textContent = "重试";
      retry.onclick = () => void load(date);
      rows.replaceChildren(retry);
    }
  }
  select.onchange = () => void load(select.value);
  void load("today");
}

# 当前客户端结构

v1.0.0 的 Windows 正式入口是 `src-tauri/src/main.rs`，目前只交付 Portable Edition。Tauri 创建独立窗口、提供系统文件夹选择、管理单实例和偏好保存。窗口关闭时 Rust 内部服务结束；没有 Node 后台子程序。客户端从 exe 旁的 `web/` 读取界面，默认将数据写入旁边的 `data/`，可由绝对路径 `MUSIC_DATA_DIR` 覆盖。WebView 的数据目录也明确设在其中的 `webview/`，不依赖启动工作目录。

`src-tauri/src/app_server.rs` 在同一进程中绑定 `127.0.0.1`，为每个来源提供页面与安装目录下的 `web/` 资源，先检查 Host、Origin、路径并读取 POST 的 JSON 正文，再把所有 `/api/` 路由交给本地音乐的 `src-tauri/src/local_music/connector/api.rs`（曲库、扫描、设置、流派规则、在线资料、foobar2000 桥接、音频与封面）。两边共用 `src-tauri/src/http.rs` 的响应、正文读取、媒体类型与单段 Range 文件流。音频以文件流和单段 Range 返回，不通过 JSON 搬运整首歌曲。目录读取检查实际文件位置，并保留 Host、Origin 和 JSON 写入约束。2026-10-06 拆分时逐字节对照过拆分前后的响应（见 [Windows 记录](../WINDOWS.md)）。

`src-tauri/src/local_music/data/` 下，`library.rs` 管理配置（第一个目录是主文件夹）、扫描、索引、封面、流派和主文件夹的歌单（由已索引歌曲的路径得出）。`metadata.rs` 使用 Lofty、ID3 及有限的 DSF/DFF/ADPCM 文件头读取，保持只读，不承担音频解码。`online.rs` 负责百科与 MusicBrainz 的限流、匹配、归属、缓存和失败状态。异步扫描及查询在写回前重新核对当前专辑，避免旧任务覆盖新状态。

`src/music-types.ts` 是共享前端的数据合同；`scripts/check-desktop-contract.mjs` 对照实际 Rust 程序与旧 Node 服务，核对公开字段、ID、扫描和持久化。索引仍使用 version 1，文件路径生成的 ID 沿用旧规则；解析器自己的 `_metadataVersion` 用于使旧解析缓存失效。

前端保留现有 TypeScript、Three.js、CSS 和模型资源。`src/desktop.ts` 只负责偏好写入和客户端标记，系统文件夹选择在 `src/local_music/connector/folders.ts`；三维场景、搜索路线、字轮和播放器实现沿用原逻辑。音乐仍由 WebView2 的 HTMLAudioElement 播放，Rust 曲库迁移不代表新增 DSD 解码。

`src-tauri/src/media.rs` 及其 Windows 实现连接系统媒体会话，独立于本地曲库 HTTP 路由；`main.rs` 通过两个受窗口权限限制的 Tauri 命令提供状态和控制。`src/external_player/external-media.ts` 管理用户选择、能力及断线。页面一次显示一个来源（2026-10-06 起没有模式）：地址为 `?source=player`（旧的 `?mode=external` 同样）时 `music-app.ts` 以播放器为当前来源，复用原场景，仅映射所选播放器的当前曲目，且不创建本地 MusicPlayer；不带参数时是本地音乐。原播放器负责发声；媒体封面与状态仅保存在内存。具体能力与边界见 [播放器连接说明](../PLAYERS.md)。

`npm run desktop:prepare` 构建界面并收集依赖许可。Windows 上 `build-desktop.mjs` 强制 `--no-bundle`，`package-portable.mjs` 从干净临时目录、按允许清单生成 ZIP；只带主程序、`dist/` 映射的 `web/` 和许可（2026-10-06 起不再带启动脚本），不复制现有用户数据。macOS 上使用平台配置构建并签名 `.app`，`package-macos.mjs` 验签后压缩应用；数据位于 Application Support，不放进包内。不生成 NSIS/MSI，也不自动安装 WebView2。Node、Vite、TypeScript 和 Rust 工具链仅用于开发。旧 `scripts/music-*.mjs` 保留为浏览器入口与行为对照，不进入客户端包。

macOS 没有 Windows SMTC，`media.rs` 的 Mac 分支分派给 `netease_music/connector/macos.rs`。该模块通过 AppKit 按准确 bundle ID 发现、正常退出网易云；仅在界面二次确认后启动固定本机调试端口。传输复用 `debug_port.rs` 的回环地址、截止时间、消息大小和精确页面入口校验。两平台均在网易云为当前来源时自动读取队列，旧 `neteaseQueue` 偏好迁移删除。Mac 的 `macos_queue.rs` 使用编译进程序的显示字段投影脚本；歌单分列开启时，`playlists.rs` 将 `macos-playlists.js` 投影的自建歌单目录与标准网易云容器内 SQLite 的对应缓存歌曲合并，沿用 Windows 只读、无锁、上限和写入冲突重试机制。不会读取账号／Cookie／播放历史，缺失的缓存不是空歌单。来源模块的相互隔离不变。Mac 原生圆角窗口通过覆盖式隐藏标题栏实现，仅隐藏系统按钮而保留自绘控件，Windows 保持无标题栏样式。

已运行的验证和未覆盖范围见 [Windows 记录](../WINDOWS.md)，决策范围见 [迁移决策](../refactor/desktop-decision.md)。

## 按音乐来源分目录（2026-10-06）

用户要求每个音乐来源各有一个文件夹，内分 `data/` 与 `connector/`。`data/` 是读到的内容及其如何变成专辑架上的记录，`connector/` 是如何连到这个来源（本机服务、系统媒体会话、调试端口、原生命令）。前端与 Rust 两侧的文件夹同名。这次只移动和拆分代码，行为不变；本地曲库的模型随后改为主文件夹与子文件夹歌单（见本节末尾）。QQ 音乐随后接入，只用它的系统媒体会话（见下文）。

```
src/
  music-app.ts             组合根：场景、界面与各来源在这里接起来；当前来源（currentSource）与切换（switchSource），
                           播放器为当前来源时的界面绘制（详情、提示、面板开关），本地音乐为当前来源时的播放器列表（playerChooser）
  music-sources.ts         当前来源（SourceKind；页面地址 pageSource、sourceAddress，切换时交给新页面的一次性信息
                           markSourceSwitch／takeSourceSwitch）；已知的播放器（网易云音乐、QQ 音乐）与默认连接；
                           连接记住的播放器（playerLinks：偏好 playerLink）；应用读取的媒体端口（playerMediaPort）按各播放器的模块显示来源
  external_player/         外部播放器共用：系统媒体会话的连接、选择与记住的来源（external-media.ts：SourceLink、readSourceLink），
                           歌曲的显示字段（player-track.ts）
  local_music/
    data/                  主文件夹的歌单在专辑架上的列与盒子（playlists.ts：每个歌单一列、每首歌一个盒子）、演示歌单（demo-library.ts）
    connector/             本机音乐服务的 /api 客户端（library-api.ts）、系统文件夹选择（folders.ts）、播放器（music-player.ts）
  netease_music/
    data/                  播放队列与歌单，以及它们在专辑架上的列与记录（queue.ts）
    connector/             原生命令（ports.ts）、进度时钟（playback-clock.ts）、识别与名称（player.ts）、面板开关与说明（settings.ts）、
                           会话（session.ts：读取队列、歌单与调试端口，点播放时播放选中的歌，跟随与跳转）
  qq_music/
    data/                  当前曲目（now-playing.ts）：它的会话报告的内容，以“QQ音乐”命名，只在内存中，不读取任何文件
    connector/             识别与名称（player.ts），不调用任何原生命令
src-tauri/src/
  main.rs                  窗口、启动时打开哪个来源（opens_player：偏好 source 与 playerLink；entry_url）、单实例、便携路径和 Tauri 命令的包装
  app_server.rs            页面与资源的服务（127.0.0.1，Host／Origin／路径检查），为每个来源提供界面，/api/ 交给本地音乐
  http.rs                  共用的 HTTP 部分：响应、JSON 正文、媒体类型、单段 Range 的文件流（AllowedFile）
  media.rs、media/windows_media.rs
                           共用：系统媒体会话（GSMTC）的读取与控制，按应用标识判断来源属于哪个播放器（player_of），
                           并按那个播放器的模块显示它（player_source）
  local_music/data/        library.rs、metadata.rs、online.rs
  local_music/connector/   api.rs（本地音乐的 /api/ 路由：曲库、扫描、设置、规则、在线资料、foobar2000、音频与封面）
  netease_music/           mod.rs（标识 netease 与名称 网易云音乐）
  netease_music/data/      queue.rs（playingList）、playlists.rs（webdb.dat，只读）
  netease_music/connector/ mod.rs（按应用标识识别）、window.rs（没有媒体会话时的窗口标题与全局媒体键）、debug_port.rs（127.0.0.1:9233）
  qq_music/                mod.rs（标识 qqmusic 与名称 QQ音乐）、data/mod.rs（now_playing：会话的当前曲目，只在内存中）、
                           connector/mod.rs（只按完整的应用标识 QQMusic.exe 识别）
```

依赖规则：

- 场景、界面和三维代码（`src/` 下其余文件）只通过 `music-app.ts` 与 `music-sources.ts` 使用来源模块；`song-list.ts` 只用共用的 `external_player/player-track.ts` 类型。
- `local_music` 只使用核心的数据类型与工具。`netease_music` 与 `qq_music` 使用核心和 `external_player`，彼此不引用，也不引用 `local_music`。`external_player` 只使用核心，不引用任何来源模块。
- 引入写到具体文件，不使用 `index.ts` 或目录引入：检查脚本的 TypeScript 加载器只解析文件。
- 网易云的会话（`netease_music/connector/session.ts`）通过显式的宿主接口 `NeteaseSessionHost` 使用应用：专辑架的记录与选中项、能否跟随、移动选中项、重绘、快速重读和提示。它不接触页面元素；应用不直接读取网易云，只调用会话。
- Rust：`local_music` 不使用 `media`、`netease_music`、`qq_music` 与页面服务 `app_server`（只用共用的 `http`）；页面服务 `app_server.rs`、`http.rs` 不使用任何播放器模块；`netease_music` 与 `qq_music` 可以使用 `media` 的类型（网易云的窗口标题回退还用它的 Windows 错误说明 `win_error`）；`media` 只在 `player_of`、`player_source` 和网易云的窗口标题回退处引用来源模块。`#[tauri::command]` 包装留在 `main.rs`（命令只能在定义它的 crate 中注册）。
- 原有公开路径保留：`rhine_music::library`、`metadata`、`online` 是 `local_music` 下对应模块的别名，供 `main.rs`、测试与元数据对照检查使用；`library::AllowedFile` 与 `library::mime` 是 `http` 中同名项的别名。页面服务是 `rhine_music::app_server`（原 `rhine_music::server`，2026-10-06 拆分后不再是本地音乐的模块）。
- 不随目录改变：Tauri 命令名、权限标识（`permissions/music.toml`、`capabilities/desktop.json`）、偏好键 `rhine-music-preferences` 及其各项（2026-10-06 新增 `playerLink`、开场动画开关 `intro` 与当前来源 `source`；同日新增的 `playerMode` 随取消模式由 `source` 取代，旧值仍被读取并迁移）、记录编号前缀（`external:`、`netease-track:`、`netease-list:`、`netease-lane:`）、`/api/*` 路由和媒体快照的字段（快照只新增了 QQ 音乐的 `player: "qqmusic"`，以及 2026-10-06 记住来源用的会话应用标识 `app`）。
- 仍在原处：Node 旧入口（`scripts/music-server.mjs`、`music-library.mjs`、`album-introductions.mjs`、`launch-music.mjs`，按作用属于本地音乐）、所有检查脚本、CSS 和权限文件。界面服务与本地音乐路由已于 2026-10-06 拆开（`app_server.rs` 与 `local_music/connector/api.rs`）。
- 这些规则由 `check:media` 检查（`scripts/check-external-media.mjs` 的模块依赖测试）：前端按每个引入的文件判断它属于哪个模块，并要求引入写到具体文件；Rust 检查各来源文件夹不使用其他来源与页面服务，页面服务不使用播放器模块，并限定共用的 `media` 只用 QQ 音乐来标记和命名它的会话，`media/windows_media.rs` 不提 QQ 音乐。

QQ 音乐只用它发布的系统媒体会话（用户 2026-10-06 的要求）：Rust 的 `qq_music::connector::is_app` 只认完整的应用标识 `QQMusic.exe`，`media::player_of` 把它的会话标为 `player: "qqmusic"`，`media::player_source` 交给 `qq_music::data::now_playing` 以“QQ音乐”命名，其余字段与控制能力保持会话自己的读数；前端 `music-sources.ts` 的 `playerMediaPort` 同样按 `qq_music` 的模块显示它。连接后是只有当前曲目的来源：没有播放队列、歌单分列、选歌场景和全局媒体键，控制只用会话允许的那些。用户选择过它之前不自动连接（选择后它是记住的来源，见下），不替换用户选择的播放器，别的来源消失时也不换成它；不读取它的文件、数据库、端口、COM 接口、窗口标题或进程内存。范围与核对见 [播放器连接说明](../PLAYERS.md)。

网易云自己的程序的系统媒体会话同样由它的模块命名（用户 2026-10-06：“show 网易云音乐 instead”）：应用标识正是 `cloudmusic.exe` 时（`netease_music::connector::is_program`），`media::player_source` 写 `netease_music::NAME`，前端的 `NETEASE_PLAYER.show` 按同一条件改写，都写“网易云音乐”。其他被 `is_app` 认作网易云的会话只加标记、不改名；窗口标题方式在“播放器”面板与状态中仍写“网易云音乐（窗口标题）”。

本地音乐是一个主文件夹（用户 2026-10-06：“Local music means choosing a main folder, and each playlist will be a subfolder.”）：Rust 的 `local_music::data::library` 只扫描、显示、提供第一个保存的目录（`Store::main_folder`、`in_library`），按专辑记录建索引（封面、介绍、在线资料仍属于专辑记录），快照的 `playlists` 把歌曲按主文件夹的直接子文件夹分成歌单（`playlists`，路径逐级自然排序 `path_cmp`），并给出歌曲自己的 `album`／`year` 与 QQ 音乐加密下载的数量 `encrypted`；Node 旧服务 `scripts/music-library.mjs` 按同一规则实现（`folderPlaylists`、`naturalCompare`），`check-desktop-contract` 比较两者。前端 `local_music/data/playlists.ts` 把歌单变成专辑架的列、每首歌一个盒子（`playlistShelf`），给出选歌场景的列表（`playlistSongs`）、播放器的队列（`playlistQueue`）和专辑介绍是否适用（`introductionFits`）；`music-app.ts` 只用这些函数，选中、播放、详情和选歌场景的对象都是歌曲。原生命令 `choose_music_folders` 名称与权限不变，改为单选。

记住连上的播放器（用户 2026-10-06 的要求）：`external_player/external-media.ts` 的 `ExternalMediaConnection` 记住它连上的播放器（`SourceLink`：已知播放器的模块编号，或会话的应用标识与名称），每次变化时通过 `remember` 告诉应用；`music-sources.ts` 的 `playerLinks` 把偏好里保存的 `playerLink`（经 `readSourceLink` 检查）、已知的播放器和网易云这个从没连上过时的默认连接交给它；`music-app.ts` 把记住的播放器和当前来源（`source`）随其他偏好保存，经 `save_preferences` 写入 `data/preferences.json`。`main.rs` 的 `opens_player` 在启动时读取这两项（旧版本的 `playerMode` 在页面改写之前同样读取），决定打开播放器（`?source=player`）还是本地音乐；没有启动参数。`remembers_source` 与 `readSourceLink` 接受相同的值，`check:media` 对照两边。快照里系统媒体会话的应用标识（`app`）由 `media/windows_media.rs` 填写，网易云的窗口标题回退没有应用标识，按模块记住。

一个应用、一个当前来源（用户 2026-10-06：“let's delete the concept of skin mode or local music mode, now we only have the different concept”）：`music-app.ts` 在载入时由地址决定当前来源（`pageSource`），整页只显示这一个来源。播放器为当前来源时创建 `ExternalMediaConnection`（`externalMedia`），不创建本地 MusicPlayer；本地音乐为当前来源时创建本地播放器，并在“播放器”面板打开期间另用一个同样设置的连接（`playerChooser`）列出播放器，用户选中一个、或默认连接连上一个时调用 `switchSource`。`switchSource` 先停止并释放本地播放器，把 `source` 写入偏好并等待写入 `data/preferences.json`，在 `sessionStorage` 中留下一次性的切换信息（`markSourceSwitch`：是否重开“播放器”面板、用户选中的会话编号），再载入另一个来源的地址（`sourceAddress`）。新页面载入时取走这条信息（`takeSourceSwitch`，只用一次）：不启动开场动画（走与 `?scene=archive` 相同的路径），载入遮罩留在页眉与面板之下（`data-switching`），需要时立即重开面板，并在第一次读取后连接交来的会话。在播放器之间更换仍在同一页面完成。


## 2026-11-15 来源入口与详情切换

`music-app.ts` 的 `sourceButtons` 现在只提供当前来源按钮，`setSourceMenu` 管理小型列表；播放器设置统一由设置的 `source` 页承载，来源列表在开关之后，独立播放器面板和它的关于页不再显示。旧 `sources` 动作只作为内部入口转到当前来源设置。本地音乐下，`playerChooser.refresh(false)` 只发现会话，选中一项才切换并保存；已经以播放器为当前来源时，原有默认连接与重连不变。切换时的单次 `panel` 信息继续表示在新来源上保持设置打开。

详情内切换采用 `MusicPresentation` 的 `switchTogether` 通道：当详情已显示，文字退场、盒子移动与新文字进入在同一轮执行；`switchingTogether` 期间文字更新继续，不等相机到位。旧文字副本只保留一个且不可交互；场景准备完成时不重复入场。搜索、首次打开与详情／选歌场景之间切换继续沿用原来的路线。


同日追加：详情的 `#detail-copy` 只装标题与歌曲资料，退场副本仅覆盖这一部分。`writeSongDetailHead` 持有与专辑架相同的数字滚动控制器，`ensureDetailBody` 按 local／queue／live 类型复用播放控制、进度和歌词节点。页眉歌名通过 `headerPlayingTarget` 与 `showPlayingDetail` 只做定位和详情跳转，不调用播放请求；未完成的跳转由主循环继续处理，Esc 清除。


窗口按钮由 `window-frame.ts` 提供，`.window-controls-slot` 在页眉末尾预留宽度，`music-app.ts/fitChrome` 将位置交给独立顶层 `.window-bar` 中的按钮；页面面板与开场的 inert 不影响它们。全屏入口共用 `toggleWindowFullscreen`，通过 Tauri 查询／切换实际窗口全屏，新增的能力仅为 `allow-is-fullscreen` 和 `allow-set-fullscreen`。


跨歌单进入详情的修正：`scene.relayout` 的行变化与列变化一样整体改换坐标，同时移动 rail、shoulder、coordinateOrigin、返回副本及波纹，不再以 `relayoutRows` 单独补偿选中盒的 Z。`NeteaseSession.refreshQueue` 在已有队列且自己发出的歌单播放请求尚未超过 15 秒时，忽略中间的 missing／空队列，不改变 stamp；其余清空、退出和关闭开关语义保持。


两侧歌单名称：`lanePlaces` 缓存 `LaneLabelPlane` 的四角坐标；`laneCameraSlots` 只在镜头入场／返回且文字可见时，用当前相机投影并以 `anchorLaneMatrix` 保留原屏幕锚点。`LaneNameLayer` 继续使用原字号与宽度缓存，无逐帧文字测量；选中列的大标题不走此路径。


场景导航统一放在页眉下方的 `#scene-nav`，由 `music-app.ts/syncSceneNavigation` 按当前／待进入场景、来源能力和快捷键更新；状态未变时不重写。`SongListView` 不再持有详情跳转按钮及其定位测量。`lane-names.ts` 将导航作为独立避让区域观察，返回项用 visibility 隐藏以保持区域稳定。


发布前最终布局：`#scene-nav` 移入 `.music-identity` 与标志并排，`fitChrome` 使用整组标题栏左侧宽度计算右侧播放区；`#go-current` 独立放在左侧。`lane-names.ts` 将标题栏整条和这个返回按钮分别作为避让区域。


最终 B 方案：`#scene-nav` 放回页眉下方左侧，当前场景按钮通过 aria-current 对应的 CSS 隐藏，保留另外两个入口和键位提示；`#go-current` 同组排列并用 visibility 按需隐藏。`lane-names.ts` 避开整组导航。顶部横排仅为比较方案，未用于最终发布。


## v1.0.0 支持范围与搜索过渡

QQ 已停止支持。保留 QQ 模块作为旧身份识别，应用来源端口与原生枚举均过滤 QQ；旧连接回到本地音乐，`playerLink` 清空，不自动改连网易云。原生另保留包括 QQ 在内的会话存在标记，仅用于阻止冲突的全局媒体键。

搜索结果复用 `requestPlay` 立即播放；`MusicPresentation.search` 和 `ArchiveScene.travelMusicAlbum` 保持当前页镜头角度，按屏幕位移联动旧盒子回落与目标盒子抽出；目标进入可见区域后才开始抽出，播放列表排列先收拢再展开，同列表直接使用当前页切歌。普通上一首／下一首和 Esc 路线保留。


## 2026-11-16 · v1.0.0

`search-motion.ts` 只对进出场盒子的屏幕投影判断可见性和速度；`scene.ts` 保持原页面镜头，并在目标可见后开始抽出，避免离屏提前抬起。运动速度有上下限，未增加整库遍历或原生图形依赖。`music-app.ts` 的详情播放控制与时间线共享一行，设置页合并动效与画质；DLSS／帧生成按用户决定不实现，继续使用 Three.js WebGLRenderer。


## 2026-12-22 · 渲染管线

`src/render/` 是三个音乐场景的渲染管线：`music-pipeline.ts` 决定每帧的绘制步骤与次序，`case-materials.ts` 是玻璃、金属、封面与地面的着色器，`case-geometry.ts` 把盒子的玻璃部件合成一个几何体，`post.ts` 是遮蔽、景深与输出。`scene.ts` 只通过 `MusicPipeline` 使用它（`renderFrame`、`precompile`、`setQuality`、`resize`），仍负责场景、动画、剔除与由近到远的排序。`bench.ts` 只在地址带 `?bench` 时载入。原版入口与 `?render=classic` 使用 `EffectComposer`。

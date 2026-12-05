//! Mac NetEase only: AppKit discovers and politely terminates the exact bundle;
//! loopback CDP reads allowlisted display fields and dispatches the player's own actions.
//! No AppleScript, accessibility permission, global media keys, private files or account data.
use super::debug_port;
use crate::media::{Action, Capabilities, Snapshot, Source};
use objc2::rc::{autoreleasepool, Retained};
use objc2_app_kit::{NSRunningApplication, NSWorkspace};
use objc2_foundation::NSString;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, process::Command, sync::Mutex, time::{Duration, Instant}};

const BUNDLE: &str = "com.netease.163music";
static RESTART: Mutex<()> = Mutex::new(());
const NOW_PLAYING: &str = include_str!("macos-now-playing.js");
const CONTROL: &str = include_str!("macos-control.js");

fn running() -> Result<Option<Retained<NSRunningApplication>>, String> {
    let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(BUNDLE));
    if apps.len() > 1 { return Err("发现多个网易云进程，请先只保留一个网易云窗口".into()); }
    Ok(apps.firstObject())
}
fn source_id(app: &NSRunningApplication) -> String {
    format!("netease-macos:{}", app.processIdentifier())
}

pub fn snapshot(known: &HashMap<String, u64>) -> Result<Snapshot, String> {
    autoreleasepool(|_| {
        let Some(app) = running()? else { return Ok(Snapshot::default()); };
        let id = source_id(&app);
        let value = debug_port::macos_evaluate(NOW_PLAYING, false)?;
        let mut source = map_source(id, value.as_ref())?;
        if source.cover_rev != 0 && known.get(&source.id) == Some(&source.cover_rev) {
            source.cover_url = None;
        }
        Ok(Snapshot { sources: vec![source], warning: None })
    })
}

fn map_source(id: String, value: Option<&Value>) -> Result<Source, String> {
    use crate::netease_music::data::queue::{cover, text};
    if value.is_some_and(|v| v.get("store") != Some(&Value::Bool(true))) {
        return Err("网易云播放接口尚未就绪，或此版本不兼容；请稍后重试".into());
    }
    let value = value.unwrap_or(&Value::Null);
    let ready = value.get("store") == Some(&Value::Bool(true));
    let playback = match value.get("state").and_then(Value::as_i64) {
        Some(2) => "playing", Some(1) => "paused", _ => "stopped",
    };
    let loaded = value.get("hasTrack") == Some(&Value::Bool(true));
    let ordinary = matches!(value.get("mode").and_then(Value::as_str),
        Some("playOrder" | "playCycle" | "playRandom" | "playOneCycle"));
    let cover_url = value.get("cover").and_then(Value::as_str).and_then(cover);
    let cover_rev = cover_url.as_ref().map(|url| {
        let hash = Sha256::digest(url.as_bytes());
        (u64::from_le_bytes(hash[..8].try_into().unwrap()) & ((1_u64 << 53) - 1)).max(1)
    }).unwrap_or(0);
    let seconds = |key| value.get(key).and_then(Value::as_f64).filter(|s| s.is_finite() && *s >= 0.0 && *s <= 86400.0);
    Ok(Source {
        id, name: crate::netease_music::NAME.into(), kind: "native".into(),
        title: text(value.get("title")), artist: text(value.get("artist")), album: text(value.get("album")),
        cover_url, cover_rev, playback: if ready { playback } else { "unknown" }.into(),
        position: seconds("position"), duration: seconds("duration"),
        capabilities: Capabilities { toggle: ready && loaded, previous: ready && loaded && ordinary,
            next: ready && loaded && ordinary, stop: false, seek: false },
        warning: (!ready).then(|| "网易云未开启调试端口，请在设置 → 当前来源中点“重启网易云并连接”".into()),
        player: Some("netease".into()), app: Some(BUNDLE.into()),
    })
}

pub fn control(id: &str, action: Action, _position: Option<f64>) -> Result<(), String> {
    let command = match action {
        Action::Toggle => "toggle", Action::Previous => "previous", Action::Next => "next",
        _ => return Err("此操作未提供；调整进度请使用当前歌曲的进度条".into()),
    };
    autoreleasepool(|_| {
        let app = running()?.ok_or("网易云已退出，请重新连接")?;
        if id != source_id(&app) { return Err("网易云会话已变化，请重新连接".into()); }
        let body = format!("const action = '{}';{CONTROL}", command);
        match debug_port::macos_evaluate(&body, true)?.as_ref().and_then(Value::as_str) {
            Some("sent") => Ok(()),
            Some("special") => Err("私人 FM 或特殊模式请在网易云中切歌".into()),
            Some("empty") => Err("网易云尚未载入歌曲".into()),
            _ => Err("网易云播放接口未就绪".into()),
        }
    })
}

/// Only called after the user's explicit confirmation. Never force-kills a process.
pub fn restart() -> Result<(), String> {
    let _guard = RESTART.try_lock().map_err(|_| "网易云正在重新启动，请稍候")?;
    autoreleasepool(|_| {
        let app = running()?;
        // Resolve the running app's bundle first, otherwise ask Launch Services.
        let url = app.as_ref().and_then(|app| app.bundleURL())
            .or_else(|| NSWorkspace::sharedWorkspace().URLForApplicationWithBundleIdentifier(&NSString::from_str(BUNDLE)))
            .ok_or("没有找到网易云音乐，请先安装并打开一次")?;
        let path = url.path().ok_or("无法确定网易云应用位置")?.to_string();
        if let Some(app) = app {
            if !app.terminate() { return Err("网易云没有接受退出请求，请先在网易云中退出".into()); }
            let deadline = Instant::now() + Duration::from_secs(10);
            while running()?.is_some() {
                if Instant::now() >= deadline {
                    return Err("网易云尚未退出，请处理它的确认窗口后再连接；未强制结束进程".into());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        // Refuse to start if an unrelated program holds the fixed port.
        let probe = std::net::TcpListener::bind(("127.0.0.1", debug_port::PORT))
            .map_err(|_| "9233 端口仍被占用，未启动新的网易云进程")?;
        drop(probe);
        let status = Command::new("/usr/bin/open").args(["-a", &path, "--args",
            "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9233"]).status()
            .map_err(|_| "无法启动网易云")?;
        if !status.success() { return Err("网易云启动失败".into()); }
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if running()?.is_some() && debug_port::state().is_ok_and(|s| s.available) {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Err("网易云已启动，但调试接口尚未就绪；请稍后刷新来源，此版本也可能不支持调试参数".into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn unavailable_port_is_discovered_but_never_controllable() {
        let source = map_source("netease-macos:1".into(), None).unwrap();
        assert_eq!(source.playback, "unknown");
        assert!(!source.capabilities.toggle && !source.capabilities.next);
        assert!(source.warning.is_some());
        assert!(map_source("id".into(), Some(&json!({"store":false}))).is_err());
    }
    #[test]
    fn source_maps_only_valid_display_fields_and_disables_special_mode_skips() {
        let v = json!({"store":true,"hasTrack":true,"state":1,"mode":"playFm","title":"Example",
            "artist":"Artist","album":"Album","cover":"file:///private/secret","position":-1,"duration":999999});
        let source = map_source("id".into(), Some(&v)).unwrap();
        assert_eq!(source.title, "Example");
        assert_eq!(source.playback, "paused");
        assert!(source.capabilities.toggle && !source.capabilities.next);
        assert!(source.cover_url.is_none() && source.position.is_none() && source.duration.is_none());
    }
}

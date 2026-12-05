//! Bounded local technical diagnostics. No free-form strings or music/user data.
use serde::{Deserialize, Serialize};
use std::{fs::{self, OpenOptions}, io::Write, path::Path, sync::Mutex};

const LIMIT: u64 = 64 * 1024;
static WRITER: Mutex<()> = Mutex::new(());
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    PageLoadStart, PageLoadFinish, PageReady, SourceGap, SourceRecovered, SourceAbsent,
    RebuildStart, RebuildFailed, RebuildRecovered, LibraryEmpty, WebglLost, WebglRestored, ResourceSample,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Scene { Archive, Detail, Song, Transition, Unknown }
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub event: Event,
    pub scene: Scene,
    #[serde(default)]
    pub uptime_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub textures: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub geometries: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub programs: Option<u32>,
}
impl Record {
    pub fn page(finished: bool) -> Self {
        Self { event: if finished { Event::PageLoadFinish } else { Event::PageLoadStart },
            scene: Scene::Unknown, uptime_ms: 0, textures: None, geometries: None, programs: None }
    }
}
pub fn append(directory: &Path, record: &Record) -> Result<(), String> {
    let _lock = WRITER.lock().map_err(|_| "诊断记录锁不可用")?;
    let current = directory.join("runtime-events.jsonl");
    let previous = directory.join("runtime-events.previous.jsonl");
    for path in [&current, &previous] {
        match fs::symlink_metadata(path) {
            Ok(meta) if !meta.file_type().is_file() => return Err("诊断目标不是普通文件".into()),
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err("无法检查诊断文件".into()),
            _ => {}
        }
    }
    let mut bytes = serde_json::to_vec(&serde_json::json!({
        "at": chrono::Utc::now().to_rfc3339(), "process": std::process::id(), "record": record
    })).map_err(|_| "诊断格式错误")?;
    bytes.push(b'\n');
    if fs::metadata(&current).map_or(0, |m| m.len()) + bytes.len() as u64 > LIMIT {
        if previous.exists() { fs::remove_file(&previous).map_err(|_| "无法轮换诊断文件")?; }
        fs::rename(&current, &previous).map_err(|_| "无法轮换诊断文件")?;
    }
    OpenOptions::new().create(true).append(true).open(current)
        .and_then(|mut file| file.write_all(&bytes)).map_err(|_| "无法写入诊断文件".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diagnostic_schema_cannot_store_private_text() {
        for text in [
            r#"{"event":"page_ready","scene":"detail","title":"private"}"#,
            r#"{"event":"private song","scene":"detail"}"#,
            r#"{"event":"page_ready","scene":"private playlist"}"#,
            r#"{"event":"page_ready","scene":"detail","textures":-1}"#,
        ] { assert!(serde_json::from_str::<Record>(text).is_err()); }
    }
    #[test]
    fn files_rotate_and_remain_bounded_without_touching_preferences() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("preferences.json"), b"preserve").unwrap();
        for _ in 0..1200 { append(dir.path(), &Record::page(false)).unwrap(); }
        for name in ["runtime-events.jsonl","runtime-events.previous.jsonl"] {
            let bytes = fs::read(dir.path().join(name)).unwrap();
            assert!(bytes.len() as u64 <= LIMIT);
            for line in bytes.split(|b| *b == b'\n').filter(|line| !line.is_empty()) {
                let value: serde_json::Value = serde_json::from_slice(line).unwrap();
                assert!(value.get("record").is_some());
            }
        }
        assert_eq!(fs::read(dir.path().join("preferences.json")).unwrap(), b"preserve");
    }
}

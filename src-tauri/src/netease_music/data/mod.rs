//! Queue display fields for the selected NetEase source, plus the user's created playlists
//! while playlist columns are enabled. Mac combines live projections and read-only song cache.
//! Nothing is written, cached or logged.
pub mod playlists;
pub mod queue;
#[cfg(target_os = "macos")]
mod macos_queue;

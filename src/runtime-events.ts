/** Technical diagnostics only. No names, IDs, paths, URLs, lyrics, or error text. */
export type RuntimeEvent =
  | "page_ready" | "source_gap" | "source_recovered" | "source_absent"
  | "rebuild_start" | "rebuild_failed" | "rebuild_recovered" | "library_empty"
  | "webgl_lost" | "webgl_restored" | "resource_sample";
export type RuntimeScene = "archive" | "detail" | "song" | "transition" | "unknown";
export interface ResourceCounts { textures?: number; geometries?: number; programs?: number }

export function recordRuntimeEvent(event: RuntimeEvent, scene: RuntimeScene = "unknown", counts: ResourceCounts = {}) {
  if (!window.__RHINE_DESKTOP__ || !window.__TAURI__) return;
  // Native side accepts exactly this bounded schema and rotates two small files.
  void window.__TAURI__.core.invoke("record_runtime_event", {
    record: { event, scene, uptimeMs: Math.floor(performance.now()), ...counts },
  }).catch(() => {}); // Diagnostics must never disrupt the player or retry recursively.
}

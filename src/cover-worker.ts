/// <reference lib="webworker" />
// Paints covers and builds their mip chains off the main thread. One job at a
// time; prints (priority) jump the queue, and queued jobs can be cancelled
// when the shelf has already moved on.
import { coverMipmaps } from "./cover-mipmaps.ts";
import { paintCoverArt } from "./cover-paint.ts";
import { coverTint } from "./cover-tint.ts";
import type { CoverJob, CoverReply } from "./cover-tiles.ts";

type Decoded = { bitmap: ImageBitmap; width: number; height: number; bytes: number };
const scope = self as unknown as DedicatedWorkerGlobalScope;
const queue: CoverJob[] = [];
// Keep a small, byte-bounded in-memory cache of compressed cover bytes (no GPU
// surface backing, no disk storage) so revisiting playlists/songs decodes locally
// instead of re-fetching, while tightening the uncompressed ImageBitmap cache.
const MAX_BLOB_BYTES = 10 * 1024 * 1024;
const MAX_BLOB_ENTRY = 256 * 1024;
const MAX_BLOB_ITEMS = 1024;
const MAX_DECODED_BYTES = 8 * 1024 * 1024;
const MAX_DECODED_ITEMS = 8;
const PREFETCH_LIMIT = 6;
const blobs = new Map<string, Blob>();
let blobBytes = 0;
const inflightFetches = new Map<string, Promise<Blob | undefined>>();
const decoded = new Map<string, Promise<Decoded | undefined>>();
let decodedBytes = 0;
let busy = false;
// Jobs are serial. One reusable canvas avoids accumulating detached WebKit image
// buffers while waiting for GC; its backing store is released after each paint.
const paintCanvas = new OffscreenCanvas(0, 0);

function cacheKey(url: string) {
  return url.replace(/^https:\/\/p\d+\.music\.126\.net\//i, "https://music.126.net/");
}

function rememberBlob(key: string, blob: Blob) {
  const size = typeof blob?.size === "number" ? blob.size : 0;
  if (size <= 0 || size > MAX_BLOB_ENTRY) return;
  const existing = blobs.get(key);
  if (existing) {
    blobBytes -= existing.size;
    blobs.delete(key);
  }
  blobs.set(key, blob);
  blobBytes += size;
  while (blobs.size > MAX_BLOB_ITEMS || blobBytes > MAX_BLOB_BYTES) {
    const [oldestKey, oldestBlob] = blobs.entries().next().value!;
    if (oldestKey === key) break;
    blobs.delete(oldestKey);
    blobBytes -= oldestBlob.size;
  }
}

function fetchBlob(url: string): Promise<Blob | undefined> {
  const key = cacheKey(url);
  const cached = blobs.get(key);
  if (cached) {
    blobs.delete(key);
    blobs.set(key, cached);
    return Promise.resolve(cached);
  }
  let pending = inflightFetches.get(key);
  if (!pending) {
    pending = (async () => {
      const response = await fetch(url);
      if (!response.ok) return undefined;
      const blob = await response.blob();
      rememberBlob(key, blob);
      return blob;
    })()
      .catch(() => undefined)
      .finally(() => {
        inflightFetches.delete(key);
        prefetchQueued();
      });
    inflightFetches.set(key, pending);
  }
  return pending;
}

function prefetchQueued() {
  if (!queue.length || inflightFetches.size >= PREFETCH_LIMIT) return;
  const ordered = queue
    .filter((job) => job.url && !blobs.has(cacheKey(job.url)) && !inflightFetches.has(cacheKey(job.url)))
    .sort((a, b) => (a.priority ? -1 : 0) - (b.priority ? -1 : 0) || (a.rank ?? Infinity) - (b.rank ?? Infinity));
  for (const job of ordered) {
    if (inflightFetches.size >= PREFETCH_LIMIT) break;
    void fetchBlob(job.url!);
  }
}

function evictDecoded(keepKey: string) {
  while (decoded.size > MAX_DECODED_ITEMS || decodedBytes > MAX_DECODED_BYTES) {
    let victim: [string, Promise<Decoded | undefined>] | undefined;
    for (const entry of decoded) {
      if (entry[0] !== keepKey) { victim = entry; break; }
    }
    if (!victim) break;
    decoded.delete(victim[0]);
    void victim[1].then((image) => {
      if (!image) return;
      decodedBytes = Math.max(0, decodedBytes - image.bytes);
      image.bitmap.close();
    });
  }
}

function decode(url: string) {
  const key = cacheKey(url);
  let pending = decoded.get(key);
  if (pending) {
    decoded.delete(key);
    decoded.set(key, pending);
    return pending;
  }
  if (!pending) {
    pending = (async () => {
      const blob = await fetchBlob(url);
      if (!blob) {
        decoded.delete(key);
        return undefined;
      }
      const full = await createImageBitmap(blob);
      const { width, height } = full;
      // Retain bounded thumbnails, not decoded multi-megapixel source art.
      const scale = Math.min(1, 1024 / Math.max(width, height));
      if (scale === 1) {
        const bytes = width * height * 4;
        decodedBytes += bytes;
        evictDecoded(key);
        return { bitmap: full, width, height, bytes };
      }
      try {
        const resizeWidth = Math.max(1, Math.round(width * scale));
        const resizeHeight = Math.max(1, Math.round(height * scale));
        const bitmap = await createImageBitmap(full, {
          resizeWidth,
          resizeHeight,
          resizeQuality: "high",
        });
        const bytes = resizeWidth * resizeHeight * 4;
        decodedBytes += bytes;
        evictDecoded(key);
        return { bitmap, width, height, bytes };
      } finally { full.close(); }
    })().catch(() => {
      decoded.delete(key);
      return undefined;
    });
    decoded.set(key, pending);
    evictDecoded(key);
  }
  return pending;
}

function takeNext(): CoverJob {
  let best = 0;
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].priority) return queue.splice(i, 1)[0];
    if ((queue[i].rank ?? Infinity) < (queue[best].rank ?? Infinity)) best = i;
  }
  return queue.splice(best, 1)[0];
}

async function paint(job: CoverJob): Promise<CoverReply> {
  const canvas = paintCanvas;
  try {
    const image = (job.url ? await decode(job.url) : undefined) ?? (job.fallbackUrl ? await decode(job.fallbackUrl) : undefined);
    canvas.width = canvas.height = job.size;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const scale = paintCoverArt(context, job.size, {
      image: image && { source: image.bitmap, width: image.width, height: image.height },
      title: job.title,
      external: job.external,
    });
    const levels = coverMipmaps(context.getImageData(0, 0, job.size, job.size).data, job.size);
    return { id: job.id, levels, scale, tint: image ? coverTint(levels) : undefined };
  } finally {
    // Pixel arrays returned above are independent copies, not canvas storage.
    canvas.width = canvas.height = 0;
  }
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    prefetchQueued();
    const job = takeNext();
    try {
      const reply = await paint(job);
      if ("levels" in reply) scope.postMessage(reply, reply.levels.map((level) => level.data.buffer));
    } catch (error) {
      scope.postMessage({ id: job.id, error: String(error) } satisfies CoverReply);
    }
  }
  busy = false;
}

scope.onmessage = (event: MessageEvent<CoverJob | { cancel: number }>) => {
  const message = event.data;
  if ("cancel" in message) {
    const index = queue.findIndex((job) => job.id === message.cancel);
    if (index >= 0) queue.splice(index, 1);
    return;
  }
  if (message.priority) queue.unshift(message);
  else queue.push(message);
  prefetchQueued();
  void pump();
};

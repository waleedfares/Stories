import { useEffect, useState } from "react"
import type { BundleMenuItem } from "./useSplitMenu"
import { logError } from "../lib/logger"

function detectMime(slice: ArrayBuffer): string {
  const u8 = new Uint8Array(slice)
  if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
    const brand = String.fromCharCode(u8[8], u8[9], u8[10], u8[11])
    if (brand === "avif" || brand === "avis" || brand === "mif1") return "image/avif"
  }
  if (u8.length >= 4 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return "image/webp"
  if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xd8) return "image/jpeg"
  if (u8.length >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return "image/png"
  return "image/avif"
}

export interface UseCategoryImagesState {
  imageUrls: Map<string, string>
  isLoading: boolean
  error: string | null
}

/**
 * Module-level LRU cache of parsed image shards.
 *
 * Keyed by `${catId}|${shardPath}` — the shardPath contains the content hash
 * (e.g. `images/pizza-2d520b37.bin`), so republished images (new hash in
 * menu-meta.json) produce a new key and stale blobs can never be served.
 *
 * Capped at MAX_CACHED_SHARDS entries; evicted entries have their Blob URLs
 * revoked to bound memory during extended sessions. The currently displayed
 * shard map is always touched to most-recently-used before it is shown, so
 * live images are never revoked by eviction.
 */
const MAX_CACHED_SHARDS = 4
const shardBlobCache = new Map<string, Map<string, string>>()

function cacheKey(catId: string, shardPath: string): string {
  return `${catId}|${shardPath}`
}

/** Insert/touch a shard map as most-recently-used and revoke+drop entries beyond the cap. */
function touchCache(key: string, map: Map<string, string>): void {
  // Map preserves insertion order: delete + set moves the key to the tail (MRU).
  shardBlobCache.delete(key)
  shardBlobCache.set(key, map)
  while (shardBlobCache.size > MAX_CACHED_SHARDS) {
    const oldestKey = shardBlobCache.keys().next().value
    if (oldestKey === undefined) break
    const evicted = shardBlobCache.get(oldestKey)
    shardBlobCache.delete(oldestKey)
    if (evicted) {
      for (const url of evicted.values()) {
        try { URL.revokeObjectURL(url) } catch {}
      }
    }
  }
}

/**
 * Per-category shard loader — fetches only active category's images.
 * Uses module-level shardBlobCache to avoid refetching previously visited categories.
 * Shards are `images/<catId>-<hash>.bin` from `menu-meta.json` shards map.
 */
export function useCategoryImages(
  activeCatId: string | null | undefined,
  rawMenu: BundleMenuItem[],
  shards: Record<string, string> | undefined,
): UseCategoryImagesState {
  const [imageUrls, setImageUrls] = useState<Map<string, string>>(() => {
    // Seed from the LRU cache on mount so a remount doesn't flash the shimmer.
    if (activeCatId && shards) {
      const shardPath = shards[activeCatId]
      if (shardPath) {
        const cached = shardBlobCache.get(cacheKey(activeCatId, shardPath))
        if (cached) return cached
      }
    }
    return new Map()
  })
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const r2Public = (import.meta.env as unknown as { VITE_R2_PUBLIC_URL?: string }).VITE_R2_PUBLIC_URL?.replace(/\/+$/, "") ?? ""

  useEffect(() => {
    let cancelled = false

    if (!activeCatId || !shards || !rawMenu.length) {
      setImageUrls(new Map())
      setIsLoading(false)
      setError(null)
      return
    }

    const shardPath = shards[activeCatId]
    if (!shardPath) {
      // No shard for this category (maybe no images)
      setImageUrls(new Map())
      setIsLoading(false)
      setError(null)
      return
    }

    // Cache key includes the shard path (content hash) — republished shards
    // produce a new key, so stale images are invalidated immediately.
    const key = cacheKey(activeCatId, shardPath)

    // Fast-path: in-memory cache hit (kept BELOW shardPath resolution so the
    // key can include the hash)
    const cached = shardBlobCache.get(key)
    if (cached) {
      touchCache(key, cached)
      setImageUrls(cached)
      setIsLoading(false)
      setError(null)
      return
    }

    const shardUrl = shardPath.startsWith("http")
      ? shardPath
      : r2Public
        ? `${r2Public}/${shardPath.replace(/^\/+/, "")}`
        : `/${shardPath.replace(/^\/+/, "")}`

    // Only items of active category that have image data
    const needed = rawMenu.filter((m) => m.category === activeCatId && m.imageLength > 0)
    if (needed.length === 0) {
      setImageUrls(new Map())
      setIsLoading(false)
      setError(null)
      return
    }

    setImageUrls(new Map())
    setIsLoading(true)
    setError(null)

    async function load() {
      try {
        const res = await fetch(shardUrl, {
          headers: { Accept: "application/octet-stream" },
        })
        if (!res.ok) throw new Error(`shard ${res.status}`)
        const buf = await res.arrayBuffer()
        if (cancelled) return
        if (buf.byteLength < 10) throw new Error(`shard too small ${buf.byteLength}`)

        const map = new Map<string, string>()
        for (const item of needed) {
          const start = item.imageOffset
          const end = start + item.imageLength
          if (start < 0 || end > buf.byteLength || item.imageLength === 0) {
            logError(new Error(`shard bounds overflow ${item.id} ${start}+${item.imageLength} > ${buf.byteLength}`), "category-images")
            continue
          }
          const slice = buf.slice(start, end)
          const mime = detectMime(slice)
          const url = URL.createObjectURL(new Blob([slice], { type: mime }))
          map.set(item.id, url)
        }

        // Commit to the LRU cache — evicts the oldest shard beyond the cap,
        // revoking its Blob URLs. The committed/displayed map is touched to
        // MRU, so live images can never be revoked by eviction.
        touchCache(key, map)

        if (cancelled) return

        setImageUrls(map)
        setIsLoading(false)
      } catch (e) {
        if (cancelled) return
        logError(e, "category-images failed")
        setError(e instanceof Error ? e.message : String(e))
        setIsLoading(false)
      }
    }

    load()

    return () => {
      cancelled = true
    }
  }, [activeCatId, rawMenu, shards, r2Public])

  return { imageUrls, isLoading, error }
}


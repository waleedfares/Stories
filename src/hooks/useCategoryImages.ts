import { useEffect, useMemo, useState } from "react"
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
 */
const MAX_CACHED_SHARDS = 16
const shardBlobCache = new Map<string, Map<string, string>>()
const inFlightShards = new Map<string, Promise<Map<string, string>>>()

function cacheKey(catId: string, shardPath: string): string {
  return `${catId}|${shardPath}`
}

/** Insert/touch a shard map as most-recently-used and revoke+drop entries beyond the cap, skipping active keys. */
function touchCache(key: string, map: Map<string, string>, activeKeys?: Set<string>): void {
  shardBlobCache.delete(key)
  shardBlobCache.set(key, map)
  if (shardBlobCache.size > MAX_CACHED_SHARDS) {
    for (const k of shardBlobCache.keys()) {
      if (shardBlobCache.size <= MAX_CACHED_SHARDS) break
      if (activeKeys?.has(k)) continue
      const evicted = shardBlobCache.get(k)
      shardBlobCache.delete(k)
      if (evicted) {
        for (const url of evicted.values()) {
          try { URL.revokeObjectURL(url) } catch {}
        }
      }
    }
  }
}

/** Collect all currently cached images into a unified Map */
function getCachedImageUrls(): Map<string, string> {
  const merged = new Map<string, string>()
  for (const map of shardBlobCache.values()) {
    for (const [id, url] of map.entries()) {
      merged.set(id, url)
    }
  }
  return merged
}

/**
 * Category shard loader — fetches images for specified active category or categories (e.g. active tab or search results).
 * Uses module-level shardBlobCache to avoid refetching previously visited categories.
 * Shards are `images/<catId>-<hash>.bin` from `menu-meta.json` shards map.
 */
export function useCategoryImages(
  categoryIds: string | string[] | null | undefined,
  rawMenu: BundleMenuItem[],
  shards: Record<string, string> | undefined,
): UseCategoryImagesState {
  const targetCatIds = useMemo(() => {
    if (!categoryIds) return []
    const arr = Array.isArray(categoryIds) ? categoryIds : [categoryIds]
    return Array.from(new Set(arr.filter((id): id is string => typeof id === "string" && id.trim().length > 0)))
  }, [Array.isArray(categoryIds) ? categoryIds.join(",") : categoryIds])

  const [imageUrls, setImageUrls] = useState<Map<string, string>>(() => getCachedImageUrls())
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const r2Public = (import.meta.env as unknown as { VITE_R2_PUBLIC_URL?: string }).VITE_R2_PUBLIC_URL?.replace(/\/+$/, "") ?? ""

  useEffect(() => {
    let cancelled = false

    if (!targetCatIds.length || !shards || !rawMenu.length) {
      setIsLoading(false)
      setError(null)
      return
    }

    const activeKeys = new Set<string>()
    const missingCats: { catId: string; shardPath: string; key: string; shardUrl: string }[] = []

    for (const catId of targetCatIds) {
      const shardPath = shards[catId]
      if (!shardPath) continue
      const key = cacheKey(catId, shardPath)
      activeKeys.add(key)

      const cached = shardBlobCache.get(key)
      if (cached) {
        touchCache(key, cached, activeKeys)
      } else {
        const shardUrl = shardPath.startsWith("http")
          ? shardPath
          : r2Public
            ? `${r2Public}/${shardPath.replace(/^\/+/, "")}`
            : `/${shardPath.replace(/^\/+/, "")}`
        missingCats.push({ catId, shardPath, key, shardUrl })
      }
    }

    // Fast-path: update state immediately with whatever is in cache
    setImageUrls(getCachedImageUrls())

    if (missingCats.length === 0) {
      setIsLoading(false)
      setError(null)
      return
    }

    setIsLoading(true)
    setError(null)

    async function loadMissing() {
      const promises = missingCats.map(async ({ catId, key, shardUrl }) => {
        const existingPromise = inFlightShards.get(key)
        if (existingPromise) {
          return existingPromise
        }

        const needed = rawMenu.filter((m) => m.category === catId && m.imageLength > 0)
        if (needed.length === 0) {
          const emptyMap = new Map<string, string>()
          touchCache(key, emptyMap, activeKeys)
          return emptyMap
        }

        const fetchTask = (async () => {
          try {
            const res = await fetch(shardUrl, {
              headers: { Accept: "application/octet-stream" },
            })
            if (!res.ok) throw new Error(`shard ${res.status}`)
            const buf = await res.arrayBuffer()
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

            touchCache(key, map, activeKeys)
            return map
          } finally {
            inFlightShards.delete(key)
          }
        })()

        inFlightShards.set(key, fetchTask)
        return fetchTask
      })

      try {
        await Promise.allSettled(promises)
        if (cancelled) return
        setImageUrls(getCachedImageUrls())
        setIsLoading(false)
      } catch (e) {
        if (cancelled) return
        logError(e, "category-images failed")
        // Mask the raw fetch/HTTP error — only a generic image-load message is exposed.
        setError("Some images could not be loaded. Please check your connection and try again.")
        setIsLoading(false)
      }
    }

    loadMissing()

    return () => {
      cancelled = true
    }
  }, [targetCatIds, rawMenu, shards, r2Public])

  return { imageUrls, isLoading, error }
}


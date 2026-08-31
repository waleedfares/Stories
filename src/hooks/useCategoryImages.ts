import { useEffect, useRef, useState } from "react"
import type { BundleMenuItem } from "./useMenuBundle"
import { logError } from "../lib/logger"

function detectMime(slice: ArrayBuffer): string {
  const u8 = new Uint8Array(slice)
  if (u8.length >= 4 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return "image/webp"
  if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xd8) return "image/jpeg"
  if (u8.length >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return "image/png"
  return "image/webp"
}

export interface UseCategoryImagesState {
  imageUrls: Map<string, string>
  isLoading: boolean
  error: string | null
}

/**
 * Per-category shard loader — fetches only active category's images.
 * Simple fetch, no Service Worker, no extra caching.
 * Shards are `images/<catId>-<hash>.bin` from `menu-meta.json` shards map.
 */
export function useCategoryImages(
  activeCatId: string | null | undefined,
  rawMenu: BundleMenuItem[],
  shards: Record<string, string> | undefined,
): UseCategoryImagesState {
  const [imageUrls, setImageUrls] = useState<Map<string, string>>(new Map())
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const blobUrlsRef = useRef<string[]>([])

  const r2Public = (import.meta.env as unknown as { VITE_R2_PUBLIC_URL?: string }).VITE_R2_PUBLIC_URL?.replace(/\/+$/, "") ?? ""

  useEffect(() => {
    let cancelled = false

    // Cleanup previous blob URLs when category changes
    for (const u of blobUrlsRef.current) {
      try { URL.revokeObjectURL(u) } catch {}
    }
    blobUrlsRef.current = []
    setImageUrls(new Map())
    setError(null)

    if (!activeCatId || !shards || !rawMenu.length) {
      setIsLoading(false)
      return
    }

    const shardPath = shards[activeCatId]
    if (!shardPath) {
      // No shard for this category (maybe no images)
      setIsLoading(false)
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
      setIsLoading(false)
      return
    }

    setIsLoading(true)

    async function load() {
      try {
        const res = await fetch(shardUrl, {
          headers: { Accept: "application/octet-stream" },
        })
        if (!res.ok) throw new Error(`shard ${res.status}`)
        const buf = await res.arrayBuffer()
        if (cancelled) return
        if (buf.byteLength < 10) throw new Error(`shard too small ${buf.byteLength}`)

        const urls: string[] = []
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
          urls.push(url)
          map.set(item.id, url)
        }
        if (cancelled) {
          for (const u of urls) try { URL.revokeObjectURL(u) } catch {}
          return
        }
        blobUrlsRef.current = urls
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
      for (const u of blobUrlsRef.current) {
        try { URL.revokeObjectURL(u) } catch {}
      }
      blobUrlsRef.current = []
    }
  }, [activeCatId, rawMenu, shards, r2Public])

  // Final cleanup on unmount
  useEffect(() => {
    return () => {
      for (const u of blobUrlsRef.current) {
        try { URL.revokeObjectURL(u) } catch {}
      }
      blobUrlsRef.current = []
    }
  }, [])

  return { imageUrls, isLoading, error }
}

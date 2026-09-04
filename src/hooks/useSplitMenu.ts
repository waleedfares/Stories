import { useEffect, useRef, useState } from "react"
import type { Category, Lang, MenuItem } from "../types"
import { logError } from "../lib/logger"
import { strings } from "../i18n"

export interface BundleMenuItem {
  id: string
  name: { en: string; ar: string }
  title: { en: string; ar: string }
  category_id: string
  category: string
  price: number
  description: { en: string; ar: string }
  imageOffset: number
  imageLength: number
  imageUrl?: string
  image?: string
  imageBase64?: string
  tag?: { en: string; ar: string }
  modifiers?: unknown
  notServedWindows?: Array<{ from: string; to: string }>
  isAvailable?: boolean
  unavailableDates?: string[]
  created_at?: string
}

export interface BundleIndex {
  categories: Category[]
  menu: BundleMenuItem[]
}

function detectMime(slice: ArrayBuffer): string {
  const u8 = new Uint8Array(slice)
  if (u8.length >= 4 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return "image/webp"
  if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xd8) return "image/jpeg"
  if (u8.length >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return "image/png"
  if (u8.length >= 1 && u8[0] === 0x3c) {
    const head = new TextDecoder().decode(u8.slice(0, 200))
    if (head.includes("<svg")) return "image/svg+xml"
  }
  return "image/webp"
}

export interface UseSplitMenuState {
  categories: Category[]
  menu: (MenuItem & { imageUrl?: string })[]
  rawMenu: BundleMenuItem[]
  shards?: Record<string, string>
  isTextLoading: boolean
  isImagesLoading: boolean
  loading: boolean // alias for isTextLoading for backward compat
  error: string | null
  fallback: boolean
}

/**
 * Split-payload hook for instant text paint on 3G:
 * Phase 1: fetch menu-meta.json (~15KB) with cache: 'no-store' -> instant text/categories/prices
 * Phase 2: fetch images.bin (~1.25MB) in background -> slice via imageOffset/imageLength (0-indexed into images.bin) -> Blob URLs
 */
export function useSplitMenu(
  metaUrl = "/menu-meta.json",
  imagesUrl = "/images.bin",
  opts?: { lang?: Lang }
): UseSplitMenuState {
  const [categories, setCategories] = useState<Category[]>([])
  const [rawMenu, setRawMenu] = useState<BundleMenuItem[]>([])
  const [menu, setMenu] = useState<(MenuItem & { imageUrl?: string })[]>([])
  const [shards, setShards] = useState<Record<string, string> | undefined>(undefined)
  const [isTextLoading, setIsTextLoading] = useState(true)
  const [isImagesLoading, setIsImagesLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fallback, setFallback] = useState(false)

  const blobUrlsRef = useRef<string[]>([])
  const prevBlobUrlsRef = useRef<string[]>([])

  const resolvedMetaUrl = (() => {
    if (metaUrl !== "/menu-meta.json") return metaUrl
    const r2 = (import.meta.env as unknown as { VITE_R2_PUBLIC_URL?: string }).VITE_R2_PUBLIC_URL
    if (r2) return `${r2.replace(/\/+$/, "")}/menu-meta.json`
    return metaUrl
  })()

  const resolvedImagesUrl = (() => {
    if (imagesUrl !== "/images.bin") return imagesUrl
    const r2 = (import.meta.env as unknown as { VITE_R2_PUBLIC_URL?: string }).VITE_R2_PUBLIC_URL
    if (r2) return `${r2.replace(/\/+$/, "")}/images.bin`
    return imagesUrl
  })()

  useEffect(() => {
    let cancelled = false

    async function load() {
      setIsTextLoading(true)
      setIsImagesLoading(false)
      setError(null)
      setFallback(false)
      for (const u of [...blobUrlsRef.current, ...prevBlobUrlsRef.current]) {
        try { URL.revokeObjectURL(u) } catch {}
      }
      blobUrlsRef.current = []
      prevBlobUrlsRef.current = []

      // Phase 1: Instant paint — fetch lightweight meta
      let index: BundleIndex | null = null
      let normCategories: Category[] = []
      let normRaw: BundleMenuItem[] = []

      try {
        // Edge-proof: `cache: "no-store"` bypasses the browser cache but NOT the
        // Cloudflare edge in front of R2. A per-load `t=` query makes each page
        // load a cache MISS at the edge, so a browser reload right after the
        // kitchen publishes always reads the freshly-written menu-meta.json.
        // (Shards stay hash-named + immutable — safe to keep edge-cached.)
        const bustedMetaUrl = `${resolvedMetaUrl}${resolvedMetaUrl.includes("?") ? "&" : "?"}t=${Date.now()}`
        const res = await fetch(bustedMetaUrl, {
          cache: "no-store",
          headers: { Accept: "application/json", "Cache-Control": "no-cache, no-store, must-revalidate", Pragma: "no-cache" },
        })
        if (import.meta.env.DEV) {
          console.log(`[split] fetch meta ${bustedMetaUrl} → ${res.status} ${res.statusText}`, {
            ct: res.headers.get("content-type"),
            cl: res.headers.get("content-length"),
            cc: res.headers.get("cache-control"),
          })
        }
        if (!res.ok) throw new Error(`menu-meta.json ${res.status}`)
        const json = (await res.json()) as BundleIndex & { shards?: Record<string, string> }
        if (!json || !Array.isArray(json.categories) || !Array.isArray(json.menu)) throw new Error("Invalid meta index")
        index = json
        const shardsMap = json.shards
        normCategories = json.categories.filter((c) => c && typeof c.id === "string").map((c) => ({ id: String(c.id), label: { en: String(c.label?.en ?? ""), ar: String(c.label?.ar ?? "") } }))
        normRaw = json.menu.filter((m) => m && typeof m.id === "string").map((m) => {
          const name = (m as unknown as { name?: { en: string; ar: string } }).name ?? (m as unknown as { title?: { en: string; ar: string } }).title ?? { en: "", ar: "" }
          const catId = (m as unknown as { category_id?: string }).category_id ?? (m as unknown as { category?: string }).category ?? ""
          const offset = Number((m as unknown as { imageOffset?: number }).imageOffset ?? 0)
          const len = Number((m as unknown as { imageLength?: number }).imageLength ?? 0)
          return {
            id: String(m.id),
            name: { en: String(name.en ?? ""), ar: String(name.ar ?? "") },
            title: { en: String(name.en ?? ""), ar: String(name.ar ?? "") },
            category_id: String(catId),
            category: String(catId),
            price: Number(m.price ?? 0),
            description: m.description ? { en: String(m.description.en ?? ""), ar: String(m.description.ar ?? "") } : { en: "", ar: "" },
            imageOffset: Number.isFinite(offset) ? offset : 0,
            imageLength: Number.isFinite(len) ? len : 0,
            tag: (m as unknown as { tag?: { en: string; ar: string } }).tag,
            modifiers: (m as unknown as { modifiers?: unknown }).modifiers,
            notServedWindows: (m as unknown as { notServedWindows?: Array<{ from: string; to: string }> }).notServedWindows,
            isAvailable: (m as unknown as { isAvailable?: boolean }).isAvailable,
            unavailableDates: (m as unknown as { unavailableDates?: string[] }).unavailableDates,
            created_at: (m as unknown as { created_at?: string }).created_at,
          }
        })
        if (cancelled) return
        setCategories(normCategories)
        setRawMenu(normRaw)
        if (shardsMap) setShards(shardsMap)
        const textOnly = normRaw.map((m) => ({
          id: m.id,
          category: m.category,
          title: m.title,
          description: m.description,
          price: m.price,
          tag: m.tag,
          modifiers: m.modifiers as MenuItem["modifiers"],
          notServedWindows: m.notServedWindows,
          isAvailable: m.isAvailable,
          unavailableDates: m.unavailableDates,
          created_at: m.created_at,
          imageLength: m.imageLength,
          imageOffset: m.imageOffset,
        })) as unknown as (MenuItem & { imageUrl?: string; imageLength?: number; imageOffset?: number })[]
        setMenu(textOnly)
        setIsTextLoading(false)
        // Sharded mode: images are per-category, fetched via useCategoryImages — skip monolithic images.bin
        if (shardsMap && Object.keys(shardsMap).length > 0) {
          setIsImagesLoading(false)
          return
        }
      } catch (e) {
        if (cancelled) return
        logError(e, "split meta failed, fallback to menu.json")
        try {
          // Dynamic import keeps supabase-js (~30KB gz) out of the customer's
          // initial bundle — it is only needed on this rare fallback path.
          const { fetchMenu } = await import("../lib/supabase")
          const data = await fetchMenu(opts?.lang ? { lang: opts.lang } : false)
          if (cancelled) return
          setCategories(data.categories)
          const fallbackMenu = data.menu.map((m) => ({ ...m, imageUrl: m.imageBase64 ?? m.image })) as (MenuItem & { imageUrl?: string })[]
          setRawMenu(
            fallbackMenu.map((m) => ({
              id: m.id,
              name: m.title,
              title: m.title,
              category_id: m.category,
              category: m.category,
              price: m.price,
              description: m.description,
              imageOffset: 0,
              imageLength: 0,
              imageUrl: (m as unknown as { imageUrl?: string }).imageUrl,
              tag: m.tag,
              modifiers: m.modifiers,
              notServedWindows: m.notServedWindows,
              isAvailable: m.isAvailable,
              unavailableDates: m.unavailableDates,
              created_at: m.created_at,
            }))
          )
          setMenu(fallbackMenu)
          setFallback(true)
          setIsTextLoading(false)
          return // no images phase when meta fallback used (images already inline)
        } catch (fallbackErr) {
          if (cancelled) return
          logError(fallbackErr, "split meta fallback failed")
          // Raw fallback error (HTTP status, fetch details) is masked — the
          // storefront shows a situational, localized message instead.
          setError(opts?.lang ? strings.loadErrorConnection[opts.lang] : strings.loadErrorConnection.ar)
          setIsTextLoading(false)
          return
        }
      }

      // Phase 2: Background images — fetch raw images.bin and hydrate per item
      if (!normRaw.length) {
        setIsImagesLoading(false)
        return
      }
      // If no items expect images, skip fetch
      const needsImages = normRaw.some((m) => m.imageLength > 0)
      if (!needsImages) {
        setIsImagesLoading(false)
        return
      }
      setIsImagesLoading(true)
      try {
        const res = await fetch(resolvedImagesUrl, {
          cache: "no-store",
          headers: { Accept: "application/octet-stream", "Cache-Control": "no-cache" },
        })
        if (import.meta.env.DEV) console.log(`[split] fetch images ${resolvedImagesUrl} → ${res.status}`)
        if (!res.ok) throw new Error(`images.bin ${res.status}`)
        const buf = await res.arrayBuffer()
        if (buf.byteLength < 100) throw new Error(`images.bin too small ${buf.byteLength}`)
        if (cancelled) return

        // textOnly already set; need to enrich
        const textOnly = normRaw.map((m) => ({
          id: m.id,
          category: m.category,
          title: m.title,
          description: m.description,
          price: m.price,
          tag: m.tag,
          modifiers: m.modifiers as MenuItem["modifiers"],
          notServedWindows: m.notServedWindows,
          isAvailable: m.isAvailable,
          unavailableDates: m.unavailableDates,
          created_at: m.created_at,
        })) as (MenuItem & { imageUrl?: string })[]

        const urls: string[] = []
        const enriched = normRaw.map((item) => {
          if (!item.imageLength || item.imageOffset < 0) return textOnly.find((t) => t.id === item.id)! ?? (item as unknown as MenuItem)
          const start = item.imageOffset // 0-indexed relative to images.bin start per spec
          const end = start + item.imageLength
          if (end > buf.byteLength || start < 0) {
            logError(new Error(`images.bin bounds overflow ${item.id} ${start}+${item.imageLength} > ${buf.byteLength}`), "split-images")
            return textOnly.find((t) => t.id === item.id)!
          }
          const slice = buf.slice(start, end)
          const mime = detectMime(slice)
          const blobUrl = URL.createObjectURL(new Blob([slice], { type: mime }))
          urls.push(blobUrl)
          return {
            id: item.id,
            category: item.category,
            title: item.title,
            description: item.description,
            price: item.price,
            image: blobUrl,
            imageBase64: undefined,
            imageUrl: blobUrl,
            tag: item.tag,
            modifiers: item.modifiers as MenuItem["modifiers"],
            notServedWindows: item.notServedWindows,
            isAvailable: item.isAvailable,
            unavailableDates: item.unavailableDates,
            created_at: item.created_at,
          } as MenuItem & { imageUrl?: string }
        })

        const oldUrls = [...blobUrlsRef.current, ...prevBlobUrlsRef.current]
        blobUrlsRef.current = urls
        prevBlobUrlsRef.current = []
        if (!cancelled) {
          setMenu(enriched)
          setIsImagesLoading(false)
          if (oldUrls.length) setTimeout(() => oldUrls.forEach((u) => { try { URL.revokeObjectURL(u) } catch {} }), 2000)
        } else {
          urls.forEach((u) => { try { URL.revokeObjectURL(u) } catch {} })
        }
      } catch (e) {
        if (cancelled) return
        // Leave text UI visible with placeholders per spec
        logError(e, "split images.bin failed, leaving placeholders")
        setIsImagesLoading(false)
      }
    }

    load()
    return () => {
      cancelled = true
      for (const u of [...blobUrlsRef.current, ...prevBlobUrlsRef.current]) {
        try { URL.revokeObjectURL(u) } catch {}
      }
      blobUrlsRef.current = []
      prevBlobUrlsRef.current = []
    }
  }, [resolvedMetaUrl, resolvedImagesUrl, opts?.lang])

  return { categories, menu, rawMenu, shards, isTextLoading, isImagesLoading, loading: isTextLoading, error, fallback }
}

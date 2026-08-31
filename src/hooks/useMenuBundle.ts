import { useEffect, useRef, useState } from "react"
import type { Category, Lang, MenuItem } from "../types"
import { fetchMenu } from "../lib/supabase"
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

export interface UseMenuBundleState {
  categories: Category[]
  menu: (MenuItem & { imageUrl?: string })[]
  rawMenu: BundleMenuItem[]
  loading: boolean
  error: string | null
  fallback: boolean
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

/**
 * Single-request Binary Web Bundle hook
 * 1. Fetch /menu.bin as ArrayBuffer (one request) with must-revalidate ETag support
 * 2. DataView getUint32(0,false) -> headerLength (BE)
 * 3. Slice 4..4+headerLength -> TextDecoder -> JSON.parse -> immediate text paint
 * 4. For each dish slice imageOffset/imageLength -> Blob -> createObjectURL (0ms CPU)
 * 5. Fallback to fetchMenu (menu.json) on 404/failure for zero-downtime migration
 * 6. Revoke Blob URLs on unmount to prevent mobile memory leaks
 */
export function useMenuBundle(url = "/menu.bin", opts?: { lang?: Lang }): UseMenuBundleState {
  const [categories, setCategories] = useState<Category[]>([])
  const [rawMenu, setRawMenu] = useState<BundleMenuItem[]>([])
  const [menu, setMenu] = useState<(MenuItem & { imageUrl?: string })[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fallback, setFallback] = useState(false)

  const blobUrlsRef = useRef<string[]>([])
  // Keep previous blob URLs alive until new bundle is fully ready to avoid ERR_FILE_NOT_FOUND
  const prevBlobUrlsRef = useRef<string[]>([])

  // Resolve to R2 public URL so edits via /r2/export-menu (R2) are visible instantly.
  // Pages static /menu.bin is stale until next deploy. R2 is the live source.
  const resolvedUrl = (() => {
    if (url !== "/menu.bin") return url
    const r2 = (import.meta.env as unknown as { VITE_R2_PUBLIC_URL?: string }).VITE_R2_PUBLIC_URL
    if (r2) return `${r2.replace(/\/+$/, "")}/menu.bin`
    return url
  })()

  useEffect(() => {
    let cancelled = false

    async function load() {
      setLoading(true)
      setError(null)
      setFallback(false)
      // Do NOT revoke previous blob URLs here — keep them alive while loading new bundle
      // to prevent ERR_FILE_NOT_FOUND for images still on screen.

      try {
        // User requested: every refresh must re-request menu.bin, no local cache.
        // Use no-store to bypass HTTP cache and service workers.
        const res = await fetch(resolvedUrl, {
          cache: "no-store",
          headers: {
            Accept: "application/octet-stream",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            Pragma: "no-cache",
          },
        })
        if (import.meta.env.DEV) {
          const headersObj = Object.fromEntries(res.headers.entries())
          console.log(`[menu-bundle] fetch ${resolvedUrl} → ${res.status} ${res.statusText}`, {
            contentType: res.headers.get("content-type"),
            contentLength: res.headers.get("content-length"),
            cacheControl: res.headers.get("cache-control"),
            etag: res.headers.get("etag"),
            headers: headersObj,
          })
        }
        if (res.status === 304) {
          // With no-store this should not happen, but handle gracefully
          throw new Error("menu.bin 304 unexpected with no-store")
        }
        if (!res.ok) throw new Error(`menu.bin ${res.status} ${res.statusText} — ${res.headers.get("content-type") ?? "no ct"}`)

        const buf = await res.arrayBuffer()
        if (import.meta.env.DEV) {
          console.log(`[menu-bundle] buffer ${buf.byteLength} bytes from ${url}`)
        }
        // === Hardening: catch 900B HTML fallback / truncated payload before DataView ===
        if (buf.byteLength < 1000) {
          const snippet = new TextDecoder().decode(new Uint8Array(buf).slice(0, 200)).replace(/\n/g, " ").slice(0, 200)
          throw new Error(`Invalid menu.bin binary payload: ${buf.byteLength} bytes < 1000 (likely HTML fallback 404). Snippet: "${snippet}" Content-Type: ${res.headers.get("content-type")}`)
        }
        if (buf.byteLength < 4) throw new Error("menu.bin too small")

        const view = new DataView(buf)
        const headerLength = view.getUint32(0, false) // big-endian per spec
        if (headerLength + 4 > buf.byteLength || headerLength < 100 || headerLength > buf.byteLength) {
          const snippet = new TextDecoder().decode(new Uint8Array(buf).slice(0, 200)).replace(/\n/g, " ").slice(0, 200)
          throw new Error(`Invalid menu.bin binary payload: headerLength ${headerLength} exceeds buf ${buf.byteLength} or <100. Snippet: "${snippet}"`)
        }

        const headerBytes = new Uint8Array(buf, 4, headerLength)
        const jsonStr = new TextDecoder().decode(headerBytes)
        const index = JSON.parse(jsonStr) as BundleIndex

        if (!index || !Array.isArray(index.categories) || !Array.isArray(index.menu)) {
          throw new Error("Invalid bundle index")
        }

        const normCategories: Category[] = index.categories
          .filter((c) => c && typeof c.id === "string")
          .map((c) => ({ id: String(c.id), label: { en: String(c.label?.en ?? ""), ar: String(c.label?.ar ?? "") } }))

        const normRaw: BundleMenuItem[] = index.menu
          .filter((m) => m && typeof m.id === "string")
          .map((m) => {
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

        // IMMEDIATE paint: text menu before image processing per spec
        setCategories(normCategories)
        setRawMenu(normRaw)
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
        setMenu(textOnly)

        // Extract binary slices -> Blob URLs (zero-CPU native decoding)
        const headerEnd = 4 + headerLength
        const urls: string[] = []
        const enriched = normRaw.map((item) => {
          if (!item.imageLength || item.imageOffset < 0) {
            return textOnly.find((t) => t.id === item.id)! ?? (item as unknown as MenuItem)
          }
          const start = headerEnd + item.imageOffset
          const end = start + item.imageLength
          if (end > buf.byteLength) {
            logError(new Error(`Bundle bounds overflow for ${item.id}`), "menu-bundle")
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

        // Swap blob URLs: keep old alive until new are committed, then revoke old after a tick
        const oldUrls = [...blobUrlsRef.current, ...prevBlobUrlsRef.current]
        blobUrlsRef.current = urls
        prevBlobUrlsRef.current = []

        if (!cancelled) {
          setMenu(enriched)
          setLoading(false)
          // Revoke previous bundle's blob URLs after new images have had a chance to load
          if (oldUrls.length) {
            setTimeout(() => {
              for (const u of oldUrls) {
                try { URL.revokeObjectURL(u) } catch {}
              }
            }, 2000)
          }
        } else {
          // If cancelled before commit, revoke the newly created urls immediately
          for (const u of urls) {
            try { URL.revokeObjectURL(u) } catch {}
          }
        }
      } catch (e) {
        if (cancelled) return
        const msg = e instanceof Error ? e.message : String(e)
        if (import.meta.env.DEV) {
          console.error(`[menu-bundle] primary failed for ${url}:`, e, { message: msg })
        }
        logError(e, "menu-bundle primary failed, falling back to menu.json")
        try {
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
            })),
          )
          setMenu(fallbackMenu)
          setFallback(true)
          setLoading(false)
          logError(`menu.bin fallback used: ${msg}`, "menu-bundle-fallback")
        } catch (fallbackErr) {
          if (cancelled) return
          logError(fallbackErr, "menu-bundle fallback failed")
          setError((fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)) || strings.loadError.ar)
          setLoading(false)
        }
      }
    }

    load()

    return () => {
      cancelled = true
      // On unmount, revoke all remaining blob URLs (both current and pending old)
      for (const u of [...blobUrlsRef.current, ...prevBlobUrlsRef.current]) {
        try { URL.revokeObjectURL(u) } catch {}
      }
      blobUrlsRef.current = []
      prevBlobUrlsRef.current = []
    }
  }, [resolvedUrl, opts?.lang])

  return { categories, menu, rawMenu, loading, error, fallback }
}

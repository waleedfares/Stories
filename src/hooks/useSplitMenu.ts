import { useEffect, useState } from "react"
import type { Category, Lang, MenuItem } from "../types"
import { logError } from "../lib/logger"
import { strings } from "../i18n"

export interface UseSplitMenuState {
  categories: Category[]
  menu: MenuItem[]
  isTextLoading: boolean
  loading: boolean
  error: string | null
  fallback: boolean
}

function normalizeImageUrl(raw: string | undefined, r2Base: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith("data:image/")) return trimmed
  // Strip any accidental query/hash so CDN edge cache (1-year immutable) always hits cleanly
  const clean = trimmed.split("?")[0].split("#")[0]
  if (!r2Base) return clean || undefined
  if (clean.startsWith(r2Base)) return clean
  if (!/^https?:\/\//i.test(clean)) return `${r2Base}/${clean.replace(/^\/+/, "")}`

  const marker = "/storage/v1/object/public/menu-images/"
  const idx = clean.indexOf(marker)
  if (idx !== -1) {
    return `${r2Base}/${clean.slice(idx + marker.length).replace(/^\/+/, "")}`
  }
  return clean
}

/**
 * Fetches `/menu.json` with a per-session `?t=` cache-buster so price and
 * availability updates appear immediately, while each dish's `image` URL
 * remains clean and immutable for 1-year Cloudflare CDN caching and native
 * browser `<img loading="lazy">` loading.
 */
export function useSplitMenu(
  menuUrl = "/menu.json",
  opts?: { lang?: Lang }
): UseSplitMenuState {
  const [categories, setCategories] = useState<Category[]>([])
  const [menu, setMenu] = useState<MenuItem[]>([])
  const [isTextLoading, setIsTextLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fallback, setFallback] = useState(false)

  const r2Base = ((import.meta.env as unknown as { VITE_R2_PUBLIC_URL?: string }).VITE_R2_PUBLIC_URL || "").replace(/\/+$/, "")

  const resolvedMenuUrl = (() => {
    if (menuUrl !== "/menu.json") return menuUrl
    if (r2Base) return `${r2Base}/menu.json`
    return menuUrl
  })()

  useEffect(() => {
    let cancelled = false

    async function load() {
      setIsTextLoading(true)
      setError(null)
      setFallback(false)

      try {
        // Cache-bust menu.json ONLY (never the dish images) so customers always
        // get fresh prices/availability while dish images stay edge-cached for 1 year.
        const bustedMenuUrl = `${resolvedMenuUrl}${resolvedMenuUrl.includes("?") ? "&" : "?"}t=${Date.now()}`
        const res = await fetch(bustedMenuUrl, {
          cache: "no-store",
          headers: {
            Accept: "application/json",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            Pragma: "no-cache",
          },
        })
        if (import.meta.env.DEV) {
          console.log(`[menu] fetch ${bustedMenuUrl} → ${res.status} ${res.statusText}`, {
            ct: res.headers.get("content-type"),
            cl: res.headers.get("content-length"),
            cc: res.headers.get("cache-control"),
          })
        }
        if (!res.ok) throw new Error(`menu.json ${res.status}`)
        const json = (await res.json()) as { categories?: unknown[]; menu?: unknown[] }
        if (!json || !Array.isArray(json.categories) || !Array.isArray(json.menu)) {
          throw new Error("Invalid menu.json payload")
        }

        const normCategories: Category[] = (json.categories as Array<Record<string, unknown>>)
          .filter((c) => c && typeof c.id === "string")
          .map((c) => {
            const label = (c.label as { en?: string; ar?: string } | undefined) ?? {}
            return {
              id: String(c.id),
              label: { en: String(label.en ?? ""), ar: String(label.ar ?? "") },
            }
          })

        const normMenu: MenuItem[] = (json.menu as Array<Record<string, unknown>>)
          .filter((m) => m && typeof m.id === "string")
          .map((m) => {
            const titleObj =
              (m.title as { en?: string; ar?: string } | undefined) ??
              (m.name as { en?: string; ar?: string } | undefined) ??
              {}
            const descObj = (m.description as { en?: string; ar?: string } | undefined) ?? {}
            const tagObj = m.tag as { en?: string; ar?: string } | undefined
            const catId = String(m.category ?? m.category_id ?? "")
            const rawImage = typeof m.image === "string" ? m.image : undefined

            return {
              id: String(m.id),
              category: catId,
              title: { en: String(titleObj.en ?? ""), ar: String(titleObj.ar ?? "") },
              description: { en: String(descObj.en ?? ""), ar: String(descObj.ar ?? "") },
              price: Number(m.price ?? 0),
              image: normalizeImageUrl(rawImage, r2Base),
              tag: tagObj ? { en: String(tagObj.en ?? ""), ar: String(tagObj.ar ?? "") } : undefined,
              modifiers: Array.isArray(m.modifiers) ? (m.modifiers as MenuItem["modifiers"]) : [],
              notServedWindows: Array.isArray(m.notServedWindows)
                ? (m.notServedWindows as MenuItem["notServedWindows"])
                : [],
              isAvailable: m.isAvailable !== false,
              unavailableDates: Array.isArray(m.unavailableDates)
                ? (m.unavailableDates as string[])
                : [],
              created_at: typeof m.created_at === "string" ? m.created_at : undefined,
            }
          })

        if (cancelled) return
        setCategories(normCategories)
        setMenu(normMenu)
        setIsTextLoading(false)
      } catch (e) {
        if (cancelled) return
        logError(e, "menu.json fetch failed, fallback to Supabase fetchMenu")
        try {
          const { fetchMenu } = await import("../lib/supabase")
          const data = await fetchMenu(opts?.lang ? { lang: opts.lang } : false)
          if (cancelled) return
          setCategories(data.categories)
          setMenu(data.menu)
          setFallback(true)
          setIsTextLoading(false)
        } catch (fallbackErr) {
          if (cancelled) return
          logError(fallbackErr, "menu fallback failed")
          setError(opts?.lang ? strings.loadErrorConnection[opts.lang] : strings.loadErrorConnection.ar)
          setIsTextLoading(false)
        }
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [resolvedMenuUrl, r2Base, opts?.lang])

  return { categories, menu, isTextLoading, loading: isTextLoading, error, fallback }
}

import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import type { CartLine, Category, Lang, MenuItem, ModifierGroup, NotServedWindow } from "../types"
import { logError } from "./logger"
import { sanitizeOrderError, sanitizeStaffError } from "./errors"

const url = import.meta.env.VITE_SUPABASE_URL
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

/**
 * Supabase must be configured (VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY).
 * There is intentionally NO demo mode / offline fallback: if the env vars are
 * missing every data operation throws, so a misconfigured deployment fails
 * loudly with a generic message instead of showing stale or fake data.
 */
export const isSupabaseConfigured = Boolean(url && anonKey)

/** Customer-facing message used whenever the backend is unavailable. */
export const GENERIC_ERROR = "Something went wrong. Please try again."

// Staff header injection for RLS: every PostgREST/Realtime request includes x-kitchen-pin
// if staff has verified PIN (stored as kitchenPin). Anonymous storefront without PIN gets no header
// and is denied by RLS `staff can read orders` (using current_setting('request.headers')).
const staffFetch: typeof fetch = (input, init = {}) => {
  const headers = new Headers(init.headers as HeadersInit)
  try {
    const pin = typeof window !== "undefined" ? sessionStorage.getItem("kitchenPin") : null
    if (pin) headers.set("x-kitchen-pin", pin)
  } catch {
    // ignore storage errors (private mode)
  }
  return fetch(input as RequestInfo, { ...init, headers })
}

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(url, anonKey, {
      global: { fetch: staffFetch as typeof fetch },
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null

// Also patch realtime to include staff header on WebSocket handshake (Supabase Realtime uses fetch for token)
// supabase-js realtime inherits global.headers, but we ensure channel params carry PIN for RLS header check
export function getStaffHeaders(): Record<string, string> {
  try {
    const pin = typeof window !== "undefined" ? sessionStorage.getItem("kitchenPin") : null
    return pin ? { "x-kitchen-pin": pin } : {}
  } catch {
    return {}
  }
}

const R2_PUBLIC_URL = (import.meta.env.VITE_R2_PUBLIC_URL || "").replace(/\/+$/, "")

// ── DEV egress logger (Fix verification) ──
// Logs Supabase response byte size when import.meta.env.DEV is true.
// Usage: logEgress(label, data) after each RPC/rest read. Accumulates in globalThis for manual test.
// Covers: resolve_table_token, checkout submission, fetchMenu(true), kitchen and checkout reads, and menu exports.
// fetchMenuItemImageBase64 removed after Fix 2 — logger would show 0 if called.
if (import.meta.env.DEV) {
  ;(globalThis as unknown as { __supabaseEgressTotal?: { raw: number; gz: number; calls: number } }).__supabaseEgressTotal ??= { raw: 0, gz: 0, calls: 0 }
}
function estimateBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value ?? null)).length
  } catch {
    return 0
  }
}
function logEgress(label: string, data: unknown, extra?: string): void {
  if (!import.meta.env.DEV) return
  const raw = estimateBytes(data)
  const s = (() => {
    try {
      return JSON.stringify(data ?? "")
    } catch {
      return ""
    }
  })()
  const hasB64 = s.includes("data:image/")
  const gz = Math.round(raw * (hasB64 ? 0.95 : 0.35))
  const total = (globalThis as unknown as { __supabaseEgressTotal: { raw: number; gz: number; calls: number } }).__supabaseEgressTotal
  if (total) {
    total.raw += raw
    total.gz += gz
    total.calls += 1
  }
  const kb = (raw / 1024).toFixed(2)
  const gzKb = (gz / 1024).toFixed(2)
  const suffix = extra ? ` ${extra}` : ""
  console.log(
    `%c[egress]%c ${label}%c ${kb} KB raw / ${gzKb} KB gz${suffix} %c(cum. ${(total.raw / 1024).toFixed(1)} KB raw in ${total.calls} calls)`,
    "color:#c5a059;font-weight:700",
    "color:#e8d5a3",
    "color:#94a3b8",
    "color:#64748b",
  )
}
if (import.meta.env.DEV) {
  ;(globalThis as unknown as { __resetEgress?: () => void }).__resetEgress = () => {
    ;(globalThis as unknown as { __supabaseEgressTotal: { raw: number; gz: number; calls: number } }).__supabaseEgressTotal = { raw: 0, gz: 0, calls: 0 }
    console.log("[egress] cumulative counter reset")
  }
  ;(globalThis as unknown as { __egressTotal?: () => unknown }).__egressTotal = () =>
    (globalThis as unknown as { __supabaseEgressTotal: unknown }).__supabaseEgressTotal
}

// Rendered when an image path is rejected (cannot be routed through the CDN
// /storage/* endpoint). A transparent 1x1 GIF: invisible in the UI, never a
// broken-image icon, and never a direct hit on an external origin.
const FALLBACK_IMAGE = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

interface CategoryRow {
  id: string
  label_en: string
  label_ar: string
}

interface MenuRow {
  id: string
  category: string
  title_en: string
  title_ar: string
  description_en: string
  description_ar: string
  price: number
  image: string | null
  /** @deprecated C-Drop: R2 is canonical. Optional so post-drop rows type-check; never selected. */
  image_base64?: string | null
  tag_en: string | null
  tag_ar: string | null
  modifiers: ModifierGroup[]
  not_served_windows: NotServedWindow[] | null
  is_available: boolean
  unavailable_dates: string[] | null
  created_at: string
}

interface LocalizedCategoryRow {
  id: string
  label: string
}

interface LocalizedMenuRow {
  id: string
  category: string
  title: string
  description: string
  price: number
  image: string | null
  /** @deprecated C-Drop: R2 is canonical. Optional so post-drop rows type-check; never selected. */
  image_base64?: string | null
  tag: string | null
  modifiers: ModifierGroup[]
  not_served_windows: NotServedWindow[] | null
  is_available: boolean
  unavailable_dates: string[] | null
  created_at: string
}

export interface MenuData {
  categories: Category[]
  menu: MenuItem[]
}

export interface MutationResult {
  ok: boolean
  error?: string
  warning?: string
}

type FetchMenuOptions = boolean | {
  includeUnavailable?: boolean
  lang?: Lang
}

function normalizeFetchMenuOptions(options: FetchMenuOptions = false): {
  includeUnavailable: boolean
  lang?: Lang
} {
  if (typeof options === "boolean") {
    return { includeUnavailable: options }
  }
  return {
    includeUnavailable: options.includeUnavailable ?? false,
    lang: options.lang,
  }
}

function oneLanguage(value: string): { en: string; ar: string } {
  return { en: value, ar: value }
}

export const queryKeys = {
  menu: ["menu"] as const,
  tablesSummary: ["tables-summary"] as const,
  tableOrders: (tableNumber: string) => ["table-orders", tableNumber] as const,
  tableOrdersSummary: (tableNumber: string) => ["table-orders-summary", tableNumber] as const,
  kitchenOrders: ["kitchen-orders"] as const,
}

/** Deterministic grid ordering — NEVER sort by availability. */
function sortMenuItems(items: MenuItem[]): MenuItem[] {
  return items.slice().sort((a, b) => {
    const aTime = a.created_at ? new Date(a.created_at).getTime() : 0
    const bTime = b.created_at ? new Date(b.created_at).getTime() : 0
    if (aTime !== bTime) return aTime - bTime
    return a.id.localeCompare(b.id)
  })
}

/**
 * Builds a public image URL for the menu-images bucket using the R2 public
 * origin. Accepts a bare storage path ("dishes/abc.webp"), a legacy
 * Pages-origin URL, a legacy Supabase storage URL from any project subdomain,
 * or an already-normalized R2 public URL. Uses a strict allowlist: every
 * returned URL is either served from the R2 public origin or is a transparent
 * fallback. External URLs are never passed through, so the browser can never
 * hit an origin outside the CDN directly. Query params/fragments are stripped
 * so URLs stay cacheable.
 */
export function buildPublicImageUrl(storagePath: string): string {
  const raw = storagePath.trim()
  if (raw.startsWith("data:image/")) return raw
  if (raw.startsWith("blob:")) return raw
  if (!R2_PUBLIC_URL) {
    return FALLBACK_IMAGE
  }
  const clean = raw.split("?")[0].split("#")[0]

  if (clean.startsWith(R2_PUBLIC_URL)) return clean

  if (!/^https?:\/\//i.test(clean)) {
    const path = clean.replace(/^\/+/, "")
    return `${R2_PUBLIC_URL}/${path}`
  }

  const pagesMarker = "/storage/v1/object/public/menu-images/"
  const idx = clean.indexOf(pagesMarker)
  if (idx !== -1) {
    const path = clean.slice(idx + pagesMarker.length).replace(/^\/+/, "")
    return `${R2_PUBLIC_URL}/${path}`
  }

  const supabaseMarker = "/storage/v1/object/public/menu-images/"
  const sIdx = clean.indexOf(supabaseMarker)
  if (sIdx !== -1) {
    const path = clean.slice(sIdx + supabaseMarker.length).replace(/^\/+/, "")
    return `${R2_PUBLIC_URL}/${path}`
  }

  return FALLBACK_IMAGE
}

/**
 * Normalizes an image value from the database to a full public URL.
 * Delegates to buildPublicImageUrl: bare paths get the Pages prefix, legacy
 * Supabase URLs are re-hosted under the Pages origin, and anything that cannot
 * be routed through the CDN is replaced with a transparent fallback.
 */
function publicImageUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  return buildPublicImageUrl(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object")
}

function normalizePublishedMenu(data: unknown): MenuData {
  if (!isRecord(data) || !Array.isArray(data.categories) || !Array.isArray(data.menu)) {
    throw new Error(GENERIC_ERROR)
  }

  const categories: Category[] = data.categories
    .filter(isRecord)
    .map((row) => {
      const label = isRecord(row.label) ? row.label : {}
      return {
        id: String(row.id ?? ""),
        label: {
          en: String(label.en ?? ""),
          ar: String(label.ar ?? ""),
        },
      }
    })
    .filter((row) => row.id)

  const menu: MenuItem[] = sortMenuItems(
    data.menu
      .filter(isRecord)
      .map((row) => {
        const title = isRecord(row.title) ? row.title : {}
        const description = isRecord(row.description) ? row.description : {}
        const tag = isRecord(row.tag) ? row.tag : null
        const notServedWindows = Array.isArray(row.notServedWindows)
          ? row.notServedWindows.filter(isRecord).map((w) => ({
              from: String(w.from ?? "").slice(0, 5),
              to: String(w.to ?? "").slice(0, 5),
            })).filter((w) => w.from && w.to)
          : []
        const unavailableDates = Array.isArray(row.unavailableDates)
          ? row.unavailableDates.map(String)
          : []

        // Prefer inline base64 (imageBase64) — fallback to R2 URL via image. Support both
        // 1) new explicit imageBase64 field and 2) legacy overloaded image=data URL (pre-b26d887 compat).
        const rawImage = typeof row.image === "string" ? row.image : undefined
        const rawBase64 =
          typeof (row as { imageBase64?: unknown }).imageBase64 === "string"
            ? String((row as { imageBase64?: unknown }).imageBase64)
            : typeof (row as { image_base64?: unknown }).image_base64 === "string"
              ? String((row as { image_base64?: unknown }).image_base64)
              : undefined
        let image: string | undefined
        let imageBase64: string | undefined
        if (rawBase64 && rawBase64.trim().startsWith("data:image/")) {
          imageBase64 = rawBase64.trim()
          // keep R2 URL in image for fallback; if image itself is data URL also treat as base64
          if (rawImage && rawImage.trim().startsWith("data:image/")) {
            image = rawImage.trim()
          } else if (rawImage) {
            image = publicImageUrl(rawImage)
          } else {
            image = imageBase64
          }
        } else if (rawImage && rawImage.trim().startsWith("data:image/")) {
          imageBase64 = rawImage.trim()
          image = rawImage.trim()
        } else if (rawImage) {
          image = publicImageUrl(rawImage)
        }

        return {
          id: String(row.id ?? ""),
          category: String(row.category ?? ""),
          title: {
            en: String(title.en ?? ""),
            ar: String(title.ar ?? ""),
          },
          description: {
            en: String(description.en ?? ""),
            ar: String(description.ar ?? ""),
          },
          price: Number(row.price ?? 0),
          image,
          imageBase64,
          tag: tag ? { en: String(tag.en ?? ""), ar: String(tag.ar ?? "") } : undefined,
          modifiers: Array.isArray(row.modifiers) ? row.modifiers as ModifierGroup[] : [],
          notServedWindows,
          isAvailable: row.isAvailable !== false,
          unavailableDates,
          created_at: typeof row.created_at === "string" ? row.created_at : undefined,
        }
      })
      .filter((row) => row.id && row.category),
  )

  return { categories, menu }
}

async function fetchPublishedMenu(): Promise<MenuData> {
  if (!R2_PUBLIC_URL) {
    throw new Error(GENERIC_ERROR)
  }

  // Availability toggles must be visible ~15-35s: always revalidate (304 if unchanged via ETag)
  // so browser never serves 60s stale copy. Edge handles 304 from cache; origin hit only per s-maxage window.
  const response = await fetch(`${R2_PUBLIC_URL}/menu.json`, {
    cache: "no-cache",
    headers: { Accept: "application/json" },
  })
  if (!response.ok) {
    throw new Error(GENERIC_ERROR)
  }

  return normalizePublishedMenu(await response.json())
}

function dispatchMenuPublishWarning(message: string | null) {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent("menu-export-warning", { detail: message }))
}

function markMenuDirty() {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem("menuDirty", "1")
    window.dispatchEvent(new CustomEvent("menu-dirty", { detail: true }))
  } catch {
    // ignore storage errors
  }
}

export function markMenuDirtyForId(id: string) {
  if (typeof window === "undefined" || !id) return
  try {
    // If a full publish is already pending, keep it full
    if (localStorage.getItem("menuDirtyFull") === "1") return
    const raw = localStorage.getItem("menuDirtyIds")
    const arr: string[] = raw ? (JSON.parse(raw) as string[]) : []
    if (!arr.includes(id)) {
      arr.push(id)
      // cap at 100 to avoid unbounded growth; fallback to full publish if exceeded
      if (arr.length > 100) {
        // too many dirty ids — force full publish
        localStorage.setItem("menuDirtyFull", "1")
        localStorage.removeItem("menuDirtyIds")
      } else {
        localStorage.setItem("menuDirtyIds", JSON.stringify(arr))
      }
    }
    localStorage.setItem("menuDirty", "1")
    window.dispatchEvent(new CustomEvent("menu-dirty", { detail: true }))
  } catch {
    // ignore storage errors
  }
}

function markMenuDirtyFull() {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem("menuDirty", "1")
    localStorage.setItem("menuDirtyFull", "1")
    localStorage.removeItem("menuDirtyIds")
    window.dispatchEvent(new CustomEvent("menu-dirty", { detail: true }))
  } catch {
    // ignore storage errors
  }
}

function clearMenuDirty() {
  if (typeof window === "undefined") return
  try {
    localStorage.removeItem("menuDirty")
    localStorage.removeItem("menuDirtyIds")
    localStorage.removeItem("menuDirtyFull")
    window.dispatchEvent(new CustomEvent("menu-dirty", { detail: false }))
    dispatchMenuPublishWarning(null)
  } catch {
    // ignore storage errors
  }
}

function clearMenuDirtyForIds(ids: string[]) {
  if (typeof window === "undefined") return
  try {
    if (localStorage.getItem("menuDirtyFull") === "1") {
      // full pending — incremental clear not applicable, keep full
      return
    }
    const raw = localStorage.getItem("menuDirtyIds")
    if (!raw) {
      // no per-id tracking — fallback to full clear if menuDirty set but no ids (legacy)
      const hasDirty = localStorage.getItem("menuDirty") === "1"
      if (hasDirty && ids.length > 0) {
        // nothing to clear per-id, keep dirty
        return
      }
      clearMenuDirty()
      return
    }
    const arr = JSON.parse(raw) as string[]
    const remaining = arr.filter((id) => !ids.includes(id))
    if (remaining.length === 0) {
      localStorage.removeItem("menuDirtyIds")
      // if no ids left and not full, clear dirty flag
      if (localStorage.getItem("menuDirtyFull") !== "1") {
        localStorage.removeItem("menuDirty")
        window.dispatchEvent(new CustomEvent("menu-dirty", { detail: false }))
      }
    } else {
      localStorage.setItem("menuDirtyIds", JSON.stringify(remaining))
      window.dispatchEvent(new CustomEvent("menu-dirty", { detail: true }))
    }
    dispatchMenuPublishWarning(null)
  } catch {
    // ignore storage errors
  }
}

export function isMenuDirty(): boolean {
  try {
    return typeof window !== "undefined" && localStorage.getItem("menuDirty") === "1"
  } catch {
    return false
  }
}

export function getDirtyMenuIds(): string[] {
  try {
    if (typeof window !== "undefined" && localStorage.getItem("menuDirtyFull") === "1") return []
    const raw = typeof window !== "undefined" ? localStorage.getItem("menuDirtyIds") : null
    if (!raw) return []
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return []
    return arr.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 100)
  } catch {
    return []
  }
}

export function isFullPublishPending(): boolean {
  try {
    return typeof window !== "undefined" && localStorage.getItem("menuDirtyFull") === "1"
  } catch {
    return false
  }
}

export async function publishMenuJsonForIds(pin: string, ids: string[]): Promise<{ ok: boolean; error?: string }> {
  try {
    const clean = ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 100)
    const payload: Record<string, unknown> = { pin }
    if (clean.length > 0) payload.dirtyIds = clean
    if (import.meta.env.DEV) console.log(`[publish] POST /r2/export-menu dirtyIds=${JSON.stringify(clean)}`)
    
    let response: Response
    try {
      response = await fetch("/r2/export-menu", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      if (response.status === 404) {
        response = await fetch("/api/export-menu", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
      }
    } catch (netErr) {
      logError(netErr, "publishMenuJsonForIds network")
      const error = "Publish failed — no connection. Check the network and try again."
      dispatchMenuPublishWarning(error)
      return { ok: false, error }
    }

    const data = await response.json().catch(() => null)
    if (import.meta.env.DEV) console.log(`[publish] response ${response.status} ok=${data?.ok} error=${data?.error ?? "none"}`)
    if (!response.ok || !data?.ok) {
      if (import.meta.env.DEV) logError(data?.error ?? `HTTP ${response.status}`, "publishMenuJsonForIds")
      const error = "Publish failed — please try again."
      dispatchMenuPublishWarning(error)
      return { ok: false, error }
    }
    if (clean.length > 0) {
      clearMenuDirtyForIds(clean)
      // Fallback: if localStorage still has any of clean ids (race), force remove
      if (import.meta.env.DEV) {
        const remaining = getDirtyMenuIds()
        const stuck = clean.filter((id) => remaining.includes(id))
        if (stuck.length) console.warn(`[publish] stuck dirtyIds after clear: ${stuck.join(",")}, forcing cleanup`)
      }
      try {
        const raw = localStorage.getItem("menuDirtyIds")
        if (raw) {
          const arr = JSON.parse(raw) as string[]
          const stuck = clean.filter((id) => arr.includes(id))
          if (stuck.length) {
            const remaining = arr.filter((id) => !clean.includes(id))
            if (remaining.length === 0) {
              localStorage.removeItem("menuDirtyIds")
              if (localStorage.getItem("menuDirtyFull") !== "1") localStorage.removeItem("menuDirty")
            } else {
              localStorage.setItem("menuDirtyIds", JSON.stringify(remaining))
            }
            window.dispatchEvent(new CustomEvent("menu-dirty", { detail: remaining.length > 0 || localStorage.getItem("menuDirty") === "1" }))
            dispatchMenuPublishWarning(null)
          }
        }
      } catch {}
    } else clearMenuDirty()
    return { ok: true }
  } catch (e) {
    logError(e, "publishMenuJsonForIds")
    const error = "Publish failed — please try again."
    dispatchMenuPublishWarning(error)
    return { ok: false, error }
  }
}

export async function publishMenuJson(pin: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const dirtyIds = getDirtyMenuIds()
    const isFull = isFullPublishPending()
    const payload: Record<string, unknown> = { pin }
    if (dirtyIds.length > 0 && dirtyIds.length <= 100 && !isFull) {
      payload.dirtyIds = dirtyIds
    }
    if (import.meta.env.DEV) console.log(`[publish] POST /r2/export-menu ${isFull ? "FULL" : dirtyIds.length ? `dirtyIds=${JSON.stringify(dirtyIds)}` : "FULL (no dirtyIds)"}`)
    
    let response: Response
    try {
      response = await fetch("/r2/export-menu", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      if (response.status === 404) {
        response = await fetch("/api/export-menu", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
      }
    } catch (netErr) {
      logError(netErr, "publishMenuJson network")
      const error = "Publish failed — no connection. Check the network and try again."
      dispatchMenuPublishWarning(error)
      return { ok: false, error }
    }

    const data = await response.json().catch(() => null)
    if (import.meta.env.DEV) console.log(`[publish] response ${response.status} ok=${data?.ok} error=${data?.error ?? "none"} categories=${data?.categories} items=${data?.items}`)
    if (!response.ok || !data?.ok) {
      if (import.meta.env.DEV) logError(data?.error ?? `HTTP ${response.status}`, "publishMenuJson")
      const error = "Publish failed — please try again."
      dispatchMenuPublishWarning(error)
      return { ok: false, error }
    }
    // Incremental: clear only published ids, preserve other pending image edits
    if (dirtyIds.length > 0 && !isFull) {
      clearMenuDirtyForIds(dirtyIds)
      // Fallback: ensure localStorage actually cleared (race guard)
      try {
        const remaining = getDirtyMenuIds()
        const stuck = dirtyIds.filter((id) => remaining.includes(id))
        if (stuck.length) {
          console.warn(`[publish] stuck dirtyIds after clear: ${stuck.join(",")}`)
          const raw = localStorage.getItem("menuDirtyIds")
          if (raw) {
            const arr = JSON.parse(raw) as string[]
            const left = arr.filter((id) => !dirtyIds.includes(id))
            if (left.length === 0) {
              localStorage.removeItem("menuDirtyIds")
              localStorage.removeItem("menuDirty")
            } else {
              localStorage.setItem("menuDirtyIds", JSON.stringify(left))
            }
            window.dispatchEvent(new CustomEvent("menu-dirty", { detail: left.length > 0 }))
            dispatchMenuPublishWarning(null)
          }
        }
      } catch {}
      // if incremental succeeded but full was pending, keep full flag (already captured isFull)
      if (isFull) {
        // keep full pending — don't clear
      }
    } else {
      clearMenuDirty()
    }
    return { ok: true }
  } catch (e) {
    logError(e, "publishMenuJson")
    const error = "Publish failed — please try again."
    dispatchMenuPublishWarning(error)
    return { ok: false, error }
  }
}


async function mutationSuccess(_pin: string, dirtyId?: string | null): Promise<MutationResult> {
  // Fix 1: incremental publish now ~10-30 KB (categories + dirty row via R2), not 1.6 MB — see functions/r2/export-menu.ts
  // Availability-only toggles will auto-publish elsewhere; this path is for manual Publish.
  if (dirtyId) {
    markMenuDirtyForId(dirtyId)
  } else {
    markMenuDirty()
  }
  return { ok: true }
}

/**
 * Resolves a secret table token (from a QR code or NFC tag) to its table
 * number. Validated server-side via the resolve_table_token RPC so the full
 * token list is never exposed; unknown tokens return null.
 * Fix 6 deferred: signed tokens (Worker-validated HMAC) would remove this RPC, but it's only 0.004 KB and already tiny — not worth risk this round.
 */
export async function resolveTableToken(token: string): Promise<string | null> {
  if (!token) return null
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }
  const { data, error } = await supabase.rpc("resolve_table_token", { p_token: token })
  if (error) throw error
  if (import.meta.env.DEV) logEgress("rpc:resolve_table_token", data, `token=${token.slice(0, 8)}…`)
  return (data as string | null) ?? null
}

/**
 * Loads the menu from the `categories` and `menu` tables. There is no offline
 * fallback: if Supabase is not configured this throws so the storefront shows
 * an error instead of stale data.
 *
 * `includeUnavailable` defaults to false so the storefront only sees live
 * dishes. Pass true from staff screens (MenuEditor) so disabled dishes can
 * still be viewed and edited.
 */
export async function fetchMenu(options: FetchMenuOptions = false): Promise<MenuData> {
  const { includeUnavailable, lang } = normalizeFetchMenuOptions(options)

  if (!includeUnavailable) {
    return fetchPublishedMenu()
  }

  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }

  // Staff list: lightweight — R2 is canonical (C-Drop, no image_base64 column).
  const menuColumns = lang
    ? `id,category,title:title_${lang},description:description_${lang},price,image,tag:tag_${lang},modifiers,not_served_windows,is_available,unavailable_dates,created_at`
    : "id,category,title_en,title_ar,description_en,description_ar,price,image,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
  const categoryColumns = lang ? `id,label:label_${lang}` : "id,label_en,label_ar"

  const menuQuery = supabase
    .from("menu")
    .select(menuColumns)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(500)
  if (!includeUnavailable) {
    menuQuery.eq("is_available", true)
  }

  const [cats, items] = await Promise.all([
    supabase
      .from("categories")
      .select(categoryColumns)
      .order("sort_order", { ascending: true })
      .limit(100),
    menuQuery,
  ])

  if (cats.error || items.error) {
    throw new Error("Something went wrong. Please try again.")
  }
  if (import.meta.env.DEV) {
    logEgress("rest:categories select lightweight", cats.data, `rows=${cats.data?.length ?? 0}`)
    logEgress("rest:menu select lightweight (R2 canonical)", items.data, `rows=${items.data?.length ?? 0}`)
  }

  const categories: Category[] = lang
    ? (((cats.data ?? []) as unknown) as LocalizedCategoryRow[]).map((r) => ({
        id: r.id,
        label: oneLanguage(r.label),
      }))
    : (((cats.data ?? []) as unknown) as CategoryRow[]).map((r) => ({
        id: r.id,
        label: { en: r.label_en, ar: r.label_ar },
      }))

  const menu: MenuItem[] = sortMenuItems(
    lang
      ? (((items.data ?? []) as unknown) as LocalizedMenuRow[]).map((r) => ({
          id: r.id,
          category: r.category,
          title: oneLanguage(r.title),
          description: oneLanguage(r.description),
          price: Number(r.price),
          image: publicImageUrl(r.image),
          imageBase64: undefined,
          tag: r.tag ? oneLanguage(r.tag) : undefined,
          modifiers: r.modifiers,
          notServedWindows: (r.not_served_windows ?? []).map((w) => ({
            from: w.from.slice(0, 5),
            to: w.to.slice(0, 5),
          })),
          isAvailable: r.is_available,
          unavailableDates: r.unavailable_dates ?? [],
          created_at: (r as unknown as { created_at?: string }).created_at,
        }))
      : (((items.data ?? []) as unknown) as MenuRow[]).map((r) => ({
          id: r.id,
          category: r.category,
          title: { en: r.title_en, ar: r.title_ar },
          description: { en: r.description_en, ar: r.description_ar },
          price: Number(r.price),
          image: publicImageUrl(r.image),
          imageBase64: undefined,
          tag: r.tag_en ? { en: r.tag_en, ar: r.tag_ar ?? "" } : undefined,
          modifiers: r.modifiers,
          notServedWindows: (r.not_served_windows ?? []).map((w) => ({
            from: w.from.slice(0, 5),
            to: w.to.slice(0, 5),
          })),
          isAvailable: r.is_available,
          unavailableDates: r.unavailable_dates ?? [],
          created_at: r.created_at,
        })),
  )

  return { categories, menu }
}

export interface MenuUpdate {
  title_en?: string
  title_ar?: string
  description_en?: string
  description_ar?: string
  price?: number
  image?: string | null
  /** @deprecated C-Drop: never sent. R2 URL in `image` is canonical. Kept so old callers type-check. */
  image_base64?: string | null
  tag_en?: string | null
  tag_ar?: string | null
  modifiers?: ModifierGroup[]
  not_served_windows?: NotServedWindow[]
  unavailable_dates?: string[]
  is_available?: boolean
  /** Fix 2: explicit clear flag — when true, image is set to NULL even with COALESCE (C-Drop: R2 canonical) */
  clearImage?: boolean
}

// Fix 2 deploy order: SQL migration (supabase/migrations/20250901_fix_update_coalesce.sql) must be live BEFORE this client ships.
// New client omits image (COALESCE preserves); old SQL would wipe NULL on every text-only save.
// Verify live: select pg_get_functiondef('public.update_menu_item_secure(text,text,text,text,text,text,numeric,text,text,jsonb,boolean,jsonb,boolean)'::regprocedure) contains 'COALESCE';
async function callUpdateMenuItemRpc(
  pin: string,
  id: string,
  updates: MenuUpdate,
): Promise<{ ok: boolean; error?: string }> {
  if (!supabase) return { ok: false, error: GENERIC_ERROR }
  // C-Drop: R2 is canonical — never send p_image_base64 (RPC keeps the param with default null for compat, ignored server-side).
  const { error } = await supabase.rpc("update_menu_item_secure", {
    p_pin: pin,
    p_id: id,
    p_title_en: updates.title_en,
    p_title_ar: updates.title_ar,
    p_description_en: updates.description_en,
    p_description_ar: updates.description_ar,
    p_price: updates.price,
    p_image: updates.image ?? null,
    p_not_served_windows: updates.not_served_windows,
    p_is_available: updates.is_available,
    p_modifiers: updates.modifiers,
    p_clear_image: updates.clearImage ?? false,
  })
  if (error) {
    logError(error, "update_menu_item_secure")
    return { ok: false, error: sanitizeStaffError(error.message, GENERIC_ERROR) }
  }
  return { ok: true }
}

/**
 * Persists an edited menu row from the kitchen dashboard.
 * Marks menuDirty for manual Publish (image/title etc).
 */
export async function updateMenuItem(
  pin: string,
  id: string,
  updates: MenuUpdate,
): Promise<MutationResult> {
  const res = await callUpdateMenuItemRpc(pin, id, updates)
  if (!res.ok) return res
  return mutationSuccess(pin, id)
}

/**
 * Persists an edited menu row without marking dirty — used for availability auto-publish to avoid flicker.
 */
export async function updateMenuItemAuto(
  pin: string,
  id: string,
  updates: MenuUpdate,
): Promise<MutationResult> {
  const res = await callUpdateMenuItemRpc(pin, id, updates)
  if (!res.ok) return res
  // no markMenuDirty — caller will auto-publish via publishMenuJsonForIds
  return { ok: true }
}

/**
 * Permanently removes a menu item from the database.
 */
export async function deleteMenuItem(
  pin: string,
  id: string,
): Promise<MutationResult> {
  if (!supabase) return { ok: false, error: GENERIC_ERROR }
  const { error } = await supabase.rpc("delete_menu_item_secure", {
    p_pin: pin,
    p_id: id,
  })
  if (error) {
    logError(error, "delete_menu_item_secure")
    return { ok: false, error: sanitizeStaffError(error.message, GENERIC_ERROR) }
  }
  return mutationSuccess(pin, id)
}

export interface MenuInsert {
  id: string
  category: string
  title_en: string
  title_ar: string
  description_en: string
  description_ar: string
  price: number
  image?: string | null
  /** @deprecated C-Drop: never sent. R2 URL in `image` is canonical. Kept so old callers type-check. */
  image_base64?: string | null
  not_served_windows?: NotServedWindow[]
  is_available?: boolean
  modifiers?: ModifierGroup[]
}

/**
 * Creates a new menu item from the kitchen dashboard.
 */
export async function insertMenuItem(
  pin: string,
  item: MenuInsert,
): Promise<MutationResult> {
  if (!supabase) return { ok: false, error: GENERIC_ERROR }
  const { error } = await supabase.rpc("insert_menu_item_secure", {
    p_pin: pin,
    p_id: item.id,
    p_category: item.category,
    p_title_en: item.title_en,
    p_title_ar: item.title_ar,
    p_description_en: item.description_en,
    p_description_ar: item.description_ar,
    p_price: item.price,
    p_image: item.image ?? null,
    p_not_served_windows: item.not_served_windows ?? [],
    p_is_available: item.is_available ?? true,
    p_modifiers: item.modifiers ?? [],
  })
  if (error) {
    logError(error, "insert_menu_item_secure")
    return { ok: false, error: sanitizeStaffError(error.message, GENERIC_ERROR) }
  }
  return mutationSuccess(pin, item.id)
}

export interface CategoryInsert {
  id: string
  label_en: string
  label_ar: string
}

/**
 * Creates a new category from the kitchen dashboard.
 */
export async function insertCategory(
  pin: string,
  category: CategoryInsert,
): Promise<MutationResult> {
  if (!supabase) return { ok: false, error: GENERIC_ERROR }
  const { error } = await supabase.rpc("insert_category_secure", {
    p_pin: pin,
    p_id: category.id,
    p_label_en: category.label_en,
    p_label_ar: category.label_ar,
  })
  if (error) {
    logError(error, "insert_category_secure")
    return { ok: false, error: sanitizeStaffError(error.message, GENERIC_ERROR) }
  }
  markMenuDirtyFull()
  return { ok: true }
}

/**
 * Permanently removes a category and all menu items assigned to it.
 */
export async function deleteCategory(
  pin: string,
  id: string,
): Promise<MutationResult> {
  if (!supabase) return { ok: false, error: GENERIC_ERROR }
  const { error } = await supabase.rpc("delete_category_secure", {
    p_pin: pin,
    p_id: id,
  })
  if (error) {
    logError(error, "delete_category_secure")
    return { ok: false, error: sanitizeStaffError(error.message, GENERIC_ERROR) }
  }
  markMenuDirtyFull()
  return { ok: true }
}

export interface OrderPayload {
  table_number: string
  customer_name: string
  notes: string
  local_date: string
  local_time: string
  items: Array<{
    itemId: string
    quantity: number
    modifiers: Array<{ groupId: string; optionId: string }>
  }>
}

function localDateKey(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function localTimeKey(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

export function buildOrderPayload(args: {
  tableNumber: string
  customerName: string
  notes: string
  lines: CartLine[]
}): OrderPayload {
  const MAX_ITEMS = 50
  const MAX_QTY = 99

  if (args.lines.length > MAX_ITEMS) {
    throw new Error(`Maximum ${MAX_ITEMS} items per order`)
  }
  for (const line of args.lines) {
    if (line.quantity > MAX_QTY) {
      throw new Error(`Maximum quantity per item is ${MAX_QTY}`)
    }
  }

  const now = new Date()
  return {
    table_number: args.tableNumber,
    customer_name: args.customerName.trim(),
    notes: args.notes.trim(),
    local_date: localDateKey(now),
    local_time: localTimeKey(now),
    items: args.lines.map((l) => ({
      itemId: l.itemId,
      quantity: l.quantity,
      modifiers: l.modifiers.map((m) => ({
        groupId: m.groupId,
        optionId: m.optionId,
      })),
    })),
  }
}

/**
 * Places an order or returns the previously placed order for the same checkout ID.
 * The RPC validates the table token and derives the table number server-side.
 */
export async function submitOrder(
  payload: OrderPayload,
  token: string,
  checkoutId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!supabase) {
    return { ok: false, error: GENERIC_ERROR }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20_000)
  try {
    const { data, error } = await supabase.rpc("submit_order_with_checkout_id", {
      p_token: token,
      p_checkout_id: checkoutId,
      p_customer_name: payload.customer_name,
      p_notes: payload.notes,
      p_items: payload.items,
      p_local_date: payload.local_date,
      p_local_time: payload.local_time,
    }).abortSignal(controller.signal)
    if (import.meta.env.DEV) logEgress("rpc:submit_order_with_checkout_id", data ?? { ok: !error }, `items=${payload.items.length}`)
    if (error) {
      logError(error, "submit_order_with_checkout_id")
      return { ok: false, error: sanitizeOrderError(error.message) }
    }
    return typeof data === "string" && data.length > 0
      ? { ok: true }
      : { ok: false, error: GENERIC_ERROR }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Validates the kitchen PIN using the server-side RPC function.
 * There is intentionally NO client-side fallback secret: if Supabase is not
 * configured the app throws an initialization error instead of accepting a
 * hardcoded PIN.
 */
export async function verifyKitchenPin(pin: string): Promise<boolean> {
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }
  const { data, error } = await supabase.rpc("verify_kitchen_pin", { p_pin: pin.trim() })
  if (error) {
    logError(error, "supabase pin-verify")
    return false
  }
  return Boolean(data)
}

/**
 * Updates the kitchen PIN via the server-side RPC.
 * Verifies old PIN, stores new PIN as plain text.
 */
export async function updateKitchenPin(oldPin: string, newPin: string): Promise<boolean> {
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }
  const { data, error } = await supabase.rpc("update_kitchen_pin", { p_old_pin: oldPin.trim(), p_new_pin: newPin.trim() })
  if (error) {
    logError(error, "supabase pin-update")
    return false
  }
  return Boolean(data)
}

export interface TableSummary {
  tableNumber: string
  orderCount: number
  total: number
  lastOrderAt: string
}

export async function fetchTablesSummary(): Promise<TableSummary[]> {
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }

  // Phase 2: server-side aggregation via get_tables_summary(p_pin) RPC.
  // PIN-gated: requires kitchen PIN (staff) — prevents anon storefront scraping staff aggregates.
  // Falls back to client aggregation if RPC missing / PIN not yet available (migration).
  const pin = typeof window !== "undefined" ? sessionStorage.getItem("kitchenPin") : null
  if (pin) {
    try {
      // Fix 3: single RPC get_checkout_dashboard merges summary + tables (1 round-trip vs 2)
      const { data: dashData, error: dashError } = await supabase.rpc("get_checkout_dashboard", { p_pin: pin })
      if (!dashError && dashData && typeof dashData === "object" && Array.isArray((dashData as { summary?: unknown }).summary)) {
        if (import.meta.env.DEV) logEgress("rpc:get_checkout_dashboard", dashData, `tables=${(dashData as { tables?: unknown[] }).tables?.length ?? 0}`)
        const dash = dashData as { tables: unknown; summary: unknown }
        const tableNumbersRaw = Array.isArray(dash.tables) ? (dash.tables as unknown[]) : []
        const summaryRaw = Array.isArray(dash.summary) ? (dash.summary as unknown[]) : []
        const summary = new Map<string, TableSummary>()
        for (const row of summaryRaw as Array<{ table_number: string; order_count: number | string; total: number | string; last_order_at: string }>) {
          const tn = String(row.table_number).padStart(2, "0")
          summary.set(tn, {
            tableNumber: tn,
            orderCount: Number(row.order_count),
            total: Number(row.total),
            lastOrderAt: row.last_order_at,
          })
        }
        let tableNumbers: string[] = (tableNumbersRaw as string[]).filter((v) => typeof v === "string")
        if (tableNumbers.length === 0) tableNumbers = [...summary.keys()]
        const result: TableSummary[] = tableNumbers.map((tn) => {
          const padded = tn.padStart(2, "0")
          return summary.get(padded) ?? { tableNumber: padded, orderCount: 0, total: 0, lastOrderAt: "" }
        })
        result.sort((a, b) => Number(a.tableNumber) - Number(b.tableNumber))
        return result
      }
      // Fallback to legacy two-RPC path if new RPC missing (migration not yet applied)
      const { data: rpcData, error: rpcError } = await supabase.rpc("get_tables_summary", { p_pin: pin })
      if (import.meta.env.DEV && !rpcError) logEgress("rpc:get_tables_summary", rpcData, `rows=${Array.isArray(rpcData) ? rpcData.length : 0}`)
      if (!rpcError && Array.isArray(rpcData)) {
        const summary = new Map<string, TableSummary>()
        for (const row of rpcData as Array<{ table_number: string; order_count: number | string; total: number | string; last_order_at: string }>) {
          const tn = String(row.table_number).padStart(2, "0")
          summary.set(tn, {
            tableNumber: tn,
            orderCount: Number(row.order_count),
            total: Number(row.total),
            lastOrderAt: row.last_order_at,
          })
        }
        // Merge with authoritative table list so empty tables still appear (list_table_numbers is public, low sensitivity)
        let tableNumbers: string[] = []
        const { data: nums, error: numsError } = await supabase.rpc("list_table_numbers")
        if (import.meta.env.DEV && !numsError) logEgress("rpc:list_table_numbers", nums, `count=${Array.isArray(nums) ? nums.length : 0}`)
        if (numsError) {
          logError(numsError, "supabase list-table-numbers")
        } else {
          tableNumbers = (nums ?? []) as string[]
        }
        if (tableNumbers.length === 0) {
          tableNumbers = [...summary.keys()]
        }
        const result: TableSummary[] = tableNumbers.map((tn) => {
          const padded = tn.padStart(2, "0")
          return summary.get(padded) ?? { tableNumber: padded, orderCount: 0, total: 0, lastOrderAt: "" }
        })
        result.sort((a, b) => Number(a.tableNumber) - Number(b.tableNumber))
        return result
      }
      if (rpcError) logError(rpcError, "supabase get_tables_summary fallback")
      else logError(dashError, "supabase get_checkout_dashboard fallback")
    } catch (e) {
      logError(e, "supabase get_tables_summary exception fallback")
    }
  } else {
    logError("No kitchenPin for get_tables_summary — falling back to client aggregation (migration)", "supabase get_tables_summary")
  }

  // Fallback: client aggregation (24h window, limit 200) — respects RLS public read; used if PIN not available pre-migration
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const { data, error } = await supabase
    .from("orders")
    .select("table_number, total, created_at")
    .gte("created_at", oneDayAgo)
    .order("created_at", { ascending: false })
    .limit(200)

  if (error) {
    logError(error, "fetch_tables_summary_fallback")
    throw new Error(GENERIC_ERROR)
  }

  const summary = new Map<string, TableSummary>()
  for (const row of (data ?? []) as { table_number: string; total: number; created_at: string }[]) {
    const tn = String(row.table_number).padStart(2, "0")
    const existing = summary.get(tn)
    if (existing) {
      existing.orderCount += 1
      existing.total += Number(row.total)
    } else {
      summary.set(tn, {
        tableNumber: tn,
        orderCount: 1,
        total: Number(row.total),
        lastOrderAt: row.created_at,
      })
    }
  }

  let tableNumbers: string[] = []
  if (supabase) {
    const { data: nums, error: numsError } = await supabase.rpc("list_table_numbers")
    if (numsError) {
      logError(numsError, "supabase list-table-numbers")
    } else {
      tableNumbers = (nums ?? []) as string[]
    }
  }
  if (tableNumbers.length === 0) {
    tableNumbers = [...summary.keys()]
  }

  const result: TableSummary[] = tableNumbers.map((tn) => {
    const padded = tn.padStart(2, "0")
    return summary.get(padded) ?? { tableNumber: padded, orderCount: 0, total: 0, lastOrderAt: "" }
  })
  result.sort((a, b) => Number(a.tableNumber) - Number(b.tableNumber))
  return result
}

// Phase 3: Split checkout order queries — summary (without items) + detail (by id with items)
// Summary: used for lightweight paginated lists; detail: when user opens a specific order.
// Requirement: Do NOT fetch items for every history row; keep initial payload small.

// Lightweight paginated list for a table — WITHOUT items/notes/payment_method (saves ~90% per row).
// 48h window, newest-first, cursor pagination on (created_at desc, id desc) to avoid OFFSET.
// Cursor: last row's (created_at, id) from previous page. Limit 30 initial.
export async function fetchTableOrdersPage(
  tableNumber: string,
  opts: { cursor?: { created_at: string; id: string }; limit?: number } = {}
): Promise<any[]> {
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 50)
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
  let query = supabase
    .from("orders")
    .select("id, created_at, customer_name, total, paid")
    .eq("table_number", tableNumber)
    .gte("created_at", twoDaysAgo)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit)

  // Cursor pagination: (created_at, id) < (cursor.created_at, cursor.id) for desc order.
  // Supabase or() syntax: created_at < cursor.created_at OR (created_at = cursor.created_at AND id < cursor.id)
  if (opts.cursor) {
    const cAt = opts.cursor.created_at
    const cId = opts.cursor.id
    // Escape quotes for safe or filter
    const safeAt = cAt.replace(/"/g, '\\"')
    const safeId = cId.replace(/"/g, '\\"')
    query = query.or(`and(created_at.eq."${safeAt}",id.lt."${safeId}"),created_at.lt."${safeAt}"`)
  }

  const { data, error } = await query
  if (error) {
    logError(error, "fetch_table_orders_page")
    throw new Error(GENERIC_ERROR)
  }
  return data ?? []
}

// Alias for first page (kept for compatibility)
export async function fetchTableOrdersSummary(tableNumber: string): Promise<any[]> {
  return fetchTableOrdersPage(tableNumber, { limit: 30 })
}

// Full detail for a single order (items + notes). Fetch by exact id.
export async function fetchOrderDetail(orderId: string): Promise<any | null> {
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }
  const { data, error } = await supabase
    .from("orders")
    .select("id, created_at, table_number, customer_name, notes, items, total, paid")
    .eq("id", orderId)
    .single()

  if (error) {
    logError(error, "fetch_order_detail")
    throw new Error(GENERIC_ERROR)
  }
  return data ?? null
}

// Legacy detail fetch with items — now 48h/30 but kept for kitchen/compat where items needed immediately.
// For checkout history with pagination, prefer fetchTableOrdersPage (slim) + fetchOrderDetail (on open).
export async function fetchTableOrders(tableNumber: string): Promise<any[]> {
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
  const { data, error } = await supabase
    .from("orders")
    .select("id, created_at, customer_name, notes, items, total, paid")
    .eq("table_number", tableNumber)
    .gte("created_at", twoDaysAgo)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(30)

  if (error) {
    logError(error, "fetch_table_orders")
    throw new Error(GENERIC_ERROR)
  }
  return data ?? []
}

export async function fetchKitchenQueueVersion(limit: number, signal: AbortSignal): Promise<string> {
  const pin = sessionStorage.getItem("kitchenPin")
  if (!supabase || !pin) throw new Error(GENERIC_ERROR)

  const { data, error } = await supabase
    .rpc("get_kitchen_queue_version", { p_pin: pin, p_limit: limit })
    .abortSignal(signal)
  if (error || typeof data !== "string") throw new Error(GENERIC_ERROR)
  return data
}

// Keep items and only the columns the kitchen displays.
// Explicit column list (no SELECT *) — excludes payment_method, status etc.
// PIN-gated via fetch_kitchen_orders(p_pin, p_limit) RPC; fallback to direct RLS public read.
// Fix 4 deferred: notes truncation (80→200) not applied — saves only ~1.6 MB/mo but risks cutting allergy text.
// Before truncating, run: SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY length(notes)) FROM orders WHERE created_at>now()-'7d'::interval;
// If 95th <150, reconsider with left(notes,200). Deferred as not worth risk vs 0.03% of 5 GB.
export async function fetchKitchenOrders(limit = 30, signal?: AbortSignal): Promise<any[]> {
  if (!supabase) {
    throw new Error(GENERIC_ERROR)
  }
  const pin = typeof window !== "undefined" ? sessionStorage.getItem("kitchenPin") : null
  if (pin) {
    try {
      const query = supabase.rpc("fetch_kitchen_orders", { p_pin: pin, p_limit: limit })
      const { data: rpcData, error: rpcError } = await (signal ? query.abortSignal(signal) : query)
      if (import.meta.env.DEV && !rpcError && rpcData) logEgress("rpc:fetch_kitchen_orders", rpcData, `limit=${limit} rows=${Array.isArray(rpcData) ? rpcData.length : 0}`)
      if (!rpcError && rpcData) return rpcData as any[]
      logError(rpcError, "supabase fetch_kitchen_orders fallback")
    } catch (e) {
      logError(e, "supabase fetch_kitchen_orders exception fallback")
    }
  } else {
    logError("No kitchenPin for fetch_kitchen_orders — fallback to direct query", "supabase fetch_kitchen_orders")
  }
  if (signal?.aborted) throw new Error(GENERIC_ERROR)

  const query = supabase
    .from("orders")
    .select("id, created_at, table_number, customer_name, notes, items, total, paid")
    .eq("paid", false)
    .gt("created_at", new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString())
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 100))
  const { data, error } = await (signal ? query.abortSignal(signal) : query)

  if (import.meta.env.DEV && !error) logEgress("rest:orders kitchen fallback", data, `rows=${data?.length ?? 0}`)
  if (error) {
    logError(error, "fetch_kitchen_orders")
    throw new Error(GENERIC_ERROR)
  }
  return data ?? []
}

export async function markOrderPaid(
  pin: string,
  orderId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!supabase) return { ok: false, error: GENERIC_ERROR }
  const { error } = await supabase.rpc("mark_order_paid_secure", {
    p_pin: pin,
    p_order_id: orderId,
  })
  if (error) {
    logError(error, "mark_order_paid")
    return { ok: false, error: sanitizeStaffError(error.message, GENERIC_ERROR) }
  }
  return { ok: true }
}

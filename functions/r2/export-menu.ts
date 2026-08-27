import { formatMenuPayload, type CategoryRow, type MenuRow } from "../_shared/menu-json"
import { signedR2Request } from "../_shared/r2-s3"

const MENU_CACHE_CONTROL = "public, max-age=5, s-maxage=15, stale-while-revalidate=30"
const MENU_COLUMNS = "id,category,title_en,title_ar,description_en,description_ar,price,image,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
const CATEGORY_COLUMNS = "id,label_en,label_ar"
const RESPONSE_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: RESPONSE_HEADERS,
  })
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text()
  if (!response.ok) {
    throw new Error(text.slice(0, 500) || `Request failed: ${response.status}`)
  }
  return JSON.parse(text) as T
}

function envValue(env: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = env[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

export const onRequestOptions: PagesFunction = async () => {
  return new Response(null, {
    status: 204,
    headers: RESPONSE_HEADERS,
  })
}

export const onRequestPost: PagesFunction = async (context) => {
  try {
    const body = (await context.request.json().catch(() => null)) as { pin?: unknown } | null
    const pin = typeof body?.pin === "string" ? body.pin.trim() : ""
    if (!pin) return json({ error: "pin is required" }, 400)

    const env = context.env as Record<string, unknown>
    const SUPABASE_URL = envValue(env, "SUPABASE_URL", "VITE_SUPABASE_URL")
    const SUPABASE_ANON_KEY = envValue(env, "SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY")
    const SUPABASE_SERVICE_ROLE_KEY = envValue(env, "SUPABASE_SERVICE_ROLE_KEY", "VITE_SUPABASE_SERVICE_ROLE_KEY")
    const R2_ACCOUNT_ID = envValue(env, "R2_ACCOUNT_ID", "VITE_R2_ACCOUNT_ID")
    const R2_ACCESS_KEY_ID = envValue(env, "R2_ACCESS_KEY_ID", "VITE_R2_ACCESS_KEY_ID")
    const R2_SECRET_ACCESS_KEY = envValue(env, "R2_SECRET_ACCESS_KEY", "VITE_R2_SECRET_ACCESS_KEY")
    const R2_BUCKET = envValue(env, "R2_BUCKET_NAME", "VITE_R2_BUCKET_NAME") || "menu-images"
    const R2_PUBLIC_URL = envValue(env, "R2_PUBLIC_URL", "VITE_R2_PUBLIC_URL")

    const missing: string[] = []
    if (!SUPABASE_URL) missing.push("SUPABASE_URL")
    if (!SUPABASE_ANON_KEY && !SUPABASE_SERVICE_ROLE_KEY) missing.push("SUPABASE_ANON_KEY or SUPABASE_SERVICE_ROLE_KEY")
    if (!R2_ACCOUNT_ID) missing.push("R2_ACCOUNT_ID")
    if (!R2_ACCESS_KEY_ID) missing.push("R2_ACCESS_KEY_ID")
    if (!R2_SECRET_ACCESS_KEY) missing.push("R2_SECRET_ACCESS_KEY")
    if (!R2_PUBLIC_URL) missing.push("R2_PUBLIC_URL")
    if (missing.length > 0) return json({ error: `Missing env vars: ${missing.join(", ")}` }, 500)

    const verifyKey = SUPABASE_ANON_KEY || SUPABASE_SERVICE_ROLE_KEY
    const verifyRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/verify_kitchen_pin`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: verifyKey,
        Authorization: `Bearer ${verifyKey}`,
      },
      body: JSON.stringify({ p_pin: pin }),
    })

    const verified = await readJson<boolean>(verifyRes)
    if (!verified) return json({ error: "Invalid PIN" }, 401)

    const readKey = SUPABASE_SERVICE_ROLE_KEY || verifyKey
    const supabaseHeaders = {
      apikey: readKey,
      Authorization: `Bearer ${readKey}`,
    }

    // Explicit limit 1000 prevents silent PostgREST default truncation (fails loud if >1000 items)
    const [categories, menuRows] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, {
        headers: supabaseHeaders,
      }).then((response) => readJson<CategoryRow[]>(response)),
      fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS}&order=created_at.asc&order=id.asc&limit=1000`, {
        headers: supabaseHeaders,
      }).then((response) => readJson<MenuRow[]>(response)),
    ])

    const payload = formatMenuPayload(categories, menuRows, R2_PUBLIC_URL)

    // Embed images as Base64 data URIs so customers fetch single menu.json (no per-image R2 reads)
    // Keep dishes/*.webp in R2 as permanent source (~5MB). Worker fetch+base64 without sharp (already 800w 0.65).
    async function arrayBufferToBase64(buffer: ArrayBuffer): Promise<string> {
      const bytes = new Uint8Array(buffer)
      const chunk = 8192
      let binary = ""
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
      }
      return btoa(binary)
    }
    async function fetchAndEncode(imagePath: string): Promise<string | undefined> {
      if (!imagePath) return undefined
      const trimmed = imagePath.trim()
      if (trimmed.startsWith("data:image/")) return trimmed
      const clean = trimmed.split("?")[0].split("#")[0]
      const base = R2_PUBLIC_URL.replace(/\/+$/, "")
      let url: string
      if (clean.startsWith(base)) url = clean
      else if (!/^https?:\/\//i.test(clean)) url = `${base}/${clean.replace(/^\/+/, "")}`
      else {
        const marker = "/storage/v1/object/public/menu-images/"
        const idx = clean.indexOf(marker)
        if (idx !== -1) url = `${base}/${clean.slice(idx + marker.length).replace(/^\/+/, "")}`
        else return undefined
      }
      try {
        const res = await fetch(url)
        if (!res.ok) return undefined
        const ct = res.headers.get("content-type") || "image/webp"
        const buf = await res.arrayBuffer()
        if (buf.byteLength > 5 * 1024 * 1024) return undefined
        const b64 = await arrayBufferToBase64(buf)
        return `data:${ct};base64,${b64}`
      } catch {
        return undefined
      }
    }
    {
      const CONCURRENCY = 10
      let idx = 0
      const queue = payload.menu
      async function worker() {
        while (idx < queue.length) {
          const cur = idx++
          const it = queue[cur]
          if (!it.image) continue
          const dataUrl = await fetchAndEncode(it.image)
          if (dataUrl) it.image = dataUrl
        }
      }
      if (queue.length > 0) {
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()))
      }
    }

    const bodyBytes = new TextEncoder().encode(JSON.stringify(payload))
    const uploadRes = await signedR2Request({
      accountId: R2_ACCOUNT_ID,
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
      bucket: R2_BUCKET,
    }, {
      method: "PUT",
      key: "menu.json",
      body: bodyBytes.buffer.slice(bodyBytes.byteOffset, bodyBytes.byteOffset + bodyBytes.byteLength),
      contentType: "application/json",
      cacheControl: MENU_CACHE_CONTROL,
    })

    if (!uploadRes.ok) {
      const detail = await uploadRes.text()
      return json({ error: "R2 menu export failed", status: uploadRes.status, detail: detail.slice(0, 500) }, 500)
    }

    return json({
      ok: true,
      publicUrl: `${R2_PUBLIC_URL.replace(/\/+$/, "")}/menu.json`,
      categories: payload.categories.length,
      items: payload.menu.length,
    })
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Unknown error" }, 500)
  }
}

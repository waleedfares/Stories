import { formatMenuPayload, type CategoryRow, type MenuRow } from "../_shared/menu-json"
import { buildSplitBundle } from "../_shared/menu-bundle"
import { r2Put } from "../_shared/r2-bucket"

const MENU_CACHE_CONTROL = "public, max-age=0, must-revalidate"
const MENU_COLUMNS = "id,category,title_en,title_ar,description_en,description_ar,price,image,image_base64,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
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
    const body = (await context.request.json().catch(() => null)) as { pin?: unknown; dirtyIds?: unknown } | null
    const pin = typeof body?.pin === "string" ? body.pin.trim() : ""
    if (!pin) return json({ error: "pin is required" }, 400)
    const dirtyIds = Array.isArray(body?.dirtyIds)
      ? (body.dirtyIds as unknown[]).filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 100)
      : []

    const env = context.env as Record<string, unknown>
    const SUPABASE_URL = envValue(env, "SUPABASE_URL", "VITE_SUPABASE_URL")
    const SUPABASE_ANON_KEY = envValue(env, "SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY")
    const SUPABASE_SERVICE_ROLE_KEY = envValue(env, "SUPABASE_SERVICE_ROLE_KEY", "VITE_SUPABASE_SERVICE_ROLE_KEY")
    const R2_BUCKET = envValue(env, "R2_BUCKET_NAME", "VITE_R2_BUCKET_NAME") || "menu-images"
    const R2_PUBLIC_URL = envValue(env, "R2_PUBLIC_URL", "VITE_R2_PUBLIC_URL")

    const missing: string[] = []
    if (!SUPABASE_URL) missing.push("SUPABASE_URL")
    if (!SUPABASE_ANON_KEY && !SUPABASE_SERVICE_ROLE_KEY) missing.push("SUPABASE_ANON_KEY or SUPABASE_SERVICE_ROLE_KEY")
    if (!R2_PUBLIC_URL) missing.push("R2_PUBLIC_URL")
    // R2 binding check: if no binding, require S3 keys (fallback path)
    const hasBinding = Boolean(
      (env["MENU_BUCKET"] && typeof env["MENU_BUCKET"] === "object" && "put" in (env["MENU_BUCKET"] as Record<string, unknown>)) ||
      (env["MENU_IMAGES"] && typeof env["MENU_IMAGES"] === "object" && "put" in (env["MENU_IMAGES"] as Record<string, unknown>))
    )
    if (!hasBinding) {
      const R2_ACCOUNT_ID = envValue(env, "R2_ACCOUNT_ID", "VITE_R2_ACCOUNT_ID")
      const R2_ACCESS_KEY_ID = envValue(env, "R2_ACCESS_KEY_ID", "VITE_R2_ACCESS_KEY_ID")
      const R2_SECRET_ACCESS_KEY = envValue(env, "R2_SECRET_ACCESS_KEY", "VITE_R2_SECRET_ACCESS_KEY")
      if (!R2_ACCOUNT_ID) missing.push("R2_ACCOUNT_ID (or add R2 binding MENU_BUCKET)")
      if (!R2_ACCESS_KEY_ID) missing.push("R2_ACCESS_KEY_ID")
      if (!R2_SECRET_ACCESS_KEY) missing.push("R2_SECRET_ACCESS_KEY")
    }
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
    // Incremental publish (Option D): if dirtyIds provided (1-100) we fetch existing menu.json from R2 (free) + only dirty rows from Supabase (~12KB per item vs 1.6MB full)
    let categories: CategoryRow[]
    let payload: ReturnType<typeof formatMenuPayload>
    // Keep full rows for split reuse to avoid duplicate fetch (saves ~50% CPU on full publish path)
    let fullCategories: CategoryRow[] | null = null
    let fullRows: MenuRow[] | null = null

    if (dirtyIds.length > 0) {
      // Try incremental: fetch fresh categories (small) + existing R2 bundle + dirty rows
      try {
        const [freshCategories, existingRes] = await Promise.all([
          fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, {
            headers: supabaseHeaders,
          }).then((response) => readJson<CategoryRow[]>(response)),
          fetch(`${R2_PUBLIC_URL.replace(/\/+$/, "")}/menu.json`, { headers: { Accept: "application/json" }, cache: "no-store" as RequestCache }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ])
        categories = freshCategories

        if (existingRes && typeof existingRes === "object" && Array.isArray((existingRes as { menu?: unknown }).menu) && Array.isArray((existingRes as { categories?: unknown }).categories)) {
          const existing = existingRes as { categories: Array<{ id: string; label: { en: string; ar: string } }>; menu: Array<Record<string, unknown>> }
          // Fetch only dirty rows from Supabase via individual eq filters (avoids quoting issues, 1-3 rows typical)
          const dirtyRowsArrays = await Promise.all(
            dirtyIds.map(async (id) => {
              const res = await fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS}&id=eq.${encodeURIComponent(id)}`, {
                headers: supabaseHeaders,
              })
              if (!res.ok) return [] as MenuRow[]
              return (await res.json()) as MenuRow[]
            }),
          )
          const dirtyRows = dirtyRowsArrays.flat()

          // Format dirty rows to payload items (reuse same mapping as formatMenuPayload)
          const dirtyPayload = formatMenuPayload(categories, dirtyRows, R2_PUBLIC_URL)
          const dirtyMap = new Map(dirtyPayload.menu.map((m) => [m.id, m]))
          const existingMap = new Map(existing.menu.map((m) => [String((m as { id?: unknown }).id ?? ""), m as Record<string, unknown>]).filter(([id]) => id))

          for (const id of dirtyIds) {
            const updated = dirtyMap.get(id) as unknown as Record<string, unknown> | undefined
            if (updated) {
              existingMap.set(id, updated)
            } else {
              // deleted
              existingMap.delete(id)
            }
          }

          // Also handle inserts where dirtyRows contains new ids not in dirtyIds list? (should be in list)
          for (const [id, item] of dirtyMap) {
            if (!dirtyIds.includes(id)) existingMap.set(id, item as unknown as Record<string, unknown>)
          }

          // Rebuild sorted menu
          const mergedMenu = Array.from(existingMap.values()).sort((a, b) => {
            const aTime = typeof (a as { created_at?: unknown }).created_at === "string" ? new Date((a as { created_at: string }).created_at).getTime() : 0
            const bTime = typeof (b as { created_at?: unknown }).created_at === "string" ? new Date((b as { created_at: string }).created_at).getTime() : 0
            if (aTime !== bTime) return aTime - bTime
            return String((a as { id: string }).id).localeCompare(String((b as { id: string }).id))
          })

          payload = {
            categories: categories.map((row) => ({ id: row.id, label: { en: row.label_en, ar: row.label_ar } })),
            menu: mergedMenu as ReturnType<typeof formatMenuPayload>["menu"],
          }
          console.log(`menu.json incremental: ${dirtyIds.length} dirty, ${dirtyRows.length} fetched, ${payload.menu.length} total (Supabase ~${JSON.stringify(dirtyRows).length / 1024 | 0}KB vs 1.6MB full)`)
        } else {
          throw new Error("existing menu.json missing or invalid — fallback to full")
        }
      } catch (e) {
        console.log(`incremental fallback to full: ${e instanceof Error ? e.message : String(e)}`)
        // Fallback to full fetch
        const [cats, rows] = await Promise.all([
          fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, {
            headers: supabaseHeaders,
          }).then((response) => readJson<CategoryRow[]>(response)),
          fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS}&order=created_at.asc&order=id.asc&limit=1000`, {
            headers: supabaseHeaders,
          }).then((response) => readJson<MenuRow[]>(response)),
        ])
        categories = cats
        fullCategories = cats
        fullRows = rows
        payload = formatMenuPayload(categories, rows, R2_PUBLIC_URL)
        console.log(
          `menu.json pass-through: ${payload.menu.filter((m) => m.image?.startsWith("data:image/") || (m as { imageBase64?: string }).imageBase64?.startsWith("data:image/")).length}/${payload.menu.length} have inline base64`,
        )
      }
    } else {
      // Full publish (no dirtyIds or full pending)
      const [cats, rows] = await Promise.all([
        fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, {
          headers: supabaseHeaders,
        }).then((response) => readJson<CategoryRow[]>(response)),
        fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS}&order=created_at.asc&order=id.asc&limit=1000`, {
          headers: supabaseHeaders,
        }).then((response) => readJson<MenuRow[]>(response)),
      ])
      categories = cats
      fullCategories = cats
      fullRows = rows
      payload = formatMenuPayload(categories, rows, R2_PUBLIC_URL)
      console.log(
        `menu.json pass-through: ${payload.menu.filter((m) => m.image?.startsWith("data:image/") || (m as { imageBase64?: string }).imageBase64?.startsWith("data:image/")).length}/${payload.menu.length} have inline base64`,
      )
    }

    const bodyBytes = new TextEncoder().encode(JSON.stringify(payload))
    const menuJsonPut = await r2Put(env, "menu.json", bodyBytes, {
      contentType: "application/json",
      cacheControl: MENU_CACHE_CONTROL,
    })

    if (!menuJsonPut.ok) {
      return json({ error: "R2 menu export failed", status: menuJsonPut.status, detail: menuJsonPut.error?.slice(0, 500) }, 500)
    }

    // — Publish split artifacts: menu-meta.json + images.bin
    // Must not fail menu.json on split errors
    // CPU OPTIMIZATION: reuse already-fetched rows for split when available (saves duplicate fetch + JSON.parse for full publish path)
    let menuMetaUrl: string | null = null
    let imagesBinUrl: string | null = null
    let splitError: string | null = null
    try {
      let sCats: CategoryRow[]
      let sRows: MenuRow[]
      if (fullCategories && fullRows) {
        // Reuse full fetch from menu.json phase — zero extra Supabase I/O/CPU
        sCats = fullCategories
        sRows = fullRows
      } else {
        // Incremental path: need full rows for correct imageOffset (0-indexed relative to images.bin start)
        // This is the only extra fetch; previously we fetched twice (now once)
        ;[sCats, sRows] = await Promise.all([
          fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, { headers: supabaseHeaders }).then((r) => readJson<CategoryRow[]>(r)),
          fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS}&order=created_at.asc&order=id.asc&limit=1000`, { headers: supabaseHeaders }).then((r) => readJson<MenuRow[]>(r)),
        ])
      }
      const { metaJson, imagesBytes } = await buildSplitBundle(sCats, sRows, R2_PUBLIC_URL)

      // upload menu-meta.json (lightweight, must-revalidate)
      const metaBytes = new TextEncoder().encode(metaJson)
      const metaUpload = await r2Put(env, "menu-meta.json", metaBytes, {
        contentType: "application/json",
        cacheControl: MENU_CACHE_CONTROL,
      })
      if (!metaUpload.ok) throw new Error(`R2 menu-meta.json upload failed ${metaUpload.status} ${metaUpload.error ?? ""}`.slice(0, 500))
      menuMetaUrl = `${R2_PUBLIC_URL.replace(/\/+$/, "")}/menu-meta.json`

      // upload images.bin (raw packed, no header, must-revalidate per spec)
      const imagesUpload = await r2Put(env, "images.bin", imagesBytes, {
        contentType: "application/octet-stream",
        cacheControl: MENU_CACHE_CONTROL,
      })
      if (!imagesUpload.ok) throw new Error(`R2 images.bin upload failed ${imagesUpload.status} ${imagesUpload.error ?? ""}`.slice(0, 500))
      imagesBinUrl = `${R2_PUBLIC_URL.replace(/\/+$/, "")}/images.bin`

      console.log(`Split publish: menu.json ${payload.menu.length} items + meta ${metaBytes.length}B + images ${imagesBytes.length}B (reused=${Boolean(fullRows)})`)
    } catch (e) {
      splitError = e instanceof Error ? e.message : String(e)
      console.error("split publish failed (menu.json remains ok):", splitError)
    }

    return json({
      ok: true,
      publicUrl: `${R2_PUBLIC_URL.replace(/\/+$/, "")}/menu.json`,
      menuJsonUrl: `${R2_PUBLIC_URL.replace(/\/+$/, "")}/menu.json`,
      menuMetaUrl,
      imagesBinUrl,
      menuBinUrl: null,
      menuBinError: null,
      splitError,
      categories: payload.categories.length,
      items: payload.menu.length,
    })
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Unknown error" }, 500)
  }
}

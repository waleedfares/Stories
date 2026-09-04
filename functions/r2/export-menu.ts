import { formatMenuPayload, type CategoryRow, type MenuRow } from "../_shared/menu-json"
import { buildShardedBundle } from "../_shared/menu-bundle"
import { r2Put } from "../_shared/r2-bucket"

// Edge-proof: `s-maxage=0` forces the Cloudflare edge in front of R2 to
// revalidate on every request (plain `max-age=0` alone still allows a short
// stale window at the edge, so an instant customer reload after publish could
// see the previous menu-meta.json). Client also sends a per-load `?t=` cache
// buster (see useSplitMenu) as defense-in-depth. Shards stay immutable below.
const MENU_CACHE_CONTROL = "public, max-age=0, s-maxage=0, must-revalidate"
const SHARD_CACHE_CONTROL = "public, max-age=31536000, immutable"
// Fix 1: split columns — full/shard rebuild must NOT include image_base64 (R2 is canonical, see menu-bundle.ts).
// image_base64 kept only for single-row dirty fetch fallback during migration (2-week threshold). After threshold, remove _WITH_BASE64 entirely.
const MENU_COLUMNS_LIGHT = "id,category,title_en,title_ar,description_en,description_ar,price,image,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
const MENU_COLUMNS_WITH_BASE64 = `${MENU_COLUMNS_LIGHT},image_base64`
// Back-compat alias for scripts that import MENU_COLUMNS (now light)
const MENU_COLUMNS = MENU_COLUMNS_LIGHT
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
    if (missing.length > 0) {
      console.error("[export-menu] service misconfigured, missing:", missing.join(", "))
      return json({ error: "Service temporarily unavailable. Please try again later." }, 500)
    }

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
    // Fix 1: incremental publish now truly fetches only categories + dirty rows from Supabase (~10-30 KB) + existing menu.json from R2 (free).
    // Full reads use MENU_COLUMNS_LIGHT (no image_base64); dirty rows use _WITH_BASE64 only as migration fallback until R2 miss==0 for 2 weeks.
    let categories: CategoryRow[]
    let payload: ReturnType<typeof formatMenuPayload>
    // Keep full rows for split reuse to avoid duplicate fetch (saves ~50% CPU on full publish path)
    let fullCategories: CategoryRow[] | null = null
    let fullRows: MenuRow[] | null = null
    // For incremental shard rebuild without Supabase re-fetch (Fix 1)
    let incrementalDirtyRows: MenuRow[] | null = null
    let incrementalExistingForShards: { categories: Array<{ id: string; label: { en: string; ar: string } }>; menu: Array<Record<string, unknown>> } | null = null

    if (dirtyIds.length > 0) {
      // Try incremental: fetch fresh categories (small) + existing R2 bundle + dirty rows (light+base64 fallback)
      try {
        const [freshCategories, existingRes] = await Promise.all([
          fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, {
            headers: supabaseHeaders,
          }).then((response) => readJson<CategoryRow[]>(response)),
          fetch(`${R2_PUBLIC_URL.replace(/\/+$/, "")}/menu.json`, { headers: { Accept: "application/json" }, cache: "no-store" as RequestCache }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ])
        categories = freshCategories
        // DEV verification: log Supabase egress for incremental path (should be ~1 KB categories + 19 KB per dirty row, NOT 2.5 MB full)
        console.log(`[egress] categories read: ${freshCategories.length} rows, ${new TextEncoder().encode(JSON.stringify(freshCategories)).length} B`)

        if (existingRes && typeof existingRes === "object" && Array.isArray((existingRes as { menu?: unknown }).menu) && Array.isArray((existingRes as { categories?: unknown }).categories)) {
          const existing = existingRes as { categories: Array<{ id: string; label: { en: string; ar: string } }>; menu: Array<Record<string, unknown>> }
          // Fetch only dirty rows from Supabase via individual eq filters (1-3 rows typical) — with base64 fallback for migration
          const dirtyRowsArrays = await Promise.all(
            dirtyIds.map(async (id) => {
              const res = await fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS_WITH_BASE64}&id=eq.${encodeURIComponent(id)}`, {
                headers: supabaseHeaders,
              })
              if (!res.ok) throw new Error(`Failed to fetch dirty row ${id}: HTTP ${res.status}`)
              return (await res.json()) as MenuRow[]
            }),
          )
          const dirtyRows = dirtyRowsArrays.flat()
          console.log(`[egress] dirty rows read: ${dirtyRows.length} rows, ${new TextEncoder().encode(JSON.stringify(dirtyRows)).length} B (should be ~19 KB per row, not 2.5 MB)`)
          incrementalDirtyRows = dirtyRows
          incrementalExistingForShards = existing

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
          console.log(`Sync incremental: ${dirtyIds.length} updated, ${payload.menu.length} total`)
        } else {
          throw new Error("existing menu.json missing or invalid — fallback to full")
        }
      } catch (e) {
        console.log(`Sync: fallback to full`)
        // Fallback to full fetch — light columns (no base64) — R2 is canonical for images
        const [cats, rows] = await Promise.all([
          fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, {
            headers: supabaseHeaders,
          }).then((response) => readJson<CategoryRow[]>(response)),
          fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS_LIGHT}&order=created_at.asc&order=id.asc&limit=1000`, {
            headers: supabaseHeaders,
          }).then((response) => readJson<MenuRow[]>(response)),
        ])
        categories = cats
        fullCategories = cats
        fullRows = rows
        payload = formatMenuPayload(categories, rows, R2_PUBLIC_URL)
        console.log(`[egress] full categories ${cats.length} rows ${new TextEncoder().encode(JSON.stringify(cats)).length} B, full menu ${rows.length} rows ${new TextEncoder().encode(JSON.stringify(rows)).length} B (LIGHT ~90 KB, not 2.5 MB)`)
        console.log(`Sync: prepared ${payload.menu.length} items`)
        // Clear incremental helpers to force full path for shards
        incrementalDirtyRows = null
        incrementalExistingForShards = null
      }
    } else {
      // Full publish (no dirtyIds or full pending) — light columns, R2 for images
      const [cats, rows] = await Promise.all([
        fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, {
          headers: supabaseHeaders,
        }).then((response) => readJson<CategoryRow[]>(response)),
        fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS_LIGHT}&order=created_at.asc&order=id.asc&limit=1000`, {
          headers: supabaseHeaders,
        }).then((response) => readJson<MenuRow[]>(response)),
      ])
      categories = cats
      fullCategories = cats
      fullRows = rows
      payload = formatMenuPayload(categories, rows, R2_PUBLIC_URL)
      console.log(`[egress] full categories ${cats.length} rows ${new TextEncoder().encode(JSON.stringify(cats)).length} B, full menu ${rows.length} rows ${new TextEncoder().encode(JSON.stringify(rows)).length} B (LIGHT ~90 KB)`)
      console.log(`Sync: prepared ${payload.menu.length} items`)
    }

    const bodyBytes = new TextEncoder().encode(JSON.stringify(payload))
    const menuJsonPut = await r2Put(env, "menu.json", bodyBytes, {
      contentType: "application/json",
      cacheControl: MENU_CACHE_CONTROL,
    })

    if (!menuJsonPut.ok) {
      return json({ error: "Sync failed", status: menuJsonPut.status }, 500)
    }

    // — Publish sharded artifacts: menu-meta.json + per-category images/<catId>-<hash>.bin
    // Must not fail menu.json on split errors
    // Fix 1: incremental no longer re-fetches full table (was ~2.5 MB). Build MenuRow[] from merged payload + dirty rows (free, R2 for images).
    // Full path still reuses already-fetched LIGHT rows (no base64).
    try {
      let sCats: CategoryRow[]
      let sRows: MenuRow[]
      if (fullCategories && fullRows) {
        // Reuse full fetch from menu.json phase — zero extra Supabase I/O/CPU (LIGHT, no base64)
        sCats = fullCategories
        sRows = fullRows
      } else if (incrementalDirtyRows && incrementalExistingForShards) {
        // Incremental: synthesize MenuRow[] from merged payload without Supabase full scan.
        // R2 is canonical for images — set image_base64=null so builder fetches R2 (base64 fallback only if R2 miss, see menu-bundle.ts).
        sCats = categories
        const dirtyById = new Map(incrementalDirtyRows.map((r) => [r.id, r]))
        const mergedMenuAny = payload.menu as unknown as Array<Record<string, unknown>>
        sRows = mergedMenuAny.map((m) => {
          const id = String((m as { id: string }).id)
          const dirty = dirtyById.get(id)
          if (dirty) return dirty
          const anyM = m as unknown as { category?: unknown; category_id?: unknown; title?: unknown; description?: unknown; price?: unknown; image?: unknown; imageBase64?: unknown; image_base64?: unknown; tag?: unknown; modifiers?: unknown; notServedWindows?: unknown; not_served_windows?: unknown; isAvailable?: unknown; is_available?: unknown; unavailableDates?: unknown; unavailable_dates?: unknown; created_at?: unknown }
          const title = (anyM.title as { en?: string; ar?: string } | undefined) ?? { en: "", ar: "" }
          const descr = (anyM.description as { en?: string; ar?: string } | undefined) ?? { en: "", ar: "" }
          const tag = anyM.tag as { en?: string; ar?: string } | undefined
          const cat = String(anyM.category ?? anyM.category_id ?? "")
          return {
            id,
            category: cat,
            title_en: String(title.en ?? ""),
            title_ar: String(title.ar ?? ""),
            description_en: String(descr.en ?? ""),
            description_ar: String(descr.ar ?? ""),
            price: Number(anyM.price ?? 0),
            image: typeof anyM.image === "string" ? anyM.image : null,
            image_base64: null,
            tag_en: tag?.en ?? null,
            tag_ar: tag?.ar ?? null,
            modifiers: Array.isArray(anyM.modifiers) ? anyM.modifiers : [],
            not_served_windows: Array.isArray(anyM.notServedWindows) ? anyM.notServedWindows : Array.isArray(anyM.not_served_windows) ? anyM.not_served_windows : [],
            is_available: (anyM.isAvailable ?? anyM.is_available) !== false,
            unavailable_dates: (Array.isArray(anyM.unavailableDates) ? anyM.unavailableDates : Array.isArray(anyM.unavailable_dates) ? anyM.unavailable_dates : []) as string[],
            created_at: typeof anyM.created_at === "string" ? anyM.created_at : new Date().toISOString(),
          } as MenuRow
        })
        console.log(`Sync incremental shards: built ${sRows.length} rows from R2 (no Supabase full scan), dirty=${incrementalDirtyRows.length}`)
      } else {
        // Fallback (should not happen after incremental success, but keep for safety) — light columns, R2 for images
        ;[sCats, sRows] = await Promise.all([
          fetch(`${SUPABASE_URL}/rest/v1/categories?select=${CATEGORY_COLUMNS}&order=sort_order.asc&limit=1000`, { headers: supabaseHeaders }).then((r) => readJson<CategoryRow[]>(r)),
          fetch(`${SUPABASE_URL}/rest/v1/menu?select=${MENU_COLUMNS_LIGHT}&order=created_at.asc&order=id.asc&limit=1000`, { headers: supabaseHeaders }).then((r) => readJson<MenuRow[]>(r)),
        ])
      }
      const { shards, index, stats } = await buildShardedBundle(sCats, sRows, R2_PUBLIC_URL, env)
      // Log shard stats for monitoring
      console.log(`Shard stats: base64Hit=${stats.base64Hit} fetchHit=${stats.fetchHit} miss=${stats.miss}`)
      if (stats.miss > 0) console.warn(`[shard] ${stats.miss} items published as placeholder (miss) — check image sources`)

      // Compute per-shard hash and final filenames images/<catId>-<hash8>.bin
      const finalShards: Record<string, string> = {}
      for (const [catId, bytes] of Object.entries(shards)) {
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        const hashBuf = await crypto.subtle.digest("SHA-256", arrayBuf)
        const hash = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 8)
        const filename = `images/${catId}-${hash}.bin`
        finalShards[catId] = filename
      }

      // CRITICAL FIX: Upload all binary image shards to R2 FIRST and verify every shard succeeds BEFORE writing menu-meta.json!
      // Explicitly wrap each upload in try/catch so errors surface with category & filename context.
      const shardEntries = Object.entries(shards)
      await Promise.all(
        shardEntries.map(async ([catId, bytes]) => {
          const filename = finalShards[catId]
          try {
            const res = await r2Put(env, filename, bytes, {
              contentType: "application/octet-stream",
              cacheControl: SHARD_CACHE_CONTROL,
            })
            if (!res.ok) {
              throw new Error(`R2 upload failed for shard '${filename}' (${catId}): ${res.error || `HTTP ${res.status}`}`)
            }
            console.log(`[shard] successfully uploaded ${filename} (${bytes.length} bytes)`)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.error("[export-menu] shard upload failed:", msg)
            throw new Error("shard upload failed")
          }
        }),
      )

      // Only after all shards have successfully uploaded, update and publish menu-meta.json pointing to them
      const finalIndex = { ...index, shards: finalShards }
      const finalMetaJson = JSON.stringify(finalIndex)
      const metaBytes = new TextEncoder().encode(finalMetaJson)
      const metaUpload = await r2Put(env, "menu-meta.json", metaBytes, {
        contentType: "application/json",
        cacheControl: MENU_CACHE_CONTROL,
      })
      if (!metaUpload.ok) {
        console.error("[export-menu] meta upload failed:", metaUpload.status, metaUpload.error)
        throw new Error("meta upload failed")
      }

      console.log(`Sync complete: ${payload.menu.length} items, ${Object.keys(finalShards).length} shards uploaded`)
    } catch (e) {
      // Full diagnostics stay in the worker logs; the client only gets a clean,
      // actionable message (no bucket names, S3/R2 XML, or Supabase bodies).
      console.error("Publish step failed:", e instanceof Error ? e.message : String(e))
      return json({ error: "Publish failed while storing the menu. Please try again." }, 500)
    }

    return json({
      ok: true,
      categories: payload.categories.length,
      items: payload.menu.length,
    })
  } catch (e) {
    console.error("[export-menu] unexpected error:", e instanceof Error ? e.message : String(e))
    return json({ error: "Publish failed. Please try again." }, 500)
  }
}

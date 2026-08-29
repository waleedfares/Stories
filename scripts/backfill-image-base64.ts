import { createClient } from "@supabase/supabase-js"
import dotenv from "dotenv"
dotenv.config()

const MAX_BASE64_BYTES = 400 * 1024
const CONCURRENCY = 6

function envValue(...keys: string[]): string {
  for (const k of keys) {
    const v = process.env[k]
    if (v?.trim()) return v.trim()
  }
  return ""
}
function requireEnv(label: string, v: string): string {
  if (!v) throw new Error(`Missing ${label}`)
  return v
}

async function fetchAndEncode(url: string): Promise<string | undefined> {
  if (!url || url.startsWith("data:image/")) return url || undefined
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`fetch ${res.status} ${url}`)
    const ct = res.headers.get("content-type")?.split(";")[0]?.trim()
    const mime = ct && ct.startsWith("image/") ? ct : "image/webp"
    const buf = Buffer.from(await res.arrayBuffer())
    const b64 = buf.toString("base64")
    const dataUrl = `data:${mime};base64,${b64}`
    if (dataUrl.length > MAX_BASE64_BYTES) {
      console.warn(`skip ${url}: dataUrl ${(dataUrl.length / 1024).toFixed(1)}KB exceeds ${MAX_BASE64_BYTES / 1024}KB`)
      return undefined
    }
    return dataUrl
  } catch (e) {
    console.warn(`skip ${url}: ${e instanceof Error ? e.message : String(e)}`)
    return undefined
  }
}

async function main() {
  const supabaseUrl = requireEnv("SUPABASE_URL", envValue("SUPABASE_URL", "VITE_SUPABASE_URL"))
  const supabaseKey = requireEnv(
    "SUPABASE_SERVICE_ROLE_KEY",
    envValue("SUPABASE_SERVICE_ROLE_KEY", "VITE_SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY"),
  )
  const r2PublicUrl = requireEnv("R2_PUBLIC_URL", envValue("R2_PUBLIC_URL", "VITE_R2_PUBLIC_URL"))

  const supabase = createClient(supabaseUrl, supabaseKey)

  // Verify column exists
  const { error: probeErr } = await supabase.from("menu").select("image_base64").limit(1)
  if (probeErr && probeErr.message.includes("image_base64 does not exist")) {
    console.error("\nERROR: column menu.image_base64 does not exist")
    console.error("Run this SQL in Supabase SQL editor first:\n")
    console.error("  alter table public.menu add column if not exists image_base64 text;")
    console.error("  -- then re-run RPC migration from supabase/migrations/20250829120000_add_image_base64.sql\n")
    process.exit(1)
  }
  if (probeErr) throw probeErr

  const { data: rows, error } = await supabase
    .from("menu")
    .select("id,image,image_base64")
    .order("created_at", { ascending: true })
    .limit(1000)
  if (error) throw error
  if (!rows || rows.length === 0) {
    console.log("No menu rows found")
    return
  }

  const toBackfill = rows.filter((r: any) => r.image && !r.image_base64?.startsWith("data:image/"))
  console.log(`Found ${rows.length} total, ${toBackfill.length} need backfill (have image but no image_base64)`)

  if (toBackfill.length === 0) {
    console.log("Nothing to backfill — all rows already have image_base64")
    return
  }

  const base = r2PublicUrl.replace(/\/+$/, "")
  let done = 0
  let ok = 0
  let skipped = 0
  let idx = 0

  async function worker() {
    while (idx < toBackfill.length) {
      const cur = idx++
      const row: any = toBackfill[cur]
      const raw: string = String(row.image).trim()
      if (!raw) {
        skipped++
        continue
      }
      // Normalize to full R2 URL like normalizeImage does
      let url: string
      if (raw.startsWith("data:image/")) {
        skipped++
        continue
      } else if (!/^https?:\/\//i.test(raw)) {
        url = `${base}/${raw.replace(/^\/+/, "")}`
      } else if (raw.startsWith(base)) {
        url = raw
      } else {
        const marker = "/storage/v1/object/public/menu-images/"
        const m = raw.indexOf(marker)
        url = m !== -1 ? `${base}/${raw.slice(m + marker.length).replace(/^\/+/, "")}` : raw
      }

      const dataUrl = await fetchAndEncode(url)
      if (!dataUrl) {
        console.warn(`  [${cur + 1}/${toBackfill.length}] ${row.id}: skipped (no dataUrl)`)
        skipped++
        done++
        continue
      }

      const { error: updErr } = await supabase.from("menu").update({ image_base64: dataUrl }).eq("id", row.id)
      if (updErr) {
        console.warn(`  [${cur + 1}/${toBackfill.length}] ${row.id}: update failed ${updErr.message}`)
        skipped++
      } else {
        ok++
        if (ok % 10 === 0 || ok === toBackfill.length) {
          console.log(`  progress ${ok}/${toBackfill.length} updated, ${skipped} skipped — ${row.id} ${(dataUrl.length / 1024).toFixed(1)}KB`)
        }
      }
      done++
    }
  }

  console.log(`Backfilling ${toBackfill.length} images with concurrency ${CONCURRENCY} (400KB guard ${MAX_BASE64_BYTES / 1024}KB) ...`)
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toBackfill.length) }, () => worker()))
  console.log(`\nDone: ${ok} updated, ${skipped} skipped, ${done} processed`)
  console.log(`Next: run "npm run export:menu" to republish menu.json with inline base64 (zero Worker subrequests)`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 1
})

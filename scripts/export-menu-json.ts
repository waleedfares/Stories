import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { createClient } from "@supabase/supabase-js"
import dotenv from "dotenv"
import sharp from "sharp"
import { formatMenuPayload, type CategoryRow, type MenuRow } from "../functions/_shared/menu-json"

dotenv.config()

const MENU_CACHE_CONTROL = "no-cache, must-revalidate"
const MENU_COLUMNS = "id,category,title_en,title_ar,description_en,description_ar,price,image,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
const CATEGORY_COLUMNS = "id,label_en,label_ar"
const MAX_WIDTH = 800
const WEBP_QUALITY = 65
const CONCURRENCY = 10

function envValue(...keys: string[]): string {
  for (const key of keys) {
    const value = process.env[key]
    if (value?.trim()) return value.trim()
  }
  return ""
}

function requireEnv(label: string, value: string): string {
  if (!value) throw new Error(`Missing ${label}`)
  return value
}

async function fetchAndEncode(r2PublicUrl: string, imagePath: string): Promise<string | undefined> {
  if (!imagePath) return undefined
  const trimmed = imagePath.trim()
  if (trimmed.startsWith("data:image/")) return trimmed
  const clean = trimmed.split("?")[0].split("#")[0]
  const base = r2PublicUrl.replace(/\/+$/, "")
  let url: string
  if (clean.startsWith(base)) {
    url = clean
  } else if (!/^https?:\/\//i.test(clean)) {
    url = `${base}/${clean.replace(/^\/+/, "")}`
  } else {
    const marker = "/storage/v1/object/public/menu-images/"
    const idx = clean.indexOf(marker)
    if (idx !== -1) {
      url = `${base}/${clean.slice(idx + marker.length).replace(/^\/+/, "")}`
    } else {
      // Not a recognized R2/Supabase path — skip encoding, let caller keep original or drop
      return undefined
    }
  }
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`fetch ${res.status} ${url}`)
    const buf = Buffer.from(await res.arrayBuffer())
    const out = await sharp(buf).resize({ width: MAX_WIDTH, withoutEnlargement: true }).webp({ quality: WEBP_QUALITY }).toBuffer()
    return `data:image/webp;base64,${out.toString("base64")}`
  } catch (e) {
    console.warn(`skip image ${imagePath}: ${e instanceof Error ? e.message : e}`)
    return undefined
  }
}

async function main() {
  const supabaseUrl = requireEnv("SUPABASE_URL", envValue("SUPABASE_URL", "VITE_SUPABASE_URL"))
  const supabaseKey = requireEnv(
    "SUPABASE_SERVICE_ROLE_KEY",
    envValue("SUPABASE_SERVICE_ROLE_KEY", "VITE_SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY"),
  )
  const r2AccountId = requireEnv("R2_ACCOUNT_ID", envValue("R2_ACCOUNT_ID", "VITE_R2_ACCOUNT_ID"))
  const r2AccessKeyId = requireEnv("R2_ACCESS_KEY_ID", envValue("R2_ACCESS_KEY_ID"))
  const r2SecretAccessKey = requireEnv("R2_SECRET_ACCESS_KEY", envValue("R2_SECRET_ACCESS_KEY"))
  const r2Bucket = envValue("R2_BUCKET_NAME", "VITE_R2_BUCKET_NAME") || "menu-images"
  const r2PublicUrl = requireEnv("R2_PUBLIC_URL", envValue("R2_PUBLIC_URL", "VITE_R2_PUBLIC_URL"))

  const supabase = createClient(supabaseUrl, supabaseKey)
  const [categoriesResult, menuResult] = await Promise.all([
    supabase.from("categories").select(CATEGORY_COLUMNS).order("sort_order", { ascending: true }).limit(1000),
    supabase.from("menu").select(MENU_COLUMNS).order("created_at", { ascending: true }).order("id", { ascending: true }).limit(1000),
  ])

  if (categoriesResult.error) throw categoriesResult.error
  if (menuResult.error) throw menuResult.error

  const payload = formatMenuPayload(
    (categoriesResult.data ?? []) as CategoryRow[],
    (menuResult.data ?? []) as MenuRow[],
    r2PublicUrl,
  )

  // Local Base64 embedding — ZERO Worker usage, keep dishes/*.webp as raw source in R2
  let encoded = 0
  let skipped = 0
  let idx = 0
  const queue = payload.menu
  async function worker() {
    while (idx < queue.length) {
      const current = idx++
      const item = queue[current]
      if (!item.image) continue
      const dataUrl = await fetchAndEncode(r2PublicUrl, item.image)
      if (dataUrl) {
        item.image = dataUrl
        encoded++
      } else {
        skipped++
      }
      if ((encoded + skipped) % 20 === 0) {
        console.log(`  encoded ${encoded} / skipped ${skipped} ...`)
      }
    }
  }
  if (queue.length > 0) {
    console.log(`Embedding ${queue.length} images → 800w WebP 0.65 Base64 (concurrency ${CONCURRENCY}) ...`)
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()))
    console.log(`Done: ${encoded} embedded, ${skipped} skipped (kept URL or no image)`)
  }

  const body = JSON.stringify(payload)
  const bodyMB = (Buffer.byteLength(body) / 1024 / 1024).toFixed(2)
  const bodyKB = (Buffer.byteLength(body) / 1024).toFixed(0)
  console.log(`Bundle: ${payload.menu.length} items in ${payload.categories.length} categories — ${bodyMB} MB (${bodyKB} KB)`)

  const client = new S3Client({
    region: "auto",
    endpoint: `https://${r2AccountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: r2AccessKeyId,
      secretAccessKey: r2SecretAccessKey,
    },
  })

  await client.send(new PutObjectCommand({
    Bucket: r2Bucket,
    Key: "menu.json",
    Body: body,
    ContentType: "application/json",
    CacheControl: MENU_CACHE_CONTROL,
  }))

  console.log(`Published ${payload.menu.length} menu items in ${payload.categories.length} categories to ${r2PublicUrl.replace(/\/+$/, "")}/menu.json`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})

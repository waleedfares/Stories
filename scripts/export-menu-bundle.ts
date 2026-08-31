import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { createClient } from "@supabase/supabase-js"
import dotenv from "dotenv"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildMenuBin, buildSplitBundle } from "../functions/_shared/menu-bundle"

dotenv.config()

const MENU_CACHE_CONTROL = "public, max-age=0, must-revalidate"
const MENU_COLUMNS =
  "id,category,title_en,title_ar,description_en,description_ar,price,image,image_base64,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
const CATEGORY_COLUMNS = "id,label_en,label_ar"

function envValue(...keys: string[]): string {
  for (const key of keys) {
    const v = process.env[key]
    if (v?.trim()) return v.trim()
  }
  return ""
}

function requireEnv(label: string, v: string): string {
  if (!v) throw new Error(`Missing ${label}`)
  return v
}

function buildR2Url(raw: string, r2PublicUrl: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith("data:image/")) return null
  const base = r2PublicUrl.replace(/\/+$/, "")
  const clean = trimmed.split("?")[0].split("#")[0]
  if (clean.startsWith(base)) return clean
  if (!/^https?:\/\//i.test(clean)) return `${base}/${clean.replace(/^\/+/, "")}`
  const marker = "/storage/v1/object/public/menu-images/"
  const idx = clean.indexOf(marker)
  if (idx !== -1) return `${base}/${clean.slice(idx + marker.length).replace(/^\/+/, "")}`
  // Supabase legacy marker same
  return null
}

function decodeBase64Image(imageBase64: string | null | undefined): Buffer | null {
  if (!imageBase64) return null
  const t = imageBase64.trim()
  if (!t.startsWith("data:image/")) return null
  const comma = t.indexOf(",")
  if (comma === -1) return null
  const b64 = t.slice(comma + 1).trim()
  if (!b64) return null
  try {
    return Buffer.from(b64, "base64")
  } catch {
    return null
  }
}

async function fetchR2ImageBuffer(imagePath: string | null | undefined, r2PublicUrl: string): Promise<Buffer | null> {
  if (!imagePath) return null
  const url = buildR2Url(imagePath, r2PublicUrl)
  if (!url) return null
  try {
    const res = await fetch(url)
    if (!res.ok) {
      console.warn(`  fetch fallback miss ${res.status} ${url}`)
      return null
    }
    const ct = res.headers.get("content-type") || "image/webp"
    if (!ct.startsWith("image/")) {
      console.warn(`  fetch fallback non-image ${ct} ${url}`)
    }
    const arr = await res.arrayBuffer()
    if (arr.byteLength === 0) return null
    return Buffer.from(arr)
  } catch (e) {
    console.warn(`  fetch fallback error ${url}: ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}

async function main() {
  const isPrebuild = process.env.npm_lifecycle_event === "prebuild" || process.argv.includes("--prebuild")
  const supabaseUrl = envValue("SUPABASE_URL", "VITE_SUPABASE_URL")
  const supabaseKey = envValue("SUPABASE_SERVICE_ROLE_KEY", "VITE_SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY")
  const r2AccountId = envValue("R2_ACCOUNT_ID", "VITE_R2_ACCOUNT_ID")
  const r2AccessKeyId = envValue("R2_ACCESS_KEY_ID")
  const r2SecretAccessKey = envValue("R2_SECRET_ACCESS_KEY")
  const r2Bucket = envValue("R2_BUCKET_NAME", "VITE_R2_BUCKET_NAME") || "menu-images"
  const r2PublicUrl = envValue("R2_PUBLIC_URL", "VITE_R2_PUBLIC_URL")

  const missing = [
    !supabaseUrl && "SUPABASE_URL",
    !supabaseKey && "SUPABASE_SERVICE_ROLE_KEY",
    !r2AccountId && "R2_ACCOUNT_ID",
    !r2AccessKeyId && "R2_ACCESS_KEY_ID",
    !r2SecretAccessKey && "R2_SECRET_ACCESS_KEY",
    !r2PublicUrl && "R2_PUBLIC_URL",
  ].filter(Boolean) as string[]
  if (missing.length) {
    const msg = `Skipping menu.bin generation — missing ${missing.join(", ")} (set in Cloudflare Pages → Settings → Environment variables). Storefront will fallback to menu.json.`
    if (isPrebuild) {
      console.warn(msg)
      return
    }
    throw new Error(msg)
  }

  const supabase = createClient(supabaseUrl, supabaseKey)
  const [categoriesResult, menuResult] = await Promise.all([
    supabase.from("categories").select(CATEGORY_COLUMNS).order("sort_order", { ascending: true }).limit(1000),
    supabase.from("menu").select(MENU_COLUMNS).order("created_at", { ascending: true }).order("id", { ascending: true }).limit(1000),
  ])

  if (categoriesResult.error) throw categoriesResult.error
  if (menuResult.error) throw menuResult.error

  const categories = (categoriesResult.data ?? []) as Array<{ id: string; label_en: string; label_ar: string }>
  const menuRows = (menuResult.data ?? []) as Array<{
    id: string
    category: string
    title_en: string
    title_ar: string
    description_en: string
    description_ar: string
    price: number | string
    image: string | null
    image_base64: string | null
    tag_en: string | null
    tag_ar: string | null
    modifiers: unknown
    not_served_windows: unknown
    is_available: boolean
    unavailable_dates: string[] | null
    created_at: string
  }>

  console.log(`Found ${menuRows.length} menu rows, ${categories.length} categories`)

  // Split build: menu-meta.json (lightweight) + images.bin (raw, no header) + legacy menu.bin kept during migration
  const {
    metaJson,
    metaBytes,
    imagesBytes,
    index: bundleIndex,
    stats,
  } = await buildSplitBundle(
    categories as unknown as import("../functions/_shared/menu-json").CategoryRow[],
    menuRows as unknown as import("../functions/_shared/menu-json").MenuRow[],
    r2PublicUrl,
  )
  // Keep legacy monolithic for fallback verification
  const { bytes, headerLen, totalLen } = await buildMenuBin(
    categories as unknown as import("../functions/_shared/menu-json").CategoryRow[],
    menuRows as unknown as import("../functions/_shared/menu-json").MenuRow[],
    r2PublicUrl,
  )
  const out = Buffer.from(bytes)
  const { base64Hit, fetchHit, miss } = stats
  const offset = imagesBytes.length
  const bundleMenu = bundleIndex.menu
  if (miss === 0 && fetchHit === 0) console.log(`Decoded ${base64Hit}/${menuRows.length} from image_base64 (zero network hop)`)
  else console.log(`Decoded ${base64Hit} from image_base64, fetchHit ${fetchHit}, miss ${miss}`)

  // Output to dist/ and public/ (dist wiped by vite, public is source) — keep legacy menu.bin + new split files
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const distDir = path.join(rootDir, "dist")
  const publicDir = path.join(rootDir, "public")
  fs.mkdirSync(distDir, { recursive: true })
  fs.mkdirSync(publicDir, { recursive: true })

  const files: Array<{ key: string; body: Uint8Array; contentType: string }> = [
    { key: "menu.bin", body: out, contentType: "application/octet-stream" },
    { key: "menu-meta.json", body: metaBytes, contentType: "application/json" },
    { key: "images.bin", body: imagesBytes, contentType: "application/octet-stream" },
  ]
  for (const f of files) {
    fs.writeFileSync(path.join(distDir, f.key), f.body)
    fs.writeFileSync(path.join(publicDir, f.key), f.body)
  }

  const headerKB = (metaBytes.length / 1024).toFixed(1)
  const imageMB = (offset / 1024 / 1024).toFixed(2)
  const totalMB = (totalLen / 1024 / 1024).toFixed(2)
  const totalKB = (totalLen / 1024).toFixed(0)
  const metaKB = (metaBytes.length / 1024).toFixed(1)
  const imagesKB = (imagesBytes.length / 1024).toFixed(0)

  const packedCount = bundleMenu.filter((m) => m.imageLength > 0).length
  const estimatedBase64Bytes = Math.ceil(offset * 1.33) + packedCount * 23
  const savedKB = ((estimatedBase64Bytes - offset) / 1024).toFixed(0)
  const savingPct = estimatedBase64Bytes ? (((estimatedBase64Bytes - offset) / estimatedBase64Bytes) * 100).toFixed(1) : "0"

  console.log(`Bundle meta: ${bundleMenu.length} items, ${categories.length} categories — meta ${metaKB} KB (was header ${headerKB} KB)`)
  console.log(`Images: ${packedCount} WebP binaries (${imageMB} MB) — base64Hit ${base64Hit}, fetchHit ${fetchHit}, miss ${miss}`)
  console.log(`Split: menu-meta.json ${metaKB} KB + images.bin ${imagesKB} KB = ${(metaBytes.length + imagesBytes.length) / 1024 | 0} KB vs legacy menu.bin ${totalKB} KB — saved ~${savedKB} KB (${savingPct}% vs Base64)`)
  for (const f of files) {
    const p = path.join(distDir, f.key)
    try {
      const st = fs.statSync(p)
      console.log(`  verified dist/${f.key}: ${st.size} bytes (${(st.size / 1024).toFixed(0)} KB) — ${st.size < 1000 && f.key !== "menu-meta.json" ? "ERROR <1000" : st.size < 500 ? "ERROR <500" : "ok"}`)
    } catch {}
  }

  // Upload to R2 (all three) with must-revalidate
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${r2AccountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: r2AccessKeyId, secretAccessKey: r2SecretAccessKey },
  })

  for (const f of files) {
    await client.send(
      new PutObjectCommand({
        Bucket: r2Bucket,
        Key: f.key,
        Body: f.body as unknown as Buffer,
        ContentType: f.contentType,
        CacheControl: MENU_CACHE_CONTROL,
      }),
    )
    console.log(`Published ${f.key} to ${r2PublicUrl.replace(/\/+$/, "")}/${f.key} with Cache-Control: ${MENU_CACHE_CONTROL}`)
  }
  console.log(`R2 ETag will be auto-generated; browser If-None-Match -> 304 (~150 bytes) on 3G re-visit`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 1
})

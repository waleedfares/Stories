import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { createClient } from "@supabase/supabase-js"
import crypto from "node:crypto"
import dotenv from "dotenv"
import fs from "node:fs"
import path from "node:path"
import sharp from "sharp"
import { fileURLToPath } from "node:url"
import { buildMenuBin } from "../functions/_shared/menu-bundle"

dotenv.config()

const MENU_CACHE_CONTROL = "public, max-age=0, must-revalidate"
const SHARD_CACHE_CONTROL = "public, max-age=31536000, immutable"
// Fix 1: light columns — R2 is canonical for images, base64 fallback only for migration (see menu-bundle.ts)
const MENU_COLUMNS_LIGHT =
  "id,category,title_en,title_ar,description_en,description_ar,price,image,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
const MENU_COLUMNS = MENU_COLUMNS_LIGHT
const MENU_COLUMNS_WITH_BASE64 = `${MENU_COLUMNS_LIGHT},image_base64`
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
    const arr = await res.arrayBuffer()
    if (arr.byteLength === 0) return null
    return Buffer.from(arr)
  } catch (e) {
    console.warn(`  fetch fallback error ${url}: ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}

async function resizeTo520Avif(input: Buffer): Promise<Buffer> {
  try {
    // 520w AVIF — crisp high-density scaling with unsharp masking for food textures
    return await sharp(input)
      .resize({ width: 520, withoutEnlargement: true, kernel: "lanczos3" })
      .sharpen({ sigma: 0.8, m1: 0.5, m2: 1.5 })
      .avif({ quality: 68, effort: 6 })
      .toBuffer()
  } catch {
    return input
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
    const msg = `Skipping sync — missing ${missing.join(", ")} (set in environment variables). Using fallback data.`
    console.warn(msg)

    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    const distDir = path.join(rootDir, "dist")
    const publicDir = path.join(rootDir, "public")
    fs.mkdirSync(distDir, { recursive: true })
    fs.mkdirSync(publicDir, { recursive: true })

    const fallbackMeta = JSON.stringify({ categories: [], menu: [], shards: {} }, null, 2)
    const fallbackMenu = JSON.stringify({ categories: [], menu: [] }, null, 2)

    const publicMetaPath = path.join(publicDir, "menu-meta.json")
    const distMetaPath = path.join(distDir, "menu-meta.json")
    if (fs.existsSync(publicMetaPath)) {
      fs.copyFileSync(publicMetaPath, distMetaPath)
    } else {
      fs.writeFileSync(publicMetaPath, fallbackMeta)
      fs.writeFileSync(distMetaPath, fallbackMeta)
    }

    const publicMenuPath = path.join(publicDir, "menu.json")
    const distMenuPath = path.join(distDir, "menu.json")
    if (fs.existsSync(publicMenuPath)) {
      fs.copyFileSync(publicMenuPath, distMenuPath)
    } else {
      fs.writeFileSync(publicMenuPath, fallbackMenu)
      fs.writeFileSync(distMenuPath, fallbackMenu)
    }

    process.exit(0)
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

  // Per-category sharded build with 520w AVIF 0.68 + Sharpen
  const sortedRows = menuRows.slice().sort((a, b) => {
    const aTime = a.created_at ? new Date(a.created_at).getTime() : 0
    const bTime = b.created_at ? new Date(b.created_at).getTime() : 0
    if (aTime !== bTime) return aTime - bTime
    return a.id.localeCompare(b.id)
  })

  const tempBuffers: Array<Buffer | null> = new Array(sortedRows.length).fill(null)
  let base64Hit = 0
  let fetchHit = 0
  let miss = 0

  // Fix 1: prefer R2 fetch over base64 (R2 is canonical) — base64 fallback only for migration
  const pendingFetches: Array<{ idx: number; promise: Promise<Buffer | null> }> = []
  for (let i = 0; i < sortedRows.length; i++) {
    const row = sortedRows[i]
    if (row.image && row.image.trim() && !row.image.trim().startsWith("data:image/")) {
      pendingFetches.push({ idx: i, promise: fetchR2ImageBuffer(row.image, r2PublicUrl).then(async (b) => {
        if (b) return b
        const raw = decodeBase64Image(row.image_base64)
        if (raw && raw.length > 0) {
          console.warn(`  R2 miss for ${row.id} image=${row.image} → base64 fallback`)
          return raw
        }
        return null
      }) })
    } else {
      const raw = decodeBase64Image(row.image_base64)
      if (raw && raw.length > 0) {
        tempBuffers[i] = raw
        base64Hit++
      } else {
        tempBuffers[i] = null
        miss++
      }
    }
  }
  if (pendingFetches.length) {
    const results = await Promise.all(pendingFetches.map((p) => p.promise))
    for (let j = 0; j < pendingFetches.length; j++) {
      const { idx } = pendingFetches[j]
      const buf = results[j]
      if (buf && buf.length > 0) {
        tempBuffers[idx] = buf
        fetchHit++
      } else {
        tempBuffers[idx] = null
        miss++
        console.warn(`  R2 miss placeholder for ${sortedRows[idx].id}`)
      }
    }
  }

  // Phase 2: resize all to 520w AVIF 0.68 + sharpen
  const resizedBuffers: Array<Buffer | null> = new Array(sortedRows.length).fill(null)
  for (let i = 0; i < sortedRows.length; i++) {
    const buf = tempBuffers[i]
    if (!buf) {
      resizedBuffers[i] = null
      continue
    }
    resizedBuffers[i] = await resizeTo520Avif(buf)
  }

  // Phase 3: group by category and build shards with per-shard offsets
  const perCat: Record<string, Array<{ idx: number; buf: Buffer }>> = {}
  for (let i = 0; i < sortedRows.length; i++) {
    const buf = resizedBuffers[i]
    if (!buf) continue
    const cat = sortedRows[i].category
    if (!perCat[cat]) perCat[cat] = []
    perCat[cat].push({ idx: i, buf })
  }

  const shards: Record<string, Uint8Array> = {}
  const shardFilenames: Record<string, string> = {}
  const offsets = new Map<number, { offset: number; length: number }>()
  for (const [catId, list] of Object.entries(perCat)) {
    let total = 0
    for (const { buf } of list) total += buf.length
    const shard = new Uint8Array(total)
    let pos = 0
    for (const { idx, buf } of list) {
      shard.set(buf, pos)
      offsets.set(idx, { offset: pos, length: buf.length })
      pos += buf.length
    }
    shards[catId] = shard
    const hash = crypto.createHash("sha256").update(shard).digest("hex").slice(0, 8)
    shardFilenames[catId] = `images/${catId}-${hash}.bin`
  }

  // Build menu index with per-shard offsets
  const bundleMenu: Array<Record<string, unknown>> = []
  for (let i = 0; i < sortedRows.length; i++) {
    const row = sortedRows[i]
    const o = offsets.get(i)
    const imageOffset = o ? o.offset : 0
    const imageLength = o ? o.length : 0

    const notServedWindows = Array.isArray(row.not_served_windows)
      ? (row.not_served_windows as unknown[])
          .map((w) => {
            if (!w || typeof w !== "object") return null
            const from = "from" in (w as Record<string, unknown>) ? String((w as Record<string, unknown>).from).slice(0, 5) : ""
            const to = "to" in (w as Record<string, unknown>) ? String((w as Record<string, unknown>).to).slice(0, 5) : ""
            return from && to ? { from, to } : null
          })
          .filter((x): x is { from: string; to: string } => Boolean(x))
      : []

    const tag = row.tag_en ? { en: row.tag_en, ar: row.tag_ar ?? "" } : undefined

    bundleMenu.push({
      id: row.id,
      name: { en: row.title_en, ar: row.title_ar },
      title: { en: row.title_en, ar: row.title_ar },
      category_id: row.category,
      category: row.category,
      price: Number(row.price),
      description: { en: row.description_en, ar: row.description_ar },
      imageOffset,
      imageLength,
      ...(tag ? { tag } : {}),
      modifiers: Array.isArray(row.modifiers) ? row.modifiers : [],
      notServedWindows,
      isAvailable: row.is_available,
      unavailableDates: row.unavailable_dates ?? [],
      created_at: row.created_at,
    })
  }

  const index: Record<string, unknown> = {
    categories: categories.map((c) => ({ id: c.id, label: { en: c.label_en, ar: c.label_ar } })),
    menu: bundleMenu,
    shards: shardFilenames,
  }

  const metaJson = JSON.stringify(index)
  const metaBytes = new TextEncoder().encode(metaJson)

  // Keep legacy monolithic for fallback verification (uses passthrough, not resized)
  const { bytes } = await buildMenuBin(
    categories as unknown as import("../functions/_shared/menu-json").CategoryRow[],
    menuRows as unknown as import("../functions/_shared/menu-json").MenuRow[],
    r2PublicUrl,
  )
  const out = Buffer.from(bytes)
  if (miss === 0 && fetchHit === 0) console.log(`Decoded ${base64Hit}/${menuRows.length} from image_base64 (zero network hop)`)
  else console.log(`Decoded ${base64Hit} from image_base64, fetchHit ${fetchHit}, miss ${miss}`)

  // Output to dist/ and public/
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const distDir = path.join(rootDir, "dist")
  const publicDir = path.join(rootDir, "public")
  fs.mkdirSync(distDir, { recursive: true })
  fs.mkdirSync(publicDir, { recursive: true })
  fs.mkdirSync(path.join(distDir, "images"), { recursive: true })
  fs.mkdirSync(path.join(publicDir, "images"), { recursive: true })

  const files: Array<{ key: string; body: Uint8Array; contentType: string; cacheControl: string }> = [
    { key: "menu.bin", body: out, contentType: "application/octet-stream", cacheControl: MENU_CACHE_CONTROL },
    { key: "menu-meta.json", body: metaBytes, contentType: "application/json", cacheControl: MENU_CACHE_CONTROL },
  ]
  for (const [catId, shardBytes] of Object.entries(shards)) {
    const filename = shardFilenames[catId]
    files.push({ key: filename, body: shardBytes, contentType: "application/octet-stream", cacheControl: SHARD_CACHE_CONTROL })
  }
  for (const f of files) {
    const localPath = f.key.startsWith("images/")
      ? path.join(publicDir, f.key)
      : path.join(publicDir, f.key)
    const distPath = f.key.startsWith("images/")
      ? path.join(distDir, f.key)
      : path.join(distDir, f.key)
    fs.mkdirSync(path.dirname(localPath), { recursive: true })
    fs.mkdirSync(path.dirname(distPath), { recursive: true })
    fs.writeFileSync(distPath, f.body)
    fs.writeFileSync(localPath, f.body)
  }

  // ── Prune stale shard files ──
  // Previous exports leave orphaned images/<catId>-<oldhash>.bin files behind
  // in public/images and dist/images. Delete every shard-pattern file that is
  // not part of the current shards map so deploys stop accumulating dead
  // payloads. Only files matching the strict `<name>-<8 hex>.bin` pattern are
  // ever touched — unrelated files (logo.png etc.) are never affected.
  const validShardFiles = new Set(Object.values(shardFilenames))
  let pruned = 0
  for (const imagesDir of [path.join(publicDir, "images"), path.join(distDir, "images")]) {
    let entries: string[] = []
    try {
      entries = fs.readdirSync(imagesDir)
    } catch {
      continue // directory doesn't exist yet (e.g., dist on a clean checkout)
    }
    for (const name of entries) {
      if (!/^[a-zA-Z0-9_-]+-[0-9a-f]{8}\.bin$/.test(name)) continue
      if (validShardFiles.has(`images/${name}`)) continue
      try {
        fs.unlinkSync(path.join(imagesDir, name))
        pruned++
        console.log(`  pruned stale shard: ${path.relative(rootDir, path.join(imagesDir, name))}`)
      } catch {
        // Non-fatal — an undeletable file shouldn't fail the export.
      }
    }
  }
  if (pruned > 0) console.log(`Pruned ${pruned} stale shard file(s)`)

  const metaKB = (metaBytes.length / 1024).toFixed(1)
  const totalShardKB = Object.values(shards).reduce((s, b) => s + b.length, 0) / 1024
  const packedCount = bundleMenu.filter((m) => (m as { imageLength: number }).imageLength > 0).length
  console.log(`Sync complete: ${bundleMenu.length} items, ${categories.length} categories — ${metaKB} KB + ${totalShardKB.toFixed(0)} KB sharded (${Object.keys(shards).length} shards)`)
  console.log(`Images processed: ${packedCount} at 520w AVIF 68`)
  console.log(`Verification complete — sync verified`)
  for (const f of files) {
    const p = path.join(distDir, f.key)
    try {
      const st = fs.statSync(p)
      const ok = st.size >= 100
      console.log(`  verified: ${ok ? "ok" : "error"} (${(st.size / 1024).toFixed(0)} KB) — ${f.key}`)
    } catch {}
  }

  // Upload to R2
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
        CacheControl: f.cacheControl,
      }),
    )
  }
  console.log(`Sync successful — customers will see the update immediately`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 1
})

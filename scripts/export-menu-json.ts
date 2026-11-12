import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { createClient } from "@supabase/supabase-js"
import dotenv from "dotenv"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { formatMenuPayload, type CategoryRow, type MenuRow } from "../functions/_shared/menu-json"

dotenv.config()

const MENU_CACHE_CONTROL = "public, max-age=0, s-maxage=0, must-revalidate"
const MENU_COLUMNS_LIGHT =
  "id,category,title_en,title_ar,description_en,description_ar,price,image,tag_en,tag_ar,modifiers,not_served_windows,is_available,unavailable_dates,created_at"
const CATEGORY_COLUMNS = "id,label_en,label_ar"

function envValue(...keys: string[]): string {
  for (const key of keys) {
    const value = process.env[key]
    if (value?.trim()) return value.trim()
  }
  return ""
}

async function main() {
  const supabaseUrl = envValue("SUPABASE_URL", "VITE_SUPABASE_URL")
  const supabaseKey = envValue(
    "SUPABASE_SERVICE_ROLE_KEY",
    "VITE_SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_ANON_KEY",
    "VITE_SUPABASE_ANON_KEY",
  )
  const r2AccountId = envValue("R2_ACCOUNT_ID", "VITE_R2_ACCOUNT_ID")
  const r2AccessKeyId = envValue("R2_ACCESS_KEY_ID", "VITE_R2_ACCESS_KEY_ID")
  const r2SecretAccessKey = envValue("R2_SECRET_ACCESS_KEY", "VITE_R2_SECRET_ACCESS_KEY")
  const r2Bucket = envValue("R2_BUCKET_NAME", "VITE_R2_BUCKET_NAME") || "menu-images"
  const r2PublicUrl = envValue("R2_PUBLIC_URL", "VITE_R2_PUBLIC_URL")

  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const publicDir = path.join(rootDir, "public")
  const distDir = path.join(rootDir, "dist")
  fs.mkdirSync(publicDir, { recursive: true })
  fs.mkdirSync(distDir, { recursive: true })

  const publicMenuPath = path.join(publicDir, "menu.json")
  const distMenuPath = path.join(distDir, "menu.json")

  if (!supabaseUrl || !supabaseKey) {
    console.warn("Skipping Supabase menu export — missing SUPABASE_URL or SUPABASE_KEY. Keeping existing fallback menu.json.")
    if (fs.existsSync(publicMenuPath)) {
      fs.copyFileSync(publicMenuPath, distMenuPath)
    } else {
      const empty = JSON.stringify({ categories: [], menu: [] })
      fs.writeFileSync(publicMenuPath, empty)
      fs.writeFileSync(distMenuPath, empty)
    }
    return
  }

  const supabase = createClient(supabaseUrl, supabaseKey)
  const [categoriesResult, menuResult] = await Promise.all([
    supabase.from("categories").select(CATEGORY_COLUMNS).order("sort_order", { ascending: true }).limit(1000),
    supabase
      .from("menu")
      .select(MENU_COLUMNS_LIGHT)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1000),
  ])

  if (categoriesResult.error) throw categoriesResult.error
  if (menuResult.error) throw menuResult.error

  const payload = formatMenuPayload(
    (categoriesResult.data ?? []) as CategoryRow[],
    (menuResult.data ?? []) as MenuRow[],
    r2PublicUrl,
  )

  const body = JSON.stringify(payload)
  fs.writeFileSync(publicMenuPath, body)
  fs.writeFileSync(distMenuPath, body)
  console.log(`Wrote local menu.json (${payload.categories.length} categories, ${payload.menu.length} items)`)

  if (r2AccountId && r2AccessKeyId && r2SecretAccessKey) {
    const client = new S3Client({
      region: "auto",
      endpoint: `https://${r2AccountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: r2AccessKeyId,
        secretAccessKey: r2SecretAccessKey,
      },
    })

    await client.send(
      new PutObjectCommand({
        Bucket: r2Bucket,
        Key: "menu.json",
        Body: body,
        ContentType: "application/json",
        CacheControl: MENU_CACHE_CONTROL,
      }),
    )
    console.log(`Published menu.json to R2 bucket '${r2Bucket}'`)
  } else {
    console.log("R2 S3 credentials not provided — skipped direct R2 S3 upload (local menu.json updated).")
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})

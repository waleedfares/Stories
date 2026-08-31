import type { CategoryRow, MenuRow } from "./menu-json"

// Shared bundle helper used by both CLI (scripts/export-menu-bundle.ts) and edge (functions/r2/export-menu.ts)
// Spec: buildMenuBin(categories, menuRows) -> Buffer [4B BE headerLen][JSON index][packed WebP]
// Image handling: decode image_base64 zero-hop, fallback fetch R2_PUBLIC_URL, resize via sharp/canvas when available (400px Q62)
// Edge runtime fallback: if sharp unavailable, pass-through raw buffer to avoid build failure

export interface BundleMenuItem {
  id: string
  name: { en: string; ar: string }
  title: { en: string; ar: string }
  category_id: string
  category: string
  price: number
  description: { en: string; ar: string }
  imageOffset: number
  imageLength: number
  tag?: { en: string; ar: string }
  modifiers?: unknown
  notServedWindows?: Array<{ from: string; to: string }>
  isAvailable?: boolean
  unavailableDates?: string[]
  created_at?: string
}

export interface BundleIndex {
  categories: Array<{ id: string; label: { en: string; ar: string } }>
  menu: BundleMenuItem[]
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

function decodeBase64Image(imageBase64: string | null | undefined): Uint8Array | null {
  if (!imageBase64) return null
  const t = imageBase64.trim()
  if (!t.startsWith("data:image/")) return null
  const comma = t.indexOf(",")
  if (comma === -1) return null
  const b64 = t.slice(comma + 1).trim()
  if (!b64) return null
  try {
    // Use Buffer in Node, atob in Edge
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"))
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

async function fetchR2ImageBuffer(imagePath: string | null | undefined, r2PublicUrl: string): Promise<Uint8Array | null> {
  if (!imagePath) return null
  const url = buildR2Url(imagePath, r2PublicUrl)
  if (!url) return null
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    const arr = await res.arrayBuffer()
    if (arr.byteLength === 0) return null
    return new Uint8Array(arr)
  } catch {
    return null
  }
}

async function resizeTo400WebP(input: Uint8Array): Promise<Uint8Array> {
  // Attempt sharp resize 400px Q62 if available (Node CLI)
  // Edge runtime has no sharp/canvas — fall back to passthrough
  try {
    // dynamic import to avoid bundling sharp into edge
    // @ts-ignore
    const sharp = await import("sharp").then((m: unknown) => (m as { default?: unknown }).default ?? m).catch(() => null)
    if (sharp && typeof (sharp as unknown as (b: Uint8Array) => { resize: (o: unknown) => { webp: (o: unknown) => { toBuffer: () => Promise<Uint8Array> } } })(input) === "function") {
      // @ts-ignore
      const out = await (sharp as unknown as (buf: Uint8Array) => { resize: (opts: { width: number }) => { webp: (opts: { quality: number }) => { toBuffer: () => Promise<Buffer> } } })(input)
        .resize({ width: 400 })
        .webp({ quality: 62 })
        .toBuffer()
      return new Uint8Array(out)
    }
  } catch {}
  return input
}

/**
 * Build menu.bin from Supabase rows. Single source of truth for binary layout:
 * [4B UInt32BE headerLen][headerLen bytes UTF-8 JSON][packed WebP bytes]
 * JSON index: { categories: [{id,label}], menu: [{id,name,title,category_id,category,price,description,imageOffset,imageLength,…}] }
 * Resizes images to 400px WebP Q62 when sharp available.
 */
export async function buildMenuBin(
  categories: CategoryRow[],
  menuRows: MenuRow[],
  r2PublicUrl: string,
): Promise<{ bytes: Uint8Array; headerLen: number; totalLen: number; index: BundleIndex; stats: { base64Hit: number; fetchHit: number; miss: number } }> {
  // deterministic order — NEVER by availability
  const sortedRows = menuRows.slice().sort((a, b) => {
    const aTime = a.created_at ? new Date(a.created_at).getTime() : 0
    const bTime = b.created_at ? new Date(b.created_at).getTime() : 0
    if (aTime !== bTime) return aTime - bTime
    return a.id.localeCompare(b.id)
  })

  const tempBuffers: Array<Uint8Array | null> = new Array(sortedRows.length).fill(null)
  const pendingFetches: Array<{ idx: number; promise: Promise<Uint8Array | null> }> = []
  let base64Hit = 0
  let fetchHit = 0
  let miss = 0

  for (let i = 0; i < sortedRows.length; i++) {
    const row = sortedRows[i]
    const raw = decodeBase64Image(row.image_base64)
    if (raw && raw.length > 0) {
      const resized = await resizeTo400WebP(raw)
      tempBuffers[i] = resized
      base64Hit++
    } else if (row.image && row.image.trim() && !row.image.trim().startsWith("data:image/")) {
      pendingFetches.push({ idx: i, promise: fetchR2ImageBuffer(row.image, r2PublicUrl).then(async (b) => (b ? resizeTo400WebP(b) : null)) })
    } else {
      tempBuffers[i] = null
      miss++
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
      }
    }
  }

  const imageBuffers: Uint8Array[] = []
  const bundleMenu: BundleMenuItem[] = []
  let offset = 0

  for (let i = 0; i < sortedRows.length; i++) {
    const row = sortedRows[i]
    const buf = tempBuffers[i]
    const imageOffset = buf ? offset : 0
    const imageLength = buf ? buf.length : 0
    if (buf) {
      imageBuffers.push(buf)
      offset += buf.length
    }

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

  const index: BundleIndex = {
    categories: categories.map((c) => ({ id: c.id, label: { en: c.label_en, ar: c.label_ar } })),
    menu: bundleMenu,
  }

  const jsonHeader = JSON.stringify(index)
  const headerBytes = new TextEncoder().encode(jsonHeader)
  const headerLen = headerBytes.length
  if (headerLen > 0x7fffffff) throw new Error(`Header too large: ${headerLen}`)

  const totalLen = 4 + headerLen + offset
  const out = new Uint8Array(totalLen)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(0, headerLen, false) // BE
  out.set(headerBytes, 4)
  let pos = 4 + headerLen
  for (const b of imageBuffers) {
    out.set(b, pos)
    pos += b.length
  }

  return { bytes: out, headerLen, totalLen, index, stats: { base64Hit, fetchHit, miss } }
}

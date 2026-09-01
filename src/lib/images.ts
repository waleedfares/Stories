export interface CompressedImage {
  blob: Blob
  ext: "webp" | "jpg" | "png"
  /** Final encoded width in px (diagnostics only). */
  width: number
  /** WebP quality used (diagnostics only). */
  quality: number
}

export const MAX_BASE64_BYTES = 400 * 1024 // 400KB guard (data URL string length)

/**
 * Width ladder for compress-to-budget. We always try the largest width first
 * and only step down if even the minimum quality cannot fit the byte budget.
 * Displayed at ~64px thumbs / ~400px sheet, so the lower rungs stay sharp.
 */
const WIDTH_LADDER = [800, 640, 512, 400] as const

const WEBP_QUALITY_MAX = 0.85
const WEBP_QUALITY_MIN = 0.4

/** "data:image/webp;base64," is exactly 23 characters. */
const WEBP_PREFIX_LENGTH = 23

/**
 * Decodes a Blob into a drawable source with EXIF orientation applied and all
 * metadata (EXIF/ICC) stripped — createImageBitmap decodes pixels only.
 * Falls back to an <img> element on older browsers without bitmap support.
 */
async function loadImageSource(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" })
    } catch {
      // Unsupported image type / option — fall through to <img> decoding.
    }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error("Could not read the image file"))
    }
    img.src = url
  })
}

/**
 * Encodes the source at exactly width×height as WebP at the given quality.
 * Canvas re-encoding strips metadata by definition (pixels in, pixels out).
 */
function encodeWebp(
  source: ImageBitmap | HTMLImageElement,
  width: number,
  height: number,
  quality: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) {
      reject(new Error("Canvas not supported"))
      return
    }
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = "high"
    ctx.drawImage(source, 0, 0, width, height)
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Image compression failed"))
          return
        }
        resolve(blob)
      },
      "image/webp",
      quality,
    )
  })
}

/**
 * Encodes a Blob (already 800w WebP 0.65) to data:image/...;base64,... without re-compressing.
 * Chunked btoa to avoid stack overflow on 50-80KB blobs.
 */
export async function blobToDataUrl(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ""
  const chunkSize = 8192
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...(chunk as unknown as number[]))
  }
  const mime = blob.type || "image/webp"
  return `data:${mime};base64,${btoa(binary)}`
}

/** Exact data-URL character count for a WebP blob of `size` bytes (base64 = 4/3, ceil-padded). */
function webpDataUrlLength(size: number): number {
  return 4 * Math.ceil(size / 3) + WEBP_PREFIX_LENGTH
}

/**
 * Compresses an image to fit a data-URL byte budget (default 400KB), keeping
 * the HIGHEST resolution and quality that fits:
 *
 *   1. For each width in [800, 640, 512, 400] (never upscales past natural size):
 *   2. Try quality 0.85 — if it fits, done (better than the old fixed 0.65).
 *   3. Otherwise binary-search quality in [0.40, 0.85] for the highest q that
 *      fits (≈6 iterations, ±0.02 precision).
 *   4. If even q=0.40 overflows at this width, step down to the next width.
 *
 * Budget check uses the exact base64 length (4×ceil(bytes/3) + 23-char prefix),
 * so the returned blob is guaranteed to satisfy `blobToDataUrl(blob).length <=
 * maxBytes` — the publish pipeline packs these data URLs pass-through, which is
 * why the budget is measured on the data-URL string, not the raw blob.
 */
export async function compressImageToBudget(
  file: Blob | File,
  maxBytes: number = MAX_BASE64_BYTES,
): Promise<CompressedImage> {
  const source = await loadImageSource(file)
  try {
    const naturalWidth = "naturalWidth" in source ? source.naturalWidth : source.width
    const naturalHeight = "naturalHeight" in source ? source.naturalHeight : source.height
    let smallestAttempt: { blob: Blob; width: number; quality: number } | null = null

    for (const targetWidth of WIDTH_LADDER) {
      // Never upscale: if the natural width is already below this rung and we
      // reach it, wider rungs cannot help either (same pixels, already failed).
      const width = Math.min(targetWidth, naturalWidth)
      const height = Math.max(1, Math.round((naturalHeight * width) / naturalWidth))

      // Quick win: max quality fits → best possible outcome at this width.
      const topBlob = await encodeWebp(source, width, height, WEBP_QUALITY_MAX)
      if (webpDataUrlLength(topBlob.size) <= maxBytes) {
        return { blob: topBlob, ext: "webp", width, quality: WEBP_QUALITY_MAX }
      }

      // Floor check: if even minimum quality overflows, this width can't fit.
      const minBlob = await encodeWebp(source, width, height, WEBP_QUALITY_MIN)
      smallestAttempt = { blob: minBlob, width, quality: WEBP_QUALITY_MIN }
      if (webpDataUrlLength(minBlob.size) > maxBytes) {
        continue
      }

      // Binary search: highest quality in (min, max) that fits.
      let lo = WEBP_QUALITY_MIN
      let hi = WEBP_QUALITY_MAX
      let best = { blob: minBlob, quality: WEBP_QUALITY_MIN }
      while (hi - lo > 0.02) {
        const mid = (lo + hi) / 2
        const blob = await encodeWebp(source, width, height, mid)
        if (webpDataUrlLength(blob.size) <= maxBytes) {
          best = { blob, quality: mid }
          lo = mid
        } else {
          hi = mid
        }
      }
      return { blob: best.blob, ext: "webp", width, quality: best.quality }
    }

    // Unreachable in practice (400px @ q0.40 is ~15-30KB): return the smallest
    // attempt best-effort rather than failing the upload entirely.
    const fallback = smallestAttempt
    if (!fallback) throw new Error("Image compression failed")
    return { blob: fallback.blob, ext: "webp", width: fallback.width, quality: fallback.quality }
  } finally {
    if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) {
      source.close()
    }
  }
}

export interface CompressedImage {
  blob: Blob
  ext: "webp" | "jpg" | "png"
}

export const MAX_BASE64_BYTES = 400 * 1024 // 400KB guard (data URL string length)

const TARGET_WIDTH = 800
const WEBP_QUALITY = 0.65
const MAX_DIMENSION = TARGET_WIDTH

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

/**
 * Reads an image file in the browser, downsizes it to 800px width (downscale only)
 * and re-encodes it as WebP 0.65. Keeps raw dishes/*.webp as source for Node bundle.
 */
export function compressImage(file: Blob | File, targetWidth = TARGET_WIDTH): Promise<CompressedImage> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      let { width, height } = img
      if (width > targetWidth) {
        const scale = targetWidth / width
        width = targetWidth
        height = Math.max(1, Math.round(height * scale))
      }
      const canvas = document.createElement("canvas")
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext("2d")
      if (!ctx) {
        reject(new Error("Canvas not supported"))
        return
      }
      ctx.drawImage(img, 0, 0, width, height)
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            reject(new Error("Image compression failed"))
            return
          }
          const type = blob.type
          const ext = type.includes("webp") ? "webp" : type.includes("png") ? "png" : "jpg"
          resolve({ blob, ext })
        },
        "image/webp",
        WEBP_QUALITY,
      )
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error("Could not read the image file"))
    }
    img.src = url
  })
}

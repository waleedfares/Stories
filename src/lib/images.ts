export interface CompressedImage {
  blob: Blob
  ext: "webp" | "jpg" | "png"
}

const TARGET_WIDTH = 800
const WEBP_QUALITY = 0.65
const MAX_DIMENSION = TARGET_WIDTH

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

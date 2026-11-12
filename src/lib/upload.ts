import { buildPublicImageUrl, GENERIC_ERROR } from "./supabase"
import { sanitizeTransportMessage } from "./errors"

const R2_UPLOAD_URL = "/r2/upload"
const R2_DELETE_URL = "/r2/delete"

export interface UploadResult {
  ok: boolean
  url?: string
  path?: string
  oldPath?: string
  error?: string
}

export function extractBucketPath(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null
  const clean = trimmed.split("?")[0].split("#")[0]

  if (!/^https?:\/\//i.test(clean)) {
    return clean.replace(/^\/+/, "") || null
  }

  const r2Base = (import.meta.env.VITE_R2_PUBLIC_URL || "").replace(/\/+$/, "")
  if (r2Base && clean.startsWith(`${r2Base}/`)) {
    return clean.slice(r2Base.length + 1).replace(/^\/+/, "") || null
  }

  const marker = "/menu-images/"
  const idx = clean.indexOf(marker)
  if (idx !== -1) {
    return clean.slice(idx + marker.length).replace(/^\/+/, "") || null
  }

  const dishesIdx = clean.indexOf("/dishes/")
  if (dishesIdx !== -1) {
    return clean.slice(dishesIdx + 1) || null
  }

  return null
}

export async function uploadMenuItemImage(
  blob: Blob | File,
  path: string,
  oldImage?: string,
): Promise<UploadResult> {
  try {
    const pin = sessionStorage.getItem("kitchenPin")
    if (!pin) return { ok: false, error: "Session expired. Please log in again." }

    const oldPath = oldImage ? extractBucketPath(oldImage) : null

    const formData = new FormData()
    formData.append("pin", pin)
    formData.append("path", path)
    formData.append("file", blob, path.split("/").pop() || "dish.webp")

    let uploadRes: Response
    try {
      uploadRes = await fetch(R2_UPLOAD_URL, {
        method: "POST",
        body: formData,
      })
      if (uploadRes.status === 404) {
        uploadRes = await fetch("/api/upload", {
          method: "POST",
          body: formData,
        })
      }
    } catch (netErr) {
      // Mask raw network details (TypeError messages, DNS/proxy internals) —
      // staff only needs to know the upload didn't go through.
      return { ok: false, error: "Upload failed — no connection. Check the network and try again." }
    }

    const uploadData = await uploadRes.json().catch(() => null)
    if (!uploadRes.ok || !uploadData?.ok) {
      if (import.meta.env.DEV) console.error("[upload] failed", uploadRes.status, uploadData?.error)
      const errMsg = sanitizeTransportMessage(uploadData?.error, `Upload failed. Please try again. (HTTP ${uploadRes.status})`)
      return { ok: false, error: errMsg }
    }

    const publicUrl = buildPublicImageUrl(path)
    return { ok: true, url: publicUrl, path, oldPath: oldPath ?? undefined }
  } catch (e) {
    console.error("[upload] unexpected error", e)
    return { ok: false, error: GENERIC_ERROR }
  }
}

export async function deleteStorageObject(path: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const pin = sessionStorage.getItem("kitchenPin")
    if (!pin) return { ok: false, error: "Session expired" }

    let res = await fetch(R2_DELETE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin, path }),
    })
    if (res.status === 404) {
      res = await fetch("/api/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin, path }),
      })
    }
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      if (import.meta.env.DEV) console.error("[delete] failed", res.status, data?.error)
      return { ok: false, error: sanitizeTransportMessage(data?.error, `Delete failed. Please try again. (HTTP ${res.status})`) }
    }
    return { ok: true }
  } catch (e) {
    console.error("[delete] unexpected error", e)
    return { ok: false, error: "Delete failed — no connection. Check the network and try again." }
  }
}


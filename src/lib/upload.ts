import { buildPublicImageUrl, GENERIC_ERROR } from "./supabase"

const R2_UPLOAD_URL = "/r2/upload"
const R2_DELETE_URL = "/r2/delete"

export interface UploadResult {
  ok: boolean
  url?: string
  path?: string
  oldPath?: string
  error?: string
}

function extractBucketPath(value: string): string | null {
  if (!/^https?:\/\//i.test(value)) {
    return value || null
  }
  const marker = "/menu-images/"
  const idx = value.indexOf(marker)
  if (idx === -1) return null
  const rest = value.slice(idx + marker.length).split("?")[0].split("#")[0]
  return rest || null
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
      return { ok: false, error: `Upload network error: ${netErr instanceof Error ? netErr.message : String(netErr)}` }
    }

    const uploadData = await uploadRes.json().catch(() => null)
    if (!uploadRes.ok || !uploadData?.ok) {
      const errMsg = uploadData?.error || `Upload failed: HTTP ${uploadRes.status}`
      return { ok: false, error: errMsg }
    }

    const publicUrl = buildPublicImageUrl(path)
    return { ok: true, url: publicUrl, path, oldPath: oldPath ?? undefined }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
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
    if (!res.ok) return { ok: false, error: data?.error ?? `Delete failed: HTTP ${res.status}` }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}


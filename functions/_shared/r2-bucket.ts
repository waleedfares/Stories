import { signedR2Request, type R2Config } from "./r2-s3"

export interface R2BucketLike {
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }): Promise<unknown>
  delete(key: string): Promise<void>
  get?(key: string): Promise<unknown>
}

function hasR2Binding(env: Record<string, unknown>): R2BucketLike | null {
  // Cloudflare Pages R2 binding is available as env.MENU_IMAGES or env.MENU_BUCKET
  // Check multiple common binding names for flexibility
  const candidates = ["MENU_BUCKET", "MENU_IMAGES", "R2_BUCKET", "menu-images"]
  for (const name of candidates) {
    const v = env[name]
    if (v && typeof v === "object" && "put" in (v as Record<string, unknown>)) {
      return v as R2BucketLike
    }
  }
  return null
}

export function getR2Bucket(env: Record<string, unknown>): R2BucketLike | null {
  return hasR2Binding(env)
}

function envValue(env: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = env[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

function getR2Config(env: Record<string, unknown>): R2Config | null {
  const accountId = envValue(env, "R2_ACCOUNT_ID", "VITE_R2_ACCOUNT_ID")
  const accessKeyId = envValue(env, "R2_ACCESS_KEY_ID", "VITE_R2_ACCESS_KEY_ID")
  const secretAccessKey = envValue(env, "R2_SECRET_ACCESS_KEY", "VITE_R2_SECRET_ACCESS_KEY")
  const bucket = envValue(env, "R2_BUCKET_NAME", "VITE_R2_BUCKET_NAME") || "menu-images"
  if (!accountId || !accessKeyId || !secretAccessKey) return null
  return { accountId, accessKeyId, secretAccessKey, bucket }
}

/**
 * Put object to R2 — prefers native Binding (0 SigV4 CPU), falls back to signed fetch.
 * Saves ~16 crypto.subtle ops per publish (4 PUTs × 4 HMACs) — critical for 10ms CPU limit.
 */
export async function r2Put(
  env: Record<string, unknown>,
  key: string,
  body: ArrayBuffer | Uint8Array,
  opts: { contentType?: string; cacheControl?: string },
): Promise<{ ok: boolean; status: number; error?: string }> {
  const bucket = getR2Bucket(env)
  if (bucket) {
    try {
      const value = body instanceof Uint8Array ? body : new Uint8Array(body)
      await bucket.put(key, value, {
        httpMetadata: {
          contentType: opts.contentType,
          cacheControl: opts.cacheControl,
        },
      })
      return { ok: true, status: 200 }
    } catch (e) {
      console.error("[r2] put failed:", e)
      // Detail stays in worker logs — callers must never forward this to a client.
      return { ok: false, status: 500, error: "R2 put failed" }
    }
  }
  const config = getR2Config(env)
  if (!config) {
    console.error("[r2] put failed: no R2 binding and no S3 config (set MENU_BUCKET binding or R2_* env vars)")
    return { ok: false, status: 500, error: "R2 put failed: storage not configured" }
  }
  const buf = body instanceof Uint8Array ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer : body
  const res = await signedR2Request(config, { method: "PUT", key, body: buf, contentType: opts.contentType, cacheControl: opts.cacheControl })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    // S3/R2 XML error bodies may include bucket names and signatures — log only.
    console.error(`[r2] signed put failed (${res.status}):`, text.slice(0, 500))
    return { ok: false, status: res.status, error: `R2 put failed (HTTP ${res.status})` }
  }
  return { ok: true, status: res.status }
}

/**
 * Get object from R2 — binding or fallback.
 */
export async function r2Get(
  env: Record<string, unknown>,
  key: string,
): Promise<Uint8Array | null> {
  const bucket = getR2Bucket(env)
  if (bucket && typeof bucket.get === "function") {
    try {
      const obj = (await bucket.get(key)) as { arrayBuffer(): Promise<ArrayBuffer> } | null
      if (obj && typeof obj.arrayBuffer === "function") {
        const arr = await obj.arrayBuffer()
        return new Uint8Array(arr)
      }
    } catch {
      // Fallback
    }
  }
  return null
}

/**
 * Delete object from R2 — binding or SigV4 fallback.
 */
export async function r2Delete(
  env: Record<string, unknown>,
  key: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const bucket = getR2Bucket(env)
  if (bucket) {
    try {
      await bucket.delete(key)
      return { ok: true, status: 204 }
    } catch (e) {
      console.error("[r2] delete failed:", e)
      return { ok: false, status: 500, error: "R2 delete failed" }
    }
  }
  const config = getR2Config(env)
  if (!config) {
    console.error("[r2] delete failed: no R2 binding and no S3 config (set MENU_BUCKET binding or R2_* env vars)")
    return { ok: false, status: 500, error: "R2 delete failed: storage not configured" }
  }
  const res = await signedR2Request(config, { method: "DELETE", key })
  if (!res.ok && res.status !== 204) {
    const text = await res.text().catch(() => "")
    console.error(`[r2] signed delete failed (${res.status}):`, text.slice(0, 500))
    return { ok: false, status: res.status, error: `R2 delete failed (HTTP ${res.status})` }
  }
  return { ok: true, status: res.status }
}



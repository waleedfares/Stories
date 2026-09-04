import { r2Delete, getR2Bucket } from "../_shared/r2-bucket"

const RESPONSE_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}

export const onRequestOptions: PagesFunction = async () => {
  return new Response(null, {
    status: 204,
    headers: RESPONSE_HEADERS,
  })
}

export const onRequestPost: PagesFunction = async (context) => {

  try {
    const { pin, path: key } = (await context.request.json()) as { pin: string; path: string }

    if (!pin || typeof pin !== "string" || !key || typeof key !== "string") {
      return new Response(JSON.stringify({ error: "Missing or invalid PIN/path" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })
    }

    const env = context.env as Record<string, unknown>
    function envValue(...keys: string[]): string {
      for (const k of keys) {
        const v = env[k]
        if (typeof v === "string" && v.trim()) return v.trim()
      }
      return ""
    }
    const SUPABASE_URL = envValue("SUPABASE_URL", "VITE_SUPABASE_URL")
    const SUPABASE_ANON_KEY = envValue("SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY")

    const hasBinding = Boolean(getR2Bucket(env))
    const R2_ACCOUNT_ID = envValue("R2_ACCOUNT_ID", "VITE_R2_ACCOUNT_ID") || ""
    const R2_ACCESS_KEY_ID = envValue("R2_ACCESS_KEY_ID", "VITE_R2_ACCESS_KEY_ID") || ""
    const R2_SECRET_ACCESS_KEY = envValue("R2_SECRET_ACCESS_KEY", "VITE_R2_SECRET_ACCESS_KEY") || ""

    const missing: string[] = []
    if (!SUPABASE_URL) missing.push("SUPABASE_URL")
    if (!SUPABASE_ANON_KEY) missing.push("SUPABASE_ANON_KEY")
    if (!hasBinding) {
      if (!R2_ACCOUNT_ID) missing.push("R2_ACCOUNT_ID (or add R2 binding MENU_BUCKET)")
      if (!R2_ACCESS_KEY_ID) missing.push("R2_ACCESS_KEY_ID")
      if (!R2_SECRET_ACCESS_KEY) missing.push("R2_SECRET_ACCESS_KEY")
    }
    if (missing.length > 0) {
      console.error("[delete] service misconfigured, missing:", missing.join(", "))
      return new Response(JSON.stringify({ error: "Service temporarily unavailable. Please try again later." }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })
    }

    const verifyRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/verify_kitchen_pin`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify({ p_pin: pin.trim() }),
    })

    const verifyData = await verifyRes.json()
    if (!verifyRes.ok || !verifyData) {
      return new Response(JSON.stringify({ error: "Invalid PIN" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })
    }

    const objectKey = key.replace(/^\/+/, "")

    // Prefer R2 binding (0 SigV4 CPU) — critical for 10ms limit
    const delRes = await r2Delete(env, objectKey)

    if (!delRes.ok && delRes.status !== 204) {
      console.error("[delete] R2 delete failed:", delRes.status, delRes.error)
      return new Response(JSON.stringify({ error: "Image storage error. Please try again later." }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  } catch (e) {
    console.error("[delete] unexpected error:", e)
    return new Response(JSON.stringify({ error: "Something went wrong while deleting. Please try again." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    })
  }
}

import type { Lang } from "../types"
import { strings } from "../i18n"

/**
 * Central error sanitization.
 *
 * Rule: raw technical details (Postgres exceptions, RLS/policy text, table
 * names, HTTP/S3/R2 internals, env var names) must NEVER reach the UI or a
 * public API payload. Only the allow-listed business-logic messages below are
 * preserved — everything else collapses to a generic, situational message.
 * Full details are still written to the console via logError for staff/dev.
 */

// ── Known business-logic errors raised by Postgres RPCs (allow-list) ──
// These mirror the `raise exception` strings in supabase/schema.sql and the
// client-side guards in buildOrderPayload(). They are SAFE to show customers.
export type OrderErrorCode =
  | "invalidTableToken"
  | "nameRequired"
  | "emptyOrder"
  | "tooManyItems"
  | "badQuantity"
  | "itemNotFound"
  | "itemUnavailable"
  | "itemNotServed"

interface OrderErrorPattern {
  code: OrderErrorCode
  test: RegExp
}

const ORDER_ERROR_PATTERNS: OrderErrorPattern[] = [
  { code: "invalidTableToken", test: /^invalid table token$/i },
  { code: "nameRequired", test: /^customer name required$/i },
  { code: "emptyOrder", test: /^empty order$/i },
  { code: "tooManyItems", test: /^maximum (50|\d+) items per order$/i },
  { code: "badQuantity", test: /^(maximum quantity per item is \d+|quantity must be 1-99)$/i },
  { code: "itemNotFound", test: /^item not found:/i },
  { code: "itemUnavailable", test: /^item unavailable:/i },
  { code: "itemNotServed", test: /^item not served/i },
]

/** Classify a raw RPC/payload error message into a safe business-error code, or null if it is NOT allow-listed. */
export function classifyOrderError(raw?: string | null): OrderErrorCode | null {
  if (!raw) return null
  const msg = raw.trim()
  for (const p of ORDER_ERROR_PATTERNS) {
    if (p.test.test(msg)) return p.code
  }
  return null
}

/**
 * Returns the raw message ONLY if it is an allow-listed business error;
 * anything else (Postgres internals, RLS denials, network text) is replaced
 * with the generic customer message.
 */
export function sanitizeOrderError(raw?: string | null): string {
  return classifyOrderError(raw) ? (raw as string).trim() : GENERIC_ORDER_ERROR
}

/** Localized, situational customer copy for a (sanitized) order error. */
export function orderErrorCopy(sanitized: string | null | undefined, lang: Lang): string {
  const code = classifyOrderError(sanitized)
  if (!code) return strings.orderFailed[lang]
  return strings.orderErrors[code][lang]
}

/** Generic customer-facing order failure (network / unknown). */
export const GENERIC_ORDER_ERROR = "Something went wrong"

// Staff mutations (menu editor, mark-paid): only the duplicate-id business
// error is preserved; all other RPC failures collapse to a generic message.
const STAFF_BUSINESS_PATTERNS: RegExp[] = [/^an item with this id already exists$/i]

export function sanitizeStaffError(raw: string | null | undefined, fallback: string): string {
  if (raw && STAFF_BUSINESS_PATTERNS.some((p) => p.test(raw.trim()))) return raw.trim()
  return fallback
}

/**
 * True when an error looks like a connectivity failure (fetch TypeError,
 * network/timeout text) rather than an application-level rejection.
 */
export function isNetworkError(e: unknown): boolean {
  if (typeof TypeError !== "undefined" && e instanceof TypeError) return true
  if (e instanceof Error) {
    return /failed to fetch|networkerror|network error|load failed|timed?\s*out|connection/i.test(e.message)
  }
  if (typeof e === "string") return /failed to fetch|network|timed?\s*out|connection/i.test(e)
  return false
}

/**
 * Defense-in-depth filter for messages that cross a trust boundary (e.g.
 * server payloads surfaced in staff UI): strips anything that smells like
 * internal infrastructure detail and substitutes the fallback copy.
 */
const INTERNAL_PATTERN =
  /postgres|postgrest|pg_|rls|row.level|policy|permission denied|schema|table "|relation "|column "|constraint|violat|supabase|env var|environment|bucket|s3|aws|access.?key|secret|token "<|xml|signature|sigv4|stack|at .*\(|http \d{3}|status \d{3}|econn|dns|fetch failed/i

export function looksInternal(message: string): boolean {
  return INTERNAL_PATTERN.test(message)
}

export function sanitizeTransportMessage(message: string | null | undefined, fallback: string): string {
  if (!message) return fallback
  if (looksInternal(message)) return fallback
  return message
}

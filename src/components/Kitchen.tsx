import { useCallback, useEffect, useRef, useState } from "react"
import { Clock, Lock, SlidersHorizontal } from "lucide-react"
import type { Lang } from "../types"
import { LangContext } from "../lang-context"
import { supabase, verifyKitchenPin, fetchKitchenOrders } from "../lib/supabase"
import { kitchenStrings } from "../kitchen-i18n"
import MenuEditor from "./MenuEditor"

let audioCtx: AudioContext | null = null

function ensureAudio(): AudioContext | null {
  try {
    if (!audioCtx) {
      const Ctor = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctor) return null
      audioCtx = new Ctor()
    }
    if (audioCtx.state === "suspended") void audioCtx.resume()
    return audioCtx
  } catch {
    return null
  }
}

/** Two-Tone Chime (C6 then E6) — plays when a new order arrives. */
function playNewOrderChime() {
  const ctx = ensureAudio()
  if (!ctx) return
  try {
    const t0 = ctx.currentTime
    const tones: Array<[freq: number, delay: number, dur: number]> = [
      [1046.5, 0, 0.5],
      [1318.5, 0.16, 0.7],
    ]
    for (const [freq, delay, dur] of tones) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = "triangle"
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.0001, t0 + delay)
      gain.gain.linearRampToValueAtTime(0.4, t0 + delay + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(t0 + delay)
      osc.stop(t0 + delay + dur + 0.1)
    }
  } catch {
    // ignore audio errors
  }
}

interface KitchenOrderItem {
  itemId: string
  title: string
  title_ar?: string
  quantity: number
  unitPrice: number
  // P0 lean: only option/option_ar + price persisted; legacy group/group_ar/groupId/optionId optional for backward compat with old orders
  modifiers: Array<{ option: string; option_ar?: string; price: number; group?: string; group_ar?: string; groupId?: string; optionId?: string }>
}

interface KitchenOrder {
  id: string
  created_at: string
  table_number: string
  customer_name: string
  notes: string
  payment_method: string
  items: KitchenOrderItem[]
  total: number
  paid: boolean
}

function formatAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

function modifierUnitTotal(modifiers: KitchenOrderItem["modifiers"] = []): number {
  return modifiers.reduce((sum, modifier) => sum + Number(modifier.price || 0), 0)
}

function baseLineTotal(item: KitchenOrderItem): number {
  return Math.max(0, (Number(item.unitPrice) - modifierUnitTotal(item.modifiers)) * item.quantity)
}

export default function Kitchen() {
  const [lang, setLang] = useState<Lang>("ar")
  const dir: "ltr" | "rtl" = lang === "ar" ? "rtl" : "ltr"
  const [authed, setAuthed] = useState(() => sessionStorage.getItem("kitchenAuthed") === "1")
  const [pin, setPin] = useState("")
  const [pinError, setPinError] = useState(false)
  const [unlocking, setUnlocking] = useState(false)
  const [orders, setOrders] = useState<KitchenOrder[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  const [view, setView] = useState<"orders" | "admin">("orders")
  const [channelError, setChannelError] = useState(false)
  const channelRef = { current: null as any }
  // Fix 5: track last realtime event for health-gated fallback (see fallback effect below)
  const lastRealtimeEventRef = useRef<number>(Date.now())

  useEffect(() => {
    document.documentElement.lang = lang
    document.documentElement.dir = dir
  }, [lang, dir])

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(id)
  }, [])

  const t = (k: keyof typeof kitchenStrings) => kitchenStrings[k][lang]

  async function unlock() {
    setUnlocking(true)
    try {
      const ok = await verifyKitchenPin(pin.trim())
      if (ok) {
        ensureAudio()
        sessionStorage.setItem("kitchenAuthed", "1")
        sessionStorage.setItem("kitchenPin", pin.trim())
        setAuthed(true)
        setPinError(false)
      } else {
        setPinError(true)
      }
    } catch {
      setPinError(true)
    } finally {
      setUnlocking(false)
    }
  }

  // Phase 4 & 5: kitchen optimization — keep items (cooks need them immediately),
  // prune to displayed columns (drops payment_method), limit 30 newest-first,
  // with pagination guard so active orders never silently hidden.
  const KITCHEN_PAGE_SIZE = 30
  const [displayLimit, setDisplayLimit] = useState(KITCHEN_PAGE_SIZE)
  const [hasMore, setHasMore] = useState(false)
  const displayLimitRef = { current: displayLimit } as { current: number }
  displayLimitRef.current = displayLimit

  const load = useCallback(async (limit = KITCHEN_PAGE_SIZE) => {
    try {
      const data = await fetchKitchenOrders(limit)
      setOrders((data ?? []) as KitchenOrder[])
      setHasMore((data ?? []).length >= limit && limit < 100)
      setError(null)
    } catch (e: any) {
      setError(e?.message ?? "Network error")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const client = supabase
    if (!authed || !client) return
    load(displayLimit)

    const pendingRowsRef = { current: [] as KitchenOrder[] }
    const flushTimerRef = { current: null as ReturnType<typeof setTimeout> | null }

    const flush = () => {
      flushTimerRef.current = null
      if (pendingRowsRef.current.length === 0) return
      const rows = pendingRowsRef.current
      pendingRowsRef.current = []
      const limit = displayLimitRef.current
      setOrders((prev) => {
        const seen = new Set(prev.map((o) => o.id))
        const fresh = rows.filter((r) => !seen.has(r.id))
        const merged = [...fresh, ...prev].slice(0, limit)
        if (merged.length >= limit && limit < 100) setHasMore(true)
        return merged
      })
      playNewOrderChime()
    }

    const schedule = () => {
      if (flushTimerRef.current) return
      flushTimerRef.current = setTimeout(flush, 300)
    }

    // Batch INSERT bursts via pendingRowsRef + 300ms flush; UPDATEs also filtered server-side
    const pendingUpdateRef = { current: [] as KitchenOrder[] }
    const flushUpdate = () => {
      if (pendingUpdateRef.current.length === 0) return
      const rows = pendingUpdateRef.current
      pendingUpdateRef.current = []
      const toRemove = new Set(rows.filter((r) => r.paid).map((r) => r.id))
      const toUpsert = new Map(rows.filter((r) => !r.paid).map((r) => [r.id, r] as const))
      setOrders((prev) => {
        let next = prev.filter((o) => !toRemove.has(o.id))
        next = next.map((o) => (toUpsert.has(o.id) ? (toUpsert.get(o.id) as KitchenOrder) : o))
        return next
      })
    }
    const scheduleUpdate = () => {
      if ((flushUpdate as any)._timer) return
      ;(flushUpdate as any)._timer = setTimeout(() => {
        ;(flushUpdate as any)._timer = null
        flushUpdate()
      }, 300)
    }
    const channel = client
      .channel("kitchen-orders")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "orders", filter: "paid=eq.false" },
        (payload) => {
          lastRealtimeEventRef.current = Date.now()
          pendingRowsRef.current.push(payload.new as KitchenOrder)
          schedule()
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "orders", filter: "paid=eq.true" },
        (payload) => {
          // Paid toggles only (filter server-side cuts ~95% unrelated UPDATE payloads)
          lastRealtimeEventRef.current = Date.now()
          pendingUpdateRef.current.push(payload.new as KitchenOrder)
          scheduleUpdate()
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "orders", filter: "paid=eq.false" },
        (payload) => {
          // Note edits while still unpaid (e.g., customer_name fix) - rare but needed
          lastRealtimeEventRef.current = Date.now()
          pendingUpdateRef.current.push(payload.new as KitchenOrder)
          scheduleUpdate()
        },
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setChannelError(false)
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setChannelError(true)
        }
      })

    channelRef.current = channel

    return () => {
      client.removeChannel(channel)
      channelRef.current = null
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current)
      if ((flushUpdate as any)._timer) clearTimeout((flushUpdate as any)._timer)
    }
  }, [authed, load])

  // Fix 5: health-gated fallback — 10 min interval (was 5 min), skips poll if realtime recently fired (mirrors Checkout)
  useEffect(() => {
    if (!authed) return
    const resyncTimeoutRef = { current: null as ReturnType<typeof setTimeout> | null }
    const resync = () => {
      if (resyncTimeoutRef.current) clearTimeout(resyncTimeoutRef.current)
      const jitter = Math.random() * 3000
      resyncTimeoutRef.current = setTimeout(() => load(displayLimitRef.current), 5000 + jitter)
    }
    const onVisible = () => { if (document.visibilityState === "visible") resync() }
    window.addEventListener("online", resync)
    document.addEventListener("visibilitychange", onVisible)
    const fallbackId = setInterval(() => {
      // Gate on realtime health: if we saw an event in last 10 min, skip (saves ~4 MB/day)
      if (Date.now() - lastRealtimeEventRef.current < 600_000) return
      load(displayLimitRef.current)
    }, 600_000)
    return () => {
      window.removeEventListener("online", resync)
      document.removeEventListener("visibilitychange", onVisible)
      clearInterval(fallbackId)
      if (resyncTimeoutRef.current) clearTimeout(resyncTimeoutRef.current)
    }
  }, [authed, load])

  if (!authed) {
    return (
      <LangContext.Provider value={{ lang, dir, toggle: () => setLang((l) => (l === "ar" ? "en" : "ar")) }}>
        <div dir={dir} className="flex min-h-screen flex-col items-center justify-center bg-bg px-6 text-center font-sans text-foreground">
          <img
            src="/images/logo.png"
            alt="Stories"
            className="h-20 w-20 rounded-full border border-gold/40 object-cover"
          />
          <h1 className="mt-4 font-serif text-lg font-bold uppercase tracking-[0.18em] text-gold">
            Stories
          </h1>
          <p className="mt-1 text-xs uppercase tracking-[0.28em] text-muted">{t("subtitle")}</p>

          <form
            onSubmit={(e) => {
              e.preventDefault()
              unlock()
            }}
            className="mt-8 w-full max-w-xs"
          >
            <input
              type="password"
              autoFocus
              value={pin}
              onChange={(e) => {
                setPin(e.target.value)
                setPinError(false)
              }}
              placeholder={t("pinPlaceholder")}
              className={
                "w-full rounded-xl border bg-surface px-4 py-3 text-center text-lg font-bold tracking-[0.5em] text-foreground outline-none placeholder:tracking-normal placeholder:text-muted/70 focus:border-gold " +
                (pinError ? "border-red-500" : "border-border")
              }
            />
            {pinError && <p className="mt-2 text-xs text-red-400">{t("wrongPin")}</p>}
             <button
              type="submit"
              disabled={unlocking}
              className="mt-4 w-full rounded-full bg-gold py-3.5 text-sm font-bold text-bg transition-transform active:scale-[0.98] disabled:opacity-50"
            >
              {unlocking ? "..." : t("unlock")}
            </button>
          </form>
        </div>
      </LangContext.Provider>
    )
  }

  return (
    <LangContext.Provider value={{ lang, dir, toggle: () => setLang((l) => (l === "ar" ? "en" : "ar")) }}>
      <div dir={dir} className="min-h-screen bg-bg font-sans text-foreground">
        <header className="sticky top-0 z-30 border-b border-border bg-bg/85 backdrop-blur-md">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setView((v) => (v === "admin" ? "orders" : "admin"))}
                className={
                  "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11px] font-bold uppercase tracking-widest transition-colors " +
                  (view === "admin"
                    ? "border-gold bg-gold text-bg"
                    : "border-gold/40 text-gold active:bg-gold/10")
                }
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t("admin")}</span>
              </button>

              <div className="flex items-center gap-3">
                <img
                  src="/images/logo.png"
                  alt="Stories"
                  className="h-9 w-9 rounded-full border border-gold/40 object-cover"
                />
                <div>
                  <h1 className="text-sm font-bold uppercase tracking-[0.2em] text-gold">
                    {t("title")}
                  </h1>
                  <p className="text-[10px] uppercase tracking-[0.2em] text-muted">{t("subtitle")}</p>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="hidden rounded-full border border-gold/40 px-3 py-1 text-xs font-semibold text-gold sm:inline">
                {orders.length} {t("orderCount")}
              </span>
              <button
                type="button"
                onClick={() => setLang((l) => (l === "ar" ? "en" : "ar"))}
                className="rounded-full border border-gold/40 px-3 py-1 text-[11px] font-bold uppercase tracking-widest text-gold"
              >
                {lang === "ar" ? "ENG" : "العربية"}
              </button>
              <button
                type="button"
                onClick={() => {
                  sessionStorage.removeItem("kitchenAuthed")
                  setAuthed(false)
                }}
                aria-label={t("logout")}
                className="grid h-9 w-9 place-items-center rounded-full border border-border bg-surface text-muted"
              >
                <Lock className="h-4 w-4" />
              </button>
            </div>
          </div>
        </header>

        {channelError && (
          <div className="border-b border-red-500/30 bg-red-500/10 px-4 py-2.5 text-center text-xs font-semibold text-red-400">
            {t("connectionLost")}
          </div>
        )}

        {view === "admin" ? (
          <MenuEditor onBack={() => setView("orders")} />
        ) : (
          <main className="mx-auto max-w-5xl px-4 py-6">
            {loading && orders.length === 0 ? (
            <p className="py-20 text-center text-sm text-muted">
              <Clock className="mx-auto mb-3 h-6 w-6 animate-pulse text-gold" />
              {t("loading")}
            </p>
          ) : error ? (
            <p className="py-20 text-center text-sm text-red-400">{error}</p>
          ) : orders.length === 0 ? (
            <p className="py-20 text-center text-sm text-muted">{t("noOrders")}</p>
          ) : (
            <>
              {(() => {
                const items: React.ReactNode[] = []
                let lastDate = ""
                orders.forEach((o, i) => {
                  const date = new Date(o.created_at)
                  const dateKey = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
                  if (i > 0 && dateKey !== lastDate) {
                    items.push(
                      <li key={`day-${dateKey}`} className="list-none py-3">
                        <div className="flex items-center gap-3">
                          <span className="h-px flex-1 bg-border" />
                          <span className="text-[10px] font-bold uppercase tracking-[0.3em] text-gold">
                            {t("newDay")}
                          </span>
                          <span className="h-px flex-1 bg-border" />
                        </div>
                      </li>,
                    )
                  }
                  lastDate = dateKey
                  const isNew = now - date.getTime() < 15000
                  items.push(
                    <li
                      key={o.id}
                      className={
                        "list-none py-5 " + (isNew ? "rounded-xl bg-gold/5 px-3 shadow-inner shadow-gold/10" : "")
                      }
                    >
                      <div className="flex items-start justify-between gap-4">
                        {/* Table number */}
                        <div className="flex shrink-0 flex-col items-center">
                          <span className="text-3xl font-extrabold leading-none text-gold">
                            {o.table_number}
                          </span>
                          <span className="mt-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-muted">
                            {t("table")}
                          </span>
                          {isNew && (
                            <span className="mt-1.5 rounded-full border border-gold/50 bg-gold/10 px-2 py-0.5 text-[9px] font-bold uppercase tracking-widest text-gold">
                              {t("newOrder")}
                            </span>
                          )}
                        </div>

                        {/* Items + notes */}
                        <div className="min-w-0 flex-1">
                          <div className="text-[11px] text-muted">
                            {date.toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </div>

                          <ul className="mt-2 list-none">
                            {o.items.map((it, j) => {
                              const baseTotal = baseLineTotal(it)
                              return (
                                <li key={j} className="flex items-start justify-between gap-3 py-1">
                                  <div className="min-w-0">
                                    <span className="text-sm font-semibold text-foreground">
                                      {it.quantity}× {lang === "ar" ? (it.title_ar ?? it.title) : it.title}
                                    </span>
                                    {it.modifiers.length > 0 && (
                                      <ul className="mt-1 list-none">
                                        {it.modifiers.map((m, k) => {
                                          const modifierTotal = Number(m.price || 0) * it.quantity
                                          return (
                                            <li key={k} className="flex items-center gap-1.5 text-sm leading-relaxed text-foreground/85">
                                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-gold" />
                                              <span>{lang === "ar" ? (m.option_ar ?? m.option) : m.option}</span>
                                              {modifierTotal > 0 && (
                                                <span className="text-gold">+{formatAmount(modifierTotal)}</span>
                                              )}
                                            </li>
                                          )
                                        })}
                                      </ul>
                                    )}
                                  </div>
                                  <span className="shrink-0 text-sm font-semibold text-foreground">
                                    {formatAmount(baseTotal)}
                                  </span>
                                </li>
                              )
                            })}
                          </ul>

                          {o.notes && (
                            <p className="mt-2 border-s-2 border-gold ps-3 text-sm leading-relaxed text-gold">
                              {o.notes}
                            </p>
                          )}
                        </div>

                        {/* Total */}
                        <div className="shrink-0">
                          <span className="text-xl font-extrabold text-foreground">{o.total}</span>
                        </div>
                      </div>
                    </li>
                  )
                })
                return items
              })()}
              {hasMore && (
                <div className="mt-6 flex justify-center">
                  <button
                    type="button"
                    onClick={() => {
                      const next = Math.min(displayLimit + 30, 100)
                      setDisplayLimit(next)
                      setLoading(true)
                      load(next)
                    }}
                    className="rounded-full border border-gold/40 bg-gold/10 px-6 py-3 text-sm font-bold text-gold active:bg-gold/20"
                  >
                    Load more ({orders.length} / {displayLimit}+)
                  </button>
                </div>
              )}
              {displayLimit >= 100 && hasMore && (
                <p className="mt-3 text-center text-xs text-muted">Showing 100 most recent unpaid orders. Older active orders require pagination.</p>
              )}
            </>
          )}
          </main>
        )}
      </div>
    </LangContext.Provider>
  )
}

import { useEffect, useRef, useState } from "react"
import { AlertTriangle, ChefHat, Languages, Lock, SlidersHorizontal, Volume2, WifiOff } from "lucide-react"
import type { Lang } from "../types"
import { LangContext } from "../lang-context"
import { supabase, verifyKitchenPin, fetchKitchenOrders, fetchKitchenQueueVersion } from "../lib/supabase"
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
    if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {})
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
  const [newOrderIds, setNewOrderIds] = useState<Set<string>>(() => new Set())
  const [loading, setLoading] = useState(true)
  const [syncError, setSyncError] = useState(false)
  const [now, setNow] = useState(Date.now())
  const [view, setView] = useState<"orders" | "admin">("orders")
  const [channelError, setChannelError] = useState(false)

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
    ensureAudio()
    try {
      const ok = await verifyKitchenPin(pin.trim())
      if (ok) {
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

  const displayLimitRef = useRef(30)
  const refreshQueueRef = useRef<(() => void) | null>(null)
  const [displayLimit, setDisplayLimit] = useState(30)
  const [hasMore, setHasMore] = useState(false)

  useEffect(() => {
    const client = supabase
    if (!authed || !client) return

    let active = true
    let connected = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    let request: AbortController | undefined
    let checkAgain = false
    let appliedVersion: string | null = null
    let loadedLimit = 0
    let realtimeChanges = 0
    let currentOrders: KitchenOrder[] = []
    let initialOrderTime: number | undefined
    const seenIds = new Set<string>()
    const pendingChanges = new Map<string, KitchenOrder>()

    displayLimitRef.current = 30
    setDisplayLimit(30)
    setHasMore(false)
    setOrders([])
    setNewOrderIds(new Set())
    setLoading(true)
    setSyncError(false)
    setChannelError(false)

    function alertForNewOrders(rows: KitchenOrder[]) {
      const newIds = rows.filter((row) => !seenIds.has(row.id)).map((row) => row.id)
      rows.forEach((row) => seenIds.add(row.id))
      if (newIds.length === 0) return
      setNewOrderIds((previous) => new Set([...previous, ...newIds]))
      playNewOrderChime()
    }

    function showOrders(rows: KitchenOrder[], limit: number) {
      currentOrders = rows
      setOrders(rows)
      setHasMore(rows.length >= limit && limit < 100)
    }

    function flushChanges() {
      flushTimer = undefined
      const rows = new Map(currentOrders.map((row) => [row.id, row]))
      for (const [id, row] of pendingChanges) {
        if (row.paid) rows.delete(id)
        else rows.set(id, row)
      }
      pendingChanges.clear()

      const limit = displayLimitRef.current
      const next = [...rows.values()]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id))
        .slice(0, limit)
      alertForNewOrders(next)
      showOrders(next, limit)
    }

    function receiveOrder(row: KitchenOrder) {
      realtimeChanges++
      pendingChanges.set(row.id, row)
      flushTimer ??= setTimeout(flushChanges, 300)
    }

    function scheduleCheck(delay: number) {
      clearTimeout(timer)
      if (document.visibilityState === "visible") timer = setTimeout(checkQueue, delay)
    }

    async function checkQueue() {
      if (!active || document.visibilityState !== "visible") return
      if (request) {
        checkAgain = true
        return
      }

      const controller = new AbortController()
      request = controller
      const timeout = setTimeout(() => controller.abort(), 8_000)
      const limit = displayLimitRef.current
      try {
        const version = await fetchKitchenQueueVersion(limit, controller.signal).catch((error) => {
          // A missing version endpoint must not block opening the queue or loading more.
          if (loadedLimit !== limit && !controller.signal.aborted) return null
          throw error
        })
        if (!active) return

        if (version !== appliedVersion || loadedLimit !== limit) {
          const changesBeforeLoad = realtimeChanges
          const rows = (await fetchKitchenOrders(limit, controller.signal)) as KitchenOrder[]
          if (!active) return
          // Keep the version pending if a concurrent Realtime update could make
          // this snapshot older than the queue on screen.
          if (changesBeforeLoad === realtimeChanges && pendingChanges.size === 0) {
            if (initialOrderTime === undefined) {
              initialOrderTime = rows.length ? Date.parse(rows[0].created_at) : -Infinity
              rows.forEach((row) => seenIds.add(row.id))
            } else {
              const firstOrderTime = initialOrderTime
              alertForNewOrders(rows.filter((row) => Date.parse(row.created_at) >= firstOrderTime))
              rows.forEach((row) => seenIds.add(row.id))
            }
            showOrders(rows, limit)
            appliedVersion = version
            loadedLimit = limit
          }
        }
        setSyncError(version === null)
      } catch {
        if (active) setSyncError(true)
      } finally {
        clearTimeout(timeout)
        request = undefined
        if (active) {
          setLoading(false)
          scheduleCheck(checkAgain ? 0 : connected ? 30_000 : 10_000)
        }
        checkAgain = false
      }
    }

    const checkNow = () => scheduleCheck(0)
    const markOffline = () => setSyncError(true)
    const channel = client
      .channel("kitchen-orders")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "orders", filter: "paid=eq.false" },
        (payload) => receiveOrder(payload.new as KitchenOrder),
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "orders" },
        (payload) => receiveOrder(payload.new as KitchenOrder),
      )
      .subscribe((status) => {
        if (!active) return
        connected = status === "SUBSCRIBED"
        setChannelError(!connected)
        checkNow()
      })

    refreshQueueRef.current = checkNow
    window.addEventListener("online", checkNow)
    window.addEventListener("offline", markOffline)
    document.addEventListener("visibilitychange", checkNow)
    checkNow()

    return () => {
      active = false
      refreshQueueRef.current = null
      request?.abort()
      clearTimeout(timer)
      clearTimeout(flushTimer)
      void client.removeChannel(channel)
      window.removeEventListener("online", checkNow)
      window.removeEventListener("offline", markOffline)
      document.removeEventListener("visibilitychange", checkNow)
    }
  }, [authed])

  if (!authed) {
    return (
      <LangContext.Provider value={{ lang, dir, toggle: () => setLang((l) => (l === "ar" ? "en" : "ar")) }}>
        <div dir={dir} className="kitchen-ui kitchen-login min-h-screen overflow-hidden font-sans text-foreground">
          <div className="kitchen-login__orb kitchen-login__orb--one" />
          <div className="kitchen-login__orb kitchen-login__orb--two" />

          <header className="relative z-10 flex items-center justify-end px-5 py-5 sm:px-8 lg:px-12">
            <button
              type="button"
              onClick={() => setLang((l) => (l === "ar" ? "en" : "ar"))}
              className="kitchen-icon-button kitchen-icon-button--labelled"
            >
              <Languages className="h-4 w-4" />
              <span className="text-[10px] font-extrabold uppercase tracking-[0.18em]">
                {lang === "ar" ? "ENG" : "العربية"}
              </span>
            </button>
          </header>

          <main className="relative z-10 mx-auto grid min-h-[calc(100vh-104px)] max-w-6xl items-center gap-16 px-5 py-10 sm:px-8 lg:grid-cols-[1fr_420px] lg:px-12">
            <section className="hidden max-w-xl text-center lg:block">
              <div className="mx-auto mb-8 w-fit">
                <img
                  src="/images/logo-stories.png"
                  alt="Stories"
                  className="h-48 w-48 rounded-full border border-gold/35 object-cover"
                />
              </div>
              <h1 className="mx-auto max-w-lg text-7xl font-black leading-[0.95] tracking-[-0.06em] text-white">
                {t("title")}
                <span className="mt-3 block font-serif font-medium italic tracking-[-0.03em] text-gold">Stories.</span>
              </h1>
            </section>

            <section className="kitchen-login-card relative mx-auto w-full max-w-[420px] overflow-hidden rounded-[2rem] border border-white/[0.09] p-6 sm:p-8">
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  unlock()
                }}
              >
                <label className="mb-2.5 block text-center text-[10px] font-bold uppercase tracking-[0.22em] text-white/55">
                  {t("pinPlaceholder")}
                </label>
                <div className={"kitchen-pin-field " + (pinError ? "kitchen-pin-field--error" : "")}>
                  <input
                    type="password"
                    autoFocus
                    autoComplete="current-password"
                    value={pin}
                    onChange={(e) => {
                      setPin(e.target.value)
                      setPinError(false)
                    }}
                    placeholder="••••"
                    aria-invalid={pinError}
                    className="w-full bg-transparent px-5 py-4 text-center text-xl font-extrabold tracking-[0.65em] text-white outline-none placeholder:text-white/20"
                  />
                </div>
                <div className="min-h-8 pt-2.5">
                  {pinError && (
                    <p className="flex items-center justify-center gap-2 text-center text-xs font-semibold text-red-400">
                      <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5" />
                      {t("wrongPin")}
                    </p>
                  )}
                </div>
                <button
                  type="submit"
                  disabled={unlocking}
                  className="kitchen-primary-button flex w-full items-center justify-center rounded-2xl px-5 py-4 text-sm font-extrabold text-[#121212] disabled:cursor-wait disabled:opacity-60"
                >
                  {unlocking ? <span className="kitchen-spinner" /> : <span>{t("unlock")}</span>}
                </button>
              </form>
            </section>
          </main>
        </div>
      </LangContext.Provider>
    )
  }

  return (
    <LangContext.Provider value={{ lang, dir, toggle: () => setLang((l) => (l === "ar" ? "en" : "ar")) }}>
      <div dir={dir} className="kitchen-ui min-h-screen font-sans text-foreground">
        <header className="kitchen-header sticky top-0 z-40">
          <div className="relative mx-auto h-16 max-w-[1680px] px-4 sm:px-6 lg:px-8">
            <div className="absolute right-4 top-1/2 flex -translate-y-1/2 items-center rounded-xl border border-white/[0.07] bg-white/[0.025] px-3.5 py-1.5 text-center sm:right-6 lg:right-8">
              <div>
                <p className="text-sm font-extrabold tabular-nums text-white">
                  {new Date(now).toLocaleTimeString(lang === "ar" ? "ar" : "en", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </p>
                <p className="text-[9px] font-semibold uppercase tracking-[0.18em] text-white/30">
                  {new Date(now).toLocaleDateString(lang === "ar" ? "ar" : "en", {
                    weekday: "short",
                    day: "numeric",
                    month: "short",
                  })}
                </p>
              </div>
            </div>

            <div className="absolute left-4 top-1/2 flex -translate-y-1/2 items-center gap-2 sm:left-6 lg:left-8">
              <button
                type="button"
                onClick={playNewOrderChime}
                className="kitchen-icon-button"
                aria-label={t("testOrderSound")}
                title={t("testOrderSound")}
              >
                <Volume2 aria-hidden="true" className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setView((current) => (current === "admin" ? "orders" : "admin"))}
                className={"kitchen-icon-button kitchen-icon-button--admin " + (view === "admin" ? "kitchen-icon-button--active" : "")}
                aria-label={t("admin")}
              >
                <SlidersHorizontal aria-hidden="true" className="h-4 w-4" />
                <span className="hidden text-[10px] font-bold uppercase tracking-[0.14em] xl:inline">{t("admin")}</span>
              </button>

              <button
                type="button"
                onClick={() => setLang((current) => (current === "ar" ? "en" : "ar"))}
                className="kitchen-icon-button kitchen-icon-button--labelled"
              >
                <Languages aria-hidden="true" className="h-4 w-4" />
                <span className="hidden text-[10px] font-extrabold uppercase tracking-[0.14em] sm:inline">
                  {lang === "ar" ? "ENG" : "العربية"}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  sessionStorage.removeItem("kitchenAuthed")
                  setAuthed(false)
                }}
                aria-label={t("logout")}
                className="kitchen-icon-button"
              >
                <Lock aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
          </div>
        </header>

        {(channelError || syncError) && (
          <div role="status" className="relative z-30 border-b border-red-500/20 bg-red-500/[0.08] px-4 py-2.5 text-center text-xs font-semibold text-red-300 backdrop-blur-xl">
            <span className="inline-flex items-center gap-2">
              <WifiOff className="h-3.5 w-3.5" />
              {t(syncError ? "ordersMayBeStale" : "connectionLost")}
            </span>
          </div>
        )}

        {view === "admin" ? (
          <div>
            <MenuEditor onBack={() => setView("orders")} />
          </div>
        ) : (
          <main className="relative z-10 mx-auto max-w-[1280px] px-4 pb-12 pt-4 sm:px-6 sm:pt-5 lg:px-8">
            {loading && orders.length === 0 ? (
              <div>
                <div className="mb-5 flex items-center gap-3 text-xs font-semibold text-white/35">
                  <span className="kitchen-spinner kitchen-spinner--gold" />
                  {t("loading")}
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
                  {Array.from({ length: 5 }).map((_, index) => (
                    <div key={index} className="kitchen-ticket-skeleton min-h-[320px] rounded-[1.75rem]" />
                  ))}
                </div>
              </div>
            ) : syncError && orders.length === 0 ? (
              <div className="kitchen-state-card mx-auto max-w-xl rounded-[2rem] p-10 text-center">
                <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl border border-red-500/20 bg-red-500/10 text-red-400">
                  <WifiOff className="h-5 w-5" />
                </div>
                <p className="mt-5 text-sm font-semibold text-red-300">{t("loadFailedGeneric")}</p>
              </div>
            ) : orders.length === 0 ? (
              <div className="kitchen-state-card mx-auto max-w-2xl rounded-[2rem] px-8 py-16 text-center">
                <div className="kitchen-empty-icon mx-auto grid h-20 w-20 place-items-center rounded-[1.75rem] text-gold">
                  <ChefHat className="h-9 w-9" />
                </div>
                <h3 className="mt-7 text-2xl font-black tracking-[-0.04em] text-white">{t("noOrders")}</h3>
                <span className="mx-auto mt-5 block h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.65)]" />
              </div>
            ) : (
              <>
                <ul dir="rtl" className="mx-auto grid w-full max-w-[880px] list-none grid-cols-1 items-stretch gap-4 sm:mx-0 sm:max-w-none sm:grid-cols-2 sm:gap-5 lg:grid-cols-3">
                  {(() => {
                    const items: React.ReactNode[] = []
                    let lastDate = ""
                    orders.forEach((o, i) => {
                      const date = new Date(o.created_at)
                      const dateKey = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
                      if (i > 0 && dateKey !== lastDate) {
                        items.push(
                          <li key={`day-${dateKey}`} className="list-none py-2 sm:col-span-2 lg:col-span-3">
                            <div className="flex items-center gap-4">
                              <span className="h-px flex-1 bg-white/[0.07]" />
                              <time
                                dateTime={dateKey}
                                dir="auto"
                                className="rounded-lg border border-white/10 bg-[#161718] px-3.5 py-2 text-[10px] font-bold tracking-[0.08em] text-[#d1d5db]"
                              >
                                {date.toLocaleDateString(lang === "ar" ? "ar" : "en", {
                                  weekday: "long",
                                  day: "numeric",
                                  month: "long",
                                })}
                              </time>
                              <span className="h-px flex-1 bg-white/[0.07]" />
                            </div>
                          </li>,
                        )
                      }
                      lastDate = dateKey
                       const isNew = newOrderIds.has(o.id)
                      items.push(
                        <li key={o.id} className="min-w-0 list-none">
                          <article
                            dir="rtl"
                            aria-label={`${t("table")} ${o.table_number} — ${o.customer_name}`}
                            className={"kitchen-ticket flex h-full min-h-[320px] flex-col overflow-hidden rounded-[1.75rem] " + (isNew ? "kitchen-ticket--new" : "")}
                          >
                            <div className="kitchen-ticket__header flex items-center gap-4 px-5 py-5">
                              <div className="kitchen-table-number grid h-14 w-14 shrink-0 place-items-center rounded-2xl">
                                <div className="flex h-full w-full flex-col items-center justify-center text-center">
                                  <span className="block text-[8px] font-black uppercase tracking-[0.12em] text-gold/85">{t("table")}</span>
                                  <span dir="ltr" className="kitchen-table-number__value mt-0.5 flex w-full justify-center text-center text-2xl font-black leading-none text-gold">{o.table_number}</span>
                                </div>
                              </div>
                              <div className="min-w-0 flex-1 text-right">
                                <p className="truncate text-right text-sm font-extrabold text-white">
                                  <span dir="auto" className="kitchen-bidi block w-full text-right">{o.customer_name}</span>
                                </p>
                                <time
                                  dateTime={o.created_at}
                                  dir="ltr"
                                  className="mt-1.5 block w-full text-right text-[10px] font-semibold tabular-nums text-[#b7bbc3]"
                                >
                                  {date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                                </time>
                                 {isNew && (
                                   <button
                                     type="button"
                                     onClick={() => setNewOrderIds((previous) => {
                                       const next = new Set(previous)
                                       next.delete(o.id)
                                       return next
                                     })}
                                     aria-label={t("acknowledgeOrder")}
                                     title={t("acknowledgeOrder")}
                                     className="mt-1.5 rounded-md bg-gold/15 px-2 py-1 text-xs font-bold text-gold"
                                   >
                                     {t("newOrder")}
                                   </button>
                                 )}
                              </div>
                            </div>

                            <div className="kitchen-ticket__body min-w-0 flex-1 px-5 py-4">
                              <ul className="list-none divide-y divide-white/10">
                                {o.items.map((it, j) => {
                                  const baseTotal = baseLineTotal(it)
                                  return (
                                    <li key={j} className="grid grid-cols-[3rem_minmax(0,1fr)_4.5rem] items-start gap-3 py-3 first:pt-0 last:pb-0">
                                      <span dir="ltr" className="grid h-9 min-w-9 place-items-center self-start justify-self-start rounded-xl border border-white/10 bg-white/[0.04] px-2.5 text-sm font-black text-white">
                                        {it.quantity}×
                                      </span>
                                      <div dir={lang === "en" ? "ltr" : "rtl"} className="min-w-0 pt-1">
                                        <span dir="auto" className="kitchen-bidi block text-sm font-extrabold leading-snug text-white">
                                          {lang === "ar" ? (it.title_ar ?? it.title) : it.title}
                                        </span>
                                        {it.modifiers.length > 0 && (
                                          <ul className="mt-2 list-none space-y-1.5 border-s border-white/10 ps-3">
                                            {it.modifiers.map((m, k) => {
                                              const modifierTotal = Number(m.price || 0) * it.quantity
                                              return (
                                                <li key={k} className="grid grid-cols-[minmax(0,1fr)_3.5rem] items-center gap-2 text-xs leading-relaxed text-[#b7bbc3]">
                                                  <span className="flex min-w-0 items-center gap-2">
                                                    <span aria-hidden="true" className="h-1 w-1 shrink-0 rounded-full bg-white/30" />
                                                    <span dir="auto" className="kitchen-bidi">{lang === "ar" ? (m.option_ar ?? m.option) : m.option}</span>
                                                  </span>
                                                  {modifierTotal > 0 && (
                                                    <span dir="ltr" className="justify-self-end font-bold tabular-nums text-[#c8cbd1]">
                                                      +{formatAmount(modifierTotal)}
                                                    </span>
                                                  )}
                                                </li>
                                              )
                                            })}
                                          </ul>
                                        )}
                                      </div>
                                      <span
                                        dir="ltr"
                                        aria-label={`${t("total")}: ${formatAmount(baseTotal)}`}
                                        className="justify-self-end pt-1 text-sm font-bold tabular-nums text-[#c8cbd1]"
                                      >
                                        {formatAmount(baseTotal)}
                                      </span>
                                    </li>
                                  )
                                })}
                              </ul>

                              {o.notes && (
                                <div className="kitchen-note mt-4 flex items-start gap-2.5 rounded-2xl px-4 py-3.5 text-xs font-semibold leading-relaxed text-amber-100/90">
                                  <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                                  <div className="min-w-0">
                                    <span className="mb-1 block text-[8px] font-black uppercase tracking-[0.22em] text-amber-300">{t("notes")}</span>
                                    <p dir="auto" className="kitchen-bidi text-[#e5e7eb]">{o.notes}</p>
                                  </div>
                                </div>
                              )}
                            </div>

                            <footer className="kitchen-ticket__footer mt-auto flex items-center justify-between gap-3 px-5 py-4">
                              <span className="kitchen-ticket__total-label text-[9px] font-extrabold uppercase tracking-[0.16em] text-white/40">{t("total")}</span>
                              <span dir="ltr" className="text-xl font-black tabular-nums tracking-[-0.04em] text-white">{formatAmount(o.total)}</span>
                            </footer>
                          </article>
                        </li>,
                      )
                    })
                    return items
                  })()}
                </ul>

                {hasMore && (
                  <div className="mt-8 flex justify-center">
                    <button
                      type="button"
                      onClick={() => {
                        const next = Math.min(displayLimit + 30, 100)
                        displayLimitRef.current = next
                        setDisplayLimit(next)
                        setLoading(true)
                        refreshQueueRef.current?.()
                      }}
                      disabled={loading}
                      className="kitchen-secondary-button rounded-2xl px-6 py-3.5 text-xs font-extrabold uppercase tracking-[0.16em] text-gold"
                    >
                      Load more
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

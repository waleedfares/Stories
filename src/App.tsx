import { useEffect, useMemo, useState } from "react"
import type { CSSProperties } from "react"
import { Search, X } from "lucide-react"
import type { Lang, MenuItem } from "./types"
import { LangContext, persistLang, storedLang } from "./lang-context"
import { strings } from "./i18n"
import { fetchMenu, queryKeys } from "./lib/supabase"
import { logError } from "./lib/logger"
import { useQuery } from "@tanstack/react-query"
import { useTableSession } from "./hooks/useTableSession"
import Header from "./components/Header"
import CategoryNav from "./components/CategoryNav"
import MenuItemCard from "./components/MenuItemCard"
import MenuItemSheet from "./components/MenuItemSheet"
import CartButton from "./components/CartButton"
import CartSheet from "./components/CartSheet"

export default function App() {
  const [lang, setLang] = useState<Lang>(storedLang)
  const dir: "ltr" | "rtl" = lang === "ar" ? "rtl" : "ltr"
  const toggleLang = () =>
    setLang((l) => {
      const next: Lang = l === "ar" ? "en" : "ar"
      persistLang(next)
      return next
    })

  const [activeCat, setActiveCat] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [cartOpen, setCartOpen] = useState(false)
  const [selectedItem, setSelectedItem] = useState<MenuItem | null>(null)

  // NFC / QR table session: ordering unlocks only for customers who tapped
  // their table's NFC card (or QR) and persists for 2h. Everyone else browses
  // the menu in view-only mode.
  const { canOrder, tableNumber, token, resolving, tokenInvalid, expired } = useTableSession()

  // Menu loads once per page load/refresh only: no focus or reconnect refetches, zero
  // mid-session R2 reads. Availability is enforced server-side by submit_order_secure,
  // so a list that went stale mid-visit can never produce an invalid order.
  const { data: menuData, error: menuError, isLoading } = useQuery({
    queryKey: [...queryKeys.menu, lang],
    queryFn: () => fetchMenu({ lang }),
    staleTime: Infinity,
    gcTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  useEffect(() => {
    if (menuError) {
      logError(menuError, "menu-query")
      setError((menuError instanceof Error ? menuError.message : String(menuError)) || strings.loadError.ar)
    }
  }, [menuError])

  // Apply language direction to the document.
  useEffect(() => {
    document.documentElement.lang = lang
    document.documentElement.dir = dir
  }, [lang, dir])

  const trimmedQuery = query.trim().toLowerCase()
  const isSearching = trimmedQuery.length > 0
  const activeCatId = activeCat || menuData?.categories[0]?.id || ""

  const visibleItems = useMemo(() => {
    let list: MenuItem[]
    if (isSearching) {
      const q = query.trim()
      list = (menuData?.menu ?? []).filter(
        (i) =>
          i.title[lang].includes(q) ||
          i.title.en.toLowerCase().includes(trimmedQuery) ||
          i.title.ar.includes(q) ||
          i.description[lang].toLowerCase().includes(trimmedQuery) ||
          i.description.en.toLowerCase().includes(trimmedQuery) ||
          i.description.ar.includes(q),
      )
    } else {
      list = (menuData?.menu ?? []).filter((i) => i.category === activeCatId)
    }
    // Strict deterministic ordering — NEVER sort by availability. Grid index is locked to creation time + id.
    return list.slice().sort((a, b) => {
      const aTime = a.created_at ? new Date(a.created_at).getTime() : 0
      const bTime = b.created_at ? new Date(b.created_at).getTime() : 0
      if (aTime !== bTime) return aTime - bTime
      return a.id.localeCompare(b.id)
    })
  }, [isSearching, trimmedQuery, query, lang, activeCatId, menuData])

  const activeLabel = menuData?.categories.find((c) => c.id === activeCatId)?.label[lang]

  if (tokenInvalid) {
    return (
      <LangContext.Provider value={{ lang, dir, toggle: toggleLang }}>
        <div dir={dir} className="flex min-h-screen flex-col items-center justify-center bg-bg px-6 text-center font-sans text-foreground">
          <img
            src="/images/logo.png"
            alt="Stories"
            className="h-20 w-20 rounded-full border border-gold/40 object-cover"
          />
          <h1 className="mt-4 font-serif text-lg font-bold uppercase tracking-[0.18em] text-gold">
            Stories
          </h1>
          <p className="mt-6 text-sm font-semibold text-foreground">{strings.invalidLink[lang]}</p>
          <p className="mt-2 max-w-xs text-sm leading-relaxed text-muted">
            {strings.invalidLinkHint[lang]}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-6 rounded-full bg-gold px-6 py-3 text-sm font-bold text-bg transition-colors active:bg-gold/90"
          >
            {strings.retry[lang]}
          </button>
        </div>
      </LangContext.Provider>
    )
  }

  if (resolving) {
    return (
      <LangContext.Provider value={{ lang, dir, toggle: toggleLang }}>
        <div dir={dir} className="flex min-h-screen flex-col items-center justify-center bg-bg font-sans text-foreground">
          <div className="h-10 w-10 animate-spin rounded-full border-4 border-gold border-t-transparent"></div>
        </div>
      </LangContext.Provider>
    )
  }

  if (isLoading) {
    return (
      <LangContext.Provider value={{ lang, dir, toggle: toggleLang }}>
        <div dir={dir} className="menu-ordering-screen min-h-screen bg-bg font-sans text-foreground">
          {/* Skeleton shell mirrors final layout to avoid layout shift */}
          <div className="border-b border-border bg-bg">
            <div className="pt-safe mx-auto flex max-w-2xl flex-col items-center px-4 pb-3 pt-3">
              <div className="skeleton h-28 w-28 shrink-0 rounded-full" aria-hidden="true" />
              <div className="skeleton mt-3 h-2.5 w-24 rounded-full" aria-hidden="true" />
            </div>
            <div className="mx-auto max-w-2xl px-4 pb-2.5 pt-1">
              <div className="skeleton flex h-[46px] items-center gap-3 rounded-full px-4" aria-hidden="true">
                <span className="h-4 w-4 rounded-full bg-surface-2" />
                <span className="h-3 flex-1 rounded-full bg-surface-2" />
              </div>
            </div>
            <div className="mx-auto max-w-2xl flex gap-2 overflow-hidden px-4 py-2.5" aria-hidden="true">
              <span className="skeleton skeleton-pill w-20" />
              <span className="skeleton skeleton-pill w-24" />
              <span className="skeleton skeleton-pill w-16" />
              <span className="skeleton skeleton-pill w-20" />
            </div>
          </div>

          <main className="mx-auto max-w-4xl px-4 pb-32 pt-6">
            <div className="skeleton h-px w-12" aria-hidden="true" />
            <div className="skeleton mt-3 h-6 w-40 rounded-full" aria-hidden="true" />
            <div className="mt-4 grid grid-cols-2 gap-4 sm:gap-5" aria-hidden="true">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="skeleton skeleton-card flex flex-col overflow-hidden rounded-2xl">
                  <div className="aspect-square w-full bg-surface-2" />
                  <div className="space-y-2.5 p-3.5">
                    <div className="skeleton-line w-3/4" />
                    <div className="skeleton-line w-1/2 opacity-60" />
                    <div className="pt-1">
                      <div className="h-4 w-14 rounded-full bg-gold/15" />
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Centered brand loader keeps identity while skeleton hints layout */}
            <div className="mt-10 flex flex-col items-center justify-center">
              <div className="menu-cube-loader" aria-hidden="true">
                <span className="menu-cube" />
                <span className="menu-cube" />
                <span className="menu-cube" />
                <span className="menu-cube" />
              </div>
              <p className="mt-5 text-sm font-semibold text-muted">{strings.loadingMenu[lang]}</p>
            </div>
          </main>
        </div>
      </LangContext.Provider>
    )
  }

  if (error) {
    return (
      <LangContext.Provider value={{ lang, dir, toggle: toggleLang }}>
        <div dir={dir} className="flex min-h-screen flex-col items-center justify-center bg-bg font-sans text-foreground px-4 text-center">
          <p className="text-red-400 font-semibold mb-4">{error}</p>
          <button
            onClick={() => window.location.reload()}
            className="rounded-full bg-gold px-6 py-2.5 text-sm font-bold text-bg hover:bg-gold/90 transition-colors"
          >
            {strings.retry[lang]}
          </button>
        </div>
      </LangContext.Provider>
    )
  }

  return (
    <LangContext.Provider value={{ lang, dir, toggle: toggleLang }}>
      <div dir={dir} className="menu-ordering-screen min-h-screen bg-bg font-sans text-foreground">
        <div className="animate-shell-blur border-b border-border bg-bg">
          <Header tableNumber={tableNumber} />
          <div
            style={{ "--shell-delay": "200ms" } as CSSProperties}
            className="animate-search-reveal mx-auto max-w-2xl px-4 pb-2.5 pt-1"
          >
            <div className="flex items-center gap-2 rounded-full border border-border bg-surface px-4 py-2.5 transition-colors focus-within:border-gold/30 focus-within:ring-1 focus-within:ring-gold/15">
              <Search className="h-4.5 w-4.5 shrink-0 text-muted" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={strings.search[lang]}
                className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted"
              />
              {query && (
                <button type="button" onClick={() => setQuery("")} aria-label="Clear search">
                  <X className="h-4 w-4 text-muted" />
                </button>
              )}
            </div>
          </div>
          {!isSearching && (
            <CategoryNav active={activeCatId} onSelect={setActiveCat} categories={menuData?.categories ?? []} />
          )}
        </div>

        {/* Menu list */}
        <main className="animate-shell-blur mx-auto max-w-4xl px-4 pb-32 pt-6" style={{ animationDelay: "80ms" } as CSSProperties}>
          <div
            style={{ "--shell-delay": "300ms" } as CSSProperties}
            className="animate-divider-grow mb-1 h-px w-12 bg-gold/70"
          />
          <h2
            style={{ "--shell-delay": "340ms" } as CSSProperties}
            className={
              (lang === "ar"
                ? "mt-3 text-xl font-bold text-gold md:text-2xl"
                : "mt-3 text-xl font-bold uppercase tracking-[0.3em] text-gold md:text-2xl") + " animate-title-reveal"
            }
          >
            {isSearching ? strings.search[lang] : activeLabel}
          </h2>

          {visibleItems.length === 0 ? (
            <p className="py-16 text-center text-sm text-muted">
              {strings.noItems[lang]}
            </p>
          ) : (
            <div className="mt-3 grid grid-cols-2 gap-4 sm:gap-5">
              {visibleItems.map((item, index) => (
                <MenuItemCard
                  key={item.id}
                  item={item}
                  animationIndex={index}
                  onSelect={setSelectedItem}
                />
              ))}
            </div>
          )}
        </main>

        {expired ? (
          <div
            style={{ "--shell-delay": "520ms" } as CSSProperties}
            className="animate-shell-up fixed inset-x-0 bottom-0 z-40 border-t border-red-500/40 bg-bg/95 px-4 py-3 pb-safe backdrop-blur"
          >
            <p className="mx-auto max-w-2xl text-center text-xs font-semibold leading-relaxed text-red-400">
              {strings.sessionExpiredBanner[lang]}
            </p>
          </div>
        ) : canOrder ? (
          <CartButton onOpen={() => setCartOpen(true)} />
        ) : (
          <div
            style={{ "--shell-delay": "520ms" } as CSSProperties}
            className="animate-shell-up fixed inset-x-0 bottom-0 z-40 border-t border-gold/30 bg-bg/95 px-4 py-3 pb-safe backdrop-blur"
          >
            <p className="mx-auto max-w-2xl text-center text-xs font-semibold leading-relaxed text-gold">
              {strings.viewOnlyBanner[lang]}
            </p>
          </div>
        )}

        {selectedItem && (
          <MenuItemSheet
            item={selectedItem}
            onClose={() => setSelectedItem(null)}
            canOrder={canOrder}
          />
        )}
        {cartOpen && tableNumber && token && (
          <CartSheet
            tableNumber={tableNumber}
            token={token}
            canOrder={canOrder}
            onClose={() => setCartOpen(false)}
          />
        )}
      </div>
    </LangContext.Provider>
  )
}

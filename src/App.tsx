import { useEffect, useMemo, useState } from "react"
import type { CSSProperties } from "react"
import { Search, X } from "lucide-react"
import type { Lang, MenuItem } from "./types"
import { LangContext, persistLang, storedLang } from "./lang-context"
import { strings } from "./i18n"
import { useSplitMenu } from "./hooks/useSplitMenu"
import { useCategoryImages } from "./hooks/useCategoryImages"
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
  const { canOrder, tableNumber, token, resolving, tokenInvalid, tokenNetworkError, expired } = useTableSession()

  // Sharded-payload: instant text paint (menu-meta.json ~18KB) then per-category shard images (~130KB each, 400w WebP)
  // Phase 1 sets categories/menu text immediately (isTextLoading false), Phase 2 hydrates active category images via useCategoryImages
  const {
    categories: bundleCategories,
    menu: bundleMenu,
    rawMenu: bundleRawMenu,
    shards: bundleShards,
    isTextLoading,
    error: bundleError,
  } = useSplitMenu("/menu-meta.json", "/images.bin", { lang })

  function normalizeSearchText(value: string): string {
    return value
      .normalize("NFKD")
      .replace(/[\u0300-\u036f\u064b-\u065f\u0670]/g, "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
  }

  const normalizedQuery = normalizeSearchText(query)
  const isSearching = normalizedQuery.length > 0
  const activeCatId = activeCat || bundleCategories[0]?.id || ""

  // When searching, target categories of all matching items so their shards are loaded.
  // When browsing, target the selected/first category.
  const activeCategoryIdsForImages = useMemo(() => {
    if (isSearching) {
      const queryWords = normalizedQuery.split(" ").filter(Boolean)
      const matchingCatIds = new Set<string>()
      for (const item of bundleRawMenu) {
        const titleText = normalizeSearchText(`${item.title.en} ${item.title.ar}`)
        if (queryWords.every((word) => titleText.includes(word))) {
          matchingCatIds.add(item.category)
        }
      }
      return Array.from(matchingCatIds)
    }
    return activeCatId ? [activeCatId] : []
  }, [isSearching, normalizedQuery, bundleRawMenu, activeCatId])

  const { imageUrls: categoryImageUrls } = useCategoryImages(activeCategoryIdsForImages, bundleRawMenu, bundleShards)

  // Merge shard images into menu for display
  const enrichedMenu = useMemo(() => {
    if (!bundleShards || categoryImageUrls.size === 0) return bundleMenu
    return bundleMenu.map((item) => {
      const url = categoryImageUrls.get(item.id)
      if (url) return { ...item, image: url, imageUrl: url } as typeof item & { imageUrl: string }
      return item
    })
  }, [bundleMenu, bundleShards, categoryImageUrls])
  const menuData = bundleCategories.length ? { categories: bundleCategories, menu: enrichedMenu } : undefined
  const isLoading = isTextLoading
  const menuError = bundleError

  useEffect(() => {
    if (menuError) {
      // menuError is already a sanitized, user-facing message from useSplitMenu.
      setError(menuError || strings.loadError[lang])
    }
  }, [menuError, lang])

  // Apply language direction to the document.
  useEffect(() => {
    document.documentElement.lang = lang
    document.documentElement.dir = dir
  }, [lang, dir])

  const visibleItems = useMemo(() => {
    let list: MenuItem[]
    if (isSearching) {
      const queryWords = normalizedQuery.split(" ").filter(Boolean)
      list = (menuData?.menu ?? []).filter((i) => {
        // Title-only search: matches bilingual titles regardless of selected language
        const titleText = normalizeSearchText(`${i.title.en} ${i.title.ar}`)
        return queryWords.every((word) => titleText.includes(word))
      })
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
  }, [isSearching, normalizedQuery, activeCatId, menuData])

  const activeLabel = menuData?.categories.find((c) => c.id === activeCatId)?.label[lang]

  if (tokenInvalid) {
    return (
      <LangContext.Provider value={{ lang, dir, toggle: toggleLang }}>
        <div dir={dir} className="flex min-h-screen flex-col items-center justify-center bg-bg px-6 text-center font-sans text-foreground">
          <img
            src="/images/logo-stories.png"
            alt="Stories"
            className="h-20 w-20 rounded-full border border-gold/40 object-cover"
          />
          <h1 className="mt-4 font-serif text-lg font-bold uppercase tracking-[0.18em] text-gold">
            Stories
          </h1>
          <p className="mt-6 text-sm font-semibold text-foreground">
            {tokenNetworkError ? strings.tableConnectionError[lang] : strings.invalidLink[lang]}
          </p>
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
          {/* Skeleton Header matching the real layout */}
          <div className="border-b border-border bg-bg">
            <div className="pt-safe mx-auto flex max-w-2xl flex-col items-center px-4 pb-3 pt-3">
              <div className="skeleton h-28 w-28 shrink-0 rounded-full" aria-hidden="true" />
            </div>
            <div className="mx-auto max-w-2xl px-4 pb-2.5 pt-1">
              <div className="skeleton h-10 w-full rounded-full" aria-hidden="true" />
            </div>
            <div className="mx-auto flex max-w-2xl gap-2 overflow-hidden px-4 py-2.5" aria-hidden="true">
              <span className="skeleton skeleton-pill w-20 shrink-0" />
              <span className="skeleton skeleton-pill w-24 shrink-0" />
              <span className="skeleton skeleton-pill w-28 shrink-0" />
              <span className="skeleton skeleton-pill w-20 shrink-0" />
              <span className="skeleton skeleton-pill w-24 shrink-0" />
            </div>
          </div>

          {/* Skeleton Menu Cards Grid */}
          <main className="mx-auto max-w-4xl px-4 pb-32 pt-4">
            <div className="grid min-h-[50vh] grid-cols-2 gap-4 sm:gap-5" aria-hidden="true">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="skeleton skeleton-card flex flex-col overflow-hidden rounded-2xl">
                  <div className="aspect-square w-full bg-surface-2" />
                  <div className="space-y-2 p-3.5">
                    <div className="skeleton-line w-4/5" />
                    <div className="skeleton-line w-3/5 opacity-60" />
                    <div className="pt-2">
                      <div className="skeleton-line w-1/3 opacity-80" />
                    </div>
                  </div>
                </div>
              ))}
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
        <main className="animate-shell-blur mx-auto max-w-4xl px-4 pb-32 pt-4">
          {visibleItems.length === 0 ? (
            <p className="py-16 text-center text-sm text-muted">
              {strings.noItems[lang]}
            </p>
          ) : (
            <div className="grid min-h-[50vh] grid-cols-2 gap-4 sm:gap-5">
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
            item={enrichedMenu.find((m) => m.id === selectedItem.id) ?? selectedItem}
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

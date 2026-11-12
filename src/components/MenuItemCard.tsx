import type { CSSProperties } from "react"
import { ImageIcon } from "lucide-react"
import type { MenuItem } from "../types"
import { useLang } from "../lang-context"
import { strings } from "../i18n"
import { getUnavailableReason, type UnavailableReason } from "../lib/availability"
import type { Lang } from "../types"
import { buildPublicImageUrl } from "../lib/supabase"

export function unavailableLabel(reason: UnavailableReason | null, lang: Lang): string | null {
  if (reason === "stock") return strings.unavailable[lang]
  if (reason === "date") return strings.notServedToday[lang]
  if (reason === "time") return strings.notServedTime[lang]
  return null
}

export default function MenuItemCard({
  item,
  animationIndex = 0,
  onSelect,
}: {
  item: MenuItem
  animationIndex?: number
  onSelect: (item: MenuItem) => void
}) {
  const { lang } = useLang()
  const reason = getUnavailableReason(item)
  const label = unavailableLabel(reason, lang)
  // Balanced: keep luxury stagger but start <100ms — 90+25 cap250 saves ~490ms vs 740
  const animationDelay = `${Math.min(90 + animationIndex * 25, 250)}ms`

  return (
    <button
      type="button"
      onClick={() => onSelect(item)}
      style={{ "--menu-card-delay": animationDelay } as CSSProperties}
      className="animate-menu-card-enter group flex h-full w-full flex-col overflow-hidden rounded-2xl border border-gold/15 bg-surface/60 text-start transition-colors active:scale-[0.98]"
    >
      {(() => {
        const rawSrc = item.imageBase64 ?? (item.image ? buildPublicImageUrl(item.image) : undefined)
        if (rawSrc) {
          return (
            <div className="relative aspect-square w-full overflow-hidden bg-surface-2 bg-gradient-to-br from-gold/20 via-gold/5 to-surface-2">
              <img
                src={rawSrc}
                alt={item.title.en}
                loading="lazy"
                decoding="async"
                className={
                  "menu-card-img h-full w-full object-cover transition-opacity duration-300 group-hover:scale-[1.04] " +
                  (reason ? "opacity-50" : "opacity-0")
                }
                onLoad={(e) => {
                  ; (e.currentTarget as HTMLImageElement).style.opacity = reason ? "0.5" : "1"
                }}
              />
            </div>
          )
        }
        return (
          <div className="grid aspect-square w-full place-items-center bg-gradient-to-br from-surface-2 to-bg">
            <ImageIcon className="h-8 w-8 text-gold/40" />
          </div>
        )
      })()}

      <div className="flex min-w-0 flex-col p-3 min-h-[4.25rem]">
        <div className="flex items-start justify-between gap-2">
          <h3
            className={
              "line-clamp-2 min-w-0 flex-1 " +
              (lang === "ar"
                ? "font-arabic text-sm font-semibold leading-snug"
                : "font-serif text-[14px] sm:text-[15px] font-semibold uppercase tracking-wide leading-snug") +
              (reason ? " text-muted line-through decoration-gold/50" : " text-foreground")
            }
          >
            {item.title[lang]}
          </h3>

          <span
            className={
              "shrink-0 font-sans text-[15px] font-bold tabular-nums tracking-tight leading-snug " +
              (reason ? "text-muted" : "text-gold")
            }
          >
            {item.price}
          </span>
        </div>

        {label && (
          <p
            className={
              "mt-1 text-[10px] font-bold leading-tight text-red-400 " +
              (lang === "ar" ? "" : "uppercase tracking-wider")
            }
          >
            {label}
          </p>
        )}
      </div>
    </button>
  )
}

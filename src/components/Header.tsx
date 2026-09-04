import type { CSSProperties } from "react"
import { useLang } from "../lang-context"
import { strings } from "../i18n"

export default function Header({ tableNumber }: { tableNumber: string | null }) {
  const { lang, toggle } = useLang()

  return (
    <div className="pt-safe relative mx-auto flex max-w-2xl flex-col items-center px-4 pb-3 pt-3">
      <button
        type="button"
        onClick={toggle}
        style={{ "--shell-delay": "80ms" } as CSSProperties}
        className={
          "animate-shell-fade absolute top-4 end-4 rounded-full border border-gold/40 px-3.5 py-1.5 text-[11px] font-bold text-gold transition-colors active:bg-gold/10 " +
          (lang === "ar" ? "" : "uppercase tracking-widest")
        }
      >
        {lang === "ar" ? "ENG" : "العربية"}
      </button>

      <img
        src="/images/logo-stories.png"
        alt="Stories"
        style={{ "--shell-delay": "0ms" } as CSSProperties}
        className="animate-shell-up h-28 w-28 rounded-full border border-gold/40 object-cover shadow-md"
      />
      {tableNumber && (
        <div
          style={{ "--shell-delay": "140ms" } as CSSProperties}
          className="animate-shell-up mt-2 flex items-center gap-1.5"
        >
          <span className="inline-block h-1 w-1 animate-pulse rounded-full bg-gold" />
          <span className="text-[11px] text-muted">
            {strings.table[lang]} {tableNumber}
          </span>
        </div>
      )}
    </div>
  )
}


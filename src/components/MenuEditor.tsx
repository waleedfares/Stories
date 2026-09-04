import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ChangeEvent, ReactNode } from "react"
import { ArrowLeft, Check, Edit3, Loader2, Plus, Power, Search, Trash2, UploadCloud, X } from "lucide-react"
import { useLang } from "../lang-context"
import { kitchenStrings } from "../kitchen-i18n"
import { deleteCategory, deleteMenuItem, fetchMenu, insertCategory, insertMenuItem, updateMenuItem, updateMenuItemAuto, buildPublicImageUrl, queryKeys, publishMenuJson, publishMenuJsonForIds, isMenuDirty, markMenuDirtyForId } from "../lib/supabase"
import { useQueryClient } from "@tanstack/react-query"
import { deleteStorageObject, uploadMenuItemImage } from "../lib/upload"
import { blobToDataUrl, compressImageToBudget } from "../lib/images"
import { logError } from "../lib/logger"
import type {
  Category,
  Lang,
  MenuItem,
  ModifierGroup,
  ModifierOption,
  NotServedWindow,
} from "../types"

const HOURS = Array.from({ length: 24 }, (_, i) => i)
const HOUR_GROUPS = [
  { label: "hoursMorning", hours: HOURS.slice(0, 12) },
  { label: "hoursAfternoon", hours: HOURS.slice(12) },
] as const

function uid(): string {
  return Math.random().toString(36).slice(2, 10)
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

/* ── Popup Modal for creating a new category ── */
function CategoryAddModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: () => void
}) {
  const { lang } = useLang()
  const t = (k: keyof typeof kitchenStrings) => kitchenStrings[k][lang]

  const [nameEn, setNameEn] = useState("")
  const [nameAr, setNameAr] = useState("")
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSave() {
    setError(null)
    if (!nameEn.trim() || !nameAr.trim()) {
      setError(t("categoryNamesRequired"))
      return
    }
    const id = slugify(nameEn) || "cat-" + uid()
    setSaving(true)
    try {
      const pin = sessionStorage.getItem("kitchenPin")
      if (!pin) {
        setError("Session expired. Please log in again.")
        return
      }
      const res = await insertCategory(pin, {
        id,
        label_en: nameEn.trim(),
        label_ar: nameAr.trim(),
      })
      if (res.ok) {
        setSaved(true)
        setTimeout(() => {
          setSaved(false)
          onCreated()
          onClose()
        }, 600)
      } else {
        setError(res.error ?? "Failed")
      }
    } catch {
      setError("Network error")
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [onClose])

  useEffect(() => {
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = ""
    }
  }, [])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center animate-backdrop">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="relative mx-4 w-full max-w-md rounded-3xl border border-border bg-bg p-6 shadow-2xl shadow-black/50 animate-modal">
        <h2 className="text-lg font-bold text-foreground">{t("addCategory")}</h2>

        <div className="mt-5 flex flex-col gap-4">
          <Field label={t("categoryNameEn")}>
            <input
              value={nameEn}
              onChange={(e) => setNameEn(e.target.value)}
              className={inputClass}
              autoFocus
            />
          </Field>
          <Field label={t("categoryNameAr")}>
            <input
              value={nameAr}
              onChange={(e) => setNameAr(e.target.value)}
              dir="rtl"
              className={inputClass}
            />
          </Field>
        </div>

        {error && (
          <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm font-semibold text-red-400">
            {error}
          </p>
        )}

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-border bg-surface px-6 py-3.5 text-sm font-bold text-muted transition-colors active:bg-surface-2"
          >
            {t("cancel")}
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className={
              "flex items-center gap-2 rounded-full px-8 py-3.5 text-sm font-bold transition-all " +
              (saved
                ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                : "bg-gold text-bg active:bg-gold/90 disabled:opacity-50")
            }
          >
            {saved ? <Check className="h-4 w-4" /> : null}
            {saving ? t("saving") : saved ? t("saved") : t("addCategory")}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ── Larger input class for elderly-friendly UI ── */
const inputClass =
  "w-full rounded-xl border border-border bg-surface-2 px-4 py-3 text-base text-foreground outline-none placeholder:text-muted/60 focus:border-gold focus:ring-1 focus:ring-gold/30 transition-colors"

function Field({
  label,
  full,
  children,
}: {
  label: string
  full?: boolean
  children: ReactNode
}) {
  return (
    <label className={"block " + (full ? "col-span-full" : "")}>
      <span className="mb-1.5 block text-sm font-bold uppercase tracking-wide text-muted">
        {label}
      </span>
      {children}
    </label>
  )
}

function pad(h: number): string {
  return String(h).padStart(2, "0")
}

function hourRangeLabel(hour: number): string {
  return `${pad(hour)}:00-${pad((hour + 1) % 24)}:00`
}

function windowLabel(window: NotServedWindow): string {
  return `${window.from.slice(0, 5)}-${window.to.slice(0, 5)}`
}

function toHour(t: string): number | null {
  const p = parseInt(t.split(":")[0], 10)
  return Number.isNaN(p) ? null : p
}

/** Convert a set of blocked hours into not-served windows (merged runs, midnight wrap). */
function hoursToWindows(hours: number[]): NotServedWindow[] {
  const set = new Set(hours)
  if (set.size === 0) return []
  const sorted = [...set].sort((a, b) => a - b)
  const ranges: Array<[number, number]> = []
  let start = sorted[0]
  let prev = sorted[0]
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i]
    } else {
      ranges.push([start, prev])
      start = sorted[i]
      prev = sorted[i]
    }
  }
  ranges.push([start, prev])

  if (ranges.length > 1 && ranges[0][0] === 0 && ranges[ranges.length - 1][1] === 23) {
    const last = ranges.pop()!
    ranges[0] = [last[0], ranges[0][1]]
  }

  return ranges.map(([fromH, toH]) => ({
    from: `${pad(fromH)}:00`,
    to: `${pad(toH + 1)}:00`,
  }))
}

/** Inverse of hoursToWindows: the blocked hours implied by stored windows. */
function windowsToHours(windows: NotServedWindow[]): number[] {
  const hours = new Set<number>()
  for (const w of windows) {
    const f = toHour(w.from)
    const t = toHour(w.to)
    if (f == null || t == null || f === t) continue
    if (f < t) {
      for (let h = f; h < t; h++) hours.add(h % 24)
    } else {
      for (let h = f; h < 24; h++) hours.add(h)
      for (let h = 0; h < t; h++) hours.add(h)
    }
  }
  return [...hours]
}

/* ── ItemForm interface ── */
interface ItemForm {
  category: string
  titleEn: string
  titleAr: string
  descEn: string
  descAr: string
  price: string
  image: string
  imageBase64: string | null
  clearImage: boolean
  hours: number[]
  isAvailable: boolean
  modifiers: ModifierGroup[]
}

/**
 * Extracts relative storage path from a full Supabase public URL.
 * e.g., "https://.../menu-images/dishes/abc.webp" → "dishes/abc.webp"
 */
function extractStoragePath(url: string): string {
  const r2Marker = `${import.meta.env.VITE_R2_PUBLIC_URL?.replace(/\/+$/, "") || ""}/`
  const pagesMarker = "https://stories-7rn.pages.dev/storage/v1/object/public/menu-images/"
  const supabaseMarker = "/storage/v1/object/public/menu-images/"

  if (!/^https?:\/\//i.test(url)) return url

  const r2Idx = r2Marker ? url.indexOf(r2Marker) : -1
  if (r2Idx !== -1) return url.slice(r2Idx + r2Marker.length)

  const pagesIdx = url.indexOf(pagesMarker)
  if (pagesIdx !== -1) return url.slice(pagesIdx + pagesMarker.length)

  const sbIdx = url.indexOf(supabaseMarker)
  if (sbIdx !== -1) return url.slice(sbIdx + supabaseMarker.length)

  return url
}

/* ── Section Header ── */
function SectionHeader({ title, icon }: { title: string; icon?: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5 border-b border-border pb-3 mb-4">
      {icon && <span className="text-gold">{icon}</span>}
      <h3 className="text-base font-bold uppercase tracking-widest text-gold">{title}</h3>
    </div>
  )
}

/* ── Modifiers Editor (larger touch targets) ── */
function ModifiersEditor({
  groups,
  onChange,
  t,
}: {
  groups: ModifierGroup[]
  onChange: (groups: ModifierGroup[]) => void
  t: (k: keyof typeof kitchenStrings) => string
}) {
  function updateGroup(gi: number, patch: Partial<ModifierGroup>) {
    onChange(groups.map((g, i) => (i === gi ? { ...g, ...patch } : g)))
  }
  function removeGroup(gi: number) {
    onChange(groups.filter((_, i) => i !== gi))
  }
  function addGroup() {
    onChange([
      ...groups,
      { id: uid(), label: { en: "", ar: "" }, type: "single", required: false, options: [] },
    ])
  }
  function updateOption(gi: number, oi: number, patch: Partial<ModifierOption>) {
    onChange(
      groups.map((g, i) =>
        i === gi
          ? { ...g, options: g.options.map((o, j) => (j === oi ? { ...o, ...patch } : o)) }
          : g,
      ),
    )
  }
  function removeOption(gi: number, oi: number) {
    onChange(
      groups.map((g, i) =>
        i === gi ? { ...g, options: g.options.filter((_, j) => j !== oi) } : g,
      ),
    )
  }
  function addOption(gi: number) {
    onChange(
      groups.map((g, i) =>
        i === gi
          ? { ...g, options: [...g.options, { id: uid(), label: { en: "", ar: "" } }] }
          : g,
      ),
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-bold uppercase tracking-wide text-muted">
          {t("modifiersLabel")}
        </span>
        <button
          type="button"
          onClick={addGroup}
          className="flex items-center gap-2 rounded-full bg-gold px-4 py-2.5 text-sm font-bold text-bg transition-colors active:bg-gold/90"
        >
          <Plus className="h-4 w-4" />
          {t("addQuestion")}
        </button>
      </div>
      {groups.map((g, gi) => (
        <div key={g.id} className="rounded-2xl border border-border bg-surface-2/60 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-bold uppercase tracking-wide text-muted">
              {t("addQuestion").split(" ")[0]} {gi + 1}
            </span>
            <button
              type="button"
              onClick={() => removeGroup(gi)}
              className="flex items-center gap-1.5 rounded-full border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm font-semibold text-red-300 transition-colors active:bg-red-500/20"
            >
              <Trash2 className="h-4 w-4" />
              {t("removeQuestion")}
            </button>
          </div>

          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <Field label={`${t("titleLabel")} (EN)`}>
              <input
                value={g.label.en}
                onChange={(e) => updateGroup(gi, { label: { ...g.label, en: e.target.value } })}
                className={inputClass}
              />
            </Field>
            <Field label={`${t("titleLabel")} (AR)`}>
              <input
                value={g.label.ar}
                onChange={(e) => updateGroup(gi, { label: { ...g.label, ar: e.target.value } })}
                dir="rtl"
                className={inputClass}
              />
            </Field>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <div className="flex rounded-full border border-border bg-surface p-1">
              {(["single", "multi"] as const).map((type) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => updateGroup(gi, { type })}
                  className={
                    "rounded-full px-4 py-2 text-sm font-bold transition-colors " +
                    (g.type === type ? "bg-gold text-bg" : "text-muted active:bg-surface-2")
                  }
                >
                  {t(type)}
                </button>
              ))}
            </div>
            <label className="flex items-center gap-2 text-sm font-semibold text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={g.required === true}
                onChange={(e) => updateGroup(gi, { required: e.target.checked })}
                className="h-5 w-5 rounded border-border accent-[#c5a059]"
              />
              {t("requiredToggle")}
            </label>
          </div>

          <div className="mt-4 flex flex-col gap-2.5">
            {g.options.map((o, oi) => (
              <div key={o.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface p-2.5">
                <input
                  value={o.label.en}
                  onChange={(e) => updateOption(gi, oi, { label: { ...o.label, en: e.target.value } })}
                  placeholder={t("optionLabelEn")}
                  aria-label={t("optionLabelEn")}
                  className="min-w-0 flex-1 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-sm text-foreground outline-none placeholder:text-muted/70 focus:border-gold"
                />
                <input
                  value={o.label.ar}
                  onChange={(e) => updateOption(gi, oi, { label: { ...o.label, ar: e.target.value } })}
                  placeholder={t("optionLabelAr")}
                  dir="rtl"
                  aria-label={t("optionLabelAr")}
                  className="min-w-0 flex-1 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-sm text-foreground outline-none placeholder:text-muted/70 focus:border-gold"
                />
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={o.price ?? ""}
                  onChange={(e) =>
                    updateOption(gi, oi, {
                      price: e.target.value === "" ? undefined : Number(e.target.value),
                    })
                  }
                  placeholder={t("optionPriceLabel")}
                  aria-label={t("optionPriceLabel")}
                  className="w-24 shrink-0 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-sm text-foreground outline-none placeholder:text-muted/70 focus:border-gold"
                />
                <button
                  type="button"
                  onClick={() => removeOption(gi, oi)}
                  aria-label={t("removeOption")}
                  className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-red-500/30 bg-red-500/10 text-red-300 active:bg-red-500/20"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            ))}
            {g.options.length === 0 && <p className="text-sm text-muted py-2">{t("noOptions")}</p>}
            <button
              type="button"
              onClick={() => addOption(gi)}
              className="flex items-center gap-1.5 self-start rounded-full border border-border bg-surface px-4 py-2.5 text-sm font-semibold text-muted transition-colors active:bg-surface-2"
            >
              <Plus className="h-4 w-4" />
              {t("addOption")}
            </button>
          </div>
        </div>
      ))}

    </div>
  )
}

/* ── Popup Modal for editing or creating a single item ── */
function ItemEditModal({
  item,
  onClose,
  onDeleted,
  mode = "edit",
  onCreated,
  onSaved,
  categories,
}: {
  item: MenuItem
  onClose: () => void
  onDeleted: () => void
  mode?: "edit" | "create"
  onCreated?: () => void
  /** Optimistic patch after a successful save (new image) — lets the parent list update without a refetch. */
  onSaved?: (patch: { id: string; image?: string | null; imageBase64?: string | null }) => void
  categories: Category[]
}) {
  const { lang } = useLang()
  const t = (k: keyof typeof kitchenStrings) => kitchenStrings[k][lang]
  const queryClient = useQueryClient()

  const [form, setForm] = useState<ItemForm>(() => ({
    category: item.category,
    titleEn: item.title.en,
    titleAr: item.title.ar,
    descEn: item.description.en,
    descAr: item.description.ar,
    price: String(item.price),
    image: item.image?.startsWith("data:image/") ? "" : (item.image ?? ""),
    imageBase64: item.imageBase64 ?? (item.image?.startsWith("data:image/") ? item.image : null),
    clearImage: false,
    hours: windowsToHours(item.notServedWindows ?? []),
    isAvailable: item.isAvailable !== false,
    modifiers: (item.modifiers ?? []).map((g) => ({
      ...g,
      label: { ...g.label },
      options: g.options.map((o) => ({ ...o, label: { ...o.label } })),
    })),
  }))
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [stagedImage, setStagedImage] = useState<{ url: string; path: string; blob: Blob; dataUrl: string } | null>(null)

  const windows = useMemo(() => hoursToWindows(form.hours), [form.hours])

  const patch = (p: Partial<ItemForm>) => setForm((f) => ({ ...f, ...p }))

  function toggleHour(h: number) {
    setForm((f) => ({
      ...f,
      hours: f.hours.includes(h)
        ? f.hours.filter((x) => x !== h)
        : [...f.hours, h].sort((a, b) => a - b),
    }))
  }

  async function handleSave() {
    setSaveError(null)
    const price = Number(form.price)
    if (Number.isNaN(price) || price < 0) {
      setSaveError(t("invalidPrice"))
      return
    }
    setSaving(true)
    // Path of the blob uploaded in this save. Removed again if the RPC fails
    // so a failed save never leaks an orphaned storage object.
    let uploadedPath: string | undefined
    try {
      const pin = sessionStorage.getItem("kitchenPin")
      if (!pin) {
        setSaveError("Session expired. Please log in again.")
        return
      }

      let imageToSave: string | null | undefined = form.image.trim() || null
      let imageBase64ToSave: string | null | undefined = form.imageBase64 ?? null
      let oldImagePath: string | undefined
      const isClear = form.clearImage === true

      if (stagedImage) {
        const result = await uploadMenuItemImage(stagedImage.blob, stagedImage.path, item.image)
        if (!result.ok) {
          setSaveError(result.error ?? "Upload failed")
          return
        }
        uploadedPath = result.path
        imageToSave = result.path!
        imageBase64ToSave = stagedImage.dataUrl
        oldImagePath = result.oldPath
      } else if (isClear) {
        // Explicit clear — send NULL with p_clear_image=true (Fix 2)
        imageToSave = null
        imageBase64ToSave = null
        // Also delete old storage object after successful RPC (handled below)
        if (item.image) oldImagePath = extractStoragePath(item.image)
      } else {
        // Preserve existing image via COALESCE — zero egress (Fix 2, no fetchMenuItemImageBase64)
        imageToSave = undefined as unknown as string | null
        imageBase64ToSave = undefined as unknown as string | null
      }

      const commonFields = {
        title_en: form.titleEn,
        title_ar: form.titleAr,
        description_en: form.descEn,
        description_ar: form.descAr,
        price,
        not_served_windows: windows,
        is_available: form.isAvailable,
        modifiers: form.modifiers,
      }
      const imageFields = stagedImage
        ? { image: imageToSave as string | null, image_base64: imageBase64ToSave as string | null, clearImage: false }
        : isClear
          ? { image: null as string | null, image_base64: null as string | null, clearImage: true }
          : { image: undefined as unknown as string | null, image_base64: undefined as unknown as string | null, clearImage: false }
      const updateFields: import("../lib/supabase").MenuUpdate = { ...commonFields, ...imageFields }
      const hasImageChangeForSave = !!stagedImage
      // Fix: windows JSON order is not stable — compare sorted hours instead of raw JSON string
      const prevHours = windowsToHours(item.notServedWindows ?? [])
      const hoursEqual =
        JSON.stringify([...form.hours].sort((a, b) => a - b)) ===
        JSON.stringify([...prevHours].sort((a, b) => a - b))
      const hasAvailabilityChangeForSave =
        mode !== "create" && (form.isAvailable !== (item.isAvailable !== false) || !hoursEqual)
      const res =
        mode === "create"
          ? await insertMenuItem(pin, {
              id: item.id,
              category: form.category,
              title_en: commonFields.title_en,
              title_ar: commonFields.title_ar,
              description_en: commonFields.description_en,
              description_ar: commonFields.description_ar,
              price: commonFields.price,
              image: stagedImage ? (imageToSave as string | null) : null,
              image_base64: stagedImage ? (imageBase64ToSave as string | null) : null,
              not_served_windows: commonFields.not_served_windows,
              is_available: commonFields.is_available,
              modifiers: commonFields.modifiers,
            })
          : hasAvailabilityChangeForSave
            ? await updateMenuItemAuto(pin, item.id, updateFields)
            : await updateMenuItem(pin, item.id, updateFields)
      if (res.warning) {
        setSaveError(res.warning)
        if (uploadedPath) await deleteStorageObject(uploadedPath)
        return
      }
      if (res.ok) {
        // Clean up old storage object if image changed
        if (oldImagePath && oldImagePath !== imageToSave) {
          const del = await deleteStorageObject(oldImagePath)
          if (!del.ok) logError(del.error, "menu-editor delete-old-image")
        }
        // Optimistic local update — patch the admin list with the new image so
        // the thumbnail updates instantly, no refetch (next refresh fetches the
        // new DB row anyway). MUST run before the blob preview URL is revoked;
        // the list uses the already-computed dataUrl, not the blob URL.
        if (stagedImage) {
          onSaved?.({ id: item.id, image: imageToSave, imageBase64: stagedImage.dataUrl })
        }
        // Revoke preview URL
        if (stagedImage) {
          URL.revokeObjectURL(stagedImage.url)
          setStagedImage(null)
        }
        // Auto-publish if availability changed (even if image also changed per user request "if both add publish")
        const hasImageChange = !!stagedImage
        const _prevHours2 = windowsToHours(item.notServedWindows ?? [])
        const _hoursEqual2 =
          JSON.stringify([...form.hours].sort((a, b) => a - b)) ===
          JSON.stringify([..._prevHours2].sort((a, b) => a - b))
        const hasAvailabilityChange = form.isAvailable !== (item.isAvailable !== false) || !_hoursEqual2
        if (hasAvailabilityChange) {
          // Fix: auto-publish but keep dirty on failure so manual Publish can retry (was silent)
          void publishMenuJsonForIds(pin, [item.id])
            .then((pub) => {
              if (pub.ok) queryClient.invalidateQueries({ queryKey: queryKeys.menu })
              else {
                markMenuDirtyForId(item.id)
                logError(pub.error ?? "auto-publish failed", "auto-publish availability")
              }
            })
            .catch((e) => {
              markMenuDirtyForId(item.id)
              logError(e, "auto-publish availability")
            })
        }
        setSaved(true)
        setTimeout(() => {
          setSaved(false)
          if (mode === "create") onCreated?.()
          onClose()
        }, 800)
      } else {
        setSaveError(res.error ?? "Failed")
        // The freshly-uploaded blob is unreferenced — remove it.
        if (uploadedPath) await deleteStorageObject(uploadedPath)
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Save failed")
      // The freshly-uploaded blob is unreferenced — remove it.
      if (uploadedPath) await deleteStorageObject(uploadedPath)
    } finally {
      setSaving(false)
    }
  }

  async function handleUploadImage(file: File) {
    setUploadError(null)
    setUploading(true)
    try {
      // Compress-to-budget: highest width/quality whose data URL fits 400KB
      // (publish pipeline packs these base64 strings pass-through).
      const { blob, ext } = await compressImageToBudget(file)
      const dataUrl = await blobToDataUrl(blob)
      const safeItem = item.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "misc"
      const path = `dishes/${safeItem}-${Date.now()}.${ext}`
      const previewUrl = URL.createObjectURL(blob)
      if (stagedImage) URL.revokeObjectURL(stagedImage.url)
      setStagedImage({ url: previewUrl, path, blob, dataUrl })
      patch({ image: previewUrl, imageBase64: dataUrl, clearImage: false })
    } catch {
      setUploadError("Failed to process image")
    } finally {
      setUploading(false)
    }
  }

  function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    if (f) void handleUploadImage(f)
    e.target.value = ""
  }

  async function handleDelete() {
    setDeleting(true)
    try {
      const pin = sessionStorage.getItem("kitchenPin")
      if (!pin) {
        setSaveError("Session expired. Please log in again.")
        return
      }
      const res = await deleteMenuItem(pin, item.id)
      if (res.ok) {
        // Delete storage asset AFTER successful DB deletion
        if (item.image) {
          const del = await deleteStorageObject(extractStoragePath(item.image))
          if (!del.ok) logError(del.error, "menu-editor delete-image")
        }
        setSaveError(null)
        onDeleted()
        onClose()
      } else {
        setSaveError(res.error ?? "Failed")
        setConfirmingDelete(false)
      }
    } catch {
      setSaveError("Network error")
    } finally {
      setDeleting(false)
    }
  }

  /* Close on Escape */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [onClose])

  /* Prevent body scroll while modal is open */
  useEffect(() => {
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = ""
      if (stagedImage) {
        URL.revokeObjectURL(stagedImage.url)
      }
    }
  }, [stagedImage])

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center animate-backdrop">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Modal */}
      <div className="relative mx-4 mt-6 mb-6 flex max-h-[calc(100vh-3rem)] w-full max-w-2xl flex-col rounded-3xl border border-border bg-bg shadow-2xl shadow-black/50 animate-modal">
        {/* ── Header ── */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-6 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lg font-bold text-foreground">
              {t(mode === "create" ? "addItem" : "editItem")}
            </h2>
            {mode === "edit" && (
              <p className="mt-0.5 truncate text-sm text-muted">
                {item.title.en} — {item.title.ar}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="grid h-12 w-12 shrink-0 place-items-center rounded-full border border-border bg-surface text-muted transition-colors hover:bg-surface-2 active:bg-surface-2"
            aria-label={t("close")}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

         {/* ── Scrollable Content ── */}
         <div className="no-scrollbar flex-1 overflow-y-auto px-6 py-5 space-y-8">
          {/* Section 1: Basic Info */}
          <section>
            <SectionHeader title={t("basicInfo")} />
            <div className="grid gap-4 sm:grid-cols-2">
              {mode === "create" && (
                <Field label={t("category")} full>
                  <select
                    value={form.category}
                    onChange={(e) => patch({ category: e.target.value })}
                    className={inputClass}
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label.en} — {c.label.ar}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <Field label={`${t("titleLabel")} (EN)`}>
                <input
                  value={form.titleEn}
                  onChange={(e) => patch({ titleEn: e.target.value })}
                  className={inputClass}
                />
              </Field>
              <Field label={`${t("titleLabel")} (AR)`}>
                <input
                  value={form.titleAr}
                  onChange={(e) => patch({ titleAr: e.target.value })}
                  dir="rtl"
                  className={inputClass}
                />
              </Field>
              <Field label={`${t("descriptionLabel")} (EN)`} full>
                <textarea
                  rows={2}
                  value={form.descEn}
                  onChange={(e) => patch({ descEn: e.target.value })}
                  className={inputClass + " resize-none"}
                />
              </Field>
              <Field label={`${t("descriptionLabel")} (AR)`} full>
                <textarea
                  rows={2}
                  value={form.descAr}
                  onChange={(e) => patch({ descAr: e.target.value })}
                  dir="rtl"
                  className={inputClass + " resize-none"}
                />
              </Field>
              <Field label={t("priceLabel")}>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={form.price}
                  onChange={(e) => patch({ price: e.target.value })}
                  className={inputClass}
                />
              </Field>
              <Field label={t("imageLabel")} full>
                <div className="flex flex-wrap items-center gap-3">
                  {(form.imageBase64 ?? form.image) ? (
                    <img
                      src={stagedImage ? stagedImage.url : (form.imageBase64 ?? buildPublicImageUrl(form.image))}
                      loading="lazy"
                      decoding="async"
                      className="h-20 w-20 shrink-0 rounded-xl border border-gold/25 object-cover"
                    />
                  ) : (
                    <div className="grid h-20 w-20 shrink-0 place-items-center rounded-xl border border-dashed border-border bg-surface-2 text-center text-[10px] text-muted">
                      {t("noImage")}
                    </div>
                  )}

                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <label
                      className={
                        "inline-flex w-fit cursor-pointer items-center gap-2 rounded-full px-4 py-2.5 text-sm font-bold transition-colors " +
                        (uploading
                          ? "bg-gold/30 text-gold"
                          : "bg-gold text-bg active:bg-gold/90")
                      }
                    >
                      <input
                        type="file"
                        accept="image/*"
                        className="hidden"
                        disabled={uploading}
                        onChange={onFileChange}
                      />
                      {uploading ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <UploadCloud className="h-4 w-4" />
                      )}
                      {uploading ? t("uploading") : t("uploadPhoto")}
                    </label>
                    {!uploading && (form.imageBase64 ?? form.image) && !stagedImage && !form.clearImage && (
                      <button
                        type="button"
                        onClick={() => {
                          patch({ image: "", imageBase64: null, clearImage: true })
                        }}
                        className="inline-flex w-fit items-center gap-1.5 rounded-full border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs font-bold text-red-400 hover:bg-red-500/20"
                      >
                        <X className="h-3 w-3" /> {t("removeImage") ?? "Remove image"}
                      </button>
                    )}
                    {form.clearImage && (
                      <p className="text-xs font-semibold text-amber-400">Image will be removed on save</p>
                    )}
                    {uploadError && <p className="text-xs text-red-400">{uploadError}</p>}
                  </div>
                </div>
              </Field>
            </div>
          </section>

          {/* Section 2: Availability */}
          <section>
            <SectionHeader title={t("availability")} />

            {mode === "create" && (
              <button
                type="button"
                onClick={() => patch({ isAvailable: !form.isAvailable })}
                className={
                  "mb-5 flex w-full items-center justify-between rounded-2xl border-2 px-5 py-4 text-left transition-colors " +
                  (form.isAvailable
                    ? "border-emerald-500/50 bg-emerald-500/10"
                    : "border-red-500/50 bg-red-500/10")
                }
              >
                <div className="flex items-center gap-3">
                  <Power className={"h-6 w-6 " + (form.isAvailable ? "text-emerald-400" : "text-red-400")} />
                  <span className={"text-base font-bold " + (form.isAvailable ? "text-emerald-300" : "text-red-300")}>
                    {form.isAvailable ? t("itemAvailable") : t("itemUnavailable")}
                  </span>
                </div>
                <div
                  className={
                    "relative h-8 w-14 rounded-full transition-colors " +
                    (form.isAvailable ? "bg-emerald-500" : "bg-red-500/60")
                  }
                >
                  <div
                    className={
                      "absolute top-1 h-6 w-6 rounded-full bg-white shadow transition-all " +
                      (form.isAvailable ? "left-7" : "left-1")
                    }
                  />
                </div>
              </button>
            )}

            {/* Time windows */}
            <Field label={t("timeWindowsLabel")} full>
              <div
                className={
                  "mb-4 rounded-2xl border px-4 py-3 " +
                  (windows.length === 0
                    ? "border-emerald-500/40 bg-emerald-500/10"
                    : "border-red-500/40 bg-red-500/10")
                }
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p
                      className={
                        "text-sm font-extrabold " +
                        (windows.length === 0 ? "text-emerald-300" : "text-red-300")
                      }
                    >
                      {windows.length === 0 ? t("hoursAvailableAllDay") : t("hoursBlockedSummary")}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-muted">{t("notAvailableHint")}</p>
                  </div>
                  {windows.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {windows.map((w, i) => (
                        <span
                          key={i}
                          className="rounded-full border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-xs font-bold text-red-200"
                        >
                          {windowLabel(w)}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="mb-4 flex flex-col gap-3 rounded-2xl border border-border bg-surface-2/40 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-3 text-xs font-semibold text-muted">
                    <span className="flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-red-400" />
                      {t("itemUnavailable")}
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-surface" />
                      {t("itemAvailable")}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => patch({ hours: [] })}
                    className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-sm font-bold text-emerald-300 transition-colors active:bg-emerald-500/20"
                  >
                    {t("hoursReset")}
                  </button>
                  <button
                    type="button"
                    onClick={() => patch({ hours: [...HOURS] })}
                    className="rounded-full border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-sm font-bold text-red-300 transition-colors active:bg-red-500/20"
                  >
                    {t("hoursAllDay")}
                  </button>
                  </div>
                </div>

                <div className="space-y-4">
                  {HOUR_GROUPS.map((group) => (
                    <div key={group.label}>
                      <p className="mb-2 text-xs font-extrabold uppercase tracking-widest text-muted">
                        {t(group.label)}
                      </p>
                      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6" dir="ltr">
                        {group.hours.map((h) => {
                          const off = form.hours.includes(h)
                          return (
                            <button
                              key={h}
                              type="button"
                              onClick={() => toggleHour(h)}
                              aria-pressed={off}
                              className={
                                "flex min-h-14 flex-col items-center justify-center rounded-xl border px-2 py-2 text-center transition-all active:scale-[0.98] " +
                                (off
                                  ? "border-red-500/70 bg-red-500/20 text-red-200 shadow-[0_0_18px_rgba(239,68,68,0.12)]"
                                  : "border-border bg-surface text-muted active:border-emerald-500/50 active:bg-emerald-500/10")
                              }
                            >
                              <span className="text-sm font-extrabold">{pad(h)}</span>
                              <span className="mt-0.5 text-[10px] font-semibold opacity-75">
                                {hourRangeLabel(h)}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </Field>
          </section>

          {/* Section 3: Modifiers */}
          <section>
            <SectionHeader title={t("questionsAndOptions")} />
            <div className="rounded-2xl border border-border bg-surface-2/40 p-4">
              <ModifiersEditor
                groups={form.modifiers}
                onChange={(modifiers) => patch({ modifiers })}
                t={t}
              />
            </div>
          </section>

          {/* Section 4: Danger Zone */}
          {mode === "edit" && (
            <section>
              <SectionHeader title={t("dangerZone")} />
              <div className="rounded-2xl border-2 border-red-500/30 bg-red-500/5 p-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-base font-bold text-red-300">{t("deleteItem")}</p>
                    <p className="mt-1 text-sm text-red-300/70">{t("deleteItemHint")}</p>
                  </div>
                  {confirmingDelete ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmingDelete(false)}
                        className="rounded-full border border-border bg-surface px-5 py-3 text-sm font-bold text-muted transition-colors active:bg-surface-2"
                      >
                        {t("cancel")}
                      </button>
                      <button
                        type="button"
                        onClick={handleDelete}
                        disabled={deleting}
                        className="flex items-center gap-2 rounded-full bg-red-500 px-5 py-3 text-sm font-bold text-white transition-colors active:bg-red-600 disabled:opacity-50"
                      >
                        <Trash2 className="h-4 w-4" />
                        {deleting ? t("deleting") : t("confirmDelete")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(true)}
                      className="flex shrink-0 items-center gap-2 rounded-full border-2 border-red-500/40 bg-red-500/10 px-5 py-3 text-sm font-bold text-red-300 transition-colors active:bg-red-500/20"
                    >
                      <Trash2 className="h-4 w-4" />
                      {t("deleteItem")}
                    </button>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>

        {/* ── Sticky Footer ── */}
        <div className="shrink-0 border-t border-border bg-bg px-6 py-4">
          {saveError && (
            <p className="mb-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm font-semibold text-red-400">
              {saveError}
            </p>
          )}
          <div className="flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-full border border-border bg-surface px-6 py-3.5 text-sm font-bold text-muted transition-colors hover:bg-surface-2 active:bg-surface-2"
            >
              {t("cancel")}
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className={
                "flex items-center gap-2 rounded-full px-8 py-3.5 text-sm font-bold transition-all " +
                (saved
                  ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                  : "bg-gold text-bg active:bg-gold/90 disabled:opacity-50")
              }
            >
              {saved ? <Check className="h-4 w-4" /> : null}
              {saving ? t("saving") : saved ? t("saved") : t("save")}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/* ── Item Card (replaces old ItemRow) ── */
function ItemCard({
  item,
  onDeleted,
  onAvailabilityUpdated,
  onSaved,
  categories,
}: {
  item: MenuItem
  onDeleted: () => void
  onAvailabilityUpdated: (id: string, isAvailable: boolean) => void
  onSaved: (patch: { id: string; image?: string | null; imageBase64?: string | null }) => void
  categories: Category[]
}) {
  const { lang } = useLang()
  const t = (k: keyof typeof kitchenStrings) => kitchenStrings[k][lang]
  const queryClient = useQueryClient()
  const [modalOpen, setModalOpen] = useState(false)
  const [availabilityError, setAvailabilityError] = useState<string | null>(null)
  // Optimistic sync state: idle → syncing → saved (auto-clears) | failed (revert + retry)
  const [syncStatus, setSyncStatus] = useState<"idle" | "syncing" | "saved" | "failed">("idle")
  const [failedTarget, setFailedTarget] = useState<boolean | null>(null)
  const availabilityRequestRef = useRef(false)
  const savedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const isManuallyAvailable = item.isAvailable !== false
  const isSyncing = syncStatus === "syncing"

  useEffect(() => {
    return () => {
      if (savedTimeoutRef.current) clearTimeout(savedTimeoutRef.current)
    }
  }, [])

  function scheduleSavedClear() {
    if (savedTimeoutRef.current) clearTimeout(savedTimeoutRef.current)
    savedTimeoutRef.current = setTimeout(() => setSyncStatus("idle"), 2000)
  }

  async function handleQuickAvailabilityToggle(retryTarget?: boolean) {
    if (availabilityRequestRef.current) return
    const prevAvailable = item.isAvailable !== false
    const nextAvailable = retryTarget ?? !prevAvailable
    // Retry with the same value after a revert lands back on prevAvailable —
    // otherwise there is nothing to do.
    if (nextAvailable === prevAvailable && retryTarget === undefined) return
    availabilityRequestRef.current = true
    if (savedTimeoutRef.current) {
      clearTimeout(savedTimeoutRef.current)
      savedTimeoutRef.current = null
    }
    // Optimistic flip: staff sees the new state in 0ms, sync happens in background.
    onAvailabilityUpdated(item.id, nextAvailable)
    setSyncStatus("syncing")
    setAvailabilityError(null)
    setFailedTarget(null)
    const revert = (message: string, target: boolean) => {
      onAvailabilityUpdated(item.id, prevAvailable)
      setFailedTarget(target)
      setAvailabilityError(message)
      setSyncStatus("failed")
    }
    try {
      const pin = sessionStorage.getItem("kitchenPin")
      if (!pin) {
        revert("Session expired. Please log in again.", nextAvailable)
        return
      }
      // Fix 2: preserve image via COALESCE — zero egress, no fetchMenuItemImageBase64 needed
      const res = await updateMenuItemAuto(pin, item.id, {
        title_en: item.title.en,
        title_ar: item.title.ar,
        description_en: item.description.en,
        description_ar: item.description.ar,
        price: item.price,
        // Omit image fields — COALESCE preserves existing (Fix 2)
        image: undefined as unknown as string | null,
        image_base64: undefined as unknown as string | null,
        not_served_windows: item.notServedWindows ?? [],
        is_available: nextAvailable,
        modifiers: item.modifiers ?? [],
      })
      if (!res.ok) {
        revert(res.error ?? t("availabilityUpdateFailed"), nextAvailable)
        return
      }
      if (res.warning) {
        revert(res.warning, nextAvailable)
        return
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.menu })
      setSyncStatus("saved")
      scheduleSavedClear()
      // Storefront publish runs non-blocking AFTER the Saved tick is already
      // scheduled: staff never waits on it. DB failure above reverts; publish
      // failure keeps the (correct) DB value and relies on the global dirty
      // banner for manual retry.
      // Fix: keep dirty on auto-publish failure so manual Publish can retry
      void publishMenuJsonForIds(pin, [item.id])
        .then((pub) => {
          if (pub.ok) queryClient.invalidateQueries({ queryKey: queryKeys.menu })
          else {
            markMenuDirtyForId(item.id)
            logError(pub.error ?? "auto-publish failed", "auto-publish availability toggle")
          }
        })
        .catch((e) => {
          markMenuDirtyForId(item.id)
          logError(e, "auto-publish availability toggle")
        })
    } catch {
      revert(t("availabilityUpdateFailed"), nextAvailable)
    } finally {
      availabilityRequestRef.current = false
    }
  }

  return (
    <>
      <div className="px-5 py-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-1 items-center gap-4">
            {/* Thumbnail */}
            {(item.imageBase64 ?? item.image) && (
              <img
                src={item.imageBase64 ?? buildPublicImageUrl(item.image!)}
                alt=""
                loading="lazy"
                decoding="async"
                className="h-16 w-16 shrink-0 rounded-2xl border border-gold/25 object-cover"
              />
            )}

            {/* Info */}
            <div className="min-w-0 flex-1">
              <p className="truncate text-base font-bold text-foreground">
                {item.title[lang]}
              </p>
              <p className="mt-0.5 truncate text-sm text-muted">
                {lang === "ar" ? item.title.en : item.title.ar}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                {/* Price */}
                <span className="text-sm font-bold text-gold">{item.price}</span>
                {/* Modifier count */}
                {item.modifiers && item.modifiers.length > 0 && (
                  <span className="text-xs font-medium text-muted">
                    · {item.modifiers.length} mod
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto">
            <button
              type="button"
              onClick={() => void handleQuickAvailabilityToggle()}
              disabled={isSyncing}
              aria-pressed={isManuallyAvailable}
              aria-label={t("toggleAvailability")}
              title={t("toggleAvailability")}
              className={
                "availability-toggle flex h-12 min-w-[7.5rem] flex-1 items-center justify-between rounded-full border px-2 transition-all duration-300 disabled:cursor-not-allowed disabled:opacity-70 sm:w-32 sm:flex-none " +
                (isSyncing ? "availability-toggle--saving " : "") +
                (isManuallyAvailable
                  ? "availability-toggle--on border-emerald-500/50 bg-emerald-500/15 text-emerald-300 shadow-[0_0_24px_rgba(16,185,129,0.10)]"
                  : "availability-toggle--off border-red-500/50 bg-red-500/15 text-red-300 shadow-[0_0_24px_rgba(239,68,68,0.10)]")
              }
            >
              <span
                key={`${item.id}-${isManuallyAvailable}-${isSyncing}`}
                className={
                  "availability-toggle__thumb grid h-8 w-8 place-items-center rounded-full transition-colors duration-300 " +
                  (isManuallyAvailable ? "bg-emerald-500 text-bg" : "bg-red-500 text-white")
                }
              >
                {isSyncing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Power className="h-4 w-4" />}
              </span>
              <span className="availability-toggle__label min-w-0 flex-1 text-center text-xs font-bold">
                {isManuallyAvailable ? t("itemAvailable") : t("itemUnavailable")}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="flex h-12 flex-1 items-center justify-center gap-2 rounded-full bg-gold px-5 text-sm font-bold text-bg transition-all active:scale-[0.97] active:bg-gold/90 sm:flex-none"
            >
              <Edit3 className="h-4 w-4" />
              {t("editItem")}
            </button>
          </div>
        </div>
        {syncStatus !== "idle" && (
          <div className="mt-2 flex items-center gap-2" aria-live="polite">
            {syncStatus === "syncing" && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-gold/30 bg-gold/10 px-2.5 py-1 text-[11px] font-bold text-gold">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t("availabilitySyncing")}
              </span>
            )}
            {syncStatus === "saved" && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-bold text-emerald-300">
                <Check className="h-3 w-3" />
                {t("availabilitySynced")}
              </span>
            )}
            {syncStatus === "failed" && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-[11px] font-bold text-red-300">
                {t("availabilityUpdateFailed")}
                <button
                  type="button"
                  onClick={() => void handleQuickAvailabilityToggle(failedTarget ?? !isManuallyAvailable)}
                  className="rounded-full bg-red-500 px-2.5 py-0.5 text-[11px] font-bold text-white transition-colors active:bg-red-600"
                >
                  {t("availabilityRetry")}
                </button>
              </span>
            )}
          </div>
        )}
        {availabilityError && syncStatus !== "failed" && (
          <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2 text-sm font-semibold text-red-400">
            {availabilityError}
          </p>
        )}
      </div>

      {/* Edit Modal */}
      {modalOpen && (
        <ItemEditModal
          item={item}
          onClose={() => setModalOpen(false)}
          onDeleted={onDeleted}
          onSaved={onSaved}
          categories={categories}
        />
      )}
    </>
  )
}

/* ── Main MenuEditor ── */
export default function MenuEditor({ onBack }: { onBack: () => void }) {
  const { lang } = useLang()
  const t = (k: keyof typeof kitchenStrings) => kitchenStrings[k][lang]
  const queryClient = useQueryClient()

  const [data, setData] = useState<{ categories: Category[]; menu: MenuItem[] } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState<MenuItem | null>(null)
  const [addingCategory, setAddingCategory] = useState(false)
  const [confirmingDeleteCat, setConfirmingDeleteCat] = useState<string | null>(null)
  const [catError, setCatError] = useState<string | null>(null)
  const [publishWarning, setPublishWarning] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [menuDirty, setMenuDirty] = useState<boolean>(() => isMenuDirty())
  const [publishing, setPublishing] = useState(false)
  const [publishError, setPublishError] = useState<string | null>(null)
  const [publishSuccess, setPublishSuccess] = useState(false)

  const load = useCallback(() => {
    fetchMenu(true)
      .then((d) => {
        setData(d)
        setError(null)
        setLoading(false)
        queryClient.invalidateQueries({ queryKey: queryKeys.menu })
      })
      .catch((e: unknown) => {
        logError(e, "menu-editor load")
        setError(e instanceof Error ? e.message : String(e))
        setLoading(false)
      })
  }, [queryClient])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    function onPublishWarning(event: Event) {
      const detail = (event as CustomEvent<string | null>).detail
      setPublishWarning(typeof detail === "string" && detail ? detail : null)
    }
    window.addEventListener("menu-export-warning", onPublishWarning)
    return () => window.removeEventListener("menu-export-warning", onPublishWarning)
  }, [])

  useEffect(() => {
    function onDirty(event: Event) {
      const detail = (event as CustomEvent<boolean>).detail
      setMenuDirty(typeof detail === "boolean" ? detail : isMenuDirty())
    }
    window.addEventListener("menu-dirty", onDirty as EventListener)
    // initial sync from localStorage
    setMenuDirty(isMenuDirty())
    return () => window.removeEventListener("menu-dirty", onDirty as EventListener)
  }, [])

  async function handlePublish() {
    setPublishError(null)
    setPublishing(true)
    try {
      const pin = sessionStorage.getItem("kitchenPin")
      if (!pin) {
        setPublishError("Session expired. Please log in again.")
        return
      }
      const res = await publishMenuJson(pin)
      if (res.ok) {
        setMenuDirty(false)
        setPublishSuccess(true)
        setPublishWarning(null)
        setPublishError(null)
        setTimeout(() => setPublishSuccess(false), 2000)
        queryClient.invalidateQueries({ queryKey: queryKeys.menu })
      } else {
        setPublishError(res.error ?? "Publish failed")
      }
    } catch (e) {
      setPublishError(e instanceof Error ? e.message : String(e))
    } finally {
      setPublishing(false)
    }
  }

  async function handleForceFullPublish() {
    setPublishError(null)
    setPublishing(true)
    try {
      const pin = sessionStorage.getItem("kitchenPin")
      if (!pin) {
        setPublishError("Session expired. Please log in again.")
        return
      }
      // Force full publish: clear incremental tracking and publish all
      try {
        localStorage.setItem("menuDirtyFull", "1")
        localStorage.removeItem("menuDirtyIds")
      } catch {}
      const res = await publishMenuJson(pin)
      if (res.ok) {
        setMenuDirty(false)
        setPublishSuccess(true)
        setPublishWarning(null)
        setPublishError(null)
        setTimeout(() => setPublishSuccess(false), 2000)
        queryClient.invalidateQueries({ queryKey: queryKeys.menu })
      } else {
        setPublishError(res.error ?? "Full publish failed")
      }
    } catch (e) {
      setPublishError(e instanceof Error ? e.message : String(e))
    } finally {
      setPublishing(false)
    }
  }

  async function handleDeleteCategory(id: string) {
    setCatError(null)
    setPublishError(null)
    const snapshot = data
    try {
      const pin = sessionStorage.getItem("kitchenPin")
      if (!pin) {
        setCatError("Session expired. Please log in again.")
        return
      }
      // Collect image paths before optimistic splice (need original data)
      const itemsInCategory = data?.menu.filter((m) => m.category === id) ?? []
      const imagePaths = itemsInCategory
        .filter((item) => item.image)
        .map((item) => extractStoragePath(item.image!))
      // Optimistic local cleanup — category disappears instantly in admin UI
      setData((curr) => {
        if (!curr) return curr
        return {
          categories: curr.categories.filter((c) => c.id !== id),
          menu: curr.menu.filter((m) => m.category !== id),
        }
      })
      setConfirmingDeleteCat(null)
      const res = await deleteCategory(pin, id)
      if (!res.ok) {
        // Roll back optimistic state on DB failure (FK, PIN, network)
        if (snapshot) setData(snapshot)
        setCatError(res.error ?? "Failed")
        setConfirmingDeleteCat(null)
        return
      }
      // DB delete succeeded — delete storage blobs in background (non-blocking)
      void Promise.all(imagePaths.map((path) => deleteStorageObject(path))).then((results) => {
        results.forEach((del) => {
          if (!del.ok) logError(del.error, "menu-editor delete-category-image")
        })
      })
      // Auto-publish full bundle so storefront (R2 menu.json + menu-meta.json + shards) reflects deletion
      // deleteCategory() already called markMenuDirtyFull(); publishMenuJson does full LIGHT rebuild
      setPublishing(true)
      try {
        const pub = await publishMenuJson(pin)
        if (pub.ok) {
          setPublishSuccess(true)
          setPublishWarning(null)
          setTimeout(() => setPublishSuccess(false), 2000)
          queryClient.invalidateQueries({ queryKey: queryKeys.menu })
        } else {
          // Keep dirty flag for manual retry; admin list already optimistically cleaned
          setPublishError(pub.error ?? "Publish failed — category removed from DB but storefront still shows old menu. Tap Publish to retry.")
        }
      } catch (e) {
        setPublishError(e instanceof Error ? e.message : String(e))
      } finally {
        setPublishing(false)
        // Re-validate from Supabase to guarantee consistency with concurrent edits
        load()
      }
    } catch {
      if (snapshot) setData(snapshot)
      setCatError("Network error")
      setConfirmingDeleteCat(null)
    }
  }

  const handleAvailabilityUpdated = useCallback((id: string, isAvailable: boolean) => {
    setData((current) => {
      if (!current) return current
      return {
        ...current,
        menu: current.menu.map((item) =>
          item.id === id ? { ...item, isAvailable } : item,
        ),
      }
    })
  }, [])

  // Optimistic image patch after an edit-save: the list thumbnail (which reads
  // item.imageBase64) shows the new photo immediately — no refetch needed. The
  // next page refresh fetches the updated DB row, which will show the same image.
  const handleItemSaved = useCallback(
    (patch: { id: string; image?: string | null; imageBase64?: string | null }) => {
      setData((current) => {
        if (!current) return current
        return {
          ...current,
          menu: current.menu.map((item) =>
            item.id === patch.id
              ? {
                  ...item,
                  image: patch.image ?? undefined,
                  imageBase64: patch.imageBase64 ?? undefined,
                }
              : item,
          ),
        }
      })
    },
    [],
  )

  const grouped = useMemo(() => {
    if (!data) return []
    const queryWords = normalizeSearchText(searchQuery).split(" ").filter(Boolean)
    return data.categories
      .map((c) => {
        const items = data.menu
          .filter((m) => {
            if (m.category !== c.id) return false
            if (queryWords.length === 0) return true
            // Title-only search (bilingual): no description/tag/price/id
            const itemText = [m.title.en, m.title.ar].join(" ")
            const normalizedItemText = normalizeSearchText(itemText)
            return queryWords.every((word) => normalizedItemText.includes(word))
          })
          // Strict deterministic ordering — NEVER sort by availability. Position locked to creation time + id.
          .slice()
          .sort((a, b) => {
            const aTime = a.created_at ? new Date(a.created_at).getTime() : 0
            const bTime = b.created_at ? new Date(b.created_at).getTime() : 0
            if (aTime !== bTime) return aTime - bTime
            return a.id.localeCompare(b.id)
          })
        return {
          ...c,
          items,
        }
      })
      .filter((c) => queryWords.length === 0 || c.items.length > 0)
  }, [data, searchQuery])

  if (loading) {
    return (
      <main className="mx-auto max-w-5xl px-4 py-20 text-center text-base text-muted">
        {t("loading")}
      </main>
    )
  }
  if (error) {
    return (
      <main className="mx-auto max-w-5xl px-4 py-20 text-center text-base text-red-400">{error}</main>
    )
  }
  if (!data) return null

  return (
    <main className="mx-auto max-w-5xl px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-bold uppercase tracking-[0.2em] text-gold">{t("menuEditor")}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setAddingCategory(true)}
            className="flex items-center gap-1.5 rounded-full border border-border bg-surface px-4 py-2 text-sm font-bold text-muted transition-colors active:bg-surface-2"
          >
            <Plus className="h-4 w-4" />
            {t("addCategory")}
          </button>
          <button
            type="button"
            onClick={() =>
              setCreating({
                id: "new-" + uid(),
                category: data.categories[0]?.id ?? "",
                title: { en: "", ar: "" },
                description: { en: "", ar: "" },
                price: 0,
                modifiers: [],
                isAvailable: true,
              })
            }
            className="flex items-center gap-1.5 rounded-full border border-gold/40 px-4 py-2 text-sm font-bold text-gold transition-colors active:bg-gold/10"
          >
            <Plus className="h-4 w-4" />
            {t("addItem")}
          </button>
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-2 rounded-full border border-border bg-surface px-4 py-2.5 text-sm font-semibold text-muted transition-colors active:bg-surface-2"
          >
            <ArrowLeft className="h-4 w-4" />
            {t("backToOrders")}
          </button>
        </div>
      </div>

      {catError && (
        <div className="mt-5 flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
          <p className="text-sm font-semibold text-red-400">{catError}</p>
          <button
            type="button"
            onClick={() => setCatError(null)}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-surface text-muted active:bg-surface-2"
            aria-label={t("close")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {publishWarning && (
        <div className="mt-5 flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
          <p className="text-sm font-semibold text-amber-300">{publishWarning}</p>
          <button
            type="button"
            onClick={() => setPublishWarning(null)}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-surface text-muted active:bg-surface-2"
            aria-label={t("close")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {publishError && (
        <div className="mt-5 flex flex-col gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-semibold text-red-400">{publishError}</p>
            <button
              type="button"
              onClick={() => setPublishError(null)}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-surface text-muted active:bg-surface-2"
              aria-label={t("close")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handlePublish}
              disabled={publishing}
              className="rounded-full bg-red-500 px-4 py-2 text-xs font-bold text-white active:bg-red-600 disabled:opacity-60"
            >
              {publishing ? "Publishing…" : t("publish")}
            </button>
            <button
              type="button"
              onClick={handleForceFullPublish}
              disabled={publishing}
              className="rounded-full border border-red-500/50 bg-red-500/20 px-4 py-2 text-xs font-bold text-red-300 active:bg-red-500/30 disabled:opacity-60"
            >
              {publishing ? "Publishing…" : "Force Full Publish"}
            </button>
          </div>
        </div>
      )}

      {publishSuccess && (
        <div className="mt-5 flex items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3">
          <p className="text-sm font-semibold text-emerald-300">
            {lang === "ar" ? "تم النشر بنجاح — سيرى العملاء التحديث فورًا" : "Published successfully — customers will see the update immediately"}
          </p>
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-emerald-500/20 text-emerald-300">
            <Check className="h-4 w-4" />
          </span>
        </div>
      )}

      {menuDirty && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
          <p className="text-sm font-bold text-amber-300">{t("unpublishedChanges")}</p>
          <button
            type="button"
            onClick={handlePublish}
            disabled={publishing}
            className="flex items-center gap-2 rounded-full bg-amber-500 px-5 py-2.5 text-sm font-bold text-bg transition-colors active:bg-amber-600 disabled:opacity-60"
          >
            {publishing ? <Loader2 className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
            {publishing ? t("publishing") : t("publish")}
          </button>
        </div>
      )}

      <div className="mt-5 flex items-center gap-2 rounded-full border border-border bg-surface px-4 py-2.5">
        <Search className="h-4 w-4 shrink-0 text-muted" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t("menuSearchPlaceholder")}
          className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted"
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => setSearchQuery("")}
            aria-label={t("clearSearch")}
            title={t("clearSearch")}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-muted transition-colors active:bg-surface-2"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="mt-5 flex flex-col gap-6">
        {grouped.length === 0 ? (
          <p className="py-12 text-center text-sm font-semibold text-muted">{t("noMenuResults")}</p>
        ) : grouped.map((cat) => (
          <section key={cat.id}>
            <div className="flex items-center justify-between gap-3">
              <h3 className="flex items-center gap-2 text-base font-bold uppercase tracking-widest text-foreground">
                <span className="text-gold">{cat.label[lang]}</span>
                <span className="text-sm font-medium text-muted">({cat.items.length})</span>
              </h3>
              {confirmingDeleteCat === cat.id ? (
                <div className="flex shrink-0 items-center gap-2">
                  <span className="hidden text-xs font-semibold text-red-300 sm:inline">
                    {t("deleteCategoryConfirm")}
                  </span>
                  <button
                    type="button"
                    onClick={() => setConfirmingDeleteCat(null)}
                    className="rounded-full border border-border bg-surface px-4 py-2 text-sm font-bold text-muted transition-colors active:bg-surface-2"
                  >
                    {t("cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteCategory(cat.id)}
                    className="flex items-center gap-1.5 rounded-full bg-red-500 px-4 py-2 text-sm font-bold text-white transition-colors active:bg-red-600"
                  >
                    <Trash2 className="h-4 w-4" />
                    {t("confirmDelete")}
                  </button>
                </div>
               ) : (
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmingDeleteCat(cat.id)}
                    aria-label={t("deleteCategory")}
                    title={t("deleteCategory")}
                    className="grid h-9 w-9 place-items-center rounded-full border border-red-500/40 bg-red-500/10 text-red-300 transition-colors active:bg-red-500/20"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              )}
            </div>
            <div className="mt-3 divide-y divide-border rounded-3xl border border-border bg-surface/40">
              {cat.items.map((item) => (
                <ItemCard
                  key={item.id}
                  item={item}
                  onDeleted={load}
                  onAvailabilityUpdated={handleAvailabilityUpdated}
                  onSaved={handleItemSaved}
                  categories={data.categories}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      {creating && (
        <ItemEditModal
          item={creating}
          mode="create"
          onClose={() => setCreating(null)}
          onDeleted={() => setCreating(null)}
          onCreated={load}
          categories={data.categories}
        />
      )}

      {addingCategory && (
        <CategoryAddModal onClose={() => setAddingCategory(false)} onCreated={load} />
      )}
    </main>
  )
}

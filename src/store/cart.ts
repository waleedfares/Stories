import { create } from "zustand"
import type { CartLine, MenuItem, SelectedModifier } from "../types"

const CHECKOUT_IDS_KEY = "stories-checkout-ids"
const CHECKOUT_RETRY_MS = 2 * 60 * 60 * 1000

interface CheckoutAttempt {
  id: string
  expiresAt: number
}

function readCheckoutIds(): Record<string, CheckoutAttempt> {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CHECKOUT_IDS_KEY) ?? "{}") as Record<string, CheckoutAttempt>
    return Object.fromEntries(Object.entries(saved).filter(([, attempt]) =>
      typeof attempt?.id === "string" && attempt.expiresAt > Date.now(),
    ))
  } catch {
    return {}
  }
}

// One-time cleanup: remove legacy persisted cart from localStorage (Option A: pure memory).
// The cart is now in-memory only; old key would otherwise linger as orphaned data.
try {
  if (typeof window !== "undefined" && typeof localStorage !== "undefined") {
    localStorage.removeItem("stories-cart")
  }
} catch {
  // Storage unavailable (private mode) — ignore.
}

/** Deterministic line id from item + selected option ids so identical
 *  configurations stack into one line and different ones stay separate. */
function makeLineId(itemId: string, modifiers: SelectedModifier[]): string {
  const key = modifiers
    .map((m) => `${m.groupId}:${m.optionId}`)
    .sort()
    .join("|")
  return key ? `${itemId}__${key}` : itemId
}

function unitPrice(basePrice: number, modifiers: SelectedModifier[]): number {
  return basePrice + modifiers.reduce((sum, m) => sum + (m.price || 0), 0)
}

interface CartState {
  lines: CartLine[]
  notes: string
  checkoutIds: Record<string, CheckoutAttempt>
  addItem: (item: MenuItem, modifiers: SelectedModifier[], quantity?: number) => void
  increment: (lineId: string) => void
  decrement: (lineId: string) => void
  removeLine: (lineId: string) => void
  setNotes: (notes: string) => void
  checkoutIdFor: (key: string) => Promise<string>
  clear: () => void
  count: () => number
  total: () => number
}

export const useCart = create<CartState>()((set, get) => ({
  lines: [],
  notes: "",
  checkoutIds: readCheckoutIds(),

  addItem: (item, modifiers, quantity = 1) => {
    const lineId = makeLineId(item.id, modifiers)
    const price = unitPrice(item.price, modifiers)

    set((state) => {
      const existing = state.lines.find((l) => l.lineId === lineId)
      if (existing) {
        return {
          lines: state.lines.map((l) =>
            l.lineId === lineId ? { ...l, quantity: l.quantity + quantity } : l,
          ),
        }
      }
      const line: CartLine = {
        lineId,
        itemId: item.id,
        title: item.title,
        basePrice: item.price,
        quantity,
        modifiers,
        unitPrice: price,
      }
      return { lines: [...state.lines, line] }
    })
  },

  increment: (lineId) =>
    set((state) => ({
      lines: state.lines.map((l) => (l.lineId === lineId ? { ...l, quantity: l.quantity + 1 } : l)),
    })),

  decrement: (lineId) =>
    set((state) => ({
      lines: state.lines
        .map((l) => (l.lineId === lineId ? { ...l, quantity: l.quantity - 1 } : l))
        .filter((l) => l.quantity > 0),
    })),

  removeLine: (lineId) => set((state) => ({ lines: state.lines.filter((l) => l.lineId !== lineId) })),

  setNotes: (notes) => set({ notes }),

  checkoutIdFor: async (key) => {
    // Persist only a fingerprint and UUID so a rebuilt cart can be retried after a reload.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
    const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    const existing = get().checkoutIds[fingerprint]
    if (existing?.expiresAt > Date.now()) return existing.id

    const id = crypto.randomUUID()
    const checkoutIds = {
      ...get().checkoutIds,
      [fingerprint]: { id, expiresAt: Date.now() + CHECKOUT_RETRY_MS },
    }
    set({ checkoutIds })
    try {
      sessionStorage.setItem(CHECKOUT_IDS_KEY, JSON.stringify(checkoutIds))
    } catch {
      // In-memory retries still work when browser storage is unavailable.
    }
    return id
  },

  clear: () => {
    set({ lines: [], notes: "", checkoutIds: {} })
    try {
      sessionStorage.removeItem(CHECKOUT_IDS_KEY)
    } catch {
      // The current cart is still cleared when browser storage is unavailable.
    }
  },

  count: () => get().lines.reduce((sum, l) => sum + l.quantity, 0),

  total: () => get().lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0),
}))

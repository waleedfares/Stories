# Stories Resto Cafe

A bilingual (**English & Arabic**, LTR/RTL) digital menu, table ordering, and kitchen/checkout operations web app built for **Stories Resto Cafe**.

It pairs a fast, mobile-first customer storefront with PIN-protected staff dashboards, backed by **Supabase** (PostgreSQL, Row Level Security, Security-Definer RPCs, and Realtime) and **Cloudflare Pages + R2** for edge hosting and media caching.

---

## Core Features

### Customer Storefront (`/`)
- **NFC / QR Table Ordering (`useTableSession`)**: Guests who scan a table's QR code or tap its NFC tag (`/?table=<token>`) unlock ordering for 2 hours (persisted in `localStorage`). Visitors without a valid token browse in view-only mode.
- **Bilingual & RTL Support**: Instant switching between English and Arabic with automatic `dir="ltr"` / `dir="rtl"` handling and diacritic-insensitive search.
- **Fast Menu & Lazy Image Loading**: Fetches lightweight `menu.json` with cache-busting (`?t=`) for live prices and availability, while dish images load individually on demand via native `<img loading="lazy" decoding="async">` from Cloudflare R2 / CDN.
- **In-Memory Cart & Server-Authoritative Checkout**: Zustand cart (`src/store/cart.ts`) merges identical dish + modifier configurations, and `submit_order_secure` recalculates all line prices server-side from the canonical `menu` table.
- **Availability Rules**: Supports manual out-of-stock toggles, specific unavailable dates, and daily `notServedWindows` time ranges.

### Staff Operations (`/kitchen` & `/checkout`)
- **Strict Code-Splitting**: Staff views and `@tanstack/react-query` live behind a lazy boundary in `src/StaffApp.tsx`, so customer traffic never downloads staff bundles.
- **Kitchen Display (`/kitchen`)**: Real-time order feed via Supabase Realtime, two-tone Web Audio API chime (`C6 -> E6`) on new orders, order fulfillment/deletion, and an embedded **Menu Editor** (`src/components/MenuEditor.tsx`) with client-side WebP compression (`800px` ladder, `0.40–0.85` quality) and direct R2 upload/cleanup.
- **Checkout Dashboard (`/checkout`)**: Table-by-table unpaid order summaries, itemized order history with infinite scroll, and one-click bill settlement.

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide React
- **State & Data**: Zustand (cart), TanStack React Query v5 (staff views)
- **Backend**: Supabase (PostgreSQL, RLS, RPCs, Realtime)
- **Hosting & Storage**: Cloudflare Pages, Cloudflare Pages Functions (`functions/`), Cloudflare R2 (`menu-images` bucket)

---

## Project Structure

```text
stories-resto-cafe/
├── functions/
│   ├── _shared/        # Menu JSON formatter & R2 bucket/S3 helpers
│   ├── api/            # Alias routes for R2 upload, delete, and export-menu
│   └── r2/             # Cloudflare Pages Functions (/r2/upload, /r2/delete, /r2/export-menu)
├── public/             # Static assets, menu.json fallback, bulk-replace.html
├── scripts/            # CLI scripts (export-menu-json.ts, backfill, R2 CORS)
├── src/
│   ├── components/     # Storefront, Cart, Kitchen, Checkout, MenuEditor
│   ├── hooks/          # useSplitMenu, useTableSession
│   ├── lib/            # Supabase client/RPCs, WebP compression, R2 upload/delete helpers
│   ├── store/          # Zustand in-memory cart
│   ├── App.tsx         # Customer storefront
│   ├── StaffApp.tsx    # Lazy-loaded Kitchen & Checkout shell
│   └── main.tsx        # Entrypoint & route split
├── supabase/           # schema.sql, migrations, and Edge Functions
├── DOMAIN_SETUP_GUIDE.md
├── table-links.md
└── wrangler.toml
```

---

## Getting Started

### Prerequisites
- Node.js 20+
- A Supabase project initialized with `supabase/schema.sql`
- A Cloudflare R2 bucket (`menu-images`) and Cloudflare Pages project

### Environment Variables
Create a `.env` file in the project root (and configure the same variables in Cloudflare Pages):

```env
VITE_SUPABASE_URL=...
VITE_SUPABASE_ANON_KEY=...
VITE_R2_PUBLIC_URL=...
VITE_R2_BUCKET_NAME=menu-images

# Server / CLI export scripts
R2_PUBLIC_URL=...
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
```

### Scripts

```bash
npm install          # Install dependencies
npm run dev          # Start Vite dev server
npm run export:menu  # Export menu.json from Supabase to public/ and R2
npm run build        # Runs prebuild (export:menu) + tsc + vite build
npm run preview      # Preview production build locally
npm run r2:cors      # Configure CORS on the R2 bucket
```

---

## Deployment & Custom Domain

- **Cloudflare Pages**: Uses native R2 bucket bindings (`MENU_BUCKET` / `MENU_IMAGES` in `wrangler.toml`) to stay within Cloudflare's Free Worker CPU limits.
- **Custom Domain & CDN**: See [`DOMAIN_SETUP_GUIDE.md`](DOMAIN_SETUP_GUIDE.md) for connecting a Cloudflare domain and enabling 1-year edge caching on `/dishes/*`.

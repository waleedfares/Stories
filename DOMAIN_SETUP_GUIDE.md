# Cloudflare Custom Domain & CDN Setup Guide

This guide walks you through connecting a custom domain purchased directly from Cloudflare (e.g. `storiescafe.com` or `storiesrestocafe.com`) to your **Stories Resto Cafe** application.

Because the domain is registered on Cloudflare, **all DNS records and SSL certificates are created automatically with 1-click**.

---

## Architecture Overview

```
                        Customer Phone / Browser
                                   │
                  ┌────────────────┴────────────────┐
                  │                                 │
                  ▼                                 ▼
      https://storiescafe.com            https://cdn.storiescafe.com/dishes/...
     (Cloudflare Pages Website)              (Cloudflare R2 Image CDN)
                  │                                 │
                  │                        ┌────────┴────────┐
                  ▼                        ▼                 ▼
          Storefront & Menu          [Cache HIT]        [Cache MISS]
         (Instant Live Data)      Served from Edge    Fetched once from R2
                                   (0 Class B Ops)    (then cached 1 year)
```

---

## Step 1: Connect the Website to Cloudflare Pages

1. In the [Cloudflare Dashboard](https://dash.cloudflare.com/), go to **Workers & Pages**.
2. Click your project: **`stories-resto-cafe`**.
3. Go to the **Custom domains** tab.
4. Click **Set up a custom domain**.
5. Enter your root domain (e.g. `storiescafe.com`) or `www.storiescafe.com`.
6. Click **Continue** $\to$ **Activate domain**.
   * *Cloudflare automatically provisions the CNAME and SSL certificate. Your website is now live at `https://storiescafe.com`.*

---

## Step 2: Connect the Image CDN Subdomain to R2

1. In the Cloudflare Dashboard sidebar, go to **R2** $\to$ **Overview**.
2. Click your bucket: **`menu-images`**.
3. Go to the **Settings** tab.
4. Scroll down to **Custom Domains** and click **Connect Domain**.
5. Enter a dedicated CDN subdomain: **`cdn.storiescafe.com`** (replace with your actual domain).
6. Click **Continue** $\to$ **Connect Domain**.
   * *Cloudflare automatically sets up the DNS route and SSL for your media storage.*

---

## Step 3: Create the Cloudflare Edge Cache Rule (Saves Class B Operations)

1. In the Cloudflare Dashboard, select your domain (`storiescafe.com`).
2. In the left sidebar, navigate to **Caching** $\to$ **Cache Rules**.
3. Click **Create rule**.
4. Configure the rule:
   * **Rule name**: `Cache Dish Images`
   * **When incoming requests match**:
     * **Field**: `URI Path`
     * **Operator**: `starts with`
     * **Value**: `/dishes/`
   * **Cache eligibility**: Select **Eligible for cache**
   * **Edge Cache TTL**: Select **Override origin** $\to$ choose **1 year** (or 1 month)
   * **Browser Cache TTL**: Select **Override origin** $\to$ choose **1 year**
5. Click **Deploy**.

---

## Step 4: Update Environment Variables

### In Cloudflare Pages (Production):
1. In Cloudflare Dashboard, go to **Workers & Pages** $\to$ **`stories-resto-cafe`** $\to$ **Settings** $\to$ **Environment Variables**.
2. Update the following variables:
   * **`VITE_R2_PUBLIC_URL`** = `https://cdn.storiescafe.com`
   * **`R2_PUBLIC_URL`** = `https://cdn.storiescafe.com`
3. Click **Save**.

### In Your Local Workspace (`.env`):
Open your local [`.env`](file:///.env) file and update:
```env
VITE_R2_PUBLIC_URL=https://cdn.storiescafe.com
R2_PUBLIC_URL=https://cdn.storiescafe.com
```

---

## Step 5: Update Table QR Codes (`table-links.md`)

Update [`table-links.md`](file:///table-links.md) with your new domain:
Replace:
```markdown
| 01 | https://stories-7rn.pages.dev/?table=... |
```
With:
```markdown
| 01 | https://storiescafe.com/?table=... |
```

---

## Step 6: Publish Menu & Verify Caching

1. In your terminal, run:
   ```bash
   npm run export:menu
   ```
   *(Or click **Publish** inside the Kitchen Menu Editor).*
   *This immediately rewrites all 135 menu item image URLs to use `https://cdn.storiescafe.com/dishes/...`.*
2. Build and push your code:
   ```bash
   git add .
   git commit -m "chore: switch to production domain storiescafe.com"
   git push origin main
   ```

### 10-Second Verification Test:
1. Open your live website: `https://storiescafe.com`.
2. Press **`F12`** to open Chrome DevTools and go to the **Network** tab.
3. Filter by **Img**.
4. Click any dish image (e.g. `affogato-...webp`) and inspect the **Response Headers**:
   * Confirm **`cf-cache-status: HIT`**.
   * Confirm **`cache-control: public, max-age=31536000, immutable`**.
5. Reload the page:
   * The size in DevTools will show **`(disk cache)`** or **`(memory cache)`** with **`0 ms`** transfer time.

import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import path from "node:path"
import { fileURLToPath } from "node:url"

const rootDir = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react(), tailwindcss()],
  assetsInclude: ["**/*.bin"],
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "./src"),
    },
  },
  server: {
    host: true,
    port: 3000,
    strictPort: true,
  },
  build: {
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules")) {
            // Staff-only dependencies: only reachable via the lazy StaffApp chunk,
            // so customers never download them. query-core is react-query's
            // engine and ships as its own package, hence the broad match.
            if (id.includes("@tanstack")) return "vendor-staff"
            return "vendor"
          }
        },
      },
    },
  },
})

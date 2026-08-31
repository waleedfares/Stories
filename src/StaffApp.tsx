import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import Kitchen from "./components/Kitchen"
import Checkout from "./components/Checkout"

// The QueryClient lives here (NOT in main.tsx) so @tanstack/react-query is
// only bundled into this lazy staff chunk and never downloaded by customers.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000, // 5 minutes
      gcTime: 10 * 60 * 1000,   // 10 minutes (cache time)
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: 1,
    },
  },
})

/**
 * Staff-only shell: kitchen display + checkout dashboard.
 * Lazily imported from main.tsx — customer menu traffic never downloads it.
 */
export default function StaffApp() {
  const isKitchen = window.location.pathname === "/kitchen"
  return (
    <QueryClientProvider client={queryClient}>
      {isKitchen ? <Kitchen /> : <Checkout />}
    </QueryClientProvider>
  )
}
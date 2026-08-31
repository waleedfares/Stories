import React, { lazy, Suspense } from "react"
import ReactDOM from "react-dom/client"
import App from "./App"
import { logError } from "./lib/logger"
import "./index.css"

// Staff screens (Kitchen display + Checkout dashboard) and their react-query
// provider live behind this lazy boundary so @tanstack/react-query and the
// staff screens never reach the customer bundle.
const StaffApp = lazy(() => import("./StaffApp"))

const path = window.location.pathname
const isKitchen = path === "/kitchen"
const isCheckout = path === "/checkout"

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false }

  static getDerivedStateFromError() {
    return { hasError: true }
  }

  componentDidCatch(error: Error) {
    logError(error, "error-boundary")
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-bg px-6 text-center text-foreground">
          <p className="text-xl font-bold">Something went wrong</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-full bg-gold px-6 py-3 text-sm font-bold text-bg"
          >
            Refresh Page
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

function RouteFallback() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-bg">
      <div className="h-10 w-10 animate-spin rounded-full border-4 border-gold border-t-transparent" />
    </div>
  )
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <Suspense fallback={<RouteFallback />}>
        {isKitchen || isCheckout ? <StaffApp /> : <App />}
      </Suspense>
    </ErrorBoundary>
  </React.StrictMode>,
)

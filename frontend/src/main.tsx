import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'

const CHUNK_RELOAD_KEY = '__portfolio_chunk_reload_ts'

// Clean up one-time cache-bust query param after recovery reload
try {
  const url = new URL(window.location.href)
  if (url.searchParams.has('_v')) {
    url.searchParams.delete('_v')
    window.history.replaceState(null, '', url.pathname + url.search + url.hash)
  }
} catch {
  // ignore
}

// Auto-recover if a lazy-loaded JS/CSS chunk becomes stale after a Cloudflare deploy
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault()
  try {
    const now = Date.now()
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || '0')
    if (now - last < 15000) return
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now))
  } catch {
    // ignore
  }
  window.location.reload()
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)

;(window as Window & { __APP_MOUNTED__?: boolean }).__APP_MOUNTED__ = true

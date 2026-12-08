import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8000'

function apiPreconnectPlugin(apiBaseUrl: string): Plugin {
  let apiOrigin = ''
  try {
    if (apiBaseUrl) {
      apiOrigin = new URL(apiBaseUrl).origin
    }
  } catch {
    apiOrigin = ''
  }
  return {
    name: 'api-preconnect',
    transformIndexHtml(html) {
      if (!apiOrigin) return html
      const tag = `    <link rel="preconnect" href="${apiOrigin}" crossorigin />\n    <link rel="dns-prefetch" href="${apiOrigin}" />\n`
      return html.replace('  </head>', `${tag}  </head>`)
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiBaseUrl = (env.VITE_API_BASE_URL || process.env.VITE_API_BASE_URL || '').trim()

  return {
    define: {
      __APP_BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    },
    plugins: [react(), apiPreconnectPlugin(apiBaseUrl)],
    build: {
      target: ['es2019', 'safari13', 'chrome79'],
      rollupOptions: {
        output: {
          manualChunks: {
            'react-vendor': ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query'],
            recharts: ['recharts'],
            lucide: ['lucide-react'],
          },
        },
      },
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
      },
    },
  }
})

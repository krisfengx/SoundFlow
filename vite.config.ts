import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'node:path'
import Components from 'unplugin-vue-components/vite'
import { NaiveUiResolver } from 'unplugin-vue-components/resolvers'

// Runtime environments, generated plugin pages and build artifacts are not frontend sources.
// The watcher's first crawl walks every directory that is not listed here, and on this project
// that tree is tens of gigabytes (app data, debug output, vendored SDKs). Leaving them in made
// the dev server spend ~18 s crawling before it answered the first document request, which is
// exactly the "the app takes forever to start" symptom in development.
const devIgnoredRoots = [
  'src-tauri', 'native', 'data', 'artifacts', 'vst', 'release', 'dist',
  '.tmp', '.cache', '.playwright-mcp', '.pytest_cache', '.ruff_cache', '.venv', 'venv',
  'promo', 'promo-v*', '.omc', '.claude', '.serena', '.memory', '.spec-workflow',
  'python-runtime', 'python/preinstalled_plugins',
  // App data root (logs, models, editor projects) and the debug artifact tree.
  '.soundflow', '_debug_output',
  // Vendored SDKs, docs and screenshots: nothing here is imported by the frontend.
  'vendor', 'docs', 'images', 'examples', 'installer', 'design',
].map(directory => resolve(__dirname, directory).replace(/\\/g, '/'))

export default defineConfig({
  plugins: [
    {
      name: 'studio-native-boundary',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source === '@tauri-core-native') return resolve(__dirname, 'node_modules/@tauri-apps/api/core.js')
        // SDK modules also import core relatively; both paths must honor the tutorial's private transport.
        if (source === '@tauri-apps/api/core'
          || (source === './core.js' && importer?.replace(/\\/g, '/').includes('/@tauri-apps/api/'))) {
          return resolve(__dirname, 'src/utils/tauriCore.ts')
        }
      },
    },
    vue(),
    Components({
      resolvers: [NaiveUiResolver()],
      dts: false,
      types: [],
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  clearScreen: false,
  optimizeDeps: {
    entries: ['index.html'],
    // Pre-bundle the heavy shell dependencies during server start instead of on the
    // first browser request. Without this the very first window load after a cache
    // reset pays for the whole dependency scan and looks like a slow app start.
    include: ['vue', 'vue-router', 'pinia', 'vue-i18n', 'naive-ui', '@vicons/ionicons5', '@comfyorg/litegraph'],
    exclude: ['@tauri-apps/api', '@tauri-apps/plugin-dialog', '@tauri-apps/plugin-shell', '@tauri-apps/plugin-process', '@tauri-apps/plugin-updater', '@tauri-apps/plugin-store'],
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: devIgnoredRoots.flatMap(directory => [directory, `${directory}/**`]) },
    // Warm the shell module graph in the background so the webview's first request is
    // served from an already transformed graph. Runs in parallel with the app launch.
    warmup: {
      clientFiles: [
        './src/main.ts',
        './src/App.vue',
        './src/router/*.ts',
        './src/stores/*.ts',
        './src/views/*.vue',
        './src/components/**/*.vue',
      ],
    },
  },
})

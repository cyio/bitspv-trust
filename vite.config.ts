import { defineConfig } from 'vite'

export default defineConfig({
  // Single origin: the Worker serves `dist/` and `/api/*` from the same host, so
  // there is no CORS surface and no third-party cookie. See trust-design.md §4.
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    // Never ship readable client source from the same origin as a zero-knowledge app.
    // `npm run build:offline` is the auditable artifact; its sha256 is published instead.
    sourcemap: false
  },
  esbuild: {
    target: 'es2022'
  }
})

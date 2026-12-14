import { defineConfig } from 'vite'

// Relative paths let the same dist/ run at a domain root or a project subpath.
export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022', license: { fileName: 'licenses/bundled.md' } },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
})

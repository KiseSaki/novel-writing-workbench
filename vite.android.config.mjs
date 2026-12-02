import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

const fromProject = (path) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  root: fromProject('./src/mobile'),
  base: './',
  plugins: [vue()],
  build: { outDir: fromProject('./out/android-web'), emptyOutDir: true, target: 'chrome110' },
})

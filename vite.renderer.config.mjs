import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  base: './',
  server: { host: '127.0.0.1', watch: { ignored: ['**/.development/**', '**/evidence/**'] } },
  plugins: [vue()],
  build: { outDir: '.vite/renderer/main_window' },
})

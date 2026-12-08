import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5178,
    proxy: {
      '/api': 'http://127.0.0.1:3488',
    },
  },
  build: {
    outDir: '../public',
    emptyOutDir: true,
    sourcemap: false,
  },
})

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const manager = 'http://127.0.0.1:8080'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': manager,
      '/oauth': manager,
      '/ws': {
        target: 'ws://127.0.0.1:8080',
        ws: true,
      },
    },
  },
})

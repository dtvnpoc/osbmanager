// Builds the sandbox VS Code extension's Plugins view (src/vscode/plugins-main.tsx) into
// deploy/sandbox/vscode-opencode/media/plugins: one script (the plugin worker inlined as a
// blob) and one stylesheet, loaded by the extension's webview.
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

const out = fileURLToPath(new URL('../deploy/sandbox/vscode-opencode/media/plugins', import.meta.url))

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: out,
    emptyOutDir: true,
    copyPublicDir: false,
    cssCodeSplit: false,
    chunkSizeWarningLimit: 2048,
    rolldownOptions: {
      input: fileURLToPath(new URL('./src/vscode/plugins-main.tsx', import.meta.url)),
      output: {
        entryFileNames: 'plugins.js',
        assetFileNames: 'plugins[extname]',
        codeSplitting: false,
      },
    },
  },
})

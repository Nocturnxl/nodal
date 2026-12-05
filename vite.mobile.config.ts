import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

/**
 * The Android build: one web bundle that holds the renderer and, in the same
 * WebView, the code that runs in Electron's main process on desktop. The shims
 * under src/mobile/backend stand in for Electron's IPC and Node's crypto.
 * Capacitor copies out/mobile into the Android project (`npm run cap:sync`).
 */
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as { version: string };

export default defineConfig({
  root: resolve(__dirname, 'src/mobile'),
  base: './',
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      electron: resolve(__dirname, 'src/mobile/backend/electron-shim.ts'),
      'node:crypto': resolve(__dirname, 'src/mobile/backend/crypto-shim.ts'),
    },
  },
  define: { __NODAL_VERSION__: JSON.stringify(pkg.version) },
  plugins: [react(), tailwindcss()],
  // sqlite-wasm loads its .wasm file next to its own script; pre-bundling breaks that.
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  build: {
    outDir: resolve(__dirname, 'out/mobile'),
    emptyOutDir: true,
    target: 'chrome120',
    // No inlined data: assets, so the CSP can stay strict.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';

// An ES module (.mts), so Vite loads it natively: there is no __dirname here.
const here = path.dirname(fileURLToPath(import.meta.url));

// The Hub the dev server proxies to; set XENON_DEV_HUB to work against another one.
const hub = process.env.XENON_DEV_HUB ?? 'http://localhost:4723';

export default defineConfig({
  root:     here,
  base:     '/xenon/',
  plugins:  [react()],
  build: {
    outDir:      path.resolve(here, 'dist'),
    emptyOutDir: true,
    sourcemap:   true,
    chunkSizeWarningLimit: 800,
  },
  server: {
    port: 5173,
    proxy: {
      // ws: live screens, device logs and events are WebSockets under /xenon/api.
      '/xenon/api':    { target: hub, ws: true },
      '/xenon/health': hub,
      // The live inspector's Appium session (docs/adr/0042).
      '/wd/hub':       hub,
    },
  },
});

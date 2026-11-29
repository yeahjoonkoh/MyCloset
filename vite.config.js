import { defineConfig } from 'vite';

// Notes (see docs/NOTES.md):
// - The project path contains ':' which breaks `npx` / `npm run`.
//   Start Vite directly: `node node_modules/vite/bin/vite.js`.
// - Vite 8's dev server refuses to serve ANY file whose absolute path contains ':' while
//   `server.fs.strict` is on (403 "outside of Vite serving allow list"), regardless of fs.allow.
//   strict mode is therefore switched off. The server only listens on 127.0.0.1.
export default defineConfig({
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: { strict: false },
  },
  build: {
    chunkSizeWarningLimit: 1000, // three.js alone is ~650 kB minified
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
});

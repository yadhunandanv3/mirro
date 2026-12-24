import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The shared .env lives in the project root. Only variables starting with VITE_ are exposed to the browser,
// so secrets such as DB_PASSWORD or JWT_SECRET are never bundled.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  envDir: '..',
  envPrefix: 'VITE_',
  // Exactly one copy of Yjs must exist in the bundle (two copies break instanceof checks and corrupt documents).
  resolve: { dedupe: ['yjs', 'lib0', 'y-protocols'] },
  // CLIENT_PORT is only set by the end-to-end run, so it can run next to a development stack.
  server: { port: Number(process.env.CLIENT_PORT) || 5173, strictPort: true },
});

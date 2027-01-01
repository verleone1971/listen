import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' fa funzionare l'app su qualsiasi sottopercorso:
// https://utente.github.io/repo/ oppure un dominio custom.
export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    allowedHosts: ['.e2b.app'],
  },
  preview: {
    allowedHosts: ['.e2b.app'],
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 1200,
  },
});

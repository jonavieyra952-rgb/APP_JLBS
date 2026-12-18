import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig} from 'vite';

// Sección "Documentos" para el panel anterior: npx vite build -c vite.documentos.config.ts
export default defineConfig({
  root: 'documentos-panel',
  base: '/documentos-panel/',
  publicDir: false,
  plugins: [react(), tailwindcss()],
  build: {outDir: '../dist-documentos-panel', emptyOutDir: true},
});

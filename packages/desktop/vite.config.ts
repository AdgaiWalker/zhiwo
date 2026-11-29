import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const dir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: resolve(dir, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: {
    outDir: resolve(dir, 'dist/renderer'),
    emptyOutDir: true,
    sourcemap: false,
  },
});

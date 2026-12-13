import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: './',
  envDir: rootDir,
  root: path.resolve(rootDir, 'apps/client'),
  resolve: {
    alias: {
      '@shared': path.resolve(rootDir, 'packages/shared/src'),
    },
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    fs: { allow: [rootDir] },
  },
  preview: { port: 4173, host: '127.0.0.1' },
  build: {
    outDir: path.resolve(rootDir, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 2500,
  },
});

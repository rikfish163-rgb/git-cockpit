import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(__dirname),
  plugins: [viteSingleFile()],
  resolve: {
    alias: {
      './transport': resolve(__dirname, 'src/transport.mcp.ts'),
    },
  },
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'preact',
  },
  build: {
    outDir: resolve(__dirname, '../mcp/dist'),
    emptyOutDir: true,
    target: 'es2022',
    minify: 'esbuild',
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(__dirname, 'index.mcp.html'),
    },
  },
});

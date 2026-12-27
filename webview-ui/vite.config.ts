import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';

export default defineConfig({
  base: './',
  plugins: [solidPlugin()],
  build: {
    outDir: resolve(__dirname, '../dist/webview'),
    emptyOutDir: true,
    cssCodeSplit: false,
    target: 'es2022',
    rollupOptions: {
      input: {
        connection: resolve(__dirname, 'src/entries/connection.tsx'),
        results: resolve(__dirname, 'src/entries/results.tsx'),
        tableEditor: resolve(__dirname, 'src/entries/tableEditor.tsx'),
        transfer: resolve(__dirname, 'src/entries/transfer.tsx'),
        dump: resolve(__dirname, 'src/entries/dump.tsx'),
        databaseDialog: resolve(__dirname, 'src/entries/databaseDialog.tsx'),
        tableDesigner: resolve(__dirname, 'src/entries/tableDesigner.tsx'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name].js',
        assetFileNames: '[name][extname]',
      },
    },
  },
});

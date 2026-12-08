import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
    root: fileURLToPath(new URL('.', import.meta.url)),
    base: './',
    plugins: [tailwindcss()],
    build: {
        outDir: '../../out/desktop/renderer',
        emptyOutDir: true,
        assetsInlineLimit: 0,
    },
});

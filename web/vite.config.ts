import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    fs: { allow: ['.', '../shared'] },
    proxy: {
      '/api': {
        target: process.env.LUMINA_API_TARGET ?? 'http://127.0.0.1:3840',
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (outbound, incoming) => {
            for (const name of outbound.getHeaderNames()) {
              if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-') || name.startsWith('cf-')) outbound.removeHeader(name);
            }
            outbound.setHeader('x-forwarded-for', incoming.socket.remoteAddress ?? 'unknown');
          });
        },
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/')) {
            return 'react-vendor';
          }
          if (id.includes('node_modules/lucide-react/')) {
            return 'icons';
          }
          if (id.includes('node_modules/hls.js/')) {
            return 'hls-vendor';
          }
          return undefined;
        },
      },
    },
  },
});

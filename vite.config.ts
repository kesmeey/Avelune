import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  root: "frontend",
  plugins: [vue()],
  build: { outDir: "../public", emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (forwarded, request) => {
            if (
              ["http://127.0.0.1:5173", "http://localhost:5173"].includes(
                String(request.headers.origin),
              )
            )
              forwarded.setHeader("origin", "http://127.0.0.1:8787");
          });
        },
      },
    },
  },
});

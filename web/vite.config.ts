import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const honk = process.env.HONK_URL ?? "http://127.0.0.1:4665";

// For `npm run dev`, click Open UI in honk's menu. Set HONK_URL only when honk could not take port 4665.
// honk refuses a write whose Origin is not its own address. changeOrigin sets only
// the Host header, so the proxy also sets Origin to honk's address. It does this
// only for a page of this dev server on localhost or 127.0.0.1, so a page on
// another site still fails.
export default defineConfig({
  plugins: [react()],
  build: {
    // ELK alone is about 1.5 MB.
    chunkSizeWarningLimit: 2000,
    rolldownOptions: {
      input: { index: "index.html", graph: "graph.html" },
    },
  },
  server: {
    proxy: {
      "/api": {
        target: honk,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            // The port comes from the socket, not from a header that the client sets.
            const port = req.socket.localPort;
            const ours = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
            if (ours.includes(req.headers.origin ?? "")) {
              proxyReq.setHeader("origin", new URL(honk).origin);
            }
          });
        },
      },
    },
  },
});

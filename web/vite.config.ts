import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// For `npm run dev`, click Open UI in honk's menu and set HONK_URL to the address of the page.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: process.env.HONK_URL
      ? { "/api": { target: process.env.HONK_URL, changeOrigin: true } }
      : undefined,
  },
});

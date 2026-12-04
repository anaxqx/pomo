import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// https://vitejs.dev/config/
export default defineConfig(({ command }) => ({
  // The candidate server serves the build under /rail/. Vite serves dev at its root.
  base: command === "build" ? "/rail/" : "/",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 4436,
    open: false,
    // The rail can read the candidate timer in dev through /tm/api/status.
    proxy: {
      "/tm": {
        target: "http://127.0.0.1:4426",
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/tm/, ""),
      },
    },
  },
}));

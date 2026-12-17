import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, /api calls are forwarded to the sync server so the app and API share one origin.
// Run the server (cd server && npm run dev) and leave "Server address" as this page's address.
export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    proxy: { "/api": { target: "http://localhost:8787", changeOrigin: true } },
  },
});

import { defineConfig } from "vite";

// base "./" so the built app works from any folder (GitHub Pages serves it under /<repo>/).
export default defineConfig({
  base: "./",
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
});

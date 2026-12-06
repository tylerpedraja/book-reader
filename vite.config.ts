import { defineConfig } from "vite";

// Build label shown in Settings and the debug log: the commit on CI, else the date.
const BUILD = (process.env.GITHUB_SHA?.slice(0, 7) ?? "local") + " " + new Date().toISOString().slice(0, 16).replace("T", " ");

// base "./" so the built app works from any folder (GitHub Pages serves it under /<repo>/).
export default defineConfig({
  base: "./",
  define: { __BUILD__: JSON.stringify(BUILD) },
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
});

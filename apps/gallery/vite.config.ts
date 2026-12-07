import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { galleryManifest } from "./src/vite/manifestPlugin";

const appRoot = __dirname;
const repoRoot = resolve(appRoot, "..", "..");

/**
 * Comma-separated preview roots, relative to this app or absolute. The first one is the
 * convention (`previews/`); extra roots let a second folder — for example generated
 * artefacts — show up in the same tree without being copied around.
 */
const previewRoots = (process.env.GALLERY_ROOTS ?? "previews")
  .split(",")
  .map((root) => root.trim())
  .filter((root) => root.length > 0);

export default defineConfig({
  plugins: [react(), galleryManifest({ roots: previewRoots })],
  // "mpa" matters: with the default "spa" fallback an unmatched path silently serves
  // index.html, so a mistyped frame URL boots the whole shell inside its own iframe
  // instead of failing. Measured: /nope.html returned 200 with the shell's content.
  appType: "mpa",
  resolve: {
    alias: {
      "@gallery": resolve(appRoot, "src"),
      "@web": resolve(appRoot, "..", "web", "src"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5180,
    fs: {
      // Previews may live anywhere in the repo, and fixtures can import the real web app.
      allow: [repoRoot],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(appRoot, "index.html"),
        frame: resolve(appRoot, "frame.html"),
      },
    },
  },
});

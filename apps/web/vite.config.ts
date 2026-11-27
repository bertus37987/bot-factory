import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig } from "vite";
import { bfPreviewInspectorPlugin } from "../../packages/preview-inspector/vite";

function expandHome(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(homedir(), inputPath.slice(2));
  }
  return resolve(inputPath);
}

function readTokenFile(filePath: string): string {
  try {
    if (!existsSync(filePath)) return "";
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function resolveDaemonToken(): string {
  const envToken = process.env.BOT_FACTORY_TOKEN?.trim();
  if (envToken) return envToken;

  const envRoot = process.env.BOT_FACTORY_ROOT?.trim();
  if (envRoot) {
    return readTokenFile(join(expandHome(envRoot), "system", ".daemon-token"));
  }

  const defaultTokenPath = join(homedir(), "bot-factory", "system", ".daemon-token");
  const defaultToken = readTokenFile(defaultTokenPath);
  if (defaultToken) return defaultToken;

  const devRuntimeTokenPath = resolve(__dirname, "../../.dev-runtime/system/.daemon-token");
  return readTokenFile(devRuntimeTokenPath);
}

const DAEMON_PORT = process.env.BOT_FACTORY_PORT?.trim() || "4310";
const ALLOW_VITE_AUTO_TOKEN = process.env.BOT_FACTORY_VITE_AUTO_TOKEN === "1";
const ALLOWED_VITE_ORIGINS = new Set([
  "http://127.0.0.1:5173",
  "http://localhost:5173",
  "http://[::1]:5173",
]);

function maybeInjectDevToken(proxyReq: { setHeader(name: string, value: string): void; getHeader?(name: string): unknown }, req?: { headers?: { origin?: string } }): void {
  if (!ALLOW_VITE_AUTO_TOKEN) return;
  const origin = req?.headers?.origin?.toLowerCase();
  if (origin && !ALLOWED_VITE_ORIGINS.has(origin)) return;
  const token = resolveDaemonToken();
  if (token) {
    proxyReq.setHeader("x-bf-token", token);
  }
}

export default defineConfig({
  plugins: [bfPreviewInspectorPlugin(), react()],
  resolve: {
    alias: {
      "@bot-factory/shared": resolve(__dirname, "../../packages/shared/src/index.ts"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${DAEMON_PORT}`,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            maybeInjectDevToken(proxyReq, req);
          });
        },
      },
      "/ws": {
        target: `ws://127.0.0.1:${DAEMON_PORT}`,
        ws: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            maybeInjectDevToken(proxyReq, req);
          });
          proxy.on("proxyReqWs", (proxyReq, req) => {
            maybeInjectDevToken(proxyReq, req);
          });
        },
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, "/");
          if (!normalizedId.includes("node_modules")) return undefined;
          if (normalizedId.includes("/react/") || normalizedId.includes("/react-dom/")) return "react-vendor";
          if (normalizedId.includes("/lucide-react/")) return "lucide-vendor";
          if (normalizedId.includes("/three/")) return "three-vendor";
          if (normalizedId.includes("/thinking-orbs/")) return "orb-vendor";
          if (normalizedId.includes("/zod/")) return "zod-vendor";
          return undefined;
        },
      },
    },
  },
});

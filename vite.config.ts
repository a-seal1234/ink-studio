import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import process from "node:process";
// @ts-expect-error type error without @types/node package
import fs from "node:fs";
// @ts-expect-error type error without @types/node package
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;

// TASK-208: Web target mode (`INK_WEB_TARGET=1 vite` / `build:web`). The Tauri
// build (default) is untouched; web builds alias every `@tauri-apps/*` import to
// a no-op shim so the React app boots in a plain browser without
// `window.__TAURI_INTERNALS__`. Engine commands route through engineTransport.
const webTarget = process.env.INK_WEB_TARGET === "1";
// Deploy base path. Cloudflare Pages (and any root-hosted deploy) serves from
// "/", which is the default. Set INK_WEB_BASE for sub-path hosting, e.g.
// INK_WEB_BASE=/inkstudio/ for a project-page-style prefix.
const webBase = process.env.INK_WEB_BASE ?? "/";
const shimDir = "./src/web/shims";
const tauriShimAliases: Array<{ find: string; replacement: string }> = [
  { find: "@tauri-apps/api/core", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiCore.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/event", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiEvent.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/window", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiWindow.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/webview", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiWebview.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/app", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiApp.ts`, import.meta.url)) },
  { find: "@tauri-apps/plugin-process", replacement: fileURLToPath(new URL(`${shimDir}/tauriPluginProcess.ts`, import.meta.url)) },
  { find: "@tauri-apps/plugin-updater", replacement: fileURLToPath(new URL(`${shimDir}/tauriPluginUpdater.ts`, import.meta.url)) },
  { find: "@tauri-apps/plugin-opener", replacement: fileURLToPath(new URL(`${shimDir}/tauriPluginOpener.ts`, import.meta.url)) },
];

// Prevent WebView2's disk cache from serving stale/corrupted 304 Not Modified entries
// for dev HTML or source modules (e.g. after a hard process kill during `tauri dev`).
function noCacheDevAssets(): Plugin {
  return {
    name: "ink-studio-no-cache-dev-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url ?? "").split("?")[0];
        if (
          urlPath === "/" ||
          urlPath.endsWith(".html") ||
          urlPath.startsWith("/src/") ||
          urlPath.startsWith("/@")
        ) {
          delete req.headers["if-none-match"];
          delete req.headers["if-modified-since"];
          const origSetHeader = res.setHeader.bind(res);
          res.setHeader = ((name: string, value: number | string | readonly string[]) => {
            const lower = name.toLowerCase();
            if (lower === "etag") return res;
            if (lower === "cache-control") {
              return origSetHeader(name, "no-store");
            }
            return origSetHeader(name, value);
          }) as typeof res.setHeader;
          origSetHeader("Cache-Control", "no-store");
        }
        next();
      });
    },
  };
}

// Cloudflare Pages rejects any individual file over 25 MiB. The built-in Asaro
// 3D Studio reference models (public/models/studio3d/*.glb) include two heads at
// ~27-29 MiB that would fail the Pages upload. They are on-demand meshes for a
// secondary feature — the core drawing app never loads them — so the WEB build
// drops the whole built-in model set. Desktop/Android keep public/ untouched, and
// web 3D Studio still accepts user-uploaded .glb/.gltf/.obj. To serve the built-ins
// on web, host them on an external origin (R2/CDN) and point the model base URL
// there, or compress them under 25 MiB.
function excludeBuiltin3DModelsFromWeb(): Plugin {
  return {
    name: "ink-studio-exclude-builtin-3d-models-web",
    apply: "build",
    closeBundle() {
      if (!webTarget) return;
      const dir = fileURLToPath(new URL("./dist/models/studio3d", import.meta.url));
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith(".glb")) fs.unlinkSync(`${dir}/${f}`);
        }
      } catch {
        // directory absent (models not bundled) — nothing to exclude
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  base: webBase,
  plugins: [noCacheDevAssets(), excludeBuiltin3DModelsFromWeb(), react(), tailwindcss()],
  resolve: {
    alias: webTarget ? tauriShimAliases : [],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    // Web target mode: bind all interfaces so LAN/Tailscale devices (Pad 8
    // testing) can reach the dev server; allow *.ts.net Host headers.
    // Tauri dev (default) keeps the localhost-only binding untouched.
    host: webTarget ? "0.0.0.0" : host || false,
    allowedHosts: webTarget ? [".ts.net"] : undefined,
    // Web target + INK_WEB_HTTPS=1: serve over HTTPS with a self-signed cert —
    // remote devices (Pad 8 over Tailscale) need a secure context for WebGPU
    // (plain http gives requestAdapter() = null). Certs live in INK_WEB_TLS_DIR
    // (default ~/.local/share/inkstudio-web-tls) and are never committed.
    https:
      webTarget && process.env.INK_WEB_HTTPS === "1"
        ? (() => {
            const dir =
              process.env.INK_WEB_TLS_DIR ||
              `${process.env.HOME}/.local/share/inkstudio-web-tls`;
            return {
              cert: fs.readFileSync(`${dir}/cert.pem`),
              key: fs.readFileSync(`${dir}/key.pem`),
            };
          })()
        : undefined,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching Rust workspace crates & Cargo build artifacts
      ignored: ["**/src-tauri/**", "**/crates/**", "**/target/**"],
    },
  },
  build: {
    chunkSizeWarningLimit: 1000,
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        splash: fileURLToPath(new URL("./splash.html", import.meta.url)),
      },
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules/three")) {
            return "vendor-three";
          }
          if (id.includes("node_modules/lucide-react")) {
            return "vendor-icons";
          }
          if (id.includes("node_modules/react") || id.includes("node_modules/react-dom")) {
            return "vendor-react";
          }
        },
      },
    },
  },
}));

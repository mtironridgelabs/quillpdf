import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

// QUILL_DESKTOP=1 is the Windows shell only (`npm run build:desktop` /
// `dev:desktop`). It emits a static SPA under dist/desktop. The browser build
// stays a TanStack Start app with the Vercel Nitro preset.
const desktopBuild = process.env.QUILL_DESKTOP === "1";
const desktopTauriStub = fileURLToPath(new URL("./src/lib/desktop-tauri-stub.ts", import.meta.url));

export default defineConfig(({ command, isPreview }) => ({
  // Relative URLs so embedded assets resolve on https://tauri.localhost.
  // The browser build keeps the default absolute base.
  ...(desktopBuild ? { base: "./" } : {}),
  ...(desktopBuild
    ? {
        environments: {
          client: {
            build: { outDir: "dist/desktop" },
          },
        },
      }
    : {}),
  server: {
    host: "127.0.0.1",
    port: desktopBuild ? 1420 : 8080,
    strictPort: true,
  },
  preview: {
    host: "127.0.0.1",
    port: 8081,
    strictPort: true,
  },
  resolve: {
    tsconfigPaths: true,
    // The browser build does not ship the Windows shell. Stub every
    // @tauri-apps import the editor has, including window and webview.
    // Desktop builds (QUILL_DESKTOP=1) use the real packages.
    ...(desktopBuild
      ? {}
      : {
          alias: [
            { find: "@tauri-apps/plugin-updater", replacement: desktopTauriStub },
            { find: "@tauri-apps/plugin-process", replacement: desktopTauriStub },
            { find: "@tauri-apps/api/core", replacement: desktopTauriStub },
            { find: "@tauri-apps/api/event", replacement: desktopTauriStub },
            { find: "@tauri-apps/api/window", replacement: desktopTauriStub },
            { find: "@tauri-apps/api/webview", replacement: desktopTauriStub },
          ],
        }),
  },
  plugins: [
    tailwindcss(),
    desktopBuild
      ? tanstackStart({
          spa: {
            enabled: true,
            prerender: {
              outputPath: "/index.html",
              crawlLinks: false,
            },
          },
        })
      : tanstackStart(),
    // Nitro stays on the browser build and preview only. The desktop shell
    // embeds the static client output and has no server.
    ...(!desktopBuild && (command === "build" || isPreview) ? [nitro({ preset: "vercel" })] : []),
    viteReact(),
  ],
}));

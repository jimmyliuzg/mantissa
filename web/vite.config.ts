import { readFileSync } from "node:fs";
import { URL, fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

function readMantissaVersion(): string {
  const initPath = fileURLToPath(new URL("../src/retirement_planner/__init__.py", import.meta.url));
  const match = readFileSync(initPath, "utf-8").match(/^__version__\s*=\s*["']([^"']+)["']/m);
  return match?.[1] ?? "0.2.0";
}

// Mantissa web is served from /<base>/ on GitHub Pages. The base path is
// read from VITE_BASE at build time, defaulting to "/" for local dev.
const base = process.env.VITE_BASE ?? "/";
const mantissaVersion = readMantissaVersion();

export default defineConfig({
  base,
  define: {
    __MANTISSA_VERSION__: JSON.stringify(mantissaVersion),
  },
  plugins: [preact()],
  resolve: {
    alias: {
      "@engine": fileURLToPath(new URL("./src/engine/index.ts", import.meta.url)),
    },
  },
  worker: {
    format: "es",
  },
  build: {
    target: "es2022",
    sourcemap: true,
    outDir: "dist",
    emptyOutDir: true,
    // Mantissa's wheel + numpy wheel are large; don't pre-bundle them — let
    // the browser fetch them at runtime from the same origin (or CDN).
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 8766,
    strictPort: true,
  },
  preview: {
    host: "127.0.0.1",
    port: 8766,
    strictPort: true,
  },
  // Keep tests close to source; vitest picks them up automatically.
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.ts"],
  },
});

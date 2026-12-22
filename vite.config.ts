import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri expects a fixed dev port and no screen clearing.
export default defineConfig({
  // Relative asset paths: the same build runs in Tauri and as a hosted preview.
  base: "./",
  plugins: [react(), {
    name: "webkit-claude-path",
    enforce: "pre",
    transform(code: string, id: string) {
      if (!id.includes("@anthropic-ai/sdk/internal/utils/path.")) return;
      // Consume the slash instead of looking behind. The trailing boundary
      // stays a lookahead so adjacent unsafe segments are still rejected.
      return code.replace("(?<=^|\\/)", "(?:^|\\/)");
    },
    generateBundle(_: unknown, bundle: Record<string, {code?: string}>) {
      for (const [name, item] of Object.entries(bundle)) {
        if (item.code?.includes("(?<=") || item.code?.includes("(?<!"))
          throw new Error("WebKit-incompatible lookbehind in " + name);
      }
    },
  }],
  optimizeDeps: { exclude: ["@anthropic-ai/sdk"] },
  clearScreen: false,
  server: { port: 1430, strictPort: true },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "es2022", sourcemap: false, chunkSizeWarningLimit: 1500 },
  test: { environment: "node" },
} as any);

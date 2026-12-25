import { defineConfig, type Plugin } from "vite";

/**
 * The dashboard SPA's build (ARCHITECTURE.md, "Dashboard"). The BFF serves `dist/` from the
 * dashboard function's own bundle, and an ALB caps a Lambda target's response at 1 MB (about
 * 1,010,000 bytes passed and 1,060,000 failed on a real ALB, errtraq's ALB-b run 1), so the build
 * fails when any emitted file exceeds `MAX_ASSET_BYTES`: 512 KiB leaves room for base64 (binary
 * bodies grow by a third) and the response envelope. Code splitting (one chunk per page, React
 * apart) keeps chunks small.
 *
 * No React plugin: Vite's own transform handles JSX (the automatic runtime); the plugin would add
 * Babel and only Fast Refresh, a development convenience. No inline script is emitted (the CSP
 * forbids one): the module preload polyfill is off.
 */
export const MAX_ASSET_BYTES = 512 * 1024;

export function assetBudget(limit = MAX_ASSET_BYTES): Plugin {
  return {
    name: "seifert-asset-budget",
    apply: "build",
    generateBundle(_options, bundle) {
      const over: string[] = [];
      for (const [name, file] of Object.entries(bundle)) {
        const size =
          file.type === "chunk"
            ? new TextEncoder().encode(file.code).length
            : typeof file.source === "string"
              ? new TextEncoder().encode(file.source).length
              : file.source.length;
        if (size > limit) over.push(`${name} (${size} bytes)`);
      }
      if (over.length)
        this.error(
          `assets over the ${limit}-byte budget (the ALB's 1 MB Lambda response limit): ${over.join(", ")}`,
        );
    },
  };
}

export default defineConfig({
  plugins: [assetBudget()],
  oxc: { jsx: { runtime: "automatic", importSource: "react" } },
  build: {
    target: "es2022",
    sourcemap: false,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        manualChunks(id: string) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id))
            return "react";
          return undefined;
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": {
        target: process.env.SEIFERT_DASHBOARD_TARGET ?? "http://127.0.0.1:8081",
      },
    },
  },
});

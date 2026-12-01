import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { activeRomanLogo, ivoryLogo } from "./brand-assets";

const designAssetUrl = (fileName: string) =>
  new URL(`./src/assets/${fileName === "roman-logo.svg" ? activeRomanLogo : fileName}`, import.meta.url);

const previewPages = [
  { label: "Home", path: "/" },
  { label: "All blinds", path: "/collections/all" },
  {
    label: "Traditional zebra shades",
    path: "/products/traditional-room-darkening-zebra-shades",
  },
  {
    label: "LEVOLOR faux wood blinds",
    path: "/products/2-inch-levolor-classic-neutral-faux-wood-blinds",
  },
  { label: "Cart", path: "/cart" },
];

export default defineConfig(({ mode }) => ({
  root: fileURLToPath(new URL("./", import.meta.url)),
  // Resolve the lazy runtime's stylesheet against its own Shopify CDN URL.
  base: "./",
  publicDir: false,
  plugins: [
    tailwindcss(),
    {
      name: "roman-design-assets",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const match = request.url?.match(
            /^\/src\/assets\/(roman-(?:logo|wordmark))(-ivory)?\.svg(?:\?|$)/,
          );
          if (!match) return next();
          const source = readFileSync(
            designAssetUrl(`${match[1]}.svg`),
            "utf8",
          );
          response.setHeader("Content-Type", "image/svg+xml");
          response.end(match[2] ? ivoryLogo(source) : source);
        });
      },
      buildStart() {
        if (mode !== "bootstrap") return;
        for (const fileName of [
          "roman-logo.svg",
          "roman-wordmark.svg",
          "roman-tile-measure-line.png",
          "roman-tile-measure-colour.png",
          "roman-tile-visualize.png",
          "roman-tile-style.png",
          "roman-tile-no-drill.png",
        ]) {
          const path = fileURLToPath(designAssetUrl(fileName));
          this.addWatchFile(path);
          const source = readFileSync(path);
          this.emitFile({
            type: "asset",
            fileName,
            source,
          });
          if (fileName.endsWith(".svg")) {
            this.emitFile({
              type: "asset",
              fileName: fileName.replace(".svg", "-ivory.svg"),
              source: ivoryLogo(source.toString("utf8")),
            });
          }
        }
      },
      generateBundle(_options, bundle) {
        if (mode !== "bootstrap") return;
        const loader = bundle["roman-assistant-loader.bundle.js"];
        if (
          loader?.type === "chunk" &&
          Buffer.byteLength(loader.code) > 10000
        ) {
          this.error(
            `Roman's initial script is ${Buffer.byteLength(loader.code)} bytes; Shopify's app block limit is 10000 bytes.`,
          );
        }
      },
    },
    {
      name: "roman-storefront-preview",
      apply: "serve",
      transformIndexHtml(html, context) {
        const pathname = new URL(
          context.originalUrl ?? context.path,
          "http://localhost",
        ).pathname;
        const page =
          previewPages.find((destination) => destination.path === pathname) ??
          previewPages[0];
        const template = page.path.startsWith("/products/")
          ? "product"
          : page.path.startsWith("/collections/")
            ? "collection"
            : page.path === "/cart"
              ? "cart"
              : "index";
        const links = previewPages
          .map(({ label, path }) => `<li><a href="${path}">${label}</a></li>`)
          .join("");
        return html
          .replace(
            "<!-- roman:page -->",
            `<h1>${page.label}</h1><p>This is a local navigation demo. It does not contain Shopify products, pricing or cart data.</p><ul>${links}</ul>`,
          )
          .replace(
            "<title>Roman storefront preview</title>",
            `<title>${page.label} · Roman preview</title>`,
          )
          .replace('class="template-index"', `class="template-${template}"`);
      },
    },
  ],
  // Keep the storefront on Preact without changing the admin's React runtime.
  resolve: {
    alias: [
      { find: /^react$/, replacement: "preact/compat" },
      { find: /^react-dom$/, replacement: "preact/compat" },
      { find: /^react-dom\/client$/, replacement: "preact/compat/client" },
      { find: /^react\/jsx-runtime$/, replacement: "preact/jsx-runtime" },
      { find: /^react\/jsx-dev-runtime$/, replacement: "preact/jsx-dev-runtime" },
    ],
  },
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  define: {
    "process.env.NODE_ENV": JSON.stringify(
      mode === "development" ? "development" : "production",
    ),
  },
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  build: {
    assetsInlineLimit: 0,
    // Native private fields keep the initial script below Shopify's 10 KB cap.
    // Tailwind 4 already requires browsers newer than ES2022 support.
    target: mode === "bootstrap" ? "es2022" : undefined,
    outDir: fileURLToPath(
      new URL("../extensions/vx-roman-ai-assistant/assets", import.meta.url),
    ),
    emptyOutDir: false,
    rollupOptions: {
      output: {
        assetFileNames: ({ names }) =>
          names.some((name) => name.endsWith(".css"))
            ? "roman-assistant.css"
            : "[name].[ext]",
      },
    },
    lib: {
      entry: fileURLToPath(
        new URL(
          mode === "bootstrap" ? "./src/bootstrap.ts" : "./src/main.tsx",
          import.meta.url,
        ),
      ),
      name: mode === "bootstrap" ? "RomanBootstrap" : "RomanAssistant",
      formats: ["iife"],
      fileName: () =>
        mode === "bootstrap"
          ? "roman-assistant-loader.bundle.js"
          : "roman-assistant.bundle.js",
    },
  },
}));

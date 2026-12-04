import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: `
      export { readCatalogPage } from "./admin/catalog-provenance.server";
      export { verifyVisualizationProduct } from "./admin/visualizations/product-provenance.server";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
  external: ["sharp"],
  plugins: [
    {
      name: "mock-public-catalog-transport",
      setup(builder) {
        builder.onLoad({ filter: /public-https\.server\.ts$/ }, () => ({
          contents: `
          export function isPublicAddress() { throw new Error("Image fetch must not run."); }
          export function requestPinnedHttps() { throw new Error("Image fetch must not run."); }
          export function raceAbort(promise) { return promise; }
          export async function readPublicHttpsBody(url, options) {
            return globalThis.__catalogTransport(url, options);
          }
        `,
          loader: "ts",
        }));
      },
    },
  ],
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url),
  module,
  module.exports,
);
const { readCatalogPage, verifyVisualizationProduct } = module.exports;
const origin = "https://hd-dev-single.myshopify.com";
const cdnRoot = "https://cdn.shopify.com/s/files/1/1234/5678/files";
const roomView = cdnRoot + "/room.jpg?v=871";
const otherView = cdnRoot + "/other.jpg?v=871";
const foreignView =
  "https://cdn.shopify.com/s/files/1/8765/4321/files/room.jpg?v=871";
const product = (handle) => ({
  title: "Published Roller Blind",
  handle,
  images: [roomView],
  media: [{ media_type: "image", src: roomView, alt: "ColorizedFullRoom" }],
  variants: [{ id: 127, title: "Oak" }],
});
const reference = (url) => ({ url, role: "unknown", alt: "Browser alt" });
const signal = () => AbortSignal.timeout(1_000);

test("published product evidence owns the model title, role and downloadable URL", async () => {
  const path = "/products/verified-blind";
  globalThis.__catalogTransport = (url, options) => {
    assert.equal(url.href, origin + path + ".js");
    assert.equal(options.contentType, "application/json");
    return Buffer.from(JSON.stringify(product("verified-blind")));
  };
  const result = await verifyVisualizationProduct({
    origin,
    path,
    requestedTitle: "Browser reinterpretation",
    requestedVariant: "127",
    selected: [reference(roomView + "&width=800")],
    signal: signal(),
  });
  assert.equal(result.productTitle, "Published Roller Blind — Oak");
  assert.deepEqual(result.references, [
    { url: roomView, role: "installation" },
  ]);
});

test("only the verified variant's primary product gallery supplements Ajax media", async () => {
  const path = "/products/gallery-blind";
  const observed = [];
  globalThis.__catalogTransport = (url) => {
    observed.push(url.href);
    if (url.pathname.endsWith(".js"))
      return Buffer.from(JSON.stringify(product("gallery-blind")));
    return Buffer.from(`<main><main-product update-url="true" product-url="${path}">
      <div data-main-product-media-gallery>
        <img src="${otherView}" alt="ColorizedRoomAngle"/>
        <div data-feature-option-slide-holder><img src="${foreignView}"></div>
        <main-product data-product-card>
          <div data-main-product-media-gallery><img src="${foreignView}"></div>
        </main-product>
      </div>
    </main-product></main>`);
  };
  const result = await verifyVisualizationProduct({
    origin,
    path,
    requestedVariant: "127",
    selected: [reference(otherView)],
    signal: signal(),
  });
  assert.deepEqual(result.references, [
    { url: otherView, role: "installation" },
  ]);
  assert.deepEqual(observed, [
    origin + path + ".js",
    origin + path + "?variant=127",
  ]);
  await assert.rejects(
    verifyVisualizationProduct({
      origin,
      path,
      requestedVariant: "127",
      selected: [reference(foreignView)],
      signal: signal(),
    }),
    { code: "catalog_provenance" },
  );
});

test("unassociated images and different file versions are ineligible", async () => {
  const path = "/products/measured-blind";
  globalThis.__catalogTransport = (url) =>
    Buffer.from(
      url.pathname.endsWith(".js")
        ? JSON.stringify(product("measured-blind"))
        : "<main></main>",
    );
  for (const url of [foreignView, otherView, roomView.replace("871", "999")]) {
    await assert.rejects(
      verifyVisualizationProduct({
        origin,
        path,
        selected: [reference(roomView), reference(url)],
        signal: signal(),
      }),
      { code: "catalog_provenance" },
    );
  }
});

test("a request must identify the canonical product, an approved origin and a catalog route", async () => {
  globalThis.__catalogTransport = () =>
    Buffer.from(JSON.stringify(product("another-product")));
  await assert.rejects(
    verifyVisualizationProduct({
      origin,
      path: "/products/accepted-product",
      selected: [reference(roomView)],
      signal: signal(),
    }),
    { code: "catalog_provenance" },
  );
  globalThis.__catalogTransport = () =>
    assert.fail("Rejected paths must not cause network reads");
  await assert.rejects(
    readCatalogPage({ origin, path: "/account", signal: signal() }),
  );
  await assert.rejects(
    readCatalogPage({
      origin: "https://example.org",
      path: "/pages/measuring-blinds",
      signal: signal(),
    }),
  );
});

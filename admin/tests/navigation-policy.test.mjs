import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["shared/navigation-tool.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { parseNavigationCall, parseNavigationCommand, parseNavigationResult, parseNavigationPart, resolveModelNavigationCall } =
  await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
  );

test("current-product model targets require same-store PDP evidence and resolve its exact path", () => {
  const path = "/en-gb/products/woven-linen-40";
  for (const observedPath of [path, "/en-gb/collections/roman-blinds/products/woven-linen-40/"])
    assert.deepEqual(resolveModelNavigationCall({ path: "current_product" }, observedPath), {
      path: observedPath,
      currentProduct: true,
    });
  for (const background of [undefined, "/collections/blinds", "https://other.example/products/woven-linen-40"])
    assert.throws(() => resolveModelNavigationCall({ path: "current_product" }, background));
  assert.throws(() => parseNavigationCommand({ path: "current_product" }));
  assert.throws(() => resolveModelNavigationCall({ path, currentProduct: true }, path));
  const typo = "/en-gb/products/woven-linen-4";
  assert.deepEqual(resolveModelNavigationCall({ path: typo }, path), { path: typo });
});

test("an accepted card binds product destinations while preserving other navigation", () => {
  const chosen = "/products/choices-averley-parchment-roller-blind";
  const background = "/products/toulouse-indigo";
  for (const path of [
    "/products/choices-averley-pararchment-roller-blind",
    "/en-gb/collections/roller/products/different",
    "/products/%C3%A9cru",
    "current_product",
  ])
    assert.deepEqual(resolveModelNavigationCall({ path }, background, chosen), { path: chosen });

  const samePage = `/en-gb/collections/roller${chosen}/`;
  assert.deepEqual(resolveModelNavigationCall({ path: chosen }, samePage, chosen), {
    path: samePage,
    currentProduct: true,
  });
  assert.deepEqual(resolveModelNavigationCall({ path: "current_product" }, undefined, chosen), { path: chosen });
  for (const path of ["/cart", "/pages/contact", "/search?q=roller", "/en-gb/collections/roman-blinds"])
    assert.deepEqual(resolveModelNavigationCall({ path }, background, chosen), { path });
  assert.throws(() => resolveModelNavigationCall({ path: "https://other.example" + chosen }, background, chosen));
  assert.throws(() => resolveModelNavigationCall({ path: "/cart/add?id=123" }, background, chosen));
});

test("only a verified text card choice allows a cart handoff to its canonical product", () => {
  const path = "/products/white-totalshade";
  const handoff = { path, allowCartHandoff: true };
  assert.deepEqual(resolveModelNavigationCall({ path }, "/cart", path, "text"), handoff);
  assert.deepEqual(resolveModelNavigationCall({ path: "/products/wrong" }, "/en-gb/cart/", path, "text"), handoff);
  assert.deepEqual(resolveModelNavigationCall({ path }, "/cart", path, "voice"), { path });
  assert.deepEqual(resolveModelNavigationCall({ path }, "/cart", undefined, "text"), { path });
  assert.deepEqual(resolveModelNavigationCall({ path: "/cart" }, "/", path, "text"), { path: "/cart" });
  assert.deepEqual(resolveModelNavigationCall({ path }, path, path, "text"), { path, currentProduct: true });
  assert.deepEqual(parseNavigationCommand(handoff), handoff);
  assert.throws(() => resolveModelNavigationCall(handoff, "/cart", path, "text"));
  for (const invalid of [
    { path: "/cart", allowCartHandoff: true },
    { path: "/en-gb" + path, allowCartHandoff: true },
    { path: path + "?variant=123", allowCartHandoff: true },
    { path, allowCartHandoff: false },
    { path, allowCartHandoff: true, currentProduct: true },
  ])
    assert.throws(() => parseNavigationCommand(invalid));
});

test("navigation results accept old executors and literal bounded titles; notifications remove queries and fragments", () => {
  const result = { status: "navigated", path: "/search?q=roller#results" };
  assert.deepEqual(parseNavigationResult(result), result);
  assert.deepEqual(
    parseNavigationResult({
      ...result,
      actions: { sampleAvailable: true },
    }),
    { ...result, actions: { sampleAvailable: true } },
  );
  assert.deepEqual(
    parseNavigationResult({ ...result, title: "  <Shade> & **Blinds**  " }),
    { ...result, title: "<Shade> & **Blinds**" },
  );
  for (const invalid of [
    { ...result, actions: {} },
    { ...result, actions: { sampleAvailable: "yes" } },
    { ...result, actions: { sampleAvailable: false, other: true } },
    null,
    { ...result, status: "pending" },
    { ...result, path: "/account" },
    { ...result, extra: true },
    ...["", " ", "x".repeat(201), "Title\nagain", 5].map((title) => ({
      ...result,
      title,
    })),
  ])
    assert.throws(() => parseNavigationResult(invalid));
  const part = {
    type: "navigation",
    version: 1,
    invocationId: "6dedf5cd-9d29-4c06-bcf6-ce5d3b49b7a9",
    path: "/search",
    title: "Search",
  };
  assert.deepEqual(parseNavigationPart(part), part);
  for (const invalid of [
    { ...part, path: result.path },
    { ...part, path: "/cart#contents" },
    { ...part, invocationId: "bad" },
    { ...part, version: 2 },
    { ...part, extra: true },
    { ...part, title: "" },
  ])
    assert.throws(() => parseNavigationPart(invalid));
});

test("model navigation accepts public page categories and specific read queries", () => {
  for (const path of [
    "/",
    "/cart",
    "/en-gb/cart/",
    "/products/roman?variant=123#measure",
    "/collections/all",
    "/collections/roller/blackout",
    "/en/collections/all/products/roman",
    "/pages/measuring",
    "/policies/privacy-policy",
    "/blogs/advice/measuring",
    "/blogs/advice/tagged/roller",
    "/search?q=blackout%20blinds&type=product&options%5Bprefix%5D=last",
    "/collections/all?filter.p.product_type=Roller&sort_by=price-ascending&page=2",
    "/products/%C3%A9cru",
  ]) {
    assert.equal(
      parseNavigationCall({ path }).path,
      new URL(path, "https://storefront.invalid").pathname +
        new URL(path, "https://storefront.invalid").search +
        new URL(path, "https://storefront.invalid").hash,
    );
  }
});

test("model navigation rejects mutations, redirects and ambiguous encoded paths before any request", () => {
  for (const path of [
    "/cart/123:1?storefront=true",
    "/en-gb/cart/123:1",
    "/cart/add?id=123",
    "/cart/change?line=1&quantity=0",
    "/cart/clear",
    "/cart.js",
    "/cart?discount=FREE",
    "/checkout",
    "/account/logout",
    "/apps/anything",
    "/api/anything",
    "/discount/FREE?redirect=/cart",
    "/%63art/123:1",
    "/c%61rt/clear",
    "/cart%2fclear",
    "/cart%252fclear",
    "/products/../cart/clear",
    "/products/%2e%2e/cart/clear",
    "/products/foo?return_to=/cart/clear",
    "/search?q=ok&redirect=/cart/clear",
    "/products/a?variant=12&variant=34",
    "/cart?attributes[x]=y",
    "/products/a\\b",
    "/products/a%00",
    "//attacker.example/cart",
    "/products//a",
  ]) {
    assert.throws(() => parseNavigationCall({ path }), undefined, path);
  }
});

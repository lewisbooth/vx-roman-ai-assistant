import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  entryPoints: ["frontend/src/tools/catalog.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "RomanCatalog",
  platform: "browser",
});
const origin = "https://hd-dev-single.myshopify.com";
const productId = "gid://shopify/Product/123";
const variantId = "gid://shopify/ProductVariant/456";
const listing = "https://cdn.shopify.com/s/files/1/test/listing.jpg";
const hero = "https://cdn.shopify.com/s/files/1/test/hero.jpg";
const plain = (value) => JSON.parse(JSON.stringify(value));

function setup(t, handler) {
  const dom = new JSDOM(
    '<!doctype html><base href="https://unrelated.example/">',
    { url: origin + "/products/test", runScripts: "outside-only" },
  );
  const { window } = dom;
  t.after(() => window.close());
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  const requests = [];
  window.fetch = async (url, init) => {
    const request = { url: String(url), init, body: JSON.parse(init.body) };
    requests.push(request);
    return handler(request);
  };
  window.eval(bundle.outputFiles[0].text + "\nwindow.RomanCatalog = RomanCatalog;");
  return {
    window,
    api: window.RomanCatalog,
    controller: new window.AbortController(),
    requests,
  };
}

function product(id = 123, fields = {}) {
  return {
    __typename: "Product",
    id: "gid://shopify/Product/" + id,
    handle: "blind-" + id,
    title: "Cordless blind",
    description: "Light & privacy",
    onlineStoreUrl: "https://canonical.example/products/blind-" + id,
    featuredImage: { url: hero },
    priceRange: { minVariantPrice: { amount: "62.99", currencyCode: "GBP" } },
    collections: { nodes: [{ title: "Pleated Blinds" }] },
    selectedOrFirstAvailableVariant: {
      image: { url: listing },
    },
    ...fields,
  };
}

function productVariant(fields = {}) {
  return {
    __typename: "ProductVariant",
    id: variantId,
    image: { url: listing },
    product: product(),
    ...fields,
  };
}

function found(...nodes) {
  return Response.json({ data: { search: { nodes } } });
}

const projected = {
  id: productId,
  title: "Cordless blind",
  description: "Light & privacy",
  url: origin + "/products/blind-123",
  imageUrl: listing,
  priceLabel: "From GBP\u00a062.99",
  collectionTitles: ["Pleated Blinds"],
};

test("search uses the current storefront, preserves Shopify rank and projects public card fields", async (t) => {
  const { api, controller, requests } = setup(t, () =>
    found(product(123, {
      onlineStoreUrl: "https://canonical.example/products/blind-123",
      metadata: "PRIVATE_METADATA",
      collections: { nodes: [
        { title: " Pleated Blinds ", description: "PRIVATE_COLLECTION_CLAIM" },
        { title: "Pleated Blinds" },
      ] },
    }), product(1, {
      title: "Roller blind",
      featuredImage: { url: hero },
      selectedOrFirstAvailableVariant: {
        image: { url: "https://unrelated.example/private.jpg" },
      },
    })),
  );
  const result = plain(await api.searchProducts(["  pleated blinds  "], controller.signal));
  assert.deepEqual(result, {
    products: [
      projected,
      {
        ...projected, id: "gid://shopify/Product/1", title: "Roller blind",
        url: origin + "/products/blind-1", imageUrl: hero,
      },
    ],
    messages: [],
    queries: [{
      query: "pleated blinds", status: "succeeded",
      productIds: [productId, "gid://shopify/Product/1"],
    }],
  });
  const [request] = requests;
  assert.equal(requests.length, 1);
  assert.equal(request.url, origin + "/api/2026-07/graphql.json");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.mode, "same-origin");
  assert.equal(request.init.credentials, "same-origin");
  assert.equal(request.init.redirect, "error");
  assert.equal(new Headers(request.init.headers).get("Content-Type"), "application/json");
  assert.equal(new Headers(request.init.headers).get("X-Shopify-Storefront-Access-Token"), null);
  assert.equal(request.body.variables.query, "pleated blinds");
  assert.doesNotMatch(request.body.query, /pleated blinds/);
  assert.match(request.body.query, /search\s*\(/);
  assert.match(request.body.query, /types\s*:\s*\[PRODUCT\]/);
});

test("batched searches start together and retain deterministic first-match provenance", async (t) => {
  const pending = [];
  const { api, controller, requests } = setup(
    t,
    () => new Promise((resolve) => pending.push(resolve)),
  );
  const searching = api.searchProducts(["roller", "roman", "venetian"], controller.signal);
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map(({ init }) => init.signal)).size, 1);
  pending[2](found(product(3, { title: "Venetian" })));
  pending[1](found(product(2, { title: "Roman" }), product(1, { title: "Duplicate" })));
  pending[0](found(product(1, { title: "Roller" })));
  const result = plain(await searching);
  assert.deepEqual(result.products.map(({ title }) => title), ["Roller", "Roman", "Venetian"]);
  assert.deepEqual(result.queries, [
    { query: "roller", status: "succeeded", productIds: ["gid://shopify/Product/1"] },
    { query: "roman", status: "succeeded", productIds: ["gid://shopify/Product/2", "gid://shopify/Product/1"] },
    { query: "venetian", status: "succeeded", productIds: ["gid://shopify/Product/3"] },
  ]);
});

test("Shopify decimal prices use currency precision and unverified optional card fields are omitted", async (t) => {
  const rows = [
    ["6299.0", "JPY", "From JPY\u00a06,299"],
    ["6.299", "BHD", "From BHD\u00a06.299"],
    ["-1.50", "GBP", undefined],
    [1299, "GBP", undefined],
  ];
  const { api, controller } = setup(t, () => found(...rows.map(([amount, currencyCode], index) =>
    product(index + 1, {
      description: "",
      featuredImage: { url: "https://cdn.shopify.com.unrelated.example/shade.jpg" },
      selectedOrFirstAvailableVariant: null,
      priceRange: { minVariantPrice: { amount, currencyCode } },
    }),
  )));
  const result = await api.searchProducts(["blinds"], controller.signal);
  assert.equal(result.products.length, rows.length);
  result.products.forEach(({ imageUrl, description, priceLabel }, index) => {
    assert.equal(imageUrl, undefined);
    assert.equal(description, "");
    assert.equal(priceLabel, rows[index][2]);
  });
});

test("HTTP and GraphQL throttles preserve successful siblings and report usable delays without retrying", async (t) => {
  const { api, controller, requests } = setup(t, ({ body }) => {
    const query = body.variables.query;
    if (query === "available") return found(product());
    if (query === "http limited") {
      return new Response("PRIVATE_PROVIDER_BODY", {
        status: 429,
        headers: { "Retry-After": "3.2" },
      });
    }
    return Response.json({ errors: [{
      message: "PRIVATE_GRAPHQL_DIAGNOSTIC",
      extensions: { code: "THROTTLED" },
    }] });
  });
  assert.deepEqual(plain(await api.searchProducts(
    ["available", "http limited", "graphql limited"], controller.signal,
  )), {
    products: [projected],
    messages: [],
    queries: [
      { query: "available", status: "succeeded", productIds: [productId] },
      { query: "http limited", status: "failed", productIds: [], error: "rate_limited", retryAfterSeconds: 4 },
      { query: "graphql limited", status: "failed", productIds: [], error: "rate_limited" },
    ],
  });
  assert.equal(requests.length, 3);
});

test("an HTTP 200 GraphQL throttle honors Retry-After without exposing provider diagnostics", async (t) => {
  const { api, controller } = setup(t, () => Response.json({
    errors: [{ message: "PRIVATE_DIAGNOSTIC", extensions: { code: "THROTTLED" } }],
  }, { headers: { "Retry-After": "3.2" } }));
  await assert.rejects(api.lookupCatalog([productId], controller.signal), (error) => {
    assert.equal(error.code, "rate_limited");
    assert.equal(error.retryAfterSeconds, 4);
    assert.doesNotMatch(error.message, /PRIVATE_DIAGNOSTIC/);
    return true;
  });
});

test("HTTP status wins over misleading success data or error text", async (t) => {
  for (const [status, error] of [
    [401, "unauthorized"], [403, "unauthorized"], [429, "rate_limited"],
    [500, "service_unavailable"], [502, "service_unavailable"],
    [503, "service_unavailable"], [504, "service_unavailable"],
    [404, "request_failed"], [422, "request_failed"],
  ]) {
    await t.test(String(status), async (t) => {
      const { api, controller, requests } = setup(t, () => status % 2
        ? new Response("<html>PRIVATE_BODY</html>", { status })
        : Response.json({ data: { search: { nodes: [product()] } } }, { status }),
      );
      assert.deepEqual(plain(await api.searchProducts(["blinds"], controller.signal)), {
        products: [],
        messages: [],
        queries: [{ query: "blinds", status: "failed", productIds: [], error }],
      });
      assert.equal(requests.length, 1);
    });
  }
});

test("empty, network failure and malformed results stay distinct in the same batch", async (t) => {
  const { api, controller } = setup(t, ({ body }) => {
    const query = body.variables.query;
    if (query === "empty") return found();
    if (query === "unavailable") throw new Error("PRIVATE_NETWORK_URL");
    return found(product(123, { handle: "../PRIVATE_HANDLE" }));
  });
  assert.deepEqual(plain(await api.searchProducts(
    ["empty", "unavailable", "invalid"], controller.signal,
  )), {
    products: [],
    messages: [],
    queries: [
      { query: "empty", status: "succeeded", productIds: [] },
      { query: "unavailable", status: "failed", productIds: [], error: "request_failed" },
      { query: "invalid", status: "failed", productIds: [], error: "invalid_response" },
    ],
  });
});

test("malformed success envelopes cannot become empty matches", async (t) => {
  for (const [name, respond] of [
    ["non-JSON", () => new Response("<html>PRIVATE_BODY</html>")],
    ["absent data", () => Response.json({})],
    ["missing nodes", () => Response.json({ data: { search: {} } })],
    ["null nodes", () => Response.json({ data: { search: { nodes: null } } })],
    ["non-product", () => found({ id: variantId, title: "Variant", handle: "variant" })],
    ["excess nodes", () => found(...Array(11).fill(product()))],
  ]) {
    await t.test(name, async (t) => {
      const { api, controller } = setup(t, respond);
      assert.deepEqual(plain(await api.searchProducts(["blinds"], controller.signal)), {
        products: [],
        messages: [],
        queries: [{ query: "blinds", status: "failed", productIds: [], error: "invalid_response" }],
      });
    });
  }
});

test("GraphQL errors use structured codes and never expose upstream diagnostics", async (t) => {
  for (const [code, category] of [
    ["ACCESS_DENIED", "unauthorized"], ["INTERNAL_SERVER_ERROR", "service_unavailable"],
    [undefined, "request_failed"],
  ]) {
    await t.test(String(code), async (t) => {
      const { api, controller } = setup(t, () => Response.json({
        errors: [{
          message: "Rate limited: unauthorized PRIVATE_URL",
          extensions: { code },
        }],
        data: { search: { nodes: [product()] } },
      }));
      assert.deepEqual(plain(await api.searchProducts(["blinds"], controller.signal)), {
        products: [],
        messages: [],
        queries: [{ query: "blinds", status: "failed", productIds: [], error: category }],
      });
    });
  }
});

test("unpublished products produce neither product cards nor forged storefront links", async (t) => {
  const unpublished = product(999, { onlineStoreUrl: null });
  const { api, controller } = setup(t, () => Response.json({
    data: {
      search: { nodes: [unpublished, product()] },
      node: unpublished,
      nodes: [unpublished],
    },
  }));
  assert.deepEqual(plain(await api.searchProducts(["roman"], controller.signal)), {
    products: [projected],
    messages: [],
    queries: [{ query: "roman", status: "succeeded", productIds: [productId] }],
  });
  await assert.rejects(api.getProduct(unpublished.id, controller.signal), /did not return this product/);
  const lookup = plain(await api.lookupCatalog([unpublished.id], controller.signal));
  assert.deepEqual(lookup.products, []);
  assert.ok(lookup.messages.some(({ code, text }) =>
    code === "not_found" && text.includes(unpublished.id)));
});

test("get_product resolves the exact Shopify product or variant node", async (t) => {
  const exactImage = "https://cdn.shopify.com/s/files/1/test/exact.jpg";
  const { api, controller, requests } = setup(t, ({ body }) => Response.json({
    data: { node: body.variables.id === variantId
      ? productVariant({ image: { url: exactImage } })
      : product() },
  }));
  assert.deepEqual(plain(await api.getProduct(" " + productId + " ", controller.signal)), {
    products: [projected],
    messages: [],
  });
  assert.deepEqual(plain(await api.getProduct(variantId, controller.signal)), {
    products: [{ ...projected, imageUrl: exactImage }],
    messages: [],
  });
  assert.deepEqual(requests.map(({ body }) => body.variables.id), [productId, variantId]);
  for (const { body } of requests) {
    assert.match(body.query, /\bnode\s*\(/);
    assert.match(body.query, /\.\.\. on ProductVariant/);
  }
});

test("lookup_catalog groups matching product and variant nodes and preserves missing identifiers", async (t) => {
  const missingId = "gid://shopify/Product/999";
  const otherId = "gid://shopify/Product/345";
  const ids = [productId, variantId, missingId, otherId];
  const { api, controller, requests } = setup(t, () => Response.json({
    data: { nodes: [product(), productVariant(), null, product(345)] },
  }));
  const result = plain(await api.lookupCatalog([" " + productId + " ", ...ids.slice(1)], controller.signal));
  assert.deepEqual(result.products, [
    projected,
    { ...projected, id: otherId, url: origin + "/products/blind-345" },
  ]);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].type, "info");
  assert.equal(result.messages[0].code, "not_found");
  assert.ok(result.messages[0].text.includes(missingId));
  assert.equal(requests.length, 1);
  assert.match(requests[0].body.query, /\bnodes\s*\(/);
  assert.deepEqual(requests[0].body.variables.ids, ids);
});

test("a ten-identifier batch preserves a missing result for each requested ID", async (t) => {
  const ids = Array.from({ length: 10 }, (_, i) => "gid://shopify/Product/" + (i + 1));
  const { api, controller, requests } = setup(t, () => Response.json({
    data: { nodes: Array(10).fill(null) },
  }));
  const result = plain(await api.lookupCatalog(ids, controller.signal));
  assert.deepEqual(result.products, []);
  assert.deepEqual(result.messages.map(({ code }) => code), Array(10).fill("not_found"));
  result.messages.forEach(({ text }, index) => assert.ok(text.includes(ids[index])));
  assert.deepEqual(requests[0].body.variables.ids, ids);
});

test("exact and batch lookup reject wrong IDs, types and node counts", async (t) => {
  for (const [label, node, nodes] of [
    ["different ID", product(999), [product(999)]],
    ["unexpected type", { ...product(), __typename: "Collection" }, [{ ...product(), __typename: "Collection" }]],
    ["wrong length", undefined, []],
  ]) {
    await t.test(label, async (t) => {
      const { api, controller } = setup(t, () => Response.json({ data: { node, nodes } }));
      const verify = (error) => {
        assert.equal(error.code, "invalid_response");
        return true;
      };
      await assert.rejects(api.getProduct(productId, controller.signal), verify);
      await assert.rejects(api.lookupCatalog([productId], controller.signal), verify);
    });
  }
});

test("an absent exact product is surfaced separately from a malformed response", async (t) => {
  const { api, controller } = setup(t, () => Response.json({ data: { node: null } }));
  await assert.rejects(api.getProduct(productId, controller.signal), /did not return this product/);
});

test("exact and batch lookups preserve rounded fractional and date Retry-After values", async (t) => {
  const now = Date.UTC(2026, 10, 26, 12, 0, 0, 250);
  for (const [header, expected] of [
    ["12.1", 13], [".1", 1], ["0", 0],
    ["Thu, 26 Nov 2026 12:00:08 GMT", 8],
    ["Thursday, 26-Nov-26 12:00:08 GMT", 8],
    ["Thu Nov 26 12:00:08 2026", 8],
    ["Thu, 26 Nov 2026 11:59:59 GMT", 0],
    ["Xxx, 26 Nov 2026 12:00:08 GMT", undefined],
    ["Sun, 31 Feb 2027 12:00:08 GMT", undefined],
    ["Fri Nov 31 12:00:08 2026", undefined],
    [null, undefined], ["-3", undefined], ["not a duration", undefined],
    ["9007199254740992", undefined],
  ]) {
    await t.test(String(header), async (t) => {
      const headers = header == null ? undefined : { "Retry-After": header };
      const { api, window, controller } = setup(t, () =>
        new Response("PRIVATE_BODY", { status: 429, headers }));
      window.Date.now = () => now;
      for (const operation of [
        () => api.getProduct(productId, controller.signal),
        () => api.lookupCatalog([productId], controller.signal),
      ]) {
        await assert.rejects(operation, (error) => {
          assert.equal(error.code, "rate_limited");
          assert.equal(error.retryAfterSeconds, expected);
          assert.doesNotMatch(error.message, /PRIVATE_BODY/);
          return true;
        });
      }
    });
  }
});

test("bounds reject invalid queries and identifiers before contacting Shopify", async (t) => {
  const { api, controller, requests } = setup(t, () => assert.fail("Unexpected fetch"));
  for (const queries of [[], [" "], [42], ["a", "b", "c", "d"], ["same", " same "], "old query", ["x".repeat(501)]])
    await assert.rejects(api.searchProducts(queries, controller.signal), /catalog tool or its arguments/);
  for (const id of ["123", "gid://shopify/Collection/123", "https://another-shop.example/products/test", " ", "gid://shopify/Product/" + "1".repeat(100)])
    await assert.rejects(api.getProduct(id, controller.signal), /catalog tool or its arguments/);
  for (const ids of [[], Array(11).fill(productId), ["123"], [productId, " "], [productId, 123], productId, null])
    await assert.rejects(api.lookupCatalog(ids, controller.signal), /catalog tool or its arguments/);
  assert.equal(requests.length, 0);
});

test("market variables are used for search and both lookup operations", async (t) => {
  const { api, controller, requests } = setup(t, () => Response.json({
    data: { search: { nodes: [] }, node: product(), nodes: [product()] },
  }));
  const context = { country: "GB", language: "en-GB" };
  await api.searchProducts(["roman"], controller.signal, context);
  await api.getProduct(productId, controller.signal, context);
  await api.lookupCatalog([productId], controller.signal, context);
  assert.equal(requests.length, 3);
  for (const { body } of requests) {
    assert.equal(body.variables.country, "GB");
    assert.equal(body.variables.language, "EN");
    assert.match(body.query, /@inContext/);
  }
});

test("batch size limits preserve all product IDs, ranked query coverage and collection labels", async (t) => {
  const { api, controller } = setup(t, ({ body }) => {
    const group = Number(body.variables.query);
    return found(...Array.from({ length: 10 }, (_, index) => product(group * 10 + index + 1, {
      title: "\u754c".repeat(200),
      description: "\u754c".repeat(2000),
      collections: { nodes: [{ title: "No Drill Pleated Blinds" }] },
    })));
  });
  const result = plain(await api.searchProducts(["0", "1", "2"], controller.signal));
  assert.equal(result.products.length, 30);
  assert.deepEqual(result.queries.map(({ productIds }) => productIds.length), [10, 10, 10]);
  assert.ok(result.products.every(({ description, collectionTitles }) =>
    description.length > 0 && description.length < 2000 &&
    collectionTitles.length === 1 && collectionTitles[0] === "No Drill Pleated Blinds",
  ));
  assert.equal(result.messages.at(-1).code, "result_size_limit");
  assert.ok(new TextEncoder().encode(JSON.stringify(result)).byteLength <= 120 * 1024);
});

test("advertised and streamed bodies over 1 MiB are rejected and readers are cancelled", async (t) => {
  for (const advertised of [true, false]) {
    await t.test(advertised ? "advertised" : "streamed", async (t) => {
      let cancelled = 0;
      const { api, controller } = setup(t, ({ body }) => {
        if (body.variables.query === "good") return found(product());
        return new Response(new ReadableStream({
          pull(stream) { stream.enqueue(new Uint8Array(512 * 1024)); },
          cancel() { cancelled++; },
        }), { headers: advertised ? { "Content-Length": String(1024 * 1024 + 1) } : {} });
      });
      const result = plain(await api.searchProducts(["oversize", "good"], controller.signal));
      assert.equal(cancelled, 1);
      assert.deepEqual(result.queries.map(({ error }) => error), ["invalid_response", undefined]);
      assert.deepEqual(result.products, [projected]);
    });
  }
});

test("the shared deadline preserves faster successes and clears its timer", async (t) => {
  const { api, controller, window, requests } = setup(t, (request) => {
    if (request.body.variables.query === "quick") return found(product());
    return new Promise((_resolve, reject) => request.init.signal.addEventListener(
      "abort", () => reject(request.init.signal.reason), { once: true },
    ));
  });
  const timers = new Map();
  window.setTimeout = (callback, delay) => {
    assert.equal(delay, 20000);
    timers.set(1, callback);
    return 1;
  };
  window.clearTimeout = (id) => timers.delete(id);
  const searching = api.searchProducts(["quick", "slow", "slowest"], controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.size, 1);
  timers.get(1)();
  const result = plain(await searching);
  assert.deepEqual(result.products, [projected]);
  assert.deepEqual(result.queries.map(({ status, error }) => [status, error]), [
    ["succeeded", undefined], ["failed", "timeout"], ["failed", "timeout"],
  ]);
  assert.ok(requests.every(({ init }) => init.signal.aborted));
  assert.equal(controller.signal.aborted, false);
  assert.equal(timers.size, 0);
});

test("caller cancellation before and during fetch rejects the entire batch", async (t) => {
  const { api, controller, requests } = setup(t, (request) =>
    new Promise((_resolve, reject) => request.init.signal.addEventListener(
      "abort", () => reject(request.init.signal.reason), { once: true },
    )),
  );
  const searching = api.searchProducts(["roller", "roman", "venetian"], controller.signal);
  controller.abort(new Error("Cancelled by customer"));
  await assert.rejects(searching, (error) => error === controller.signal.reason);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ init }) => init.signal.aborted));
  await assert.rejects(api.searchProducts(["roller"], controller.signal),
    (error) => error === controller.signal.reason);
  assert.equal(requests.length, 3);
});

test("cancellation while reading a success body cannot publish a stale result", async (t) => {
  let controller;
  let cancelled = 0;
  let pulled;
  const reading = new Promise((resolve) => { pulled = resolve; });
  const ctx = setup(t, () => new Response(new ReadableStream({
    pull() { pulled(); return new Promise(() => {}); },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 })));
  controller = ctx.controller;
  const searching = ctx.api.searchProducts(["roman"], controller.signal);
  await reading;
  controller.abort(new Error("Cancelled while reading"));
  await assert.rejects(searching, (error) => error === controller.signal.reason);
  assert.equal(cancelled, 1);
});

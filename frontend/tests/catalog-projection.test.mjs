import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["shared/catalog.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
});
const {
  parseCatalogResult,
  assertCatalogQueryProvenance,
  MAX_CATALOG_CANDIDATES,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("batch projections permit thirty grounded candidates and reject forged query provenance", () => {
  const products = Array.from({ length: 30 }, (_, index) => ({
    id: `gid://shopify/Product/${index + 1}`,
    title: `Blind ${index + 1}`,
    description: "Verified catalog detail",
    url: `https://hd-dev-multi.myshopify.com/products/blind-${index + 1}`,
  }));
  const queries = ["roller", "roman", "venetian"].map((query, index) => ({
    query,
    status: "succeeded",
    productIds: products.slice(index * 10, index * 10 + 10).map(({ id }) => id),
  }));
  const result = { products, messages: [], queries };
  const origin = "https://hd-dev-multi.myshopify.com";
  assert.equal(MAX_CATALOG_CANDIDATES, 30);
  assert.deepEqual(parseCatalogResult(result, origin), result);
  assert.doesNotThrow(() =>
    assertCatalogQueryProvenance(result, ["roller", "roman", "venetian"]),
  );
  for (const changed of [
    { ...result, queries: undefined },
    {
      ...result,
      products: [
        ...products,
        { ...products[0], id: "gid://shopify/Product/31" },
      ],
    },
    { ...result, queries: queries.slice(1) },
    {
      ...result,
      queries: [
        { ...queries[0], productIds: ["gid://shopify/Product/999"] },
        ...queries.slice(1),
      ],
    },
    {
      ...result,
      queries: [
        { ...queries[0], productIds: [products[0].id, products[0].id] },
        ...queries.slice(1),
      ],
    },
    {
      ...result,
      queries: [
        { ...queries[0], status: "failed", error: "request_failed" },
        ...queries.slice(1),
      ],
    },
    {
      ...result,
      queries: [{ ...queries[0], error: "timeout" }, ...queries.slice(1)],
    },
    {
      ...result,
      queries: [{ ...queries[0], query: " roller " }, ...queries.slice(1)],
    },
    {
      ...result,
      queries: [{ ...queries[0], query: "roman" }, ...queries.slice(1)],
    },
  ])
    assert.throws(
      () => parseCatalogResult(changed, origin),
      /invalid catalog response/,
    );
  for (const request of [
    ["roller"],
    ["roman", "roller", "venetian"],
    ["roller", "roman", "other"],
  ])
    assert.throws(
      () => assertCatalogQueryProvenance(result, request),
      /exact ordered requested queries/,
    );
  assert.throws(
    () =>
      assertCatalogQueryProvenance({ products: [], messages: [] }, ["roller"]),
    /exact ordered/,
  );
});

test("empty and failed batch outcomes remain distinct and the serialized payload has a byte limit", () => {
  const origin = "https://hd-dev-multi.myshopify.com";
  const empty = {
    products: [],
    messages: [],
    queries: [
      { query: "empty", status: "succeeded", productIds: [] },
      { query: "failed", status: "failed", productIds: [], error: "timeout" },
    ],
  };
  assert.deepEqual(parseCatalogResult(empty, origin), empty);
  const products = Array.from({ length: 30 }, (_, i) => ({
    id: `gid://shopify/Product/${i + 1}`,
    title: "Blind",
    description: "織".repeat(2000),
    url: `${origin}/products/blind-${i}`,
  }));
  const result = {
    products,
    messages: [],
    queries: ["a", "b", "c"].map((query, i) => ({
      query,
      status: "succeeded",
      productIds: products.slice(i * 10, i * 10 + 10).map((p) => p.id),
    })),
  };
  assert.throws(() => parseCatalogResult(result, origin), /at most 120 KiB/);
});

test("query failures accept bounded historical and HTTP categories without remote diagnostics", () => {
  const origin = "https://hd-dev-multi.myshopify.com";
  const failed = {
    query: "blinds",
    status: "failed",
    productIds: [],
    error: "request_failed",
  };
  const result = (outcome) => ({ products: [], messages: [], queries: [outcome] });
  for (const error of [
    "request_failed",
    "invalid_response",
    "timeout",
    "rate_limited",
    "unauthorized",
    "service_unavailable",
  ]) {
    const expected = result({ ...failed, error });
    assert.deepEqual(parseCatalogResult(expected, origin), expected);
  }
  for (const retryAfterSeconds of [0, 12]) {
    const expected = result({ ...failed, error: "rate_limited", retryAfterSeconds });
    assert.deepEqual(parseCatalogResult(expected, origin), expected);
  }
  for (const outcome of [
    { ...failed, error: "HTTP 429 PRIVATE_BODY" },
    { ...failed, error: { toString: () => "request_failed" } },
    { ...failed, error: undefined },
    { ...failed, error: "rate_limited", message: "PRIVATE_BODY" },
    { ...failed, error: "unauthorized", url: "PRIVATE_URL" },
    { ...failed, error: "service_unavailable", httpStatus: 503 },
    { ...failed, status: "succeeded", error: "rate_limited" },
    { ...failed, retryAfterSeconds: 3 },
    { ...failed, error: "rate_limited", retryAfterSeconds: "3" },
    { ...failed, error: "rate_limited", retryAfterSeconds: -1 },
    { ...failed, error: "rate_limited", retryAfterSeconds: 3.5 },
    { ...failed, error: "rate_limited", retryAfterSeconds: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.throws(
      () => parseCatalogResult(result(outcome), origin),
      /invalid catalog response/,
    );
});

const origin = "https://hd-dev-multi.myshopify.com";
const valid = {
  products: [{
    id: "gid://shopify/Product/123",
    title: "Cordless shade",
    url: origin + "/products/cordless-shade",
    description: "Light & privacy.",
  }],
  messages: [],
};

test("canonical collection labels preserve supplied grouping without accepting fitting claims", () => {
  const product = valid.products[0];
  const grouping = ["Pleated Blinds", "No Drill Pleated Blinds"];
  for (const labels of [undefined, [], grouping]) {
    const item = labels ? { ...product, collectionTitles: labels } : product;
    const result = { ...valid, products: [item] };
    assert.deepEqual(parseCatalogResult(result, origin), result);
  }
  for (const collectionTitles of [null, {}, [12], [""], ["x".repeat(101)], ["Same", "Same"], Array(11).fill("Title")])
    assert.throws(() => parseCatalogResult({
      ...valid, products: [{ ...product, collectionTitles }],
    }, origin), /collectionTitles/);
  assert.throws(() => parseCatalogResult({
    ...valid, products: [{ ...product, noDrill: false }],
  }, origin), /only these fields/);
});

test("projected payload diagnostics never echo rejected keys, values or origin input", () => {
  const privateValue = "PRIVATE_BROWSER_VALUE";
  for (const [raw, expectedPath] of [
    [
      { ...valid, [privateValue]: privateValue },
      "$ expected only these fields",
    ],
    [
      { ...valid, products: [{ ...valid.products[0], id: privateValue }] },
      "products[0].id expected a Shopify Product GID",
    ],
    [
      {
        ...valid,
        products: [
          {
            ...valid.products[0],
            url: `https://${privateValue}.example/products/shade`,
          },
        ],
      },
      "products[0].url expected a canonical current-storefront",
    ],
    [
      {
        ...valid,
        messages: [
          { type: "info", text: "Notice", [privateValue]: privateValue },
        ],
      },
      "messages[0] expected only these fields",
    ],
  ]) {
    assert.throws(
      () => parseCatalogResult(raw, origin),
      (error) => {
        assert.ok(error.message.includes(expectedPath));
        assert.doesNotMatch(error.message, new RegExp(privateValue));
        return true;
      },
    );
  }
  assert.throws(
    () => parseCatalogResult(valid, privateValue),
    (error) => {
      assert.match(error.message, /invalid catalog response: storefrontOrigin expected/);
      assert.doesNotMatch(error.message, new RegExp(privateValue));
      return true;
    },
  );
});

test("the server parser rejects extra fields, unsafe URLs and oversized browser payloads", () => {
  for (const changed of [
    { ...valid, token: "UNEXPECTED_SECRET" },
    { ...valid, products: [{ ...valid.products[0], metadata: {} }] },
    { ...valid, products: [{ ...valid.products[0], title: "x".repeat(201) }] },
    {
      ...valid,
      products: [{ ...valid.products[0], description: "x".repeat(2001) }],
    },
    {
      ...valid,
      products: [
        {
          ...valid.products[0],
          url: "https://attacker.example/products/shade",
        },
      ],
    },
    {
      ...valid,
      products: [
        {
          ...valid.products[0],
          imageUrl: "https://attacker.example/shade.jpg",
        },
      ],
    },
    { ...valid, products: [valid.products[0], valid.products[0]] },
    {
      ...valid,
      messages: [
        { type: "info", text: "Notice", customer: "UNEXPECTED_SECRET" },
      ],
    },
    { ...valid, messages: [{ type: "info", text: "x".repeat(301) }] },
    { ...valid, messages: [{ type: "error", text: "Error" }] },
  ])
    assert.throws(() => parseCatalogResult(changed, origin), /invalid catalog/);
});

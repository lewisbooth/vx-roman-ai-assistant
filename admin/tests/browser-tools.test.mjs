import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["admin/conversations/browser-tools.server.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [
    {
      name: "tool-repository-boundary",
      setup(build) {
        build.onResolve(
          { filter: /public-https\.server$/ },
          () => ({ path: "storefront-source", namespace: "storefront-stub" }),
        );
        build.onLoad(
          { filter: /.*/, namespace: "storefront-stub" },
          () => ({ contents: `
        export class PublicHttpsResponseError extends Error {}
        export const readPublicHttpsBody=(...args)=>mock.catalogRead(...args);
        export const raceAbort=(work)=>work;
      ` }),
        );
        build.onResolve(
          { filter: /repository\.server$/ },
          (args) => ({
            path: args.path,
            namespace: "repository-stub",
          }),
        );
        build.onLoad(
          { filter: /.*/, namespace: "repository-stub" },
          () => ({
            contents: `
        export const createToolInvocation=(...args)=>mock.create(...args);
        export const completeToolInvocation=(...args)=>mock.complete(...args);
        export const failToolInvocation=(...args)=>mock.fail(...args);
        export const getBrowserToolContext=(...args)=>mock.context(...args);
        export const takeBrowserToolDelivery=(...args)=>mock.take(...args);
        export const claimToolInvocation=(...args)=>mock.claim(...args);
      `,
          }),
        );
      },
    },
  ],
});

const origin = "https://hd-dev-multi.myshopify.com";
const claim = {
  clientId: "4a90c250-6a6c-4165-8728-0b5028ea3ffd",
  claimToken: "test-claim-token",
};
const product = {
  id: "gid://shopify/Product/123",
  title: "Current catalog shade",
  description: "Current details",
  url: `${origin}/products/shade`,
  imageUrl: "https://cdn.shopify.com/shade.jpg",
  priceLabel: "From USD 62.99",
};
const result = { products: [product], messages: [], queries: [{query:"no drill",status:"succeeded",productIds:[product.id]}] };
const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup(deliveries = new Map()) {
  const calls = { create: [], complete: [], fail: [], context: [], catalog: [] };
  const deadlines = [];
  let sequence = 0;
  const mock = {
    claim: async () => ({ claimed: true }),
    beforeCreate: undefined,
    beforeComplete: undefined,
    beforeFail: undefined,
    catalogHtml: "",
    catalogRead: async (url, options) => {
      calls.catalog.push([url.href, options.contentType]);
      return Buffer.from(mock.catalogHtml);
    },
    create: async (...args) => {
      calls.create.push(args);
      await mock.beforeCreate?.(...args);
      return { id: `invocation-${++sequence}` };
    },
    complete: async (...args) => {
      calls.complete.push(args);
      await mock.beforeComplete?.(...args);
      deliveries.set(args[1], args[4]);
    },
    take: async (_conversationId, invocationId) => {
      const delivery = deliveries.get(invocationId);
      deliveries.delete(invocationId);
      return delivery;
    },
    fail: async (...args) => {
      calls.fail.push(args);
      return await mock.beforeFail?.(...args);
    },
    context: async (...args) => {
      calls.context.push(args);
      return {
        origin,
        name: mock.toolName ?? "search_products",
        arguments: mock.toolArguments ?? {queries:["no drill"]},
      };
    },
  };
  const module = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: createRequire(import.meta.url),
    mock,
    URL,
    Intl,
    TextEncoder,
    setTimeout,
    clearTimeout,
    AbortSignal: {
      any: (signals) => AbortSignal.any(signals),
      timeout: (milliseconds) => {
        const controller = new AbortController();
        deadlines.push({ milliseconds, controller });
        return controller.signal;
      },
    },
  });
  return { api: module.exports, mock, calls, deadlines };
}

test("an independent result handler delivers the full catalog response to the waiting owner", async () => {
  const deliveries = new Map();
  const owner = setup(deliveries);
  const replica = setup(deliveries);
  const pending = request(owner);
  await flush();
  await replica.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, result);
  assert.deepEqual(plain(await pending), result);
  assert.equal(owner.calls.complete.length, 0);
  assert.equal(deliveries.size, 0);
});

function request(env, signal = new AbortController().signal, onUpdate) {
  return env.api.requestBrowserTool(
    "conversation-1",
    "assistant-1",
    "provider-call-1",
    "search_products",
    { queries: [" no drill "] },
    signal,
    onUpdate,
  );
}

test("guide lookup preserves verified current-product links and configuration after durable completion", async () => {
  const env = setup();
  env.mock.toolName = "get_product_guides";
  env.mock.toolArguments = { productPath: "/products/shade" };
  const gate = deferred();
  env.mock.beforeComplete = () => gate.promise;
  let resolved = false;
  const pending = env.api
    .requestBrowserTool(
      "conversation-1",
      "assistant-1",
      "guide-call",
      "get_product_guides",
      env.mock.toolArguments,
      new AbortController().signal,
    )
    .then((value) => {
      resolved = true;
      return value;
    });
  await flush();
  assert.deepEqual(plain(env.calls.create[0][2]), {
    providerCallId: "guide-call",
    name: "get_product_guides",
    arguments: env.mock.toolArguments,
  });
  const guide = {
    kind: "measuring",
    url: `${origin}/cdn/shop/files/Shade_Measuring.pdf?v=123456`,
  };
  env.mock.catalogHtml = `
    <body class="template-product"><app-provider><main id="main">
      <main-product update-url="true" product-url="/products/shade">
        <div>
          <h2 id="measuring-title">Measuring guide</h2>
          <div role="region" aria-labelledby="measuring-title">
            <a href="${guide.url}">Download guide</a>
          </div>
        </div>
      </main-product>
    </main></app-provider></body>`;
  const result = {
    status: "found",
    productPath: "/products/shade",
    guides: [guide],
    configuration: {
      status: "unavailable",
      productPath: "/products/shade",
      configurationId: null,
      controls: [],
      measurements: null,
      configuredPrice: null,
      message: "No supported product controls.",
    },
  };
  for (const invalid of [
    { ...result, productPath: "/products/other" },
    { ...result, configuration: { ...result.configuration, productPath: "/products/other" } },
    { ...result, configuration: { ...result.configuration, instructions: "Unverified form instructions" } },
    {
      ...result,
      guides: [
        {
          ...guide,
          url: "https://other-store.myshopify.com/cdn/shop/files/Measuring.pdf",
        },
      ],
    },
    {
      ...result,
      guides: [
        {
          ...guide,
          url: `${origin}/cdn/shop/files/Measuring.pdf?download=true`,
        },
      ],
    },
    {
      ...result,
      guides: [{ ...guide, url: `${origin}/cdn/shop/files/Measuring.html` }],
    },
    { ...result, instructions: "Unverified PDF instructions" },
  ])
    await assert.rejects(
      env.api.submitBrowserToolResult(
        "conversation-1",
        "invocation-1",
        claim,
        invalid,
      ),
      { status: 400 },
    );
  assert.equal(env.calls.complete.length, 0);
  const submission = env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  await flush();
  assert.equal(resolved, false);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [],
    catalogSourceVerified: true,
    outcome: result,
  });
  gate.resolve();
  await submission;
  assert.deepEqual(plain(await pending), result);
});

test("the catalog source owns guide publication and retains native form evidence", async () => {
  const env = setup();
  const productPath = "/products/shade";
  const measuring = `${origin}/cdn/shop/files/Measuring.pdf?v=123`;
  const fitting = `${origin}/cdn/shop/files/Fitting.pdf?v=124`;
  const mismatch = `${origin}/cdn/shop/files/Same_Store_Different_Product.pdf?v=125`;
  env.mock.toolName = "get_product_guides";
  env.mock.toolArguments = { productPath };
  env.mock.catalogHtml = `
    <body class="template-product"><app-provider><main id="main">
      <main-product update-url="true" product-url="${productPath}">
        <div>
          <h2 id="measuring">Measuring guide</h2>
          <div role="region" aria-labelledby="measuring">
            <a href="${measuring}">Download guide</a>
          </div>
        </div>
        <div>
          <h2 id="fitting">Fitting guide</h2>
          <div role="region" aria-labelledby="fitting">
            <a href="${fitting}">Download guide</a>
          </div>
        </div>
      </main-product>
      <main-product data-product-card>
        <a href="${mismatch}">Download guide</a>
      </main-product>
    </main></app-provider></body>`;
  const configuration = {
    status: "unavailable", productPath, configurationId: null, controls: [],
    measurements: null, configuredPrice: null, message: "No supported product controls.",
  };
  await env.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, {
    status: "found", productPath,
    guides: [{ kind: "measuring", url: mismatch }, { kind: "fitting", url: fitting }],
    configuration,
  });
  assert.deepEqual(env.calls.catalog, [[origin + productPath, "text/html"]]);
  assert.deepEqual(plain(env.calls.complete[0][4]), {
    status: "found", productPath, guides: [{ kind: "fitting", url: fitting }], configuration,
  });
});

test("guide library receipts are reconstructed from the storefront page", async () => {
  const env = setup();
  const pagePath = "/pages/measuring-blinds";
  const url = `${origin}/cdn/shop/files/Measuring.pdf?v=123`;
  env.mock.toolName = "discover_guides";
  env.mock.toolArguments = { library: "blinds" };
  env.mock.catalogHtml = `
    <main id="main"><div class="shopify-section" id="shopify-section-page__main">
      <h1>Measuring blinds</h1>
      <div class="rte">
        <h2>Roller blinds</h2>
        <p>Take measurements in three places.</p>
        <a href="${url}">Roller guide</a>
        <p hidden>Hidden theme content</p>
      </div>
    </div></main>`;
  await env.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, {
    library: "blinds", pagePath, title: "Stale browser title",
    diagramNotice: "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
    sections: [{ id: "s_" + "1".repeat(24), title: "Stale heading", text: "Stale notes" }],
    guides: [],
  });
  assert.deepEqual(env.calls.catalog, [[origin + pagePath, "text/html"]]);
  const outcome = plain(env.calls.complete[0][4]);
  assert.equal(outcome.title, "Measuring blinds");
  assert.deepEqual(outcome.sections.map(({ title, text }) => ({ title, text })), [
    { title: "Roller blinds", text: "Take measurements in three places.\n\nRoller guide" },
  ]);
  assert.deepEqual(outcome.guides.map(({ title, url }) => ({ title, url })), [
    { title: "Roller guide", url },
  ]);
  assert.equal(outcome.guides[0].section, outcome.sections[0].id);
});

test("unavailable current-product guides are an explicit empty result, not an invented guide", async () => {
  const env = setup();
  env.mock.toolName = "get_product_guides";
  env.mock.toolArguments = { productPath: "/products/shade" };
  const pending = env.api.requestBrowserTool(
    "conversation-1",
    "assistant-1",
    "guide-call",
    "get_product_guides",
    env.mock.toolArguments,
    new AbortController().signal,
  );
  await flush();
  const result = {
    status: "unavailable",
    productPath: "/products/shade",
    guides: [],
  };
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await pending), result);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [],
    catalogSourceVerified: true,
    outcome: result,
  });
});

test("a cart claim does not resolve the model until its result is saved", async () => {
  const env = setup();
  env.mock.toolName = "clear_cart";
  env.mock.toolArguments = {};
  let resolved = false;
  const pending = env.api
    .requestBrowserTool(
      "conversation-1",
      "assistant-1",
      "call-1",
      "clear_cart",
      {},
      new AbortController().signal,
    )
    .then((value) => {
      resolved = true;
      return value;
    });
  await flush();
  const decision = await env.api.claimBrowserTool("conversation-1", "invocation-1", claim);
  assert.deepEqual(plain(decision), { claimed: true });
  assert.equal(resolved, false);
  const outcome = {
    status: "updated",
    message: "Cart cleared.",
    cart: { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] },
  };
  await env.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, outcome);
  assert.deepEqual(plain(await pending), outcome);
  assert.equal(env.calls.complete.length, 1);
});

test("confirmed addition facts reach the model only after durable completion", async () => {
  const env = setup();
  env.mock.toolName = "add_to_cart";
  env.mock.toolArguments = { productPath: "/products/shade" };
  const gate = deferred();
  env.mock.beforeComplete = () => gate.promise;
  let resolved = false;
  const pending = env.api
    .requestBrowserTool(
      "conversation-1",
      "assistant-1",
      "add-call",
      "add_to_cart",
      env.mock.toolArguments,
      new AbortController().signal,
    )
    .then((value) => {
      resolved = true;
      return value;
    });
  await flush();
  const result = {
    status: "added",
    message: "The theme confirmed this addition.",
    addedProduct: {
      productPath: "/products/shade",
      title: "Configured shade",
      measurements: { width: 18.125, height: 36.5, unit: "in" },
    },
  };
  await assert.rejects(
    env.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, {
      ...result,
      addedProduct: {
        ...result.addedProduct,
        privateProperties: { email: "private@example.test" },
      },
    }),
    { status: 400 },
  );
  assert.equal(env.calls.complete.length, 0);
  const submission = env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  await flush();
  assert.equal(resolved, false);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [],
    outcome: result,
  });
  gate.resolve();
  await submission;
  assert.deepEqual(plain(await pending), result);
});

test("cart timeout returns the persisted uncertain outcome without another operation", async () => {
  const env = setup();
  const outcome = {
    status: "uncertain",
    message: "Check the cart; this must not be replayed.",
  };
  env.mock.beforeFail = async () => outcome;
  const pending = env.api.requestBrowserTool(
    "conversation-1",
    "assistant-1",
    "call-1",
    "clear_cart",
    {},
    new AbortController().signal,
  );
  await flush();
  env.deadlines[0].controller.abort();
  assert.deepEqual(plain(await pending), outcome);
  assert.equal(env.calls.create.length, 1);
  assert.equal(env.calls.fail.length, 1);
});

test("applying new readings forwards one call and only exposes the reserved browser command", async () => {
  const env = setup();
  const productPath = "/products/shade";
  const readings = {
    width: 300.2,
    height: 400.7,
    unit: "mm",
    mount: "recess",
  };
  const draft = {
    productPath,
    ...readings,
    kind: "order",
    updatedAt: "2026-09-15T10:00:00.000Z",
  };
  let updates = 0;
  const makeRequest = (args) =>
    env.api.requestBrowserTool(
      "conversation-1",
      "assistant-1",
      "call-1",
      "apply_measurements",
      args,
      new AbortController().signal,
      () => { updates++; },
    );
  await assert.rejects(
    makeRequest({ productPath, readings: { ...readings, kind: "window" } }),
    /complete order pair/,
  );
  await assert.rejects(makeRequest({ productPath, draft }), /Measurements must be an object/);
  assert.equal(env.calls.create.length, 0);
  assert.equal(updates, 0);

  const reservation = deferred();
  env.mock.beforeCreate = () => reservation.promise;
  env.mock.toolName = "apply_measurements";
  env.mock.toolArguments = { productPath, draft };
  const pending = makeRequest({ productPath, readings });
  await flush();
  assert.equal(env.calls.create.length, 1);
  assert.deepEqual(plain(env.calls.create[0][2]), {
    providerCallId: "call-1",
    name: "apply_measurements",
    arguments: { productPath, readings },
  });
  assert.equal(updates, 0, "the browser is not notified before the draft and command are reserved");
  reservation.resolve();
  await flush();
  assert.equal(updates, 1);
  const result = {
    status: "applied",
    productPath,
    draftUpdatedAt: draft.updatedAt,
    message: "Dimensions filled; review the form.",
  };
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await pending), result);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [],
    outcome: result,
  });
});

test("a native size rejection reaches the advisor unchanged rather than becoming uncertain", async () => {
  const env = setup();
  const draft = {
    productPath: "/products/shade",
    width: 70,
    height: 35,
    unit: "cm",
    kind: "order",
    mount: "recess",
    updatedAt: "2026-09-18T12:39:23.959Z",
  };
  env.mock.toolName = "apply_measurements";
  env.mock.toolArguments = { productPath: draft.productPath, draft };
  const pending = env.api.requestBrowserTool(
    "conversation-1",
    "assistant-1",
    "call-size",
    "apply_measurements",
    { productPath: draft.productPath, readings: null },
    new AbortController().signal,
  );
  await flush();
  assert.deepEqual(plain(env.calls.create[0][2].arguments), {
    productPath: draft.productPath,
    readings: null,
  });
  const result = {
    status: "invalid_measurements",
    productPath: draft.productPath,
    draftUpdatedAt: draft.updatedAt,
    message:
      "Drop 35 cm is below this product's minimum of 40 cm. No dimensions were entered.",
  };
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await pending), result);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [],
    outcome: result,
  });
});

test("cart discount evidence survives validation and durable completion", async () => {
  const env = setup();
  env.mock.toolName = "get_cart";
  const pending = env.api.requestBrowserTool(
    "conversation-1", "assistant-1", "cart-offers", "get_cart", {},
    new AbortController().signal,
  );
  await flush();
  const cart = {
    currency: "GBP", itemCount: 1,
    totalPriceMinorUnits: 34598,
    originalTotalPriceMinorUnits: 69195,
    totalDiscountMinorUnits: 34597,
    cartDiscounts: [],
    items: [{
      lineKey: "123:shutter", title: "San Jose Premium Cotton White Shutter Blinds",
      variantId: 123, quantity: 1, linePriceMinorUnits: 34598,
      originalLinePriceMinorUnits: 69195,
      lineDiscounts: [{ title: "50 off test", amountMinorUnits: 34597, percentage: 50 }],
    }],
  };
  await env.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, cart);
  assert.deepEqual(plain(await pending), cart);
  assert.deepEqual(plain(env.calls.complete[0][3]), { productIds: [], outcome: cart });
});

test("browser result reaches its waiter after committing the compact receipt and transient delivery", async () => {
  const env = setup();
  const creation = deferred();
  env.mock.beforeCreate = () => creation.promise;
  const gate = deferred();
  env.mock.beforeComplete = () => gate.promise;
  let resolved = false;
  let wakes = 0;
  const pending = request(env, undefined, () => { wakes++; }).then((value) => {
    resolved = true;
    return value;
  });
  await flush();
  assert.equal(wakes, 0);
  creation.resolve();
  await flush();
  assert.equal(wakes, 1);
  assert.deepEqual(plain(env.calls.create[0]), [
    "conversation-1",
    "assistant-1",
    {
      providerCallId: "provider-call-1",
      name: "search_products",
      arguments: { queries: ["no drill"] },
    },
  ]);
  const submission = env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  await flush();
  assert.equal(resolved, false);
  assert.equal(wakes, 1);
  assert.deepEqual(plain(env.calls.complete[0]), [
    "conversation-1",
    "invocation-1",
    claim,
    { productIds: [product.id], catalogQueries: result.queries },
    result,
  ]);
  assert.doesNotMatch(
    JSON.stringify(env.calls.complete[0][3]),
    /Current catalog shade|Current details|imageUrl|priceLabel|cdn.shopify.com/,
  );
  gate.resolve();
  await submission;
  assert.deepEqual(plain(await pending), result);
  assert.equal(wakes, 2);
  assert.equal(env.deadlines[0].milliseconds, 45000);
  assert.deepEqual(env.calls.fail, []);
});

test("invalid projected data cannot complete a tool or release a waiting model", async () => {
  const env = setup();
  const pending = request(env);
  await flush();
  for (const invalid of [
    { ...result, token: "UNEXPECTED_PRIVATE_FIELD" },
    {
      ...result,
      products: [
        { ...product, url: "https://attacker.example/products/shade" },
      ],
    },
    {
      ...result,
      products: [
        { ...product, imageUrl: "https://attacker.example/image.jpg" },
      ],
    },
    { products: Array(11).fill(product), messages: [] },
  ])
    await assert.rejects(
      env.api.submitBrowserToolResult(
        "conversation-1",
        "invocation-1",
        claim,
        invalid,
      ),
      { status: 400 },
    );
  assert.equal(env.calls.complete.length, 0);
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await pending), result);
});

test("batch search retains thirty candidates and exact request provenance through durable completion", async () => {
  const env = setup();
  env.mock.toolArguments = { queries: ["roller", "roman", "venetian"] };
  const pending = env.api.requestBrowserTool(
    "conversation-1",
    "assistant-1",
    "batch-1",
    "search_products",
    env.mock.toolArguments,
    new AbortController().signal,
  );
  await flush();
  const products = Array.from({ length: 30 }, (_, i) => ({
    ...product,
    id: `gid://shopify/Product/${i + 1}`,
    title: `Blind ${i + 1}`,
  }));
  const result = {
    products,
    messages: [],
    queries: env.mock.toolArguments.queries.map((query, i) => ({
      query,
      status: "succeeded",
      productIds: products.slice(i * 10, i * 10 + 10).map((p) => p.id),
    })),
  };
  for (const invalid of [
    { ...result, queries: undefined },
    { ...result, queries: [...result.queries].reverse() },
    {
      ...result,
      queries: [
        { ...result.queries[0], query: "other" },
        ...result.queries.slice(1),
      ],
    },
    {
      ...result,
      queries: [
        { ...result.queries[0], productIds: [] },
        ...result.queries.slice(1),
      ],
    },
    {
      ...result,
      queries: [
        { ...result.queries[0], status: "failed", error: "timeout" },
        ...result.queries.slice(1),
      ],
    },
  ])
    await assert.rejects(
      env.api.submitBrowserToolResult(
        "conversation-1",
        "invocation-1",
        claim,
        invalid,
      ),
      { status: 400 },
    );
  assert.equal(env.calls.complete.length, 0);
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await pending), result);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: products.map((p) => p.id),
    catalogQueries: result.queries,
  });
});

test("partial search failures preserve successful candidates and are not a failed operation", async () => {
  const env = setup();
  env.mock.toolArguments = { queries: ["roller", "roman"] };
  const pending = env.api.requestBrowserTool(
    "conversation-1",
    "assistant-1",
    "batch-partial",
    "search_products",
    env.mock.toolArguments,
    new AbortController().signal,
  );
  await flush();
  const result = {
    products: [product],
    messages: [],
    queries: [
      { query: "roller", status: "succeeded", productIds: [product.id] },
      { query: "roman", status: "failed", productIds: [], error: "timeout" },
    ],
  };
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await pending), result);
  assert.equal(env.calls.fail.length, 0);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [product.id],
    catalogQueries: result.queries,
  });
});

test("HTTP search categories survive durable completion without turning partial success into failure", async (t) => {
  for (const error of ["rate_limited", "unauthorized", "service_unavailable"]) {
    await t.test(error, async () => {
      const env = setup();
      env.mock.toolArguments = { queries: ["roller", "roman"] };
      const pending = env.api.requestBrowserTool(
        "conversation-1",
        "assistant-1",
        "batch-http-partial",
        "search_products",
        env.mock.toolArguments,
        new AbortController().signal,
      );
      await flush();
      const result = {
        products: [product],
        messages: [],
        queries: [
          { query: "roller", status: "succeeded", productIds: [product.id] },
          { query: "roman", status: "failed", productIds: [], error,
            ...(error === "rate_limited" ? { retryAfterSeconds: 17 } : {}) },
        ],
      };
      await env.api.submitBrowserToolResult(
        "conversation-1",
        "invocation-1",
        claim,
        result,
      );
      assert.deepEqual(plain(await pending), result);
      assert.equal(env.calls.fail.length, 0);
      assert.deepEqual(plain(env.calls.complete[0][3]), {
        productIds: [product.id],
        catalogQueries: result.queries,
      });
    });
  }
});

test("a throttled exact lookup reports a failed outcome and retains its typed receipt", async (t) => {
  for (const [name, args] of [
    ["get_product", { id: product.id }],
    ["lookup_catalog", { ids: [product.id] }],
  ]) {
    await t.test(name, async () => {
      const env = setup();
      env.mock.toolName = name;
      env.mock.toolArguments = args;
      const pending = env.api.requestBrowserTool(
        "conversation-1",
        "assistant-1",
        "lookup-throttled",
        name,
        args,
        new AbortController().signal,
      );
      await flush();
      const failure = {
        error: "Shopify catalog request failed (HTTP 429).",
        catalogError: "rate_limited",
        retryAfterSeconds: 22,
      };
      await env.api.submitBrowserToolResult(
        "conversation-1", "invocation-1", claim, undefined,
        failure.error, failure.catalogError, failure.retryAfterSeconds,
      );
      assert.deepEqual(plain(await pending), failure);
      assert.deepEqual(plain(env.calls.complete[0][3]), { productIds: [], ...failure });
    });
  }
});

test("a rejected claim or persistence failure does not release the waiter", async () => {
  const env = setup();
  let resolved = false;
  const pending = request(env).then((value) => {
    resolved = true;
    return value;
  });
  await flush();
  const rejection = Object.assign(
    new Error("Claim is not owned by this tab."),
    { status: 409 },
  );
  env.mock.beforeComplete = async (...args) => {
    assert.equal(args[2].claimToken, "wrong-claim");
    throw rejection;
  };
  await assert.rejects(
    env.api.submitBrowserToolResult(
      "conversation-1",
      "invocation-1",
      { ...claim, claimToken: "wrong-claim" },
      result,
    ),
    { status: 409 },
  );
  await flush();
  assert.equal(resolved, false);
  env.mock.beforeComplete = undefined;
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await pending), result);
});

test("the browser can report a bounded lookup failure without fabricating products", async () => {
  const env = setup();
  const pending = request(env);
  await flush();
  for (const error of ["", " ", "x".repeat(501), 42]) {
    await assert.rejects(
      env.api.submitBrowserToolResult(
        "conversation-1",
        "invocation-1",
        claim,
        undefined,
        error,
      ),
      { status: 400 },
    );
  }
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    undefined,
    "The storefront catalog is unavailable.",
  );
  assert.deepEqual(plain(await pending), {
    error: "The storefront catalog is unavailable.",
  });
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [],
    error: "The storefront catalog is unavailable.",
  });
});

test("unrelated invocation completion never resolves the active waiter", async () => {
  const env = setup();
  let resolved = false;
  const pending = request(env).then((value) => {
    resolved = true;
    return value;
  });
  await flush();
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "different-invocation",
    claim,
    result,
  );
  await flush();
  assert.equal(resolved, false);
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  await pending;
});

test("lookup deadlines and End aborts fail durable work and release the conversation slot", async () => {
  for (const cause of ["deadline", "end"]) {
    const env = setup();
    const controller = new AbortController();
    const pending = request(env, controller.signal);
    const rejected = assert.rejects(pending, /action did not finish/);
    await flush();
    await assert.rejects(request(env), /already running/);
    if (cause === "deadline") env.deadlines[0].controller.abort();
    else controller.abort();
    await rejected;
    assert.deepEqual(plain(env.calls.fail), [
      [
        "conversation-1",
        "invocation-1",
        "The storefront action was interrupted or timed out.",
      ],
    ]);
    const next = request(env);
    await flush();
    await env.api.submitBrowserToolResult(
      "conversation-1",
      "invocation-2",
      claim,
      result,
    );
    await next;
    env.deadlines.at(-1).controller.abort();
    await flush();
    assert.equal(
      env.calls.fail.length,
      1,
      "completed work is no longer attached to the deadline",
    );
  }
});

test("aborted or invalid calls never create a durable invocation", async () => {
  const env = setup();
  const controller = new AbortController();
  controller.abort(new Error("Conversation ended"));
  await assert.rejects(request(env, controller.signal), /Conversation ended/);
  await assert.rejects(
    env.api.requestBrowserTool(
      "conversation-1",
      "assistant-1",
      "provider-call-1",
      "checkout",
      {},
      new AbortController().signal,
    ),
    /not supported/,
  );
  assert.deepEqual(env.calls.create, []);
});

test("abort during durable invocation creation still fails and cleans up the created row", async () => {
  const env = setup();
  const gate = deferred();
  const controller = new AbortController();
  env.mock.beforeCreate = () => gate.promise;
  const pending = request(env, controller.signal);
  const rejected = assert.rejects(pending, /action did not finish/);
  controller.abort();
  gate.resolve();
  await rejected;
  assert.equal(env.calls.fail.length, 1);
  assert.equal(env.calls.fail[0][1], "invocation-1");
});

test("navigation validates its own result against the stored tool and releases after persistence", async () => {
  const env = setup();
  env.mock.toolName = "navigate";
  const pending = env.api.requestBrowserTool(
    "conversation-1",
    "assistant-1",
    "navigation-1",
    "navigate",
    { path: "/products/shade?variant=123#details" },
    new AbortController().signal,
  );
  await flush();
  for (const invalid of [
    result,
    { status: "navigated", path: "https://attacker.example/" },
    { status: "navigated", path: "//attacker.example/" },
    { status: "navigated", path: "/cart", extra: true },
    { status: "pending", path: "/cart" },
  ]) {
    await assert.rejects(
      env.api.submitBrowserToolResult(
        "conversation-1",
        "invocation-1",
        claim,
        invalid,
      ),
      { status: 400 },
    );
  }
  assert.equal(env.calls.complete.length, 0);
  const navigation = {
    status: "navigated",
    path: "/products/shade?variant=123#details",
    title: "Shade & <Blinds>",
  };
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    navigation,
  );
  assert.deepEqual(plain(await pending), navigation);
  assert.deepEqual(plain(env.calls.complete[0][3]), {
    productIds: [],
    outcome: navigation,
  });
  assert.deepEqual(plain(env.calls.context[0]), [
    "conversation-1",
    "invocation-1",
    claim,
  ]);
});

test("a browser cannot submit a navigation result for a catalog invocation", async () => {
  const env = setup();
  await assert.rejects(
    env.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, {
      status: "navigated",
      path: "/cart",
    }),
    { status: 400 },
  );
  assert.equal(env.calls.complete.length, 0);
});

test("a cart handoff settles the original browser claim only at the chosen product", async () => {
  const deliveries = new Map();
  const owner = setup(deliveries);
  const arrival = setup(deliveries);
  const command = { path: "/products/white-totalshade", allowCartHandoff: true };
  arrival.mock.toolName = "navigate";
  arrival.mock.toolArguments = command;
  const pending = owner.api.requestBrowserTool(
    "conversation-1", "assistant-1", "cart-handoff", "navigate",
    command, new AbortController().signal,
  );
  await flush();
  assert.deepEqual(plain(owner.calls.create[0][2].arguments), command);
  for (const result of [
    { status: "cart_handoff", path: command.path },
    { status: "navigated", path: "/" },
    { status: "navigated", path: "/products/cream-totalshade" },
  ]) {
    await assert.rejects(arrival.api.submitBrowserToolResult(
      "conversation-1", "invocation-1", claim, result,
    ), { status: 400 });
  }
  assert.equal(arrival.calls.complete.length, 0);
  const result = { status: "navigated", path: "/en-gb" + command.path };
  await arrival.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, result);
  assert.deepEqual(plain(await pending), result);
  assert.deepEqual(plain(arrival.calls.complete[0][2]), claim);
});

test("show_view validates the requested view and persists only its acknowledged outcome", async () => {
  const env = setup();
  env.mock.toolName = "show_view";
  env.mock.toolArguments = { view: "cart" };
  const pending = env.api.requestBrowserTool(
    "conversation-1", "assistant-1", "view-1", "show_view",
    { view: "cart" }, new AbortController().signal,
  );
  await flush();
  for (const invalid of [
    { status: "shown", view: "gallery" },
    { status: "shown", view: "checkout" },
    { status: "shown", view: "cart", path: "/cart" },
    { status: "navigated", path: "/cart" },
  ])
    await assert.rejects(env.api.submitBrowserToolResult(
      "conversation-1", "invocation-1", claim, invalid,
    ), { status: 400 });
  assert.equal(env.calls.complete.length, 0);
  const outcome = { status: "shown", view: "cart" };
  await env.api.submitBrowserToolResult("conversation-1", "invocation-1", claim, outcome);
  assert.deepEqual(plain(await pending), outcome);
  assert.deepEqual(plain(env.calls.complete[0][3]), { productIds: [], outcome });
});

test("a waiter owns the conversation while durable creation is pending, including after cancellation", async () => {
  const env = setup();
  const gate = deferred();
  const controller = new AbortController();
  env.mock.beforeCreate = () => gate.promise;
  const old = request(env, controller.signal);
  const rejected = assert.rejects(old, /action did not finish/);
  await flush();
  await assert.rejects(request(env), /already running/);
  controller.abort();
  await assert.rejects(request(env), /already running/);
  assert.equal(
    env.calls.create.length,
    1,
    "No replacement invocation is created while an old DB operation can still return",
  );
  gate.resolve();
  await rejected;
  assert.equal(env.calls.fail[0][1], "invocation-1");
  env.mock.beforeCreate = undefined;
  const next = request(env);
  await flush();
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-2",
    claim,
    result,
  );
  assert.deepEqual(plain(await next), result);
});

test("cancelled durable cleanup keeps its slot until complete and late results cannot release its replacement", async () => {
  const env = setup();
  const cleanup = deferred();
  env.mock.beforeFail = () => cleanup.promise;
  const controller = new AbortController();
  const old = request(env, controller.signal);
  const rejected = assert.rejects(old, /action did not finish/);
  await flush();
  controller.abort();
  await flush();
  await assert.rejects(request(env), /already running/);
  cleanup.resolve();
  await rejected;
  let resolved = false;
  const next = request(env).then((value) => {
    resolved = true;
    return value;
  });
  await flush();
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  await flush();
  assert.equal(
    resolved,
    false,
    "A late result for the cancelled action cannot resolve the new waiter",
  );
  await assert.rejects(request(env), /already running/);
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-2",
    claim,
    result,
  );
  assert.deepEqual(plain(await next), result);
  assert.equal(env.calls.fail.length, 1);
});

test("a failed durable creation releases its reservation without failing an unrelated row", async () => {
  const env = setup();
  env.mock.beforeCreate = async () => {
    throw new Error("Database create failed");
  };
  await assert.rejects(request(env), /Database create failed/);
  assert.equal(env.calls.fail.length, 0);
  env.mock.beforeCreate = undefined;
  const next = request(env);
  await flush();
  await env.api.submitBrowserToolResult(
    "conversation-1",
    "invocation-1",
    claim,
    result,
  );
  assert.deepEqual(plain(await next), result);
});

test("product lookups reject search-only query provenance", async () => {
  for (const name of ["get_product", "lookup_catalog"]) {
    const env = setup();
    env.mock.toolName = name;
    env.mock.toolArguments = name === "get_product"
      ? { id: "gid://shopify/Product/123" }
      : { ids: ["gid://shopify/Product/123"] };
    await assert.rejects(env.api.submitBrowserToolResult(
      "conversation-1", "invocation-1", claim, result,
    ), { status: 400 });
    assert.equal(env.calls.complete.length, 0);
  }
});

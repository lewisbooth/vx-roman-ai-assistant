import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["frontend/src/session/storefront-executor.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "browser",
});
const origin = "https://hd-dev-single.myshopify.com";
const libraryResult = {
  library: "blinds",
  pagePath: "/pages/measuring-blinds",
  title: "Measuring blinds",
  sections: [
    {
      id: `s_${"a".repeat(24)}`,
      title: "Roller blinds",
      text: "Read the roller guide.",
    },
  ],
  guides: [],
  diagramNotice:
    "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
};
const product = {
  id: "gid://shopify/Product/123",
  title: "Live shade",
  url: `${origin}/products/shade`,
  description: "",
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("a guarded sample return uses the locally captured variant and never overrides shopper navigation", async (t) => {
  for (const shopperMoved of [false, true]) {
    await t.test(shopperMoved ? "shopper changed pages" : "same native sample visit", async () => {
      const fitting = "/products/fitting";
      const sample = "/products/sample";
      const source = `${origin}${fitting}?variant=315&roman=true#measure`;
      let main = {};
      const calls = [];
      const { executor, location, document } = setup(async (name, args, _signal, options) => {
        calls.push([name, plain(args), plain(options ?? {})]);
        if (name === "add_sample_to_cart")
          return { status: "added", addedSample: { productPath: sample, title: "Sample" }, message: "Sample added." };
        location.href = new URL(args.path, origin).href;
        main = {};
        return { status: "navigated", url: location.href, pending: false };
      });
      document.querySelector = (selector) => selector === "app-provider > main#main" ? main : null;
      location.href = source;
      await executor.execute("navigate", { path: sample });
      await executor.execute("add_sample_to_cart", { productPath: sample });
      const command = { path: fitting, returnFromSample: sample };
      if (shopperMoved) {
        location.href = `${origin}/products/new-choice`;
        await assert.rejects(executor.execute("navigate", command), /cannot be safely restored/);
        assert.equal(calls.length, 2);
        assert.equal(location.href, `${origin}/products/new-choice`);
      } else {
        const result = await executor.execute("navigate", command);
        assert.equal(result.path, fitting);
        assert.equal(location.href, source);
        assert.deepEqual(calls[2], ["navigate", { path: `${fitting}?variant=315&roman=true#measure` }, {
          navigationSource: "model", sampleReturnFrom: `${origin}${sample}`,
        }]);
        await assert.rejects(executor.execute("navigate", command), /cannot be safely restored/);
        assert.equal(calls.length, 3);
      }
    });
  }
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup(execute) {
  const module = { exports: {} };
  const warnings = [];
  const location = { origin, href: `${origin}/` };
  const document = { title: "Storefront", querySelector: () => null };
  const clock = { now: Date.now() };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    window: { location },
    document,
    URL,
    Intl,
    TextEncoder,
    AbortController,
    DOMException,
    Date: class extends Date {
      static now() {
        return clock.now;
      }
    },
    console: { warn: (...args) => warnings.push(args) },
  });
  const calls = [];
  const executor = module.exports.createStorefrontExecutor({
    execute: async (name, args, ...options) => {
      calls.push([name, args]);
      const result = await execute(name, args, ...options);
      if (!["search_products", "get_product", "lookup_catalog"].includes(name))
        return result;
      if (name !== "search_products" || result.queries)
        return { messages: [], ...result };
      return {
        messages: [],
        ...result,
        queries: args.queries.map((query) => ({
          query,
          status: "succeeded",
          productIds: result.products.map(({ id }) => id),
        })),
      };
    },
  });
  return { executor, calls, warnings, location, clock, document };
}

test("rejected product data logs the failing field without dumping the catalog", async () => {
  const { executor, warnings } = setup(async () => ({
    products: [{ ...product, description: "", url: "https://private.example/products/shade" }], messages: [], queries: [{ query: "shade", status: "succeeded", productIds: [product.id] }],
  }));
  await assert.rejects(
    executor.execute("search_products", { queries: ["shade"] }),
    /products\[0\]\.url expected/,
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], "[Roman] Catalog response rejected.");
  assert.equal(warnings[0][1].tool, "search_products");
  assert.match(warnings[0][1].reason, /products\[0\]\.url expected/);
  assert.doesNotMatch(JSON.stringify(warnings), /private\.example|Live shade/);
});

test("model catalog tools share serial execution and always fetch fresh projections", async () => {
  const gate = deferred();
  let count = 0;
  const { executor, calls } = setup(async () => {
    count++;
    if (count === 1) return gate.promise;
    return { products: [{ ...product, title: `Current shade ${count}` }] };
  });
  const search = executor.execute("search_products", { queries: [" no drill "] });
  const lookup = executor.execute("lookup_catalog", { ids: [product.id] });
  await flush();
  assert.deepEqual(plain(calls), [["search_products", { queries: ["no drill"] }]]);
  gate.resolve({ products: [product] });
  assert.deepEqual(plain(await search), {
    products: [
      {
        id: product.id,
        title: product.title,
        description: "",
        url: product.url,
      },
    ],
    messages: [],
    queries: [{query:"no drill",status:"succeeded",productIds:[product.id]}],
  });
  assert.equal((await lookup).products[0].title, "Current shade 2");
  assert.equal(
    (await executor.execute("lookup_catalog", { ids: [product.id] }))
      .products[0].title,
    "Current shade 3",
  );
  assert.equal(
    calls.length,
    3,
    "a later lookup does not reuse cached products",
  );
});

test("display hydration reuses a pending search and concurrent card lookups without exposing mutable cache data", async () => {
  const gate = deferred();
  const { executor, calls } = setup(() => gate.promise);
  const search = executor.execute("search_products", { queries: ["shade"] });
  const first = executor.loadProducts([product.id]);
  const second = executor.loadProducts([product.id]);
  gate.resolve({
    products: [{ ...product, collectionTitles: ["No Drill Pleated Blinds"] }],
    messages: [{ type: "warning", text: "Starting price only." }],
  });
  const modelResult = await search;
  modelResult.products[0].title = "Changed outside the cache";
  modelResult.products[0].collectionTitles[0] = "Changed outside the cache";
  const firstCards = await first;
  firstCards.products[0].title = "Changed by one carousel";
  firstCards.products[0].collectionTitles.push("Changed by one carousel");
  firstCards.messages[0].text = "Changed warning";
  const secondCards = await second;
  assert.equal(secondCards.products[0].title, product.title);
  assert.deepEqual(plain(secondCards.products[0].collectionTitles), ["No Drill Pleated Blinds"]);
  const preview = executor.getCachedProducts([product.id]);
  preview[0].collectionTitles.length = 0;
  assert.deepEqual(plain(executor.getCachedProducts([product.id])[0].collectionTitles), ["No Drill Pleated Blinds"]);
  assert.equal(secondCards.messages[0].text, "Starting price only.");
  assert.equal(calls.length, 1, "two carousels reuse the one real search");
});

test("synchronous display previews expose only fresh requested products without calls, mutation or TTL renewal", async () => {
  const other = {
    ...product,
    id: "gid://shopify/Product/456",
    title: "Other shade",
  };
  const ctx = setup(async () => ({ products: [product, other] }));
  assert.deepEqual(plain(ctx.executor.getCachedProducts([product.id])), []);
  assert.equal(ctx.calls.length, 0);
  await ctx.executor.execute("search_products", { queries: ["shade"] });
  const selected = ctx.executor.getCachedProducts([
    other.id,
    product.id,
    other.id,
  ]);
  assert.deepEqual(plain(selected.map(({ id }) => id)), [other.id, product.id]);
  selected[0].title = "Modified by a card";
  assert.equal(ctx.executor.getCachedProducts([other.id])[0].title, other.title);
  ctx.clock.now += 59_999;
  assert.equal(ctx.executor.getCachedProducts([product.id]).length, 1);
  ctx.location.origin = "https://another-store.example";
  assert.deepEqual(plain(ctx.executor.getCachedProducts([product.id])), []);
  ctx.location.origin = origin;
  ctx.clock.now++;
  assert.deepEqual(plain(ctx.executor.getCachedProducts([product.id])), []);
  assert.equal(
    ctx.calls.length,
    1,
    "Preview reads never fetch or renew a cached entry",
  );
  await ctx.executor.execute("search_products", { queries: ["shade"] });
  ctx.executor.dispose();
  assert.deepEqual(plain(ctx.executor.getCachedProducts([product.id])), []);
});

test("display hydration fetches only missing IDs and preserves requested order without duplicate or unrelated cards", async () => {
  const other = {
    ...product,
    id: "gid://shopify/Product/456",
    title: "Other shade",
  };
  const unrelated = { ...product, id: "gid://shopify/Product/999" };
  const absent = "gid://shopify/Product/789";
  let count = 0;
  const { executor, calls } = setup(async () => ({
    products: ++count === 1 ? [product] : [unrelated, other],
    messages: [{ type: "warning", text: "Starting price only." }],
  }));
  await executor.execute("search_products", { queries: ["shade"] });
  const cards = await executor.loadProducts([
    other.id,
    product.id,
    other.id,
    absent,
  ]);
  assert.deepEqual(plain(calls[1]), [
    "lookup_catalog",
    { ids: [other.id, absent] },
  ]);
  assert.deepEqual(plain(cards.products.map((item) => item.id)), [
    other.id,
    product.id,
  ]);
  assert.deepEqual(plain(cards.messages), [
    { type: "warning", text: "Starting price only." },
  ]);
});

test("cached cards render while unrelated network work is pending and expire without renewal on read", async () => {
  const gate = deferred();
  let count = 0;
  const { executor, calls, clock } = setup(async () => {
    if (++count === 2) return gate.promise;
    return { products: [{ ...product, title: `Shade ${count}` }] };
  });
  await executor.execute("search_products", { queries: ["shade"] });
  clock.now += 59_999;
  const working = executor.execute("search_products", { queries: ["other"] });
  assert.equal(
    (await executor.loadProducts([product.id])).products[0].title,
    "Shade 1",
  );
  assert.equal(
    calls.length,
    2,
    "cached cards do not wait for the unrelated lookup",
  );
  gate.resolve({ products: [] });
  await working;
  clock.now++;
  assert.equal(
    (await executor.loadProducts([product.id])).products[0].title,
    "Shade 3",
  );
  assert.deepEqual(plain(calls[2]), ["lookup_catalog", { ids: [product.id] }]);
});

test("the display cache evicts older products after sixty entries", async () => {
  let page = 0;
  const products = Array.from({ length: 70 }, (_, index) => ({
    ...product,
    id: `gid://shopify/Product/${index + 1}`,
  }));
  const { executor, calls } = setup(async (name) => ({
    products:
      name === "search_products"
        ? products.slice(page++ * 10, page * 10)
        : [products[0]],
  }));
  for (let index = 0; index < 7; index++)
    await executor.execute("search_products", { queries: [`page ${index}`] });
  assert.equal(
    (await executor.loadProducts([products[10].id, products[69].id])).products
      .length,
    2,
  );
  assert.equal(calls.length, 7);
  await executor.loadProducts([products[0].id]);
  assert.equal(calls.length, 8, "the oldest evicted product is fetched again");
});

test("fresh tool failures and missing products never fall back to older display data", async () => {
  let count = 0;
  const { executor, calls } = setup(async () => {
    if (++count === 1) return { products: [product] };
    if (count === 2) throw new Error("Shopify unavailable");
    return { products: [] };
  });
  await executor.execute("search_products", { queries: ["shade"] });
  await assert.rejects(
    executor.execute("get_product", { id: product.id }),
    /Shopify unavailable/,
  );
  assert.deepEqual(plain(await executor.loadProducts([product.id])), {
    products: [],
    messages: [],
  });
  assert.equal(
    calls.length,
    3,
    "a failed targeted refresh evicts older display data",
  );
});

test("display data stays within one storefront runtime and disposal rejects late hydration", async () => {
  const ctx = setup(async () => ({ products: [product] }));
  await ctx.executor.execute("search_products", { queries: ["shade"] });
  ctx.location.origin = "https://another-store.myshopify.com";
  await assert.rejects(
    ctx.executor.loadProducts([product.id]),
    /storefront changed/,
  );
  ctx.location.origin = origin;
  ctx.executor.dispose();
  await assert.rejects(ctx.executor.loadProducts([product.id]), /removed/);

  const gate = deferred();
  const fresh = setup(() => gate.promise);
  const hydration = fresh.executor.loadProducts([product.id]);
  const rejected = assert.rejects(hydration, /removed/);
  await flush();
  fresh.executor.dispose();
  gate.resolve({ products: [product] });
  await rejected;
  assert.equal(
    fresh.calls.length,
    1,
    "a new runtime cannot reuse the old cache",
  );
});

test("card hydration rejects duplicate or malformed projected products", async () => {
  for (const products of [
    [product, product],
    [{ ...product, url: "https://other.example/products/shade" }],
  ]) {
    const { executor, warnings } = setup(async () => ({ products }));
    await assert.rejects(executor.loadProducts([product.id]), /invalid catalog response/);
    assert.deepEqual(plain(executor.getCachedProducts([product.id])), []);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(JSON.stringify(warnings), /other\.example/);
  }
});

test("the queue bounds accepted lookups and releases capacity after completion", async () => {
  const gate = deferred();
  let count = 0;
  const { executor, calls } = setup(async () => {
    if (++count === 1) await gate.promise;
    return { products: [] };
  });
  const pending = Array.from({ length: 12 }, () =>
    executor.execute("search_products", { queries: ["shade"] }),
  );
  await assert.rejects(
    executor.execute("search_products", { queries: ["overflow"] }),
    /wait for the current storefront tools/,
  );
  assert.equal(calls.length, 1);
  gate.resolve();
  await Promise.all(pending);
  assert.equal(calls.length, 12);
  await executor.execute("search_products", { queries: ["after completion"] });
  assert.equal(calls.length, 13);
});

test("one failed lookup is not replayed and does not poison later queued work", async () => {
  const gate = deferred();
  let count = 0;
  const { executor, calls } = setup(async () => {
    if (++count === 1) return gate.promise;
    return { products: [product] };
  });
  const first = executor.execute("search_products", { queries: ["shade"] });
  const rejected = assert.rejects(first, /catalog unavailable/);
  const next = executor.execute("get_product", { id: product.id });
  gate.reject(new Error("catalog unavailable"));
  await rejected;
  assert.equal((await next).products[0].id, product.id);
  assert.deepEqual(
    calls.map(([name]) => name),
    ["search_products", "get_product"],
  );
});

test("guide reads stay fresh, preserve the requested product and use no catalog normalization", async () => {
  const guide = {
    kind: "measuring",
    url: `${origin}/cdn/shop/files/measuring.pdf?v=1`,
  };
  let reads = 0;
  const { executor, calls } = setup(async (name) => {
    assert.equal(name, "get_product_guides");
    reads++;
    return reads === 1
      ? { status: "found", productPath: "/products/shade", guides: [guide] }
      : { status: "unavailable", productPath: "/products/shade", guides: [] };
  });
  assert.deepEqual(
    plain(
      await executor.execute("get_product_guides", {
        productPath: "/products/shade",
      }),
    ),
    { status: "found", productPath: "/products/shade", guides: [guide] },
  );
  assert.deepEqual(
    plain(
      await executor.execute("get_product_guides", {
        productPath: "/products/shade",
      }),
    ),
    { status: "unavailable", productPath: "/products/shade", guides: [] },
  );
  assert.deepEqual(plain(calls), [
    ["get_product_guides", { productPath: "/products/shade" }],
    ["get_product_guides", { productPath: "/products/shade" }],
  ]);
});

test("guide results reject a different product, unsafe URL or unrequested fields", async () => {
  for (const result of [
    { status: "unavailable", productPath: "/products/other", guides: [] },
    {
      status: "found",
      productPath: "/products/shade",
      guides: [{ kind: "fitting", url: "https://evil.example/fitting.pdf" }],
    },
    {
      status: "unavailable",
      productPath: "/products/shade",
      guides: [],
      instructions: "Invented fitting advice",
    },
  ]) {
    const { executor } = setup(async () => result);
    await assert.rejects(
      executor.execute("get_product_guides", {
        productPath: "/products/shade",
      }),
    );
  }
});

test("guide-library and support reads share the foreground queue without caching or catalog normalization", async () => {
  const gate = deferred();
  const support = {
    status: "found",
    phone: "01234 567890",
    hours: "Monday to Friday, 9am to 5pm",
  };
  const { executor, calls } = setup(async (name) => {
    if (name === "discover_guides") {
      await gate.promise;
      return libraryResult;
    }
    assert.equal(name, "get_store_support");
    return support;
  });
  const reading = executor.execute("discover_guides", { library: "blinds" });
  const contacting = executor.execute("get_store_support", {});
  await flush();
  assert.deepEqual(plain(calls), [["discover_guides", { library: "blinds" }]]);
  gate.resolve();
  assert.deepEqual(plain(await reading), libraryResult);
  assert.deepEqual(plain(await contacting), support);
  await executor.execute("discover_guides", { library: "blinds" });
  await executor.execute("get_store_support", {});
  assert.deepEqual(plain(calls), [
    ["discover_guides", { library: "blinds" }],
    ["get_store_support", {}],
    ["discover_guides", { library: "blinds" }],
    ["get_store_support", {}],
  ]);
});

test("library and support dispatch validates requests and rejects mismatched or unsafe results", async () => {
  const rejected = setup(async () =>
    assert.fail("Invalid input reached the browser"),
  );
  assert.throws(() =>
    rejected.executor.execute("discover_guides", { library: "other" }),
  );
  assert.throws(() =>
    rejected.executor.execute("get_store_support", { shop: "other" }),
  );
  assert.equal(rejected.calls.length, 0);
  for (const [name, args, result] of [
    [
      "discover_guides",
      { library: "blinds" },
      {
        ...libraryResult,
        library: "curtains",
        pagePath: "/pages/measuring-curtains",
      },
    ],
    [
      "discover_guides",
      { library: "blinds" },
      { ...libraryResult, pagePath: "/pages/unrelated" },
    ],
    [
      "get_store_support",
      {},
      { status: "found", contactUrl: "javascript:alert(1)" },
    ],
    ["get_store_support", {}, { status: "unavailable", phone: "01234 567890" }],
  ]) {
    const { executor } = setup(async () => result);
    await assert.rejects(executor.execute(name, args));
  }
});

for (const [name, args, result] of [
  ["discover_guides", { library: "blinds" }, libraryResult],
  ["get_store_support", {}, { status: "unavailable" }],
]) {
  test(`${name} rejects a result after its storefront origin changes`, async () => {
    const gate = deferred();
    const ctx = setup(() => gate.promise);
    const reading = ctx.executor.execute(name, args);
    await flush();
    ctx.location.origin = "https://other.example";
    gate.resolve(result);
    await assert.rejects(reading, /storefront changed/);
    assert.equal(ctx.calls.length, 1);
  });

  test(`${name} aborts without publishing or retrying its late result`, async () => {
    const gate = deferred();
    let browserSignal;
    const ctx = setup((_name, _args, signal) => {
      browserSignal = signal;
      return gate.promise;
    });
    const controller = new AbortController();
    const reading = ctx.executor.execute(name, args, controller.signal);
    const rejected = assert.rejects(reading, /abort/i);
    await flush();
    controller.abort();
    assert.equal(browserSignal.aborted, true);
    gate.resolve(result);
    await rejected;
    assert.equal(ctx.calls.length, 1);
  });
}

test("only validated catalog tools reach the shared browser tool owner", async () => {
  const { executor, calls } = setup(async () => ({ products: [] }));
  for (const [name, args] of [
    ["search_products", { queries: ["shade"], shop: "other" }],
    ["lookup_catalog", { ids: [] }],
  ]) {
    assert.throws(() => executor.execute(name, args), /not supported/);
  }
  await executor.execute("lookup_catalog", { ids: [product.id, product.id] });
  assert.deepEqual(plain(calls), [["lookup_catalog", { ids: [product.id] }]]);
});

test("disposal rejects late results and queued calls without dispatching more browser work", async () => {
  const gate = deferred();
  const { executor, calls } = setup(() => gate.promise);
  const first = executor.execute("search_products", { queries: ["shade"] });
  const second = executor.execute("lookup_catalog", { ids: [product.id] });
  const rejectedFirst = assert.rejects(first, /removed/);
  const rejectedSecond = assert.rejects(second, /removed/);
  await flush();
  assert.equal(calls.length, 1);
  executor.dispose();
  await assert.rejects(
    executor.execute("get_product", { id: product.id }),
    /wait for the current storefront tools/,
  );
  gate.resolve({ products: [product] });
  await Promise.all([rejectedFirst, rejectedSecond]);
  assert.equal(calls.length, 1);
});

test("navigation uses the existing owner and reports its completed current path without catalog parsing", async () => {
  const ctx = setup(async () => {
    ctx.location.href = `${origin}/products/redirected?variant=123#measure`;
    ctx.document.querySelector = () => ({
      textContent: "  Redirected\nblind  ",
    });
    return { status: "navigated", url: ctx.location.href, pending: false };
  });
  const result = await ctx.executor.execute("navigate", {
    path: "/products/shade?variant=123#measure",
  });
  assert.deepEqual(plain(ctx.calls), [
    ["navigate", { path: "/products/shade?variant=123#measure" }],
  ]);
  assert.deepEqual(plain(result), {
    status: "navigated",
    path: "/products/redirected?variant=123#measure",
    title: "Redirected blind",
    actions: { sampleAvailable: false },
  });
  assert.deepEqual(ctx.warnings, []);
});

test("navigation title falls back to the document title then the public pathname", async () => {
  const ctx = setup(async () => ({
    status: "navigated",
    url: ctx.location.href,
    pending: false,
  }));
  ctx.document.querySelector = () => ({ textContent: "\u0000\u0001\u0007" });
  assert.equal(
    (await ctx.executor.execute("navigate", { path: "/" })).title,
    "Storefront",
  );
  ctx.document.title = "";
  assert.equal(
    (await ctx.executor.execute("navigate", { path: "/" })).title,
    "/",
  );
});

test("cart handoff confirmation requires the exact selected product destination and live page", async (t) => {
  const productPath = "/products/shade";
  const url = `${origin}/en-gb${productPath}?preview_theme_id=123`;
  const title = "Live shade";

  function arrive({ href = url, productTemplate = true, mainPresent = true } = {}) {
    const ctx = setup(() => assert.fail("Confirmation must not reexecute navigation"));
    Object.assign(ctx.location, {
      href,
      pathname: new URL(href).pathname,
      origin: new URL(href).origin,
    });
    const primaryProduct = {
      getAttribute: (name) => name === "product-url" ? productPath : null,
    };
    ctx.document.body = {
      classList: { contains: (name) => productTemplate && name === "template-product" },
    };
    ctx.document.querySelectorAll = (selector) =>
      mainPresent && selector.includes("main-product") ? [primaryProduct] : [];
    ctx.document.querySelector = (selector) => {
      if (selector === "app-provider > main#main")
        return mainPresent ? { querySelectorAll: ctx.document.querySelectorAll } : null;
      return selector === "app-provider > main#main h1" && mainPresent
        ? { textContent: `  ${title}  ` }
        : null;
    };
    return ctx;
  }

  const confirmed = arrive();
  assert.deepEqual(plain(confirmed.executor.confirmCartHandoff(url, productPath)), {
    status: "navigated",
    path: productPath,
    title,
    actions: { sampleAvailable: false },
  });
  assert.deepEqual(confirmed.calls, []);

  for (const [name, arrival, path] of [
    ["changed query on the same product", { href: `${url}&variant=123` }, productPath],
    ["different product on the reported URL", {}, "/products/another-shade"],
    ["not a product template", { productTemplate: false }, productPath],
    ["missing native main", { mainPresent: false }, productPath],
  ]) {
    await t.test(name, () => {
      const ctx = arrive(arrival);
      assert.throws(
        () => ctx.executor.confirmCartHandoff(url, path),
        /selected product page could not be confirmed/,
      );
      assert.deepEqual(ctx.calls, []);
    });
  }

  await t.test("different origin", () => {
    const ctx = arrive({ href: url.replace(origin, "https://different.example") });
    assert.throws(() => ctx.executor.confirmCartHandoff(url, productPath), /storefront changed/);
    assert.deepEqual(ctx.calls, []);
  });
});

test("unsafe model navigation paths never reach the storefront owner", () => {
  const { executor, calls } = setup(() => assert.fail("Must not navigate"));
  for (const path of [
    "",
    "//other.example/cart",
    "https://other.example/cart",
    "/\\other.example",
    "/cart\n",
    "/" + "x".repeat(2048),
  ])
    assert.throws(
      () => executor.execute("navigate", { path }),
      /current-storefront path/,
    );
  assert.deepEqual(calls, []);
});

test("handoff, cancellation, stale URLs and pending navigation never report successful completion", async () => {
  for (const raw of [
    { status: "handed_off", url: `${origin}/`, pending: false },
    { status: "cancelled", url: `${origin}/`, pending: false },
    { status: "failed", url: `${origin}/`, pending: false },
    { status: "navigated", url: `${origin}/`, pending: true },
    { status: "navigated", url: `${origin}/other`, pending: false },
    { status: "navigated", url: "https://other.example/cart", pending: false },
    { status: "navigated", url: "invalid", pending: false },
  ]) {
    const { executor, calls, warnings } = setup(async () => raw);
    await assert.rejects(
      executor.execute("navigate", { path: "/cart" }),
      /navigation (did not finish|returned an invalid page URL)/,
    );
    assert.equal(calls.length, 1, "navigation is never automatically replayed");
    assert.deepEqual(
      warnings,
      [],
      "navigation failures are not catalog errors",
    );
  }
});

test("ending a queued navigation prevents dispatch after a card lookup releases the executor", async () => {
  const gate = deferred();
  const controller = new AbortController();
  const { executor, calls } = setup(() => gate.promise);
  const lookup = executor.execute("lookup_catalog", { ids: [product.id] });
  const navigation = executor.execute(
    "navigate",
    { path: "/cart" },
    controller.signal,
  );
  const rejected = assert.rejects(navigation, { name: "AbortError" });
  await flush();
  assert.equal(calls.length, 1);
  controller.abort();
  gate.resolve({ products: [] });
  await Promise.all([lookup, rejected]);
  assert.equal(calls.length, 1);
});

test("a completed navigation cannot publish a result after its session is cancelled", async () => {
  const gate = deferred();
  const controller = new AbortController();
  const { executor, calls } = setup((_name, _args, signal) => {
    assert.equal(signal.aborted, false);
    controller.signal.addEventListener("abort", () =>
      assert.equal(signal.aborted, true),
    );
    return gate.promise;
  });
  const navigation = executor.execute(
    "navigate",
    { path: "/" },
    controller.signal,
  );
  const rejected = assert.rejects(navigation, { name: "AbortError" });
  await flush();
  controller.abort();
  gate.resolve({ status: "navigated", url: `${origin}/`, pending: false });
  await rejected;
  assert.equal(calls.length, 1);
});

test("twenty historical carousels cannot reject or delay a foreground tool behind display reads", async () => {
  let running = 0;
  let maximum = 0;
  let firstSignal;
  const { executor, calls } = setup(async (name, _args, signal) => {
    running++;
    maximum = Math.max(maximum, running);
    try {
      if (name === "lookup_catalog" && !firstSignal) {
        firstSignal = signal;
        await new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      }
      return { products: [product] };
    } finally {
      running--;
    }
  });
  const cards = Array.from({ length: 20 }, () =>
    executor.loadProducts([product.id]),
  );
  await flush();
  const foreground = executor.execute("search_products", { queries: ["shade"] });
  assert.equal(firstSignal.aborted, true);
  assert.equal((await foreground).products[0].id, product.id);
  const results = await Promise.all(cards);
  assert.equal(results.length, 20);
  assert.ok(results.every((value) => value.products[0].id === product.id));
  assert.deepEqual(
    calls.map(([name]) => name),
    ["lookup_catalog", "search_products"],
  );
  assert.equal(
    maximum,
    1,
    "The cancelled physical request settles before foreground dispatch",
  );
});

test("obsolete active and queued card requests cancel without blocking later work", async () => {
  let first = true;
  const { executor, calls } = setup(async (_name, _args, signal) => {
    if (first) {
      first = false;
      await new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    }
    return { products: [product] };
  });
  const active = new AbortController();
  const queued = new AbortController();
  const firstResult = executor.loadProducts([product.id], active.signal);
  const secondResult = executor.loadProducts([product.id], queued.signal);
  const rejected = [
    assert.rejects(firstResult, { name: "AbortError" }),
    assert.rejects(secondResult, { name: "AbortError" }),
  ];
  await flush();
  queued.abort();
  active.abort();
  await Promise.all(rejected);
  await executor.execute("search_products", { queries: ["shade"] });
  assert.equal(calls.length, 2);
});

test("model navigation carries its restricted source through the storefront owner", async () => {
  const { executor } = setup(async (name, _args, _signal, options) => {
    assert.equal(name, "navigate");
    assert.deepEqual(plain(options), { navigationSource: "model" });
    return { status: "navigated", url: `${origin}/`, pending: false };
  });
  assert.equal(
    (await executor.execute("navigate", { path: "/" })).status,
    "navigated",
  );
});


test("show_view switches only Roman's view and validates its acknowledgement", async () => {
  for (const view of ["chat", "cart", "gallery"]) {
    const ctx = setup(async (name, args) => {
      assert.equal(name, "show_view");
      return { status: "shown", view: args.view };
    });
    assert.deepEqual(plain(await ctx.executor.execute("show_view", { view })), { status: "shown", view });
    assert.deepEqual(plain(ctx.calls), [["show_view", { view }]]);
    assert.equal(ctx.location.href, origin + "/");
    ctx.executor.dispose();
  }
  for (const input of [{ view: "checkout" }, { path: "/cart" }, { view: "cart", path: "/cart" }]) {
    const ctx = setup(() => assert.fail("Invalid view must not reach tools"));
    await assert.rejects(async () => ctx.executor.execute("show_view", input));
    assert.deepEqual(ctx.calls, []);
    ctx.executor.dispose();
  }
  const mismatch = setup(async () => ({ status: "shown", view: "gallery" }));
  await assert.rejects(mismatch.executor.execute("show_view", { view: "cart" }), /different Roman view/);
  mismatch.executor.dispose();
});

test('checkout validates empty arguments and acknowledges only opened or blocked through the queued executor', async()=>{
 for(const status of ['opened','blocked']){
 const ctx=setup(async(name,args)=>{assert.equal(name,'open_checkout');assert.deepEqual(plain(args),{});return{status}});
 assert.deepEqual(plain(await ctx.executor.execute('open_checkout',{})),{status});assert.equal(ctx.location.href,origin+'/');ctx.executor.dispose();
 }
 for(const input of [{url:'https://other.example'},null,[]]){
 const ctx=setup(()=>assert.fail('Invalid checkout must not execute'));await assert.rejects(async()=>ctx.executor.execute('open_checkout',input));ctx.executor.dispose();
 }
 for(const result of [{status:'complete'},{status:'opened',url:'https://other.example'},null]){
 const ctx=setup(async()=>result);await assert.rejects(ctx.executor.execute('open_checkout',{}),/handoff was not confirmed/);ctx.executor.dispose();
 }
});

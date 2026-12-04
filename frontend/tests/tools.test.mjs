import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const origin = "https://hd-dev-multi.myshopify.com";
const productOne = "/products/traditional-room-darkening-zebra-shades";
const bundle = await build({
  entryPoints: ["frontend/src/tools/index.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "RomanTools",
  platform: "browser",
});

const cartData = {
  currency: "GBP",
  item_count: 2,
  total_price: 25000,
  token: "CART_TOKEN_SECRET",
  note: "CART_NOTE_SECRET",
  attributes: { customer_email: "CUSTOMER_EMAIL_SECRET" },
  customer: { id: "CUSTOMER_ID_SECRET" },
  items: [
    {
      title: "Room darkening shades",
      quantity: 2,
      variant_id: 12345,
      final_line_price: 25000,
      key: "12345:configured-line",
      properties: { room: "ROOM_NAME_SECRET" },
    },
  ],
};

function cartResponse(data = cartData, options = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json; charset=utf-8" },
    json: async () => data,
    ...options,
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function setup(t, options = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body><main><form><input name="Width" value="25"></form></main><roman-ai-assistant></roman-ai-assistant></body></html>',
    {
      url: options.url ?? `${origin}${productOne}`,
      runScripts: "outside-only",
    },
  );
  const { window } = dom;
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  const host = window.document.querySelector("roman-ai-assistant");
  host.dataset.shop = options.shop ?? "hd-dev-multi.myshopify.com";
  if (options.market) {
    host.dataset.shopifyCountry = options.market.country;
    host.dataset.shopifyLanguage = options.market.language;
  }
  const calls = [];
  const visits = [];
  const timers = new Map();
  let timerId = 0;
  let snapshot = { url: window.location.href, pending: false, error: null };
  window.fetch = (url, request) => {
    calls.push({ url: String(url), ...request });
    return options.fetch?.(url, request) ?? Promise.resolve(cartResponse());
  };
  const originalSetTimeout = window.setTimeout.bind(window);
  const originalClearTimeout = window.clearTimeout.bind(window);
  window.setTimeout = (callback, ms, ...args) => {
    if (![20000, 35000].includes(ms)) return originalSetTimeout(callback, ms, ...args);
    const id = --timerId;
    timers.set(id, callback);
    return id;
  };
  window.clearTimeout = (id) => {
    timers.delete(id);
    originalClearTimeout(id);
  };
  const navigation = {
    getSnapshot: () => snapshot,
    navigate: async (path, signal, navigationOptions) => {
      visits.push(path);
      if (options.navigate)
        snapshot = await options.navigate(path, snapshot, signal, navigationOptions);
      else
        snapshot = {
          ...snapshot,
          url: new window.URL(path, window.location.href).href,
        };
      return snapshot.pending ? "cancelled" : "navigated";
    },
  };
  window.eval(`${bundle.outputFiles[0].text}\nwindow.RomanTools = RomanTools;`);
  const instances = [];
  const measurementCalls = [];
  const measurements =
    options.measurements ??
    (async (name, args) => {
      measurementCalls.push({ name, args: plain(args) });
      return name === "set_measurements"
        ? {
            status: "saved",
            draft: { ...args, updatedAt: "2026-09-15T00:00:00.000Z" },
          }
        : { status: "not_found", productPath: args.productPath };
    });
  const create = () => {
    const instance = window.RomanTools.createAssistantTools(
      host,
      navigation,
      measurements,
      options.showView,
      options.confirmClearCart,
    );
    instances.push(instance);
    return instance;
  };
  const tools = create();
  t.after(() => {
    for (const instance of instances) instance.dispose();
    dom.window.close();
  });
  return {
    window,
    host,
    tools,
    create,
    calls,
    visits,
    measurementCalls,
    timers,
    setPage: (path, extra = {}) => {
      snapshot = {
        ...snapshot,
        ...extra,
        url: new window.URL(path, window.location.href).href,
      };
    },
  };
}

test("tool calls reject malformed arguments and unknown names before requesting or mutating anything", async (t) => {
  const { tools, calls, visits, timers } = setup(t);
  const invalid = [
    ["unknown tool", "invented_tool", {}, /Unknown Roman tool/],
    ["null arguments", "get_cart", null, /Expected an object/],
    ["array arguments", "get_cart", [], /Expected an object/],
    ["primitive arguments", "get_cart", "{}", /Expected an object/],
    ["unexpected cart arguments", "get_cart", { token: "secret" }, /only/],
    ["empty query", "search_products", { queries: ["  "] }, /catalog tool or its arguments/],
    ["non-string query", "search_products", { queries: [42] }, /catalog tool or its arguments/],
    [
      "oversized query",
      "search_products",
      { queries: ["x".repeat(501)] },
      /catalog tool or its arguments/,
    ],
    ["missing product id", "get_product", {}, /catalog tool or its arguments/],
    [
      "extra navigation argument",
      "navigate",
      { path: "/", force: true },
      /only/,
    ],
    ["invalid navigation path", "navigate", { path: 5 }, /path must be/],
    [
      "unexpected cart mutation argument",
      "add_to_cart",
      { variantId: 123 },
      /only/,
    ],
    [
      "zero width",
      "set_measurements",
      { width: 0, height: 100, unit: "cm" },
      /positive numeric/,
    ],
    [
      "negative height",
      "set_measurements",
      { width: 100, height: -1, unit: "cm" },
      /positive numeric/,
    ],
    [
      "numeric string",
      "set_measurements",
      { width: "100", height: 100, unit: "cm" },
      /positive numeric/,
    ],
    [
      "non-finite dimension",
      "set_measurements",
      { width: Infinity, height: 100, unit: "cm" },
      /positive numeric/,
    ],
    [
      "NaN dimension",
      "set_measurements",
      { width: 100, height: NaN, unit: "cm" },
      /positive numeric/,
    ],
    [
      "unknown unit",
      "set_measurements",
      { width: 100, height: 100, unit: "ft" },
      /unit of/,
    ],
  ];
  for (const [name, tool, input, error] of invalid) {
    await t.test(name, async () => {
      await assert.rejects(tools.execute(tool, input), error);
      assert.equal(
        timers.size,
        0,
        "failed calls release their timeout and active slot",
      );
    });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(visits, []);
  assert.deepEqual(plain(await tools.execute("get_measurements", {})), {
    status: "not_found",
    productPath: productOne,
  });
});

test("the single-operation guard encloses parallel catalog reads and keeps other tools serial", async (t) => {
  const pending = [];
  const { tools, calls } = setup(t, {
    fetch: (url, request) =>
      new Promise((resolve, reject) => {
        pending.push(resolve);
        request.signal.addEventListener(
          "abort",
          () => reject(request.signal.reason),
          { once: true },
        );
      }),
  });
  const searching = tools.execute("search_products", {
    queries: ["roller", "roman", "venetian"],
  });
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(({ signal }) => signal)).size, 1);
  await assert.rejects(
    tools.execute("get_cart", {}),
    /Another tool is still running/,
  );
  await assert.rejects(
    tools.execute("search_products", { queries: ["more"] }),
    /Another tool is still running/,
  );
  const emptySearch = () => Response.json({ data: { search: { nodes: [] } } });
  pending.forEach((resolve) => resolve(emptySearch()));
  const result = await searching;
  assert.equal(result.queries.length, 3);
  assert.ok(result.queries.every(({ status }) => status === "succeeded"));
  const next = tools.execute("search_products", { queries: ["next"] });
  pending.at(-1)(emptySearch());
  assert.equal((await next).queries[0].query, "next");
});

test("catalog lookup and cart mutation arguments are validated before any request", async (t) => {
  const { tools, calls, timers } = setup(t);
  const rejectedCatalog = /catalog tool or its arguments/;
  for (const [name, tool, input, expected] of [
    [
      "missing lookup IDs",
      "lookup_catalog",
      {},
      rejectedCatalog,
    ],
    [
      "lookup scalar",
      "lookup_catalog",
      { ids: "gid://shopify/Product/1" },
      rejectedCatalog,
    ],
    [
      "lookup numeric ID",
      "lookup_catalog",
      { ids: [1] },
      rejectedCatalog,
    ],
    ["empty lookup", "lookup_catalog", { ids: [] }, rejectedCatalog],
    [
      "oversized lookup",
      "lookup_catalog",
      {
        ids: Array.from(
          { length: 11 },
          (_, i) => `gid://shopify/Product/${i + 1}`,
        ),
      },
      rejectedCatalog,
    ],
    [
      "non-product GID",
      "lookup_catalog",
      { ids: ["gid://shopify/Customer/1"] },
      rejectedCatalog,
    ],
    [
      "mixed invalid lookup",
      "lookup_catalog",
      { ids: ["gid://shopify/Product/1", "/products/blind"] },
      rejectedCatalog,
    ],
    [
      "extra lookup argument",
      "lookup_catalog",
      { ids: ["gid://shopify/Product/1"], queries: ["blind"] },
      rejectedCatalog,
    ],
    ["missing removal key", "remove_from_cart", {}, /Unexpected cart fields/],
    [
      "blank removal key",
      "remove_from_cart",
      { lineKeys: ["   "] },
      /current cart lineKeys/,
    ],
    [
      "numeric removal key",
      "remove_from_cart",
      { lineKeys: [123] },
      /current cart lineKeys/,
    ],
    [
      "extra removal argument",
      "remove_from_cart",
      { lineKeys: ["123:line"], quantity: 0 },
      /Unexpected cart fields/,
    ],
    [
      "missing quantity key",
      "set_cart_quantity",
      { quantity: 2 },
      /lineKey must be/,
    ],
    ["extra clear argument", "clear_cart", { force: true }, /only/],
    ["unsupported mutation name", "clearCart", {}, /Unknown Roman tool/],
  ]) {
    await t.test(name, async () => {
      await assert.rejects(tools.execute(tool, input), expected);
      assert.equal(timers.size, 0);
    });
  }
  for (const quantity of [
    undefined,
    0,
    -1,
    1.5,
    NaN,
    "2",
    Number.MAX_SAFE_INTEGER + 1,
    Infinity,
  ]) {
    await assert.rejects(
      tools.execute("set_cart_quantity", { lineKey: "123:line", quantity }),
      /positive whole-number quantity/,
    );
  }
  assert.deepEqual(calls, []);
});

test("storefront catalog tools dispatch through the real GraphQL client with market context", async (t) => {
  const id = "gid://shopify/Product/123";
  const variantId = "gid://shopify/ProductVariant/456";
  const product = {
    __typename: "Product",
    id,
    handle: "roman-blind",
    title: "Roman blind",
    description: "",
    onlineStoreUrl: "https://canonical.example/products/roman-blind",
    collections: { nodes: [] },
    metadata: "INTERNAL_SECRET",
  };
  const variant = { __typename: "ProductVariant", id: variantId, product, image: null };
  const { tools, calls } = setup(t, {
    market: { country: "GB", language: "en-GB" },
    fetch: (_url, request) => {
      const body = JSON.parse(request.body);
      if (body.variables.query)
        return Response.json({ data: { search: { nodes: [product] } } });
      if (body.variables.id)
        return Response.json({ data: { node: product } });
      return Response.json({ data: { nodes: [product, variant] } });
    },
  });
  const results = [
    await tools.execute("search_products", { queries: [" roller "] }),
    await tools.execute("get_product", { id: " " + id }),
    await tools.execute("lookup_catalog", { ids: [id + " ", variantId, id] }),
  ];
  assert.equal(calls.length, 3);
  for (const call of calls)
    assert.equal(call.url, origin + "/api/2026-07/graphql.json");
  assert.deepEqual(calls.map(({ body }) => JSON.parse(body).variables), [
    { query: "roller", country: "GB", language: "EN" },
    { id, country: "GB", language: "EN" },
    { ids: [id, variantId], country: "GB", language: "EN" },
  ]);
  for (const result of results) {
    assert.deepEqual(plain(result.products), [{
      id,
      title: "Roman blind",
      url: origin + "/products/roman-blind",
      description: "",
      collectionTitles: [],
    }]);
    assert.deepEqual(plain(result.messages), []);
    assert.doesNotMatch(JSON.stringify(result), /INTERNAL_SECRET/);
  }
});

test("manual measurements delegate canonical product drafts to the conversation owner without modifying theme inputs", async (t) => {
  const { window, tools, setPage, measurementCalls, calls } = setup(t);
  const before = window.document.querySelector("form").outerHTML;
  setPage("/en-gb/collections/all" + productOne + "/?variant=123#measure");
  const result = await tools.execute("set_measurements", {
    width: 100.5,
    height: 150,
    unit: "cm",
  });
  assert.equal(result.status, "saved");
  assert.deepEqual(measurementCalls[0], {
    name: "set_measurements",
    args: {
      productPath: productOne,
      width: 100.5,
      height: 150,
      unit: "cm",
      kind: "window",
      mount: "unknown",
    },
  });
  await tools.execute("get_measurements", {});
  assert.deepEqual(measurementCalls[1], {
    name: "get_measurements",
    args: { productPath: productOne },
  });
  assert.equal(window.document.querySelector("form").outerHTML, before);
  assert.deepEqual(calls, []);
});

test("measurement tools reject non-product pages and propagate persistence failures without pretending to save", async (t) => {
  const { tools, setPage } = setup(t, {
    measurements: async () => {
      throw new Error("Storage unavailable");
    },
  });
  setPage("/collections/all");
  await assert.rejects(tools.execute("get_measurements", {}), /Open a product/);
  setPage(productOne);
  await assert.rejects(
    tools.execute("set_measurements", { width: 100, height: 200, unit: "mm" }),
    /Storage unavailable/,
  );
});

test("cart reads use the locale-aware same-origin endpoint and return only useful non-sensitive fields", async (t) => {
  const { window, tools, calls } = setup(t);
  window.Shopify = { routes: { root: "/en-gb/" } };
  const result = await tools.execute("get_cart", {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${origin}/en-gb/cart.js`);
  assert.equal(calls[0].credentials, "same-origin");
  assert.equal(calls[0].cache, "no-store");
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].headers.Accept, "application/json");
  assert.equal(calls[0].signal.aborted, false);
  assert.deepEqual(plain(result), {
    currency: "GBP",
    itemCount: 2,
    totalPriceMinorUnits: 25000,
    items: [
      {
        title: "Room darkening shades",
        variantId: 12345,
        lineKey: "12345:configured-line",
        quantity: 2,
        linePriceMinorUnits: 25000,
      },
    ],
  });
  assert.doesNotMatch(
    JSON.stringify(result),
    /SECRET|token|attributes|properties|customer|note/,
  );

  delete window.Shopify;
  await tools.execute("get_cart", {});
  assert.equal(calls[1].url, `${origin}/cart.js`);
});

test("cart reads parse real JSON bodies served with Shopify JavaScript or JSON MIME types", async (t) => {
  for (const contentType of [
    "text/javascript; charset=utf-8",
    "application/javascript",
    "application/json",
  ]) {
    await t.test(contentType, async (t) => {
      const { tools } = setup(t, {
        fetch: () =>
          new Response(JSON.stringify(cartData), {
            headers: { "Content-Type": contentType },
          }),
      });
      const result = await tools.execute("get_cart", {});
      assert.deepEqual(plain(result), {
        currency: "GBP",
        itemCount: 2,
        totalPriceMinorUnits: 25000,
        items: [
          {
            title: "Room darkening shades",
            variantId: 12345,
            lineKey: "12345:configured-line",
            quantity: 2,
            linePriceMinorUnits: 25000,
          },
        ],
      });
      assert.doesNotMatch(
        JSON.stringify(result),
        /SECRET|token|attributes|properties|customer|note/,
      );
    });
  }
});

test("malformed JSON and executable JavaScript cart bodies are rejected without execution or body disclosure", async (t) => {
  for (const [name, contentType, body, expected] of [
    [
      "malformed JSON",
      "application/json",
      '{"RAW_BODY_SECRET":',
      /invalid cart JSON/,
    ],
    [
      "JavaScript source",
      "text/javascript",
      'window.cartScriptExecuted = "RAW_BODY_SECRET";',
      /invalid cart JSON/,
    ],
    [
      "wrong JSON shape",
      "application/javascript",
      '{"debug":"RAW_BODY_SECRET"}',
      /invalid cart data/,
    ],
  ]) {
    await t.test(name, async (t) => {
      const { window, tools, timers } = setup(t, {
        fetch: () =>
          new Response(body, { headers: { "Content-Type": contentType } }),
      });
      await assert.rejects(tools.execute("get_cart", {}), (error) => {
        assert.match(error.message, expected);
        assert.doesNotMatch(
          error.message,
          /RAW_BODY_SECRET|cartScriptExecuted/,
        );
        return true;
      });
      assert.equal(window.cartScriptExecuted, undefined);
      assert.equal(timers.size, 0);
    });
  }
});

test("cancellation during real cart JSON parsing keeps the abort reason for valid and malformed bodies", async (t) => {
  for (const malformed of [false, true]) {
    await t.test(malformed ? "malformed body" : "valid body", async (t) => {
      let streamController;
      let markReading;
      const reading = new Promise((resolve) => {
        markReading = resolve;
      });
      const response = new Response(
        new ReadableStream({
          start(controller) {
            streamController = controller;
          },
        }),
        { headers: { "Content-Type": "text/javascript" } },
      );
      const parse = response.json.bind(response);
      response.json = () => {
        markReading();
        return parse();
      };
      const { tools, calls, timers } = setup(t, { fetch: () => response });
      const pending = tools.execute("get_cart", {});
      await reading;
      tools.dispose();
      const reason = calls[0].signal.reason;
      assert.equal(reason.name, "AbortError");
      streamController.enqueue(
        new TextEncoder().encode(
          malformed ? '{"RAW_BODY_SECRET":' : JSON.stringify(cartData),
        ),
      );
      streamController.close();
      await assert.rejects(pending, (error) => error === reason);
      assert.equal(timers.size, 0);
    });
  }
});

test("invalid cart route roots fail before any request", async (t) => {
  const { window, tools, calls } = setup(t);
  for (const root of [
    "https://example.org/",
    "//example.org/",
    `${origin.replace("https://", "https://user:password@")}/`,
    "/en-gb",
    "/en-gb/?token=secret",
    "/en-gb/#cart",
  ]) {
    window.Shopify = { routes: { root } };
    await assert.rejects(
      tools.execute("get_cart", {}),
      /cart route is invalid/,
    );
  }
  assert.deepEqual(calls, []);
});

test("cart reads reject missing or invalid line keys instead of offering unusable mutation targets", async (t) => {
  for (const key of [undefined, null, "", "   ", 123]) {
    const { tools } = setup(t, {
      fetch: () =>
        cartResponse({ ...cartData, items: [{ ...cartData.items[0], key }] }),
    });
    await assert.rejects(tools.execute("get_cart", {}), /invalid cart item/);
  }
});

test("cart HTTP, login and malformed response errors are surfaced and release the tool slot", async (t) => {
  const cases = [
    [
      "HTTP failure",
      () => cartResponse(undefined, { ok: false, status: 503 }),
      /failed \(503\)/,
    ],
    [
      "login HTML",
      () =>
        new Response(
          "<html><title>Sign in</title><body>LOGIN_BODY_SECRET</body></html>",
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        ),
      /Check your storefront login/,
    ],
    ["missing cart", () => cartResponse(null), /invalid cart data/],
    ["missing totals", () => cartResponse({ items: [] }), /invalid cart data/],
    [
      "invalid line item",
      () => cartResponse({ ...cartData, items: [{ title: "Blind" }] }),
      /invalid cart item/,
    ],
    [
      "network failure",
      () => {
        throw new Error("Connection interrupted");
      },
      /cart request could not be completed/,
    ],
  ];
  for (const [name, fetch, error] of cases) {
    await t.test(name, async (t) => {
      const { tools, timers } = setup(t, { fetch });
      await assert.rejects(tools.execute("get_cart", {}), (cause) => {
        assert.match(cause.message, error);
        assert.doesNotMatch(cause.message, /LOGIN_BODY_SECRET|<html>/);
        return true;
      });
      assert.equal(timers.size, 0);
      assert.equal(
        (await tools.execute("get_measurements", {})).status,
        "not_found",
      );
    });
  }
});

test("live Shopify tools are unavailable in the local preview and on unconfigured stores", async (t) => {
  for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
    await t.test(hostname, async (t) => {
      const { tools, calls } = setup(t, {
        url: `http://${hostname}:5173${productOne}`,
      });
      for (const [name, input] of [
        ["search_products", { queries: ["blind"] }],
        ["get_product", { id: "123" }],
        ["lookup_catalog", { ids: ["gid://shopify/Product/123"] }],
        ["get_cart", {}],
        ["add_to_cart", {}],
        ["remove_from_cart", { lineKeys: ["123:line"] }],
        ["set_cart_quantity", { lineKey: "123:line", quantity: 2 }],
        ["clear_cart", {}],
      ]) {
        await assert.rejects(
          tools.execute(name, input),
          /local preview has no Shopify session/,
        );
      }
      const stored = await tools.execute("set_measurements", {
        width: 100,
        height: 120,
        unit: "cm",
      });
      assert.equal(stored.draft.width, 100);
      assert.deepEqual(calls, []);
    });
  }
  const { tools, calls } = setup(t, { shop: "unrecognized.myshopify.com" });
  await assert.rejects(tools.execute("get_cart", {}), /not configured/);
  assert.deepEqual(calls, []);
});

test("tool execution prevents overlapping actions and disposal aborts the owner without accepting late data", async (t) => {
  let resolveFetch;
  const { tools, calls, timers } = setup(t, {
    fetch: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  });
  const pending = tools.execute("get_cart", {});
  assert.equal(calls.length, 1);
  assert.equal(timers.size, 1);
  await assert.rejects(
    tools.execute("get_cart", {}),
    /Another tool is still running/,
  );
  assert.equal(calls.length, 1);
  tools.dispose();
  assert.equal(calls[0].signal.aborted, true);
  resolveFetch(cartResponse());
  await assert.rejects(pending, (error) => error.name === "AbortError");
  assert.equal(timers.size, 0);
  await assert.rejects(tools.execute("get_measurements", {}), /disposed/);
});

test("cart preparation and native removal use a 35s deadline instead of the generic 20s timeout", async (t) => {
  const first = cartData.items[0];
  const second = {...first, key: "12345:second", quantity: 1, final_line_price: 12500};
  const snapshot = (items) => ({...cartData, items, item_count: items.reduce((sum, item) => sum + item.quantity, 0), total_price: items.reduce((sum, item) => sum + item.final_line_price, 0)});
  let current = snapshot([first, second]);
  const ctx = setup(t, {
    fetch: async () => cartResponse(current),
    confirmClearCart: async () => true,
  });
  const {window} = ctx;
  const ownerTimers = new Map();
  let timerId = 100;
  const setTimeout = window.setTimeout.bind(window);
  const clearTimeout = window.clearTimeout.bind(window);
  window.setTimeout = (callback, delay) => {
    if (![15000, 35000].includes(delay)) return setTimeout(callback, delay);
    ownerTimers.set(++timerId, {callback, delay});
    return timerId;
  };
  window.clearTimeout = (id) => {
    if (!ownerTimers.delete(id)) clearTimeout(id);
  };
  const submitted = [];
  window.customElements.define("app-provider", class extends window.HTMLElement {});
  window.customElements.define("cart-remove-toggle", class extends window.HTMLElement {
    get key() {return this.getAttribute("key");}
    connectedCallback() {
      this.attachShadow({mode: "open"}).innerHTML = "<slot></slot>";
      this.shadowRoot.querySelector("slot").addEventListener("click", () => submitted.push(this));
    }
  });
  const provider = window.document.createElement("app-provider");
  provider.innerHTML = `<main id="main"><cart-remove-toggle key="${first.key}"><button>Remove</button></cart-remove-toggle><cart-remove-toggle key="${second.key}"><button>Remove</button></cart-remove-toggle></main>`;
  window.document.body.append(provider);
  const owners = [...provider.querySelectorAll("cart-remove-toggle")];
  for (const owner of owners) owner.cart = current;
  const settle = (owner, items) => {
    current = snapshot(items);
    for (const candidate of owners) candidate.cart = current;
    owner.dispatchEvent(new window.CustomEvent("cart:updated", {detail: current}));
  };
  const action = ctx.tools.execute("remove_from_cart", {lineKeys: [first.key, second.key]});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(submitted.length, 1);
  assert.equal(ctx.timers.size, 0, "no generic20s cancellation competes with the batch owner");
  assert.ok([...ownerTimers.values()].some(({delay}) => delay === 35000));
  settle(submitted[0], [second]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(submitted.length, 2);
  settle(submitted[1], []);
  assert.equal((await action).status, "updated");
  assert.equal(ownerTimers.size, 0);
  assert.equal(ctx.calls.length, 3, "fresh reads confirm the approved basket and each native removal");
});

test("known removal preflight failures do not navigate to cart or replay the request", async (t) => {
  const ctx = setup(t);
  const result = await ctx.tools.execute("remove_from_cart", {
    lineKeys: [cartData.items[0].key, "missing:line"],
  });
  assert.equal(result.status, "unsupported");
  assert.match(result.message, /No cart change was submitted/);
  assert.equal(ctx.calls.length, 1, "only the fresh baseline read is needed");
  assert.deepEqual(ctx.visits, []);
  assert.equal(ctx.timers.size, 0);
});

test("quantity changes prepare the background cart once and revalidate before a single native write", async (t) => {
  for (const scenario of ["ready", "preview", "missing controls", "stale key", "cancelled", "wrong page"]) {
    await t.test(scenario, async (t) => {
      const ready = scenario === "ready" || scenario === "preview";
      let current = structuredClone(cartData);
      let submissions = 0;
      let completeNavigation;
      const controller = new AbortController();
      const ctx = setup(t, {
        fetch: async () => cartResponse(current),
        navigate: async (path, snapshot, signal, navigationOptions) => {
          assert.equal(path, "/en-gb/cart");
          assert.equal(navigationOptions.source, "model", "Preparation must never fall back to a full-page reload");
          if (scenario === "cancelled") {
            await new Promise((resolve) => { completeNavigation = resolve; });
            signal.throwIfAborted();
          }
          const { window } = ctx;
          if (scenario === "wrong page") return { ...snapshot, url: `${origin}/collections/blinds` };
          window.history.replaceState({}, "", path + (scenario === "preview" ? "?preview_theme_id=123" : ""));
          window.document.dispatchEvent(new window.CustomEvent("roman:navigation"));
          if (scenario === "stale key") current.items[0].key = "replacement-key";
          if (ready) {
            window.customElements.define("app-provider", class extends window.HTMLElement {});
            window.customElements.define("quantity-input", class extends window.HTMLElement {
              get lineItemKey() { return this.getAttribute("key"); }
              connectedCallback() {
                this.addEventListener("change", (event) => {
                  submissions++;
                  current.items[0].quantity = Number(event.target.value);
                  current.item_count = current.items[0].quantity;
                  this.cart = current;
                  this.dispatchEvent(new window.CustomEvent("cart:updated", { detail: current }));
                });
              }
            });
            const provider = window.document.createElement("app-provider");
            provider.innerHTML = `<main id="main"><quantity-input key="${cartData.items[0].key}"><input type="number" min="1" max="10" value="2"></quantity-input></main>`;
            window.document.body.append(provider);
            provider.querySelector("quantity-input").cart = structuredClone(current);
          }
          return { ...snapshot, url: window.location.href };
        },
      });
      ctx.window.Shopify = { routes: { root: "/en-gb/" } };
      const pending = ctx.tools.execute("set_cart_quantity", { lineKey: cartData.items[0].key, quantity: 4 }, controller.signal);
      if (scenario === "cancelled") {
        await new Promise((resolve) => setImmediate(resolve));
        await assert.rejects(ctx.tools.execute("get_cart", {}), /Another tool is still running/);
        controller.abort();
        completeNavigation();
        await assert.rejects(pending, (error) => error.name === "AbortError");
      } else if (scenario === "stale key") {
        await assert.rejects(pending, /no longer exists/);
      } else {
        const result = await pending;
        assert.equal(result.status, ready ? "updated" : "needs_cart_page");
        if (ready) assert.equal(result.cart.items[0].quantity, 4);
      }
      assert.equal(submissions, ready ? 1 : 0);
      assert.deepEqual(ctx.visits, ["/en-gb/cart"]);
      assert.equal(ctx.timers.size, 0);
      assert.ok(ctx.calls.every((call) => !call.method), "Roman uses theme controls, never a raw cart write");
    });
  }
});

test("cart preparation does not override a customer navigation during the initial cart read", async (t) => {
  const ctx = setup(t, {
    fetch: async () => {
      ctx.window.history.replaceState({}, "", "/products/another-blind");
      ctx.setPage("/products/another-blind");
      return cartResponse();
    },
  });
  const result = await ctx.tools.execute("set_cart_quantity", {
    lineKey: cartData.items[0].key,
    quantity: 4,
  });
  assert.equal(result.status, "needs_cart_page");
  assert.match(result.message, /No cart change was submitted/);
  assert.deepEqual(ctx.visits, []);
  assert.equal(ctx.calls.length, 1);
});

test("tool timeout aborts the request and allows a later independent call", async (t) => {
  const { tools, calls, timers } = setup(t, {
    fetch: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  });
  const pending = tools.execute("get_cart", {});
  assert.equal(timers.size, 1);
  const expire = [...timers.values()][0];
  expire();
  await assert.rejects(
    pending,
    /tool timed out.*before retrying a cart action/,
  );
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(timers.size, 0);
  assert.equal(
    (await tools.execute("get_measurements", {})).status,
    "not_found",
  );
});

test("aborting an already-submitted cart action preserves its handed-off outcome", async (t) => {
  for (const outcome of ["dispose", "timeout"]) {
    await t.test(outcome, async (t) => {
      const { window, tools, calls, timers, visits } = setup(t, { confirmClearCart: async () => true });
      window.customElements.define(
        "app-provider",
        class extends window.HTMLElement {},
      );
      window.customElements.define(
        "cart-sections",
        class extends window.HTMLElement {},
      );
      const main = window.document.querySelector("main");
      const provider = window.document.createElement("app-provider");
      main.replaceWith(provider);
      provider.append(main);
      const owner = window.document.createElement("cart-sections");
      owner.cart = cartData;
      main.append(owner);
      let markSubmitted;
      let finishTheme;
      const submitted = new Promise((resolve) => {
        markSubmitted = resolve;
      });
      let submissions = 0;
      owner.clearCart = () => {
        submissions++;
        markSubmitted();
        return new Promise((resolve) => {
          finishTheme = resolve;
        });
      };
      const pending = tools.execute("clear_cart", {});
      await submitted;
      assert.equal(submissions, 1);
      if (outcome === "dispose") tools.dispose();
      else [...timers.values()][0]();
      const result = await pending;
      assert.equal(result.status, "handed_off");
      assert.match(result.message, /check the cart before trying again/i);
      assert.equal(
        result.cart,
        undefined,
        "an unconfirmed mutation must not invent an updated cart",
      );
      assert.equal(calls[0].signal.aborted, true);
      assert.equal(calls.length, 2, "recheck the approved cart before submission");
      assert.equal(submissions, 1);
      assert.equal(timers.size, 0);
      assert.deepEqual(visits, [], "An uncertain submission never triggers background navigation or a replay");
      finishTheme();
    });
  }
});

test("navigation tools delegate to the storefront owner and surface its failures", async (t) => {
  const { tools, visits, setPage, calls } = setup(t, {
    navigate: async (_path, state) => ({
      ...state,
      error: "Navigation must stay on the current storefront.",
    }),
  });
  await assert.rejects(
    tools.execute("navigate", {
      path: " https://other-store.example/products/blind ",
    }),
    /must stay on the current storefront/,
  );
  assert.deepEqual(visits, ["https://other-store.example/products/blind"]);
  setPage(productOne, { pending: true, error: null });
  for (const [name, input] of [
    ["add_to_cart", {}],
    ["remove_from_cart", { lineKeys: ["123:line"] }],
    ["set_cart_quantity", { lineKey: "123:line", quantity: 2 }],
    ["clear_cart", {}],
  ])
    await assert.rejects(
      tools.execute(name, input),
      /Wait for storefront navigation/,
    );
  assert.deepEqual(calls, []);
});

test("pending navigation keeps its own deadline and disposed tools reject late navigation results", async (t) => {
  for (const disposed of [false, true]) {
    await t.test(disposed ? "disposed" : "result returned", async (t) => {
      let finishNavigation;
      const { tools, timers, visits } = setup(t, {
        navigate: () =>
          new Promise((resolve) => {
            finishNavigation = resolve;
          }),
      });
      const pending = tools.execute("navigate", { path: "/cart" });
      assert.deepEqual(visits, ["/cart"]);
      assert.equal(
        timers.size,
        0,
        "the tool must not add a deadline that cannot cancel storefront navigation",
      );
      await assert.rejects(
        tools.execute("get_measurements", {}),
        /Another tool is still running/,
      );
      if (disposed) tools.dispose();
      finishNavigation({ url: `${origin}/cart`, pending: true, error: null });
      if (disposed)
        await assert.rejects(pending, (error) => error.name === "AbortError");
      else
        assert.deepEqual(plain(await pending), {
          status: "cancelled",
          url: `${origin}/cart`,
          pending: true,
        });
      assert.equal(timers.size, 0);
    });
  }
});

test("navigation tools support complete model paths up to 2048 characters", async (t) => {
  const { tools, visits } = setup(t);
  const path = "/search?q=" + "x".repeat(2038);
  assert.equal(path.length, 2048);
  assert.deepEqual(plain(await tools.execute("navigate", { path })), {
    status: "navigated",
    url: origin + path,
    pending: false,
  });
  await assert.rejects(
    tools.execute("navigate", { path: path + "x" }),
    /path must be/,
  );
  assert.deepEqual(visits, [path]);
});

test("ending model navigation aborts the navigator request through the existing tool owner", async (t) => {
  let navigationSignal;
  const { tools, window, visits } = setup(t, {
    navigate: (_path, _state, signal) =>
      new Promise((_resolve, reject) => {
        navigationSignal = signal;
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  });
  const controller = new window.AbortController();
  const pending = tools.execute(
    "navigate",
    { path: "/cart" },
    controller.signal,
  );
  const rejected = assert.rejects(
    pending,
    (error) => error.name === "AbortError",
  );
  controller.abort();
  assert.equal(navigationSignal.aborted, true);
  await rejected;
  assert.deepEqual(visits, ["/cart"]);
  await tools.execute("get_measurements", {});
});

for (const opened of [true, false]) {
  test(`checkout checks the current cart and reports the popup outcome: ${opened}`, async (t) => {
    const views = [];
    const operations = [];
    let currentCart = cartData;
    const ctx = setup(t, {
      fetch: async () => cartResponse(currentCart),
      showView: async (view) => { views.push(view); },
    });
    const tab = {
      set opener(value) { operations.push(["opener", value]); },
      location: { replace(url) { operations.push(["navigate", url]); } },
      close() { operations.push(["close"]); },
    };
    ctx.window.open = (...args) => {
      operations.push(["open", ...args]);
      return opened ? tab : null;
    };

    assert.deepEqual(plain(await ctx.tools.execute("open_checkout", {})), {
      status: opened ? "opened" : "blocked",
    });
    assert.deepEqual(views, ["cart"]);
    const expectedPopup = [["open", "about:blank", "_blank"]];
    if (opened) expectedPopup.push(["opener", null], ["navigate", `${origin}/checkout`]);
    assert.deepEqual(operations, expectedPopup);

    currentCart = { ...cartData, item_count: 0, total_price: 0, items: [] };
    assert.deepEqual(plain(await ctx.tools.execute("open_checkout", {})), { status: "empty" });
    assert.deepEqual(views, ["cart"]);
    assert.deepEqual(operations, expectedPopup);
    assert.deepEqual(ctx.visits, []);
    assert.equal(ctx.window.location.href, origin + productOne);
    assert.equal(ctx.calls.length, 2);
    for (const { url, method = "GET", cache, credentials } of ctx.calls) {
      assert.equal(url, `${origin}/cart.js`);
      assert.equal(method, "GET");
      assert.equal(cache, "no-store");
      assert.equal(credentials, "same-origin");
    }
  });
}

test("checkout leaves Cart and popup untouched when the current cart cannot be verified", async (t) => {
  const { window, tools, calls } = setup(t, {
    fetch: async () => cartResponse({ ...cartData, item_count: 0 }),
    showView: async () => assert.fail("Unverified Cart must not claim a checkout handoff"),
  });
  window.open = () => assert.fail("Unverified Cart must not open a tab");

  assert.deepEqual(plain(await tools.execute("open_checkout", {})), { status: "unavailable" });
  assert.equal(calls.length, 1);
});

test('checkout rejects arbitrary destinations and closes a blank tab if navigation fails', async (t) => {
 const ctx=setup(t,{showView:async()=>{}});let opens=0,closed=0;
 ctx.window.open=()=>{opens++;return{opener:'Roman',location:{replace(){throw Error('navigation denied')}},close(){closed++}}};
 for(const input of [null,[],{url:'https://other.example/checkout'},{path:'/checkout'},{payment:'secret'}])await assert.rejects(ctx.tools.execute('open_checkout',input));
 assert.equal(opens,0);
 await assert.rejects(ctx.tools.execute('open_checkout',{}),/navigation denied/);assert.equal(opens,1);assert.equal(closed,1);
});
test('checkout cannot open a tab after cancellation while changing views', async(t)=>{
 const controller=new AbortController();const ctx=setup(t,{showView:async()=>controller.abort()});ctx.window.open=()=>assert.fail('Cancelled request cannot open a tab');
 await assert.rejects(ctx.tools.execute('open_checkout',{},controller.signal),{name:'AbortError'});
});

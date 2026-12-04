import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["admin/conversations/storefront-turn.server.ts"],
  bundle: true, write: false, platform: "node", format: "cjs",
});
const module = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(module, module.exports);
const { StorefrontTurn, parseStorefrontCall } = module.exports;
const productPath = "/products/shade";
const lineKey = "123:configured";
const cart = {
  currency: "GBP", itemCount: 7, totalPriceMinorUnits: 7000,
  items: [{ lineKey, title: "Shade", variantId: 123, quantity: 7, linePriceMinorUnits: 7000 }],
};
function complete(turn, name, args, outcome) {
  const call = parseStorefrontCall(name, args);
  try {
    const repair = turn.before(call);
    if (repair) return repair;
    if (outcome instanceof Error) throw outcome;
    turn.after(call, outcome);
  } catch (error) {
    turn.failed(name);
    throw error;
  }
}

function configuration(overrides = {}) {
  return {
    status: "available",
    productPath,
    configurationId: "10000000-0000-4000-8000-000000000001",
    controls: [{ id: "c0", label: "Fit", kind: "radio", options: [
      { id: "o0", label: "Exact", selected: true, available: true },
    ] }],
    measurements: { width: 1200, height: 800, unit: "mm", availableUnits: ["mm"] },
    configuredPrice: "£45.00",
    message: "Current native configuration.",
    ...overrides,
  };
}
function readConfiguration(turn, result = configuration()) {
  complete(turn, "get_product_configuration", { productPath: result.productPath }, result);
}
function applyMeasurements(turn, result = { status: "applied", productPath }) {
  complete(turn, "apply_measurements", { productPath }, result);
}

test("a pending product task only restores after a confirmed sample on its own detour", () => {
  const first = "/products/first";
  const second = "/products/second";
  const navigate = (turn, path) => complete(turn, "navigate", { path }, { status: "navigated", path });
  const sample = (turn, path, status = "added") => complete(turn, "add_sample_to_cart",
    { productPath: path }, { status, message: "Native sample result.",
      ...(status === "added" && { addedSample: { productPath: path, title: "Sample" } }) });
  const multiple = new StorefrontTurn(undefined, productPath);
  navigate(multiple, first);
  sample(multiple, first);
  navigate(multiple, second);
  sample(multiple, second, "already_in_cart");
  assert.deepEqual(multiple.takeSampleReturn(),
    { path: productPath, returnFromSample: second });
  assert.equal(multiple.takeSampleReturn(), undefined);
  assert.throws(() => parseStorefrontCall("navigate", { path: productPath, returnFromSample: first }),
    /current-storefront path/);
  for (const exercise of [
    (turn) => sample(turn, productPath),
    (turn) => { navigate(turn, first); sample(turn, first, "handed_off"); },
    (turn) => { navigate(turn, first); sample(turn, first); navigate(turn, productPath); },
    (turn) => { navigate(turn, first); navigate(turn, second); sample(turn, second); },
  ]) {
    const turn = new StorefrontTurn(undefined, productPath);
    exercise(turn);
    assert.equal(turn.takeSampleReturn(), undefined);
  }
});

test("measurement display binds separate order axes to complete current native bounds", () => {
  const num = (min, max) => ({ kind: "number", min, max, step: 1, stepBase: 0 });
  const current = configuration({ measurements: {
    unit: "mm", width: null, height: null, availableUnits: ["mm", "in"], entry: "single_pair",
    constraints: [
      { unit: "mm", width: num(300, 2035), height: num(450, null) },
      { unit: "in", width: num(12, 80), height: num(18, 78),
        fractions: { width: num(0, 0.5), height: num(0, 0.5) } },
    ],
  } });
  const turn = new StorefrontTurn(current);
  assert.equal(turn.allows("configure_product"), false);
  assert.equal(turn.configurationMode, false);
  assert.deepEqual(turn.measurementRange(productPath, "width"), { min: 300, max: 2035, unit: "mm" });
  assert.equal(turn.measurementRange(productPath, "drop"), undefined);
  assert.equal(turn.measurementRange("/products/different", "width"), undefined);
  readConfiguration(turn, {
    ...current, measurements: { ...current.measurements,
      constraints: [{ unit: "mm", width: num(400, 1800), height: { kind: "select", values: [490, 710] } }] },
  });
  assert.deepEqual(turn.measurementRange(productPath, "width"), { min: 400, max: 1800, unit: "mm" });
  assert.deepEqual(turn.measurementRange(productPath, "drop"), { min: 490, max: 710, unit: "mm" });
  turn.before(parseStorefrontCall("navigate", { path: "/products/next" }));
  assert.equal(turn.measurementRange(productPath, "width"), undefined);
});

test("a disclosed restored quote narrows one product add to the same terms and quantity", () => {
  const turn = new StorefrontTurn();
  const priced = configuration();
  const apply = () => {
    readConfiguration(turn, priced);
    const call = parseStorefrontCall("configure_product", {
      productPath, configurationId: priced.configurationId, controlId: "c0", optionId: "o0",
    });
    turn.before(call);
    return call;
  };
  const receipt = { status: "applied", productPath, priceReviewRequired: true, configuration: priced };
  turn.after(apply(), receipt, true);
  assert.equal(turn.allows("add_to_cart"), true);
  const otherSize = configuration({ measurements: { ...priced.measurements, width: 1100 } });
  readConfiguration(turn, otherSize);
  assert.equal(turn.allows("add_to_cart"), false);
  readConfiguration(turn, priced);
  turn.before(parseStorefrontCall("add_to_cart", { productPath, quantity: 1 }));
  assert.equal(turn.allows("add_to_cart"), false);

  const bulk = new StorefrontTurn();
  readConfiguration(bulk, priced);
  const call = parseStorefrontCall("configure_product", {
    productPath, configurationId: priced.configurationId, controlId: "c0", optionId: "o0",
  });
  bulk.before(call);
  bulk.after(call, receipt, true);
  assert.equal(bulk.before(parseStorefrontCall("add_to_cart", { productPath, quantity: 2 })), "restored_quote_quantity");
  assert.equal(bulk.allows("add_to_cart"), false);
});

test("a new undisclosed price hold survives a later restoration in the same turn", () => {
  const turn = new StorefrontTurn();
  const priced = configuration();
  for (const previouslyDisclosed of [false, true]) {
    readConfiguration(turn, priced);
    const call = parseStorefrontCall("configure_product", {
      productPath, configurationId: priced.configurationId, controlId: "c0", optionId: "o0",
    });
    turn.before(call);
    turn.after(call, { status: "applied", productPath, priceReviewRequired: true, configuration: priced }, previouslyDisclosed);
  }
  assert.equal(turn.allows("add_to_cart"), false);
});

test("successful native form work needs a fresh priced read before one same-product addition", () => {
  for (const name of ["configure_product", "apply_measurements"]) {
    const turn = new StorefrontTurn();
    readConfiguration(turn);
    complete(turn, name, name === "configure_product" ? {
      productPath, configurationId: configuration().configurationId, controlId: "c0", optionId: "o0",
    } : { productPath }, { status: "applied", productPath });
    assert.equal(turn.allows("add_to_cart"), false, "the earlier read was consumed by form work");
    assert.equal(turn.isConfigurationCompletion("add_to_cart"), false);
    readConfiguration(turn);
    assert.equal(turn.isConfigurationCompletion("add_to_cart"), true);
    assert.equal(turn.allows("add_to_cart"), true);
    for (const other of ["add_sample_to_cart", "remove_from_cart", "set_cart_quantity", "clear_cart"])
      assert.equal(turn.allows(other), false, other);
    assert.throws(() => complete(turn, "add_to_cart", { productPath: "/products/other", quantity: 3 }, {}), /same product/);
    complete(turn, "add_to_cart", { productPath, quantity: 3 }, { status: "added", quantityAdded: 3 });
    readConfiguration(turn);
    complete(turn, "get_cart", {}, cart);
    assert.equal(turn.allows("add_to_cart"), false);
    assert.equal(turn.isConfigurationCompletion("add_to_cart"), false);
    assert.equal(turn.allows("configure_product"), false);
    assert.equal(turn.allows("apply_measurements"), false);
  }
});

test("missing price, incomplete dimensions and other products cannot complete a configured addition", () => {
  const measured = configuration().measurements;
  for (const overrides of [
    { configuredPrice: undefined },
    { configuredPrice: null },
    { measurements: null },
    { measurements: { ...measured, width: null } },
    { measurements: { ...measured, height: null } },
    { measurements: { ...measured, unit: null } },
    { measurements: { ...measured, availableUnits: ["cm"] } },
    { productPath: "/products/other" },
    { status: "unavailable", configurationId: null, controls: [], measurements: null, configuredPrice: null },
  ]) {
    const turn = new StorefrontTurn();
    applyMeasurements(turn);
    const snapshot = configuration(overrides);
    if (snapshot.configuredPrice === undefined) delete snapshot.configuredPrice;
    readConfiguration(turn, snapshot);
    assert.equal(turn.allows("add_to_cart"), false, JSON.stringify(overrides));
    assert.equal(turn.isConfigurationCompletion("add_to_cart"), false);
    assert.throws(() => complete(turn, "add_to_cart", { productPath, quantity: 3 }, {}), /not available/);
  }
});

test("failed or uncertain form work cannot be rescued by a later valid readback", () => {
  for (const result of [
    { status: "uncertain", productPath },
    { status: "unsupported", productPath },
    { status: "cancelled", productPath },
    { status: "applied", productPath: "/products/other" },
    new Error("Disconnected after application"),
  ]) {
    const turn = new StorefrontTurn();
    if (result instanceof Error) assert.throws(() => applyMeasurements(turn, result));
    else applyMeasurements(turn, result);
    readConfiguration(turn);
    assert.equal(turn.allows("add_to_cart"), false);
    assert.equal(turn.isConfigurationCompletion("add_to_cart"), false);
  }
});

test("navigation and a failed fresh read invalidate a previously eligible completion", () => {
  for (const invalidate of [
    (turn) => complete(turn, "navigate", { path: "/products/other" }, {}),
    (turn) => assert.throws(() => complete(turn, "get_product_configuration", { productPath }, new Error("Read failed"))),
  ]) {
    const turn = new StorefrontTurn();
    applyMeasurements(turn);
    readConfiguration(turn);
    assert.equal(turn.allows("add_to_cart"), true);
    invalidate(turn);
    assert.equal(turn.allows("add_to_cart"), false);
  }
});

test("a configuration read without form work does not extend the cart budget", () => {
  const turn = new StorefrontTurn();
  readConfiguration(turn);
  assert.equal(turn.allows("add_to_cart"), true);
  assert.equal(turn.isConfigurationCompletion("add_to_cart"), false);
});

test("fresh mutation state resolves new controls and permits one priced same-product completion without rereading", () => {
  const next = configuration({configurationId: "20000000-0000-4000-8000-000000000002"});
  for (const name of ["configure_product", "apply_measurements"]) {
    const turn = new StorefrontTurn();
    readConfiguration(turn);
    complete(turn, name, name === "configure_product" ? {
      productPath, configurationId: configuration().configurationId, controlId: "c0", optionId: "o0",
    } : {productPath}, {status: "applied", productPath, configuration: next});
    assert.equal(turn.isConfigurationCompletion("add_to_cart"), true);
    assert.equal(turn.allows("add_to_cart"), true);
    const staleChoice = () => complete(turn, "configure_product", {
      productPath, configurationId: configuration().configurationId, controlId: "c0", optionId: "o0",
    }, {});
    if (name === "apply_measurements") assert.equal(staleChoice(), "stale_post_measurement_choice");
    else assert.throws(staleChoice, /before each change/);
  }
  const turn = new StorefrontTurn();
  applyMeasurements(turn, {status: "applied", productPath, configuration: next});
  complete(turn, "configure_product", {productPath, configurationId: next.configurationId, controlId: "c0", optionId: "o0"}, {status: "applied", productPath, configuration: configuration()});
  complete(turn, "add_to_cart", {productPath, quantity: 3}, {status: "added", quantityAdded: 3});
  assert.equal(turn.allows("add_to_cart"), false);
});

test("settled measurement evidence survives rotated IDs and expires on different native terms or an operation", () => {
  const priced = configuration();
  const applied = { status: "applied", productPath, configuration: priced };
  const turn = new StorefrontTurn();
  applyMeasurements(turn, applied);
  assert.equal(turn.settledMeasurementQuote?.configuredPrice, priced.configuredPrice);
  turn.observeConfiguration(configuration({ configurationId: "20000000-0000-4000-8000-000000000002" }));
  assert.ok(turn.settledMeasurementQuote);
  turn.observeConfiguration(configuration({ measurements: { ...priced.measurements, width: 1100 } }));
  assert.equal(turn.settledMeasurementQuote, undefined);
  turn.observeConfiguration(priced);
  assert.equal(turn.settledMeasurementQuote, undefined);

  const moved = new StorefrontTurn();
  applyMeasurements(moved, applied);
  moved.before(parseStorefrontCall("navigate", { path: "/products/other" }));
  assert.equal(moved.settledMeasurementQuote, undefined);

  const pending = new StorefrontTurn();
  applyMeasurements(pending, { ...applied, configuration: configuration({ configuredPrice: null }) });
  assert.equal(pending.settledMeasurementQuote, undefined);

  const changedPrice = new StorefrontTurn();
  applyMeasurements(changedPrice, applied);
  changedPrice.observeConfiguration(configuration({ configuredPrice: "£46.00" }));
  assert.equal(changedPrice.settledMeasurementQuote, undefined);
});

test("missing quote, foreign state and uncertainty in mutation readback never authorize a cart completion", () => {
  for (const [result, rejects] of [
    [{status: "applied", productPath, configuration: configuration({configuredPrice: null})}, false],
    [{status: "applied", productPath, configuration: configuration({productPath: "/products/other"})}, true],
    [{status: "uncertain", productPath, configuration: configuration()}, false],
  ]) {
    const turn = new StorefrontTurn();
    if (rejects) assert.throws(() => applyMeasurements(turn, result), /different applied product/);
    else applyMeasurements(turn, result);
    assert.equal(turn.allows("add_to_cart"), false);
  }
  assert.equal(new StorefrontTurn().isConfigurationCompletion("add_to_cart"), false);
});

test("one native addition consumes the cart mutation allowance even after a fresh cart read", () => {
  for (const result of [
    { status: "added", message: "Three added.", quantityAdded: 3, addedProduct: { productPath, title: "Shade", lineKey } },
    { status: "added", message: "Only one was confirmed.", quantityAdded: 1, addedProduct: { productPath, title: "Shade", lineKey } },
    { status: "handed_off", message: "May still complete." },
    { status: "uncertain", message: "May still complete." },
    { status: "cancelled", message: "Not submitted." },
    { status: "needs_configuration", message: "Not submitted." },
    new Error("Disconnected after submission"),
  ]) {
    const turn = new StorefrontTurn();
    if (result instanceof Error)
      assert.throws(() => complete(turn, "add_to_cart", { productPath, quantity: 3 }, result));
    else complete(turn, "add_to_cart", { productPath, quantity: 3 }, result);
    complete(turn, "get_cart", {}, cart);
    for (const name of ["add_to_cart", "add_sample_to_cart", "remove_from_cart", "set_cart_quantity", "clear_cart", "configure_product", "apply_measurements"])
      assert.equal(turn.allows(name), false, name);
    assert.throws(() => complete(turn, "set_cart_quantity", { lineKey, quantity: 9 }, {}), /not available/);
  }
});

test("an explicitly requested existing-line quantity change remains a separate single mutation", () => {
  const turn = new StorefrontTurn();
  complete(turn, "get_cart", {}, cart);
  assert.equal(turn.allows("set_cart_quantity"), true);
  complete(turn, "set_cart_quantity", { lineKey, quantity: 7 }, { status: "updated", message: "Already seven.", cart });
  complete(turn, "get_cart", {}, cart);
  assert.equal(turn.allows("set_cart_quantity"), false);
  assert.equal(turn.allows("add_to_cart"), false);
});

test("two distinct sample targets run serially only after confirmed outcomes", () => {
  for (const firstStatus of ["added", "already_in_cart"]) {
    const turn = new StorefrontTurn();
    const first = parseStorefrontCall("add_sample_to_cart", {productPath});
    turn.before(first);
    assert.equal(turn.sampleAttempted, true);
    assert.equal(turn.allows("add_sample_to_cart"), false, "pending dispatch is not permission to continue");
    turn.after(first, {
      status: firstStatus, message: "First sample confirmed.",
      ...(firstStatus === "added" ? {addedSample: {productPath, title: "Shade"}} : {}),
    });
    assert.equal(turn.allows("add_sample_to_cart"), true);
    for (const name of ["get_product", "lookup_catalog", "navigate", "add_sample_to_cart"])
      assert.equal(turn.isSampleContinuation(name), true, name);
    for (const name of ["search_products", "get_cart", "get_product_configuration", "get_product_guides", "configure_product", "apply_measurements", "add_to_cart", "remove_from_cart", "set_cart_quantity", "clear_cart"])
      assert.equal(turn.isSampleContinuation(name), false, name);
    complete(turn, "navigate", {path: "/products/curtain"}, {status: "navigated", path: "/products/curtain"});
    complete(turn, "add_sample_to_cart", {productPath: "/products/curtain"}, {
      status: "added", message: "Curtain sample confirmed.",
      addedSample: {productPath: "/products/curtain", title: "Curtain"},
    });
    readConfiguration(turn);
    complete(turn, "get_cart", {}, cart);
    for (const name of ["add_to_cart", "add_sample_to_cart", "remove_from_cart", "set_cart_quantity", "clear_cart", "configure_product", "apply_measurements"])
      assert.equal(turn.allows(name), false, name);
    assert.throws(() => complete(turn, "add_sample_to_cart", {productPath: "/products/third"}, {}), /not available/);
    assert.equal(turn.isSampleContinuation("navigate"), false, "two physical sample attempts exhaust continuation");
  }
});

test("sample failure, uncertainty or malformed confirmation stops further writes", () => {
  for (const outcome of [
    ...["unsupported", "needs_configuration", "handed_off", "cancelled", "uncertain"].map((status) => ({status, message: "Not confirmed."})),
    {status: "added", message: "Wrong product.", addedSample: {productPath: "/products/other", title: "Other"}},
    {status: "added", message: "Missing sample identity."},
    new Error("Connection ended after submission"),
  ]) {
    const turn = new StorefrontTurn();
    try { complete(turn, "add_sample_to_cart", {productPath}, outcome); } catch { /* the dispatch remains reserved */ }
    readConfiguration(turn);
    complete(turn, "get_cart", {}, cart);
    for (const name of ["add_to_cart", "add_sample_to_cart", "remove_from_cart", "set_cart_quantity", "clear_cart", "configure_product", "apply_measurements"])
      assert.equal(turn.allows(name), false, `${name}: ${JSON.stringify(outcome)}`);
    assert.equal(turn.isSampleContinuation("navigate"), false);
  }
});

test("a confirmed sample cannot be repeated or mixed with another cart mutation", () => {
  for (const repeatPath of [productPath, `${productPath}/`]) {
    const turn = new StorefrontTurn();
    complete(turn, "add_sample_to_cart", {productPath}, {
      status: "added", message: "Sample confirmed.", addedSample: {productPath, title: "Shade"},
    });
    for (const name of ["add_to_cart", "remove_from_cart", "set_cart_quantity", "clear_cart", "configure_product", "apply_measurements"])
      assert.equal(turn.allows(name), false, name);
    assert.throws(() => complete(turn, "add_sample_to_cart", {productPath: repeatPath}, {}), /already been attempted/);
    assert.equal(turn.allows("add_sample_to_cart"), false, "a rejected replay does not reopen a write lane");
  }
});

test("failed or empty second-target preparation closes sample continuation without replay", () => {
  for (const [name, args, outcome] of [
    ["navigate", {path: "/products/curtain"}, new Error("Navigation failed")],
    ["navigate", {path: "/products/curtain"}, {error: "Navigation not confirmed."}],
    ["navigate", {path: "/products/curtain"}, {status: "navigated", path: "/products/other"}],
    ["get_product", {id: "gid://shopify/Product/2"}, new Error("Lookup failed")],
    ["get_product", {id: "gid://shopify/Product/2"}, {error: "Lookup not confirmed."}],
    ["get_product", {id: "gid://shopify/Product/2"}, {products: [], messages: []}],
    ["lookup_catalog", {ids: ["gid://shopify/Product/2"]}, new Error("Lookup failed")],
    ["lookup_catalog", {ids: ["gid://shopify/Product/2"]}, {products: [], messages: []}],
  ]) {
    const turn = new StorefrontTurn();
    complete(turn, "add_sample_to_cart", {productPath}, {
      status: "added", message: "Sample confirmed.", addedSample: {productPath, title: "Shade"},
    });
    try { complete(turn, name, args, outcome); } catch { /* the successful sample remains confirmed history */ }
    readConfiguration(turn);
    for (const action of ["add_sample_to_cart", "add_to_cart", "remove_from_cart", "set_cart_quantity", "clear_cart", "configure_product", "apply_measurements"])
      assert.equal(turn.allows(action), false, `${name}: ${action}`);
    assert.equal(turn.isSampleContinuation("navigate"), false);
  }
});

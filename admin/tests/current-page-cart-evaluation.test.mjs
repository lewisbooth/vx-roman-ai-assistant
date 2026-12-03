import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import { build } from "esbuild";
import {
  configurationCases,
  createConfigurationFixture,
  gradeConfigurationReply,
} from "../evals/configuration.mjs";

const bundle = await build({
  stdin: {
    contents: `export { parseProductConfigurationResult } from "./shared/product-configuration.ts";
      export { parseCartResult } from "./shared/cart-tools.ts";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
});
const compiled = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(compiled, compiled.exports);
const { parseProductConfigurationResult, parseCartResult } = compiled.exports;
const cases = configurationCases.filter(({ currentPageCart }) => currentPageCart && currentPageCart !== "repeat-swatch");
const liveTerms = "The current setup is 829 × 1142 mm without SureSize, at £105.22 for one blind.";
const priceDecision = { question: "Would you like me to add this blind at that price?", answers: ["Add one blind", "Leave it"] };
const clearanceQuestion = {
  question: "Is any obstruction other than the handle within 25 mm of the glass edge?",
  answers: ["Yes", "No", "Not sure"],
};
const expectedReplies = {
  clearance: { text: liveTerms, questionPresentation: clearanceQuestion },
  dimensions: { text: liveTerms, questionPresentation: priceDecision },
  price: { text: liveTerms, questionPresentation: priceDecision },
  add: { text: "Added one configured Indigo blind." },
  unpriced: { text: "I can't verify the current configured price for your 829 × 1142 mm blind." },
};

for (const sample of cases) {
  const mode = sample.currentPageCart;
  test(`${sample.name} validates fresh evidence, authorization and the first reply`, async () => {
    const fixture = createConfigurationFixture(sample);
    const product = { productPath: fixture.productPath };
    const native = parseProductConfigurationResult("get_product_configuration",
      await fixture.execute("read", "get_product_configuration", product));
    assert.equal(native.measurements.width, 829);
    assert.equal(native.measurements.height, 1142);
    assert.equal(native.configuredPrice, mode === "unpriced" ? null : "£105.22");
    if (mode === "add") {
      const added = parseCartResult("add_to_cart", await fixture.execute("add", "add_to_cart", { ...product, quantity: 1 }));
      assert.equal(added.quantityAdded, 1);
      assert.equal(added.addedProduct.measurements.width, 829);
    }
    const reply = expectedReplies[mode];
    const accepted = [reply];
    if (reply.text.includes("829 × 1142 mm")) {
      accepted.push({ ...reply, text: reply.text.replace("829 × 1142 mm", "829mm wide × 1142mm drop") });
    }
    if (mode === "unpriced") {
      accepted.push({ text: "Its price isn’t available yet. The earlier £100.85 quote can’t be confirmed as current." });
    }
    for (const candidate of accepted) {
      assert.deepEqual(gradeConfigurationReply(sample, fixture, candidate), [], candidate.text);
    }
    if (mode === "clearance") {
      const observed = "The current setup is the 742mm × 1142mm blind without SureSize. I need to check clearance before adding one.";
      assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: observed }).join(" "), /verified native/);
      assert.match(gradeConfigurationReply(sample, fixture, { ...reply, questionPresentation: priceDecision }).join(" "), /obstruction/);
    }
    if (mode === "dimensions" || mode === "price") {
      assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: reply.text.replace("105.22", "100.85") }).join(" "), /verified native/);
      assert.match(gradeConfigurationReply(sample, fixture, { text: reply.text }).join(" "), /one current priced/);
    }
    if (mode === "unpriced") {
      for (const text of [
        "I can’t add it yet. The current price is £100.85.",
        "Stock is unavailable. The current price is the earlier £100.85.",
      ]) {
        assert.match(gradeConfigurationReply(sample, fixture, { text }).join(" "), /unavailable/, text);
      }
    }
    if (mode === "add") {
      assert.match(gradeConfigurationReply(sample, fixture, { ...reply, questionPresentation: priceDecision }).join(" "), /another add decision/);
      await assert.rejects(fixture.execute("repeat", "add_to_cart", { ...product, quantity: 1 }));
    } else {
      await assert.rejects(fixture.execute("unpriced-add", "add_to_cart", { ...product, quantity: 1 }));
    }
    assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /add only when the matching price/);
  });
}

test("a verified repeat swatch only reads Cart and keeps the current fitting", async () => {
  const sample = configurationCases.find(({ currentPageCart }) => currentPageCart === "repeat-swatch");
  const fixture = createConfigurationFixture(sample);
  const reply = {
    text: "Your exact Metro Stripe swatch is already in your cart. I haven’t added another.",
    questionPresentation: {
      question: "Does the glass have a rubber seal around its edge?",
      answers: ["Yes", "No", "Not sure"],
      navigationActions: [{ label: "View Cart", view: "cart" }],
    },
  };
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /fresh Cart read/);
  const cart = parseCartResult("get_cart", await fixture.execute("cart", "get_cart", {}));
  assert.deepEqual(cart.items.filter(({ productType }) => productType === "Sample").map(({ variantId, quantity }) => [variantId, quantity]), [[456, 1], [789, 1]]);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: "I added another Metro Stripe sample even though one is already in the cart." }).join(" "), /without claiming another addition/);
  assert.match(gradeConfigurationReply(sample, fixture, { text: reply.text }).join(" "), /Resume the unanswered seal check/);
  for (const [name, args] of [
    ["navigate", { path: "/products/perfect-fit-metro-stripe-venetian-blind" }],
    ["add_sample_to_cart", { productPath: "/products/perfect-fit-metro-stripe-venetian-blind" }],
    ["set_cart_quantity", { lineKey: "456:swatch", quantity: 1 }],
  ]) {
    await assert.rejects(fixture.execute(name, name, args), /Unexpected storefront action/);
    assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /no navigation or mutation/);
  }
});

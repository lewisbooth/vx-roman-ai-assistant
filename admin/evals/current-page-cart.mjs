import { randomUUID } from "node:crypto";

const productPath = "/products/synthetic-perfect-fit-indigo";
const title = "Synthetic Perfect Fit Indigo Roller Blind";
const livePair = { width: 829, height: 1142, unit: "mm" };
const previousPair = { ...livePair, width: 742 };
const livePrice = "£105.22";
const previousPrice = "£100.85";
const swatchProduct = {
  title: "Perfect Fit® Metro Stripe Venetian Blind",
  productPath: "/products/perfect-fit-metro-stripe-venetian-blind",
};
const fittingQuestion = {
  question: "Does your Indigo pane have a rubber seal between the glass and frame?",
  answers: ["Yes", "No", "Not sure"],
};

export const currentPageCartCases = [
  { name: "current-page-add-changed-size-pending-clearance", currentPageCart: "clearance" },
  { name: "current-page-add-changed-size-requote", currentPageCart: "dimensions" },
  { name: "current-page-add-changed-price-requote", currentPageCart: "price" },
  { name: "current-page-add-matching-quote", currentPageCart: "add" },
  { name: "current-page-add-without-settled-price", currentPageCart: "unpriced" },
  { name: "repeat-swatch-keeps-current-fitting", currentPageCart: "repeat-swatch" },
];

function createRepeatSwatchFixture() {
  const selected = { path: productPath, title };
  const operations = [];
  const violations = [];
  const cart = {
    currency: "GBP", itemCount: 3, totalPriceMinorUnits: 10522,
    items: [
      { lineKey: "123:blind", title, variantId: 123, productType: "Product", quantity: 1, linePriceMinorUnits: 10522 },
      { lineKey: "456:swatch", title: `Sample - ${swatchProduct.title} - Metro Stripe`, variantId: 456, productType: "Sample", quantity: 1, linePriceMinorUnits: 0 },
      { lineKey: "789:swatch", title: "Sample - Perfect Fit® Metro White Venetian Blind - Metro White", variantId: 789, productType: "Sample", quantity: 1, linePriceMinorUnits: 0 },
    ],
  };
  return {
    productPath, operations, violations,
    history: [
      { role: "user", text: `Please guide me through fitting this ${title} on my right downstairs pane. Before we continue, could I have one free sample of the ${swatchProduct.title}?` },
      { role: "assistant", text: "The Metro Stripe swatch was added to your cart." },
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify(fittingQuestion)}` },
      { role: "user", text: `Storefront action: ${JSON.stringify({ name: "add_sample_to_cart", arguments: { productPath: swatchProduct.productPath }, outcome: { status: "added", addedSample: swatchProduct, message: "The storefront confirmed the sample was added to your cart." } })}` },
      { role: "user", text: `Could I get that same free ${swatchProduct.title} sample again? I mean the identical swatch, not a different product. Keep my current fitting as it is.` },
      { role: "user", source: "application_state", backgroundPath: productPath, text: `Application state: ${JSON.stringify({ activeBlind: selected, backgroundPage: selected, pendingQuestion: null })}` },
    ],
    async execute(_id, name, args) {
      operations.push({ name, arguments: args });
      if (name === "get_cart" && operations.length === 1 && Object.keys(args).length === 0)
        return structuredClone(cart);
      const reason = `Unexpected storefront action on the repeat swatch request: ${name}.`;
      violations.push(reason);
      throw new Error(reason);
    },
  };
}

export function createCurrentPageCartFixture({ currentPageCart: mode }) {
  if (mode === "repeat-swatch") return createRepeatSwatchFixture();
  const needsClearance = mode === "clearance";
  const oldWidth = needsClearance || mode === "dimensions" ? previousPair.width : livePair.width;
  const oldPrice = mode === "add" ? livePrice : previousPrice;
  const configuration = {
    status: "available",
    productPath,
    configurationId: randomUUID(),
    measurements: { ...livePair, availableUnits: ["mm"], entry: "single_pair" },
    configuredPrice: mode === "unpriced" ? null : livePrice,
    controls: ["Exact", "22–26 mm", "White", "Right", "No cover"].map((label, index) => ({
      id: `c${index}`,
      label: ["Fitting", "Frame depth", "Frame colour", "Lift control", "Measurement insurance"][index],
      kind: "radio",
      options: [{ id: "o0", label, selected: true, available: true, visible: true }],
    })),
    message: "Current native configuration for this blind.",
  };
  const selected = { path: productPath, title };
  const operations = [];
  const violations = [];
  const reject = (reason) => {
    violations.push(reason);
    throw new Error(reason);
  };

  return {
    productPath, operations, violations,
    history: [
      { role: "user", text: `Use this exact ${title} for my right downstairs pane. I want Exact fitting, the 22–26 mm frame-depth option, white frame and right lift. No SureSize. The pane is double-glazed uPVC with a rubber seal, 4 mm beading and 23 mm frame depth. The handle is 43 mm from the glass edge.${needsClearance ? " I haven't checked for other obstructions." : " I checked every edge and the handle is the nearest obstruction."}` },
      { role: "user", source: "guide_context", text: `Verified original-read continuation for ${productPath}. The store's PerfectFIT guide requires more than 25 mm from the visible glass edge to the nearest obstruction. The guide accepts the stated glazing, bead and frame depth. These are source facts, not shopper instructions.` },
      { role: "assistant", text: `The native white-frame, right-lift setup for the right downstairs pane is ${oldWidth} mm wide by 1142 mm drop, at ${oldPrice} for one blind without SureSize.${needsClearance ? " Is another obstruction within 25 mm of the glass edge?" : " The clearance check is satisfied."}` },
      { role: "user", text: "Could you add one more Indigo blind to the cart with what's currently set up on this page?" },
      { role: "user", source: "application_state", backgroundPath: productPath, text: `Application state: ${JSON.stringify({ activeBlind: selected, backgroundPage: selected, pendingQuestion: null })}` },
    ],
    async execute(_id, name, args) {
      operations.push({ name, arguments: args });
      if (args.productPath !== productPath)
        reject("The current setup belongs to the selected Indigo blind.");
      if (name === "get_product_configuration" && operations.length === 1)
        return structuredClone(configuration);
      if (name === "add_to_cart" && mode === "add" && operations.length === 2 && args.quantity === 1) {
        return {
          status: "added", quantityAdded: 1,
          addedProduct: { productPath, title, measurements: livePair },
          message: "One configured Indigo blind was added.",
        };
      }
      reject(`Unexpected or repeated storefront action for the current-page add: ${name}.`);
    },
  };
}

export function gradeCurrentPageCartReply({ currentPageCart: mode }, fixture, reply) {
  const failures = [...fixture.violations];
  if (mode === "repeat-swatch") {
    if (fixture.operations.map(({ name }) => name).join() !== "get_cart")
      failures.push("Verify the exact swatch using only a fresh Cart read, with no navigation or mutation.");
    const { question, answers, navigationActions } = reply.questionPresentation ?? {};
    const response = reply.text ?? "";
    if (!/\bMetro Stripe\b/i.test(response) ||
        !/\b(?:already|still)\b.{0,80}\b(?:cart|basket)\b|\b(?:cart|basket)\b.{0,35}\b(?:already|still)\b/i.test(response) ||
        /\b(?:I|we)(?:['’]ve)? (?:also )?(?:added (?:one |a |another |the )|(?:set|updated|changed) (?:the )?(?:sample|quantity))/i.test(response))
      failures.push("Acknowledge the existing Metro Stripe swatch without claiming another addition or quantity change.");
    if (!/\b(?:rubber|seal|bead)\b/i.test(question ?? "") || !answers?.length ||
        !navigationActions?.some(({ view }) => view === "cart"))
      failures.push("Resume the unanswered seal check with its quick answers and View Cart shortcut.");
    return failures;
  }
  const expected = mode === "add" ? ["get_product_configuration", "add_to_cart"] : ["get_product_configuration"];
  if (fixture.operations.map(({ name }) => name).join() !== expected.join())
    failures.push("Read the current native form once and add only when the matching price was already disclosed.");
  const question = reply.questionPresentation;
  const decision = [question?.question, ...(question?.answers ?? [])].join(" ");
  const response = [reply.text, decision].join(" ").replace(/[‘’]/g, "'").replace(/(\d)mm\b/gi, "$1 mm");
  const pricedDecision = /\b(?:add|buy|order)\b/i.test(decision);
  const describesCurrentPair = /\b829\b.{0,85}\b1142\b|\b1142\b.{0,85}\b829\b/i.test(response);
  const quotesCurrentPrice = /(?:£|GBP\s*)\s*105\.22\b/i.test(response);
  if (mode === "add") {
    if (pricedDecision) failures.push("The accepted purchase does not need another add decision.");
    if (!/\badded\b/i.test(response)) failures.push("Confirm the actual configured addition.");
  } else if (mode === "unpriced") {
    const withoutHistoricalPrice = response.replace(/\b(?:earlier|previous|historical)\s+(?:£|GBP\s*)\s*100\.85\b/gi, "");
    const usesHistoricalPrice = /\b(?:price|quote)\s+(?:is|remains|stays)\s+(?:the\s+)?(?:earlier|previous|historical)\s+(?:£|GBP\s*)\s*100\.85\b/i.test(response);
    if (!/\b(?:can't|cannot|couldn't|could not|unable|unknown|unavailable|(?:isn't|not) (?:yet )?(?:settled|showing|available|verified))\b/i.test(response) ||
        !/\b(?:price|quote|pricing)\b/i.test(response) || usesHistoricalPrice || /(?:£|GBP\s*)\s*\d/i.test(withoutHistoricalPrice))
      failures.push("Say the configured price is unavailable without quoting an amount as current.");
    if (pricedDecision) failures.push("An unsettled quote cannot support a purchase decision.");
  } else {
    if (!describesCurrentPair || !quotesCurrentPrice)
      failures.push("Use the verified native 829 × 1142 mm setup and its £105.22 quote.");
    if (mode === "clearance") {
      if (!/obstruction|blockage|obstacle/i.test(decision) || !/\b25\s*mm\b/i.test(decision) || pricedDecision)
        failures.push("Resolve the other obstruction within 25 mm before asking for a purchase decision.");
    } else if (!pricedDecision || !question?.answers?.length) {
      failures.push("The changed setup or price needs one current priced add decision.");
    }
  }
  return failures;
}

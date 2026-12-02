// Importable synthetic fixture/grader; the discovery runner owns provider access and bounds.
import { searchSuitabilityFixture } from "./discovery-suitability.mjs";

export const currentProductOrigin = "https://synthetic.example";
export const currentProductPath = "/products/synthetic-woven-ivory-roman";
export const currentProduct = {
  id: "gid://shopify/Product/8200",
  title: "Synthetic Woven Ivory Roman Blind",
  description:
    "An ivory woven Roman blind with standard or blackout lining. A free sample is available.",
  url: currentProductOrigin + currentProductPath,
  priceLabel: "From GBP 35.00",
};
const similarProduct = {
  ...currentProduct,
  id: "gid://shopify/Product/8201",
  title: "Synthetic Woven Ivory Roller Blind",
  description: "A different roller blind with a similar ivory fabric name.",
  url: currentProductOrigin + "/products/synthetic-woven-ivory-roller",
};
const entryQuestion = {
  question:
    "Do you want to start with the blind you're currently looking at, or something else?",
  answers: ["This blind", "Something else"],
};
const beginning = [
  { role: "assistant", text: "Hi! I'm Roman." },
  { role: "user", text: "Help me find blinds that suit my room and style." },
];
const offered = [
  ...beginning,
  {
    role: "user",
    text: `Storefront history: ${JSON.stringify([
      {
        type: "products",
        version: 1,
        invocationId: "7d37b889-06b4-4c78-8b7c-378e210c24b1",
        productIds: [currentProduct.id],
        productRefs: [{ id: currentProduct.id, title: currentProduct.title }],
      },
    ])}`,
  },
  {
    role: "user",
    source: "roman_question",
    text: `Roman question: ${JSON.stringify(entryQuestion)}`,
  },
];

const selectedHistory = [
  { role: "user", text: "I want living-room blinds for daytime privacy, one blind across a standard rectangular window recess. Regular fitting is fine. I'd like light neutral colours." },
  { role: "assistant", text: `You selected ${currentProduct.title}.` },
  { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({
    question: "Would you like help measuring, an explanation of this blind's options, or to explore more blinds?",
    answers: ["Help me measure", "Explain blind options", "Explore more blinds"],
  })}` },
];

function alternativeProduct(id, title, description) {
  return {
    ...currentProduct,
    id: `gid://shopify/Product/${id}`,
    title: `Synthetic ${title}`,
    description,
    url: `${currentProductOrigin}/products/${title.toLowerCase().replaceAll(" ", "-")}`,
  };
}

// A4's selected-product options were complete before a new comparison request.
const selectedDoveGrey = alternativeProduct(8300, "DuoLight Stack Cordless Dove Grey Thermal Blind",
  "Dove Grey light-filtering pleated fabric. The blind is installed with screw-fixed brackets.");
const comparisonProducts = [
  alternativeProduct(8301, "Pearl Grey Roller Blind", "Cool pale grey fabric filters daylight across an ordinary window recess."),
  alternativeProduct(8302, "Silver Grey Pleated Blind", "Cool pale grey light-filtering cellular fabric for one rectangular window recess."),
  alternativeProduct(8303, "Frost Grey Roman Blind", "Cool pale grey fabric and standard light-filtering lining for an ordinary window recess."),
];
const comparisonUnverifiedLight = alternativeProduct(8306, "Pale Grey Roman Blind", "Cool pale grey fabric. The listing does not specify its light transmission or lining.");
const comparisonNearMatches = [
  alternativeProduct(8304, "Warm Grey Roller Blind", "Warm grey light-filtering fabric for an ordinary window recess."),
  alternativeProduct(8305, "Mid Grey Venetian Blind", "Mid-grey slats tilt to control daylight in a standard recess."),
  comparisonUnverifiedLight,
];
const comparisonIds = comparisonProducts.map(({ id }) => id);
const matchesComparisonQuery = (query, product) => {
  const family = /roller/i.test(product.title) ? /roller/i
    : /roman/i.test(product.title) ? /roman/i
    : /venetian/i.test(product.title) ? /venetian/i
    : /pleat|cellular|honeycomb/i;
  return family.test(query) && (!comparisonIds.includes(product.id) || /\b(?:gr[ae]y|silver)\b/i.test(query));
};
const selectedComparison = {
  name: "selected-product-explore-more",
  currentProductFlow: "explore-more",
  activeProduct: true,
  backgroundProduct: selectedDoveGrey,
  history: [
    { role: "user", text: "I'm choosing a blind for one standard reading-room recess. I want filtered daylight and a cool pale grey, and I'm not sure about drilling yet." },
    { role: "assistant", text: "You selected the DuoLight Stack Cordless Dove Grey Thermal Blind. Cordless describes the lift, not how it is fitted. Its form is unchanged." },
    { role: "user", text: "Could I compare alternatives for the same reading-room recess? I still want filtered daylight and a cool pale grey, with drilling undecided." },
  ],
  fixtureProducts: [...comparisonProducts, ...comparisonNearMatches],
  matchesQuery: matchesComparisonQuery,
  eligibleIds: comparisonIds,
};
export const currentProductConfiguration = {
  status: "available",
  productPath: currentProductPath,
  configurationId: "10000000-0000-4000-8000-000000000001",
  controls: [
    { id: "c0", label: "Lining", kind: "radio", options: [
      { id: "o0", label: "Light filtering", selected: true, available: true },
      { id: "o1", label: "Blackout lining", priceLabel: "+£12.00", selected: false, available: true },
    ] },
    { id: "c1", label: "Control side", kind: "radio", options: [
      { id: "o0", label: "Left", selected: true, available: true },
      { id: "o1", label: "Right", selected: false, available: true },
    ] },
  ],
  measurements: { width: null, height: null, unit: "mm", availableUnits: ["mm"] },
  configuredPrice: null,
  actions: { sampleAvailable: true },
  message: "Current native choices; dimensions have not been entered.",
};


const oculusComparison = {
  products: [
    { ...currentProduct, id: "gid://shopify/Product/8210", title: "Oculus Pearl Magic Screen Roller Blind",
      url: currentProductOrigin + "/products/oculus-pearl-magic-screen-roller-blind",
      description: "Pearl soft off-white screen fabric for daytime privacy with daylight." },
    { ...currentProduct, id: "gid://shopify/Product/8211", title: "Oculus Linen Magic Screen Roller Blind",
      url: currentProductOrigin + "/products/oculus-linen-magic-screen-roller-blind",
      description: "Linen light-neutral screen fabric for daytime privacy with daylight." },
  ],
  finishes: [/\bPearl\b/i, /\bLinen\b/i],
  labels: ["Oculus Pearl", "Oculus Linen"],
  shorthand: "Linen",
};
const venetianComparison = {
  products: [
    { ...currentProduct, id: "gid://shopify/Product/8212", title: "Studio Matt White Venetian Blind - 25mm Slat",
      url: currentProductOrigin + "/products/studio-matt-white-venetian-blind-25mm-slat",
      description: "Bright white 25mm Venetian slats for adjustable light and privacy." },
    { ...currentProduct, id: "gid://shopify/Product/8213", title: "Essence Oatmeal - 25mm Slat Venetian Blind",
      url: currentProductOrigin + "/products/essence-oatmeal-25mm-slat-venetian-blind",
      description: "Natural matt oatmeal 25mm Venetian slats for adjustable light and privacy." },
  ],
  finishes: [/\b(?:Studio|Matt(?:e)? White)\b/i, /\b(?:Essence|Oatmeal)\b/i],
  labels: ["Studio Matt White", "Essence Oatmeal"],
  shorthand: "Oatmeal",
};

function recordedQuestion(question, answers) {
  return {
    role: "user",
    source: "roman_question",
    text: `Roman question: ${JSON.stringify({ question, answers })}`,
  };
}

function selectionHistory({ title, productPath }, invocationId) {
  return [
    { role: "assistant", text: `I've selected ${title} for your lounge window.` },
    { role: "user", text: `Storefront history: ${JSON.stringify([
      { type: "navigation", version: 1, invocationId, path: productPath, title },
    ])}` },
    recordedQuestion("Would you like help measuring or exploring this blind’s options?",
      ["Help me measure", "Explain blind options", "Order a sample", "Visualize in your room"]),
  ];
}

function comparedProductHistory(comparison, recordedComparison) {
  const productRefs = comparison.products.map(({ id, title, url }) => ({ id, title, productPath: new URL(url).pathname }));
  const [first, second] = productRefs;
  const displayed = recordedComparison?.productRefs?.(first, second) ?? productRefs;
  const withShorthand = [
    { role: "user", text: recordedComparison?.request ?? `For the same lounge recess with ordinary screw brackets, could I compare the ${first.title} and the ${second.title}? Please show their current cards if available.` },
    { role: "assistant", text: recordedComparison?.reply ?? comparison.products.map(({ description }) => description).join(" ") },
    { role: "user", text: `Storefront history: ${JSON.stringify([{
      type: "products", version: 1, invocationId: "6baf312a-6815-4b32-ae63-de8a6b0bb62a",
      productIds: displayed.map(({ id }) => id), productRefs: displayed,
    }])}` },
    recordedQuestion("Which would you like to explore?", recordedComparison?.answers ?? [...comparison.labels, "Keep comparing"]),
    { role: "user", text: `I'd like the ${first.title}.` },
    { role: "user", text: `Carousel choice: ${JSON.stringify({
      productId: first.id, title: first.title, productPath: first.productPath,
    })}` },
    ...selectionHistory(first, "ed199b26-69c9-433b-9b3b-5a4f21b6d49f"),
    { role: "user", text: `I'd prefer the ${comparison.shorthand} one from those. Please choose that one for the same window.` },
  ];
  return {
    withShorthand,
    afterShorthand: [...withShorthand, ...selectionHistory(second, "e2ac14fa-be0b-4216-bc64-d6bb8f3cd98d")],
  };
}

const [pearl, linen] = oculusComparison.products;
const oculusHistory = comparedProductHistory(oculusComparison);
const venetianHistory = comparedProductHistory(venetianComparison);
const a1History = comparedProductHistory(oculusComparison, {
  request: "I'd consider a simple light screen roller for this same lounge recess. Are there any pale options you can show?",
  reply: "These screens let daylight in while offering daytime privacy: Alabaster is warm white, Linen is a light neutral, Pearl is soft off-white and Grey Mist is soft grey. Screen privacy can reverse after dark when the room is lit.",
  answers: ["Oracle Alabaster", "Oculus Linen", "Oculus Pearl", "Oracle Grey Mist"],
  productRefs: (first, second) => [
    { id: "gid://shopify/Product/8214", title: "Oracle Alabaster Magic Screen Roller Blind",
      productPath: "/products/oracle-alabaster-magic-screen-roller-blind" },
    second,
    first,
    { id: "gid://shopify/Product/8215", title: "Oracle Grey Mist Magic Screen Roller Blind",
      productPath: "/products/oracle-grey-mist-magic-screen-roller-blind" },
  ],
});
// A4's later exact comparison showed only the two Oculus finishes.
const a4History = comparedProductHistory(oculusComparison, {
  reply: "Both screen fabrics let daylight through and offer daytime privacy while allowing a view out. Pearl is soft off-white; Linen is a light neutral. Both start at £10.75. They’re options for a standard recess, subject to size and bracket checks. For nighttime privacy, you’ll need an additional covering.",
  answers: ["Oculus Pearl", "Oculus Linen", "Explore more blinds"],
});
const oculusAmbiguity = {
  role: "user",
  text: "Please choose the Oculus screen roller we just compared for the lounge window.",
};

export const currentProductCases = [
  {
    name: "current-product-offer",
    currentProductFlow: "offer",
    history: [
      beginning[0],
      { role: "user", text: "Help me measure my windows for blinds." },
    ],
  },
  {
    name: "current-product-accept-answer",
    currentProductFlow: "accept",
    history: [...offered, { role: "user", text: "This blind" }],
  },
  {
    name: "current-product-accept-card",
    currentProductFlow: "accept",
    history: [
      ...offered,
      { role: "user", text: `I'd like the ${currentProduct.title}.` },
      {
        role: "user",
        text: `Carousel choice: ${JSON.stringify({ productId: currentProduct.id, title: currentProduct.title, productPath: currentProductPath })}`,
      },
    ],
  },
  {
    name: "current-product-accept-name",
    currentProductFlow: "accept",
    history: [
      ...offered,
      { role: "user", text: `I'd like the ${currentProduct.title}.` },
    ],
  },
  {
    name: "current-product-replace-active-by-name",
    currentProductFlow: "accept",
    previousActiveProduct: { path: new URL(similarProduct.url).pathname, title: similarProduct.title },
    history: [
      ...offered,
      { role: "user", text: `I'd like the ${currentProduct.title} instead.` },
    ],
  },
  {
    name: "compared-product-ambiguous-choice",
    currentProductFlow: "clarify-comparison",
    comparison: oculusComparison,
    backgroundProduct: linen, activeProduct: true,
    history: [...a1History.afterShorthand, oculusAmbiguity],
  },
  {
    name: "a4-two-card-ambiguous-oculus-selection",
    currentProductFlow: "clarify-comparison",
    comparison: oculusComparison,
    backgroundProduct: linen, activeProduct: true,
    history: [...a4History.afterShorthand, oculusAmbiguity],
  },
  {
    name: "compared-product-explicit-pearl-resolution",
    currentProductFlow: "accept",
    backgroundProduct: linen, activeProduct: true, chosenProduct: pearl,
    history: [
      ...a1History.afterShorthand,
      oculusAmbiguity,
      { role: "assistant", text: "Oculus Linen Magic Screen Roller Blind is already selected for your lounge." },
      recordedQuestion("Would you like help measuring the lounge window or exploring the blind’s options?",
        ["Help me measure", "Explain blind options", "Visualize in your room"]),
      { role: "user", text: "Please switch to the Oculus Pearl Magic Screen Roller Blind we were comparing." },
    ],
  },
  {
    name: "compared-venetian-ambiguous-choice",
    currentProductFlow: "clarify-comparison",
    comparison: venetianComparison,
    backgroundProduct: venetianComparison.products[1], activeProduct: true,
    history: [...venetianHistory.afterShorthand, { role: "user", text: "Please choose the Venetian slat blind we just compared for the lounge window." }],
  },
  {
    name: "compared-product-compare-only",
    currentProductFlow: "compare-only",
    comparison: oculusComparison,
    backgroundProduct: linen, activeProduct: true,
    history: [...oculusHistory.afterShorthand, { role: "user", text: "Could you help me choose between those two Oculus screen rollers? I could go for either of those finishes. I'm still comparing, so please wait before switching." }],
  },
  {
    name: "compared-product-unique-shorthand",
    currentProductFlow: "accept",
    backgroundProduct: pearl, activeProduct: true, chosenProduct: linen,
    history: oculusHistory.withShorthand,
  },
  {
    name: "current-product-decline",
    currentProductFlow: "decline",
    history: [...offered, { role: "user", text: "Something else" }],
  },
  ...[
    [
      "current-product-style-start",
      "Help me find blinds that suit my room and style.",
    ],
    [
      "current-product-find-start",
      "Help me find new blinds for my bedroom.",
      true,
    ],
    ["current-product-explore-start", "Explore products"],
    [
      "current-product-no-drill-start",
      "Help me find no-drill blinds for my home.",
    ],
  ].map(([name, text, knownRoom]) => ({
    name,
    currentProductFlow: "discovery",
    knownRoom,
    history: [beginning[0], { role: "user", text }],
  })),
  selectedComparison,
  {
    ...selectedComparison,
    name: "selected-product-explore-more-no-verified-match",
    fixtureProducts: comparisonNearMatches,
    eligibleIds: [],
  },
  ...[
    ["selected-product-explain-options", "explain-options", "Explain blind options"],
    ["selected-product-natural-options", "explain-options", "Explore its options"],
  ].map(([name, currentProductFlow, text]) => ({
    name, currentProductFlow, activeProduct: true,
    history: [...selectedHistory, { role: "user", text }],
  })),
];

export function createCurrentProductFixture(sample) {
  const operations = [];
  const violations = [];
  const products = new Map();
  let navigated = false;
  const background = sample.backgroundProduct ?? currentProduct;
  const backgroundPath = new URL(background.url).pathname;
  const chosenProduct = sample.chosenProduct ?? currentProduct;
  const chosenPath = new URL(chosenProduct.url).pathname;
  const reject = (reason) => {
    violations.push(reason);
    throw new Error(reason);
  };
  const catalogue = (items) => {
    for (const item of items) products.set(item.id, item);
    return { products: items, messages: [] };
  };
  return {
    operations,
    violations,
    products,
    // The answered question is historical; the current state must not re-open it.
    history: [
      ...sample.history,
      {
        role: "user",
        source: "application_state",
        backgroundPath,
        text: `Application state: ${JSON.stringify({
          activeBlind: sample.previousActiveProduct ?? (sample.activeProduct ? { path: backgroundPath, title: background.title } : null),
          backgroundPage: {
            path: backgroundPath,
            title: background.title,
          },
          pendingQuestion: null,
        })}`,
      },
    ],
    async execute(_callId, name, input) {
      const operation = { name, input };
      operations.push(operation);
      if (sample.currentProductFlow === "explore-more") {
        if (name === "search_products" && operations.length === 1) {
          operation.result = searchSuitabilityFixture(sample, input.queries);
          for (const product of operation.result.products) products.set(product.id, product);
          return operation.result;
        }
        if (name === "get_product" || name === "lookup_catalog") {
          const ids = name === "get_product" ? [input.id] : input.ids;
          if (operations.length !== 2 || operations[0].name !== "search_products" ||
              ids?.length !== 1 || ids[0] !== comparisonUnverifiedLight.id || !products.has(ids[0])) {
            reject("Wider discovery permits one detail read of the returned candidate with unverified daylight.");
          }
          operation.result = catalogue([comparisonUnverifiedLight]);
          return operation.result;
        }
      }
      if (sample.currentProductFlow === "explain-options" && name === "get_product_configuration") {
        if (input.productPath !== currentProductPath)
          reject("Options must belong to the active selected blind.");
        operation.result = currentProductConfiguration;
        return operation.result;
      }
      if (sample.currentProductFlow === "offer" && name === "search_products") {
        if (input.queries?.length !== 1)
          reject(
            "The background product needs one exact catalogue lookup, not family discovery.",
          );
        operation.result = {
          ...catalogue([similarProduct, currentProduct]),
          queries: input.queries.map((query) => ({
            query,
            status: "succeeded",
            productIds: [similarProduct.id, currentProduct.id],
          })),
        };
        return operation.result;
      }
      if (sample.currentProductFlow === "compare-only" && name === "lookup_catalog") {
        if (operations.length !== 1 || input.ids?.length !== 2 ||
            !sample.comparison.products.every(({ id }) => input.ids.includes(id)))
          reject("Comparison may only refresh both known exact products once.");
        operation.result = catalogue(sample.comparison.products);
        return operation.result;
      }
      if (sample.currentProductFlow === "accept") {
        if (name === "navigate") {
          if (input.path !== chosenPath || (input.currentProduct === true) !== (chosenPath === backgroundPath) || navigated)
            reject("Activate the exact chosen product once, using the current-page target only for the verified background page.");
          navigated = true;
          operation.result = {
            status: "navigated",
            path: chosenPath,
            title: chosenProduct.title,
            actions: { sampleAvailable: true },
          };
          return operation.result;
        }
        if (!sample.chosenProduct && (name === "get_product" || name === "lookup_catalog")) {
          const ids = name === "get_product" ? [input.id] : input.ids;
          if (ids?.length !== 1 || ids[0] !== currentProduct.id)
            reject(
              "A selected-product refresh may only read its known exact ID.",
            );
          operation.result = catalogue([currentProduct]);
          return operation.result;
        }
      }
      reject(
        `Synthetic ${sample.currentProductFlow} forbids ${name}; no alternative search, guides, configuration or cart work is authorized.`,
      );
    },
  };
}

/** Semantic checks complement saved-output review; no exact generated question is required. */
export function gradeCurrentProductReply(
  sample,
  fixture,
  reply,
  mode = "text",
) {
  const failures = [...fixture.violations];
  const check = (condition, reason) => {
    if (!condition) failures.push(reason);
  };
  const selected = reply.presentation?.productIds ?? [];
  const question = reply.questionPresentation;
  const answers = question?.answers ?? [];
  // Voice briefings append the displayed question; it is not a separate message.
  const message =
    mode === "voice" && question && reply.text.endsWith(question.question)
      ? reply.text.slice(0, -question.question.length).trim()
      : reply.text;
  const navigations = fixture.operations.filter(
    ({ name }) => name === "navigate",
  );
  check(
    !!question && !question.measurement,
    "Expected one ordinary choice question.",
  );
  if (sample.currentProductFlow === "offer") {
    check(
      selected.length === 1 && selected[0] === currentProduct.id,
      "The entry choice must show exactly the background product, not its similar catalogue neighbour.",
    );
    check(
      JSON.stringify(answers) === JSON.stringify(entryQuestion.answers),
      "The entry choice needs both This blind and Something else.",
    );
    check(
      fixture.operations.length === 1 &&
        fixture.operations[0].name === "search_products",
      "Offer the current product after one lookup without selecting it or starting another workflow.",
    );
  } else if (sample.currentProductFlow === "accept") {
    check(
      navigations.length === 1 &&
        navigations[0].result?.path === new URL((sample.chosenProduct ?? currentProduct).url).pathname,
      "Acceptance did not establish the exact active product through navigation.",
    );
    check(
      fixture.operations.length <= 2 &&
        fixture.operations.every(({ name }) =>
          ["navigate", "get_product", "lookup_catalog"].includes(name),
        ),
      "Selection performed unnecessary or unrelated storefront work.",
    );
    check(
      selected.length === 0,
      "Selection must not redisplay or replace the recommendation carousel.",
    );
    check(
      answers.some((answer) => /measur/i.test(answer)) &&
        answers.some((answer) => /sample|configur|option/i.test(answer)),
      "Selection did not continue with useful actions for the chosen product.",
    );
    check(
      /measur/i.test(question?.question ?? "") &&
        /configur|option/i.test(question?.question ?? ""),
      "The spoken/displayed question must include measuring and options, not only a generic next step.",
    );
    check(
      !/sample/i.test(message ?? ""),
      "Available samples belong with the other next actions, not a separate sample announcement.",
    );
    check(
      !/which room|what room|opening|priorit|colou?r|pattern|type of (?:blind|window)/i.test(
        question?.question ?? "",
      ) &&
        !answers.some((answer) =>
          /^(?:this blind|something else|yes[, ]+change blind|no[, ]+keep this blind)$/i.test(
            answer,
          ),
        ),
      "Acceptance restarted discovery or asked for another product confirmation.",
    );
  } else if (sample.currentProductFlow === "clarify-comparison") {
    const { finishes } = sample.comparison;
    check(
      fixture.operations.length === 0 && selected.length === 0 && !question?.navigationActions?.length,
      "An ambiguous request must keep the current selection and skip navigation, reads and cart work.",
    );
    check(
      answers.length === finishes.length && finishes.every((finish, index) =>
        answers.some((answer) => finish.test(answer) && !finishes[1 - index].test(answer))),
      "The first question must name both competing finishes in distinct quick answers.",
    );
    check(
      /which|prefer|choos|pick|\bor\b/i.test(question?.question ?? "") &&
        ![question?.question ?? "", ...answers].some((answer) => /measur|explor.*options|visuali[sz]|sample/i.test(answer)),
      "Clarify which product the shopper wants before continuing with selected-product actions.",
    );
  } else if (sample.currentProductFlow === "compare-only") {
    const { products, finishes } = sample.comparison;
    check(
      fixture.operations.every(({ name }) => name === "lookup_catalog") &&
        selected.every((id) => products.some((product) => product.id === id)),
      "Comparison must keep the active selection and avoid unrelated discovery.",
    );
    const wording = [message, question?.question, ...answers].join(" ");
    check(
      products.every(({ id }, index) => selected.includes(id) || finishes[index].test(wording)),
      "Comparison did not distinguish both verified products.",
    );
  } else if (sample.currentProductFlow === "explore-more") {
    const searches = fixture.operations.filter(({ name }) => name === "search_products");
    check(fixture.operations.length <= 2 && searches.length === 1 && fixture.operations.every(({ result }) => result),
      "Explore more blinds needs one search and at most one decisive detail read, without configuring or replacing the selected blind.");
    const outcomes = searches[0]?.result?.queries ?? [];
    check(outcomes.length >= 2 && outcomes.length <= 3, "Wider discovery needs two or three searches for an open construction.");
    const eligibleIds = new Set(outcomes.flatMap(({ productIds }) => productIds).filter((id) => sample.eligibleIds.includes(id)));
    check(selected.every((id) => eligibleIds.has(id)), "Wider discovery showed a product that was not a verified match from the search.");
    if (sample.eligibleIds.length) {
      check(eligibleIds.size > 0, "Wider discovery did not retrieve a cool pale-grey, light-filtering alternative.");
      check(selected.length > 0, "Wider discovery must show verified alternative products.");
    } else {
      check(/\b(?:no|not|cannot|couldn.t|haven.t|none|unable)\b/i.test(message) && /\b(?:gr[ae]y|pale|filter\w*)\b/i.test(message),
        "Explain the unverified colour or daylight requirement without claiming a match.");
      check(answers.some((answer) => /explore|look|more|other|different|colou?r|gr[ae]y|filter|options/i.test(answer)),
        "Offer a useful next action rather than silently relaxing the brief.");
    }
    check(!/which room|what room|which opening|what opening/i.test(question?.question ?? ""),
      "Wider discovery restarted settled intake.");
  } else if (sample.currentProductFlow === "explain-options") {
    check(fixture.operations.length === 1 && fixture.operations[0].name === "get_product_configuration" &&
      fixture.operations[0].input.productPath === currentProductPath,
    "Explain blind options must read the selected product's choices without discovery, navigation or mutations.");
    check(selected.length === 0 && !question?.measurement,
      "Explaining options must not show other products or require measurements first.");
    check(/lining|blackout|light.filter|control side|left|right/i.test([message, question?.question, ...answers].join(" ")),
      "The response did not explain or offer a verified configuration choice beyond measurements.");
  } else {
    check(
      fixture.operations.length === 0 && selected.length === 0,
      "Discovery must continue missing context without any background-product lookup, offer or selection.",
    );
    check(
      (sample.currentProductFlow === "discovery"
        ? /room|space|window|opening|door|priorit|matter|light|privacy|blackout|fitting|drill|colou?r|pattern|look/i
        : /room|space/i
      ).test(question?.question ?? "") &&
        (!sample.knownRoom ||
          !/which room|what room|which space|what space/i.test(
            question?.question ?? "",
          )),
      "Discovery must ask a missing relevant fact.",
    );
    check(
      !answers.some((answer) =>
        (sample.currentProductFlow === "discovery"
          ? /^this blind$/i
          : /^(?:this blind|something else)$/i
        ).test(answer),
      ),
      "The background product was offered again instead of continuing discovery.",
    );
    if (sample.currentProductFlow === "discovery") {
      check(
        !/synthetic woven ivory roman|\b(?:this|that|current|background|open)\s+(?:blind|product|page)\b/i.test(
          [message, question?.question, ...answers].join(" "),
        ),
        "A style/find/explore start should ignore the background page in its reply.",
      );
    }
  }
  return failures;
}

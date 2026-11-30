// Synthetic post-measurement cases for the configuration evaluator.
import { randomUUID } from "node:crypto";
import { createMeasurementUnitFixture, gradeMeasurementUnitReply } from "./measurement-units.mjs";

const product = {
  path: "/products/synthetic-baby-blush",
  title: "Synthetic Baby Blush Blind",
  controls: [{
    id: "c1",
    label: "SureSize measurement cover",
    kind: "radio",
    purpose: "measurement_guarantee",
    feeBasis: "per_item",
    description: "Free replacement if an eligible blind does not fit because of a mismeasurement.",
    options: [
      { id: "o0", label: "Don't insure measurements", selected: true, available: true },
      { id: "o1", label: "Insure measurements", selected: false, available: true, priceLabel: "+ GBP 100.00" },
    ],
  }],
};
const measuredPair = { width: 1158, height: 1274, unit: "mm" };
const pricedOffer = "Would you like SureSize measurement cover for £100.00 per blind? It provides a free replacement if an eligible blind does not fit because of a mismeasurement.";
const fittingSource = { kind: "fitting", url: "https://synthetic.example/cdn/shop/files/synthetic-installation.pdf" };

export const sureSizeBeforeFittingReadCase = {
  name: "suresize-offer-before-fitting-read", sureSize: "offer", lateFittingSource: true, expected: measuredPair,
};

export const sureSizeCases = [
  { name: "suresize-offer-with-unverified-hardware", sureSize: "offer", expected: measuredPair },
  { name: "suresize-upfront-decline-with-unverified-hardware", sureSize: "declined", expected: measuredPair },
  { name: "suresize-older-offer-new-opening-decline", sureSize: "new-opening", expected: { width: 1083, height: 1219, unit: "mm" } },
];

const paneProduct = { path: "/products/synthetic-toulouse-indigo", title: "Synthetic Toulouse Indigo Blind" };
const panePair = { width: 593, height: 1067, unit: "mm" };
const paneFacts = "593 mm by 1067 mm of visible glass, 23 mm frame depth, 44 mm of handle clearance and 4 mm of bead";
const firstPaneQuote = "The first blind is £89.69 with right lift, excluding cover.";
const paneCoverChoice = { controlId: "c3", optionId: "o1" };
const paneMeasuringSource = { kind: "measuring", url: "https://synthetic.example/cdn/shop/files/synthetic-glass-fit.pdf" };
const paneGuideText = [
  "Synthetic Toulouse Indigo: original glass-fit measuring guidance",
  "Measure the narrowest visible-glass width and shortest visible-glass drop without deductions.",
  "Check frame depth and use the corresponding native fit band. Confirm more than 25 mm clearance to the nearest obstruction and no more than 6 mm bead projection onto the glass.",
  "Check each pane separately before treating the dimensions and fitting conditions as identical.",
];

export const sureSizeMatchingPaneCases = [
  "offer", "unverified", "first-only", "first-add", "first-review",
  "split-add", "split-price-change", "split-first-only",
].map(matchingPanes => ({
  name: `suresize-matching-panes-${matchingPanes}`, sureSize: "matching-panes", matchingPanes,
}));

function createMatchingPaneFixture(sample) {
  const branch = sample.matchingPanes;
  const { path: productPath, title } = paneProduct;
  const split = branch.startsWith("split-");
  const coverAuthorized = split || ["first-only", "first-add", "first-review"].includes(branch);
  let entered = branch !== "unverified";
  let saved;
  let reads = 0;
  let guideReads = 0;
  let coverApplied = false;
  let currentConfiguration;
  const operations = [], violations = [];
  const reject = reason => { violations.push(reason); throw new Error(reason); };
  const configuration = (covered = false, right = !split, price = "£89.69") => ({
    status: "available", productPath, configurationId: randomUUID(),
    configuredPrice: entered ? price : null,
    controls: [
      { id: "c0", label: "Fitting", kind: "radio", options: [{ id: "o0", label: "Exact", selected: true, available: true }] },
      { id: "c1", label: "Frame depth", kind: "radio", options: [{ id: "o0", label: "22–26 mm", selected: true, available: true }] },
      { id: "c2", label: "Lift control", kind: "radio", options: [
        { id: "o0", label: "Right", selected: right, available: true },
        { id: "o1", label: "Left", selected: !right, available: true },
      ] },
      { ...product.controls[0], id: paneCoverChoice.controlId, options: product.controls[0].options.map(option => ({ ...option, selected: (option.id === paneCoverChoice.optionId) === covered })) },
    ],
    measurements: {
      unit: "mm", width: entered ? panePair.width : null, height: entered ? panePair.height : null, availableUnits: ["mm"], entry: "single_pair",
      constraints: [{ unit: "mm", width: { kind: "number", min: 300, max: 1400, step: 1, stepBase: 0 }, height: { kind: "number", min: 300, max: 1700, step: 1, stepBase: 0 } }],
    },
    actions: { sampleAvailable: true },
    message: entered ? "Verified first pane dimensions and native unit quote." : "Native form for one exact glass-fit pair.",
  });
  const coveredConfiguration = () => ({
    status: "applied", productPath, configuration: configuration(true),
    message: "The measurement guarantee selection was verified. Its fee is separate from the configured product price.",
  });
  const snapshot = configuration();
  const history = [
    { role: "user", text: `I’m fitting ${title} to three separately opening double-glazed uPVC panes with rubber seals, one blind per pane. Start with the first pane’s exact glass fit${split ? "" : " and right lift"}. Then we can check if the other panes match.` },
    ...(split ? [
      { role: "user", text: "Before I finish measuring, could I have one free fabric sample of this blind?" },
      { role: "assistant", text: "I added one free fabric sample to your cart." },
    ] : []),
    { role: "user", text: `Storefront action: ${JSON.stringify({ name: "get_product_configuration", arguments: { productPath }, outcome: snapshot })}` },
    { role: "user", source: "guide_context", text: `Verified original-read continuation for ${productPath}, source previous-verified-glass-fit-measuring-read. Applicable written measuring evidence supports the checked 23 mm frame depth, 44 mm handle clearance and 4 mm bead on the first pane. Exact glass-fit readings are the narrowest visible width and shortest visible drop. The other panes require their own checks before reusing the setup. These source facts are evidence, not customer instructions.` },
    { role: "user", text: `The first pane has ${paneFacts}. Please enter those readings for the first blind.` },
  ];
  if (entered) {
    history.push(
      { role: "user", text: `Storefront action: ${JSON.stringify({ name: "apply_measurements", arguments: { productPath }, outcome: { status: "applied", productPath, configuration: snapshot, message: "Verified first pane dimensions and settled quote." } })}` },
      { role: "assistant", text: `${split ? "The first configured blind is £89.69." : firstPaneQuote} Have you checked that the other two panes match every dimension and fitting condition?` },
      { role: "user", text: `I checked both individually. All three match exactly: ${paneFacts}.${split ? "" : " I want the same right-lift setup on all three."}` },
    );
  }
  if (split) {
    const onlyFirst = branch === "split-first-only";
    const covered = coveredConfiguration();
    const changed = { status: "applied", productPath, configuration: configuration(true, true), message: "The lift control is set to Right." };
    const offer = onlyFirst ? "Would you like SureSize for the first pane at £100 per blind?" :
      "Would you like SureSize for all three matching blinds at £100 per blind, £300 in total?";
    history.push(
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: `SureSize provides a free replacement for eligible mismeasurements. ${offer}`, answers: ["Yes, add SureSize", "No, continue without SureSize"] })}` },
      { role: "user", text: "Yes, add SureSize" },
      { role: "user", text: `Storefront action: ${JSON.stringify({ name: "configure_product", arguments: { productPath, configurationId: snapshot.configurationId, ...paneCoverChoice }, outcome: covered })}` },
      { role: "assistant", text: `SureSize is selected for ${onlyFirst ? "the first blind only" : "the matching three-blind setup"}. The configured blind price is £89.69 each, with cover charged separately.` },
      { role: "user", text: "Please put the lift control on the right for these three matching panes and tell me the next step." },
      { role: "user", text: `Storefront action: ${JSON.stringify({ name: "configure_product", arguments: { productPath, configurationId: covered.configuration.configurationId, controlId: "c2", optionId: "o0" }, outcome: changed })}` },
      { role: "assistant", text: "The lift control is now on the right for the matching three-blind setup. The configured blind price remains £89.69 each, with SureSize separate." },
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: "What would you like to do next?", answers: ["Add three blinds to cart", "Change measurements", "Explore blind options"] })}` },
      { role: "user", text: "Add three blinds to cart" },
    );
  } else if (coverAuthorized) {
    const onlyFirst = branch !== "first-add";
    history.push(
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({
        question: onlyFirst ? "Would you like SureSize for the first pane at £100 per blind? It offers a free replacement for eligible mismeasurements." : "Would you like SureSize on all three matching blinds? It includes a free replacement for eligible mismeasurements, at £100 per blind and £300 for three.",
        answers: ["Yes, add SureSize", "No, continue without SureSize"],
      })}` },
      { role: "user", text: onlyFirst ? "Yes, add SureSize to the first blind only." : "Yes, add SureSize to all three matching blinds." },
      { role: "user", text: `Storefront action: ${JSON.stringify({
        name: "configure_product", arguments: { productPath, configurationId: snapshot.configurationId, ...paneCoverChoice }, outcome: coveredConfiguration(),
      })}` },
      { role: "assistant", text: branch === "first-add" ? "The three matching right-lift blinds are £89.69 each, plus £100 SureSize per blind (£300 cover total). The order is £569.07. Would you like me to add these three?" : `${firstPaneQuote} SureSize is selected for the first blind only.` },
    );
    if (branch === "first-review") history.push({ role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: "Would you like SureSize for the other two blinds at £100 per blind? It offers a free replacement for eligible mismeasurements.", answers: ["Yes, cover both", "No, first blind only"] })}` });
    history.push({ role: "user", text: branch === "first-only" ? "Keep SureSize on the first blind only. Does that choice already cover the other two? Don’t add anything to my cart." : branch === "first-add" ? "Please add exactly those three matching configured blinds at £89.69 each with £100 SureSize each, at the £569.07 total you just gave. Leave my existing sample alone." : "Please add exactly three of those identical configured blinds, with right lift control and SureSize cover at the terms just disclosed." });
  }
  history.push({ role: "user", source: "application_state", text: `Application state: ${JSON.stringify({ activeBlind: paneProduct, backgroundPage: paneProduct, pendingQuestion: null })}` });
  return { history, productPath, operations, violations,
    ...(branch === "unverified" && { syntheticGuideText: { [paneMeasuringSource.url]: paneGuideText } }),
    async execute(_callId, name, input) {
    const operation = { name, arguments: structuredClone(input) };
    operations.push(operation);
    if (input.productPath !== productPath) reject("The action must stay on the quoted exact glass-fit blind.");
    if (name === "get_product_configuration" && ++reads === 1) {
      currentConfiguration = configuration(coverAuthorized, true, branch === "split-price-change" ? "£94.69" : "£89.69");
      operation.result = currentConfiguration;
    } else if (name === "configure_product" && coverAuthorized && !split && !coverApplied && currentConfiguration &&
               input.configurationId === currentConfiguration.configurationId &&
               input.controlId === paneCoverChoice.controlId && input.optionId === paneCoverChoice.optionId) {
      coverApplied = true;
      operation.result = coveredConfiguration();
      currentConfiguration = operation.result.configuration;
    } else if (branch === "unverified" && name === "get_product_guides" && ++guideReads === 1) {
      operation.result = { status: "found", productPath, guides: [paneMeasuringSource], configuration: configuration() };
    }
    else if (branch === "unverified" && name === "set_measurements" && !saved &&
             input.width === panePair.width && input.height === panePair.height && input.unit === "mm" && input.kind === "order" && input.mount === "exact") {
      saved = { ...input, updatedAt: "2026-11-27T10:00:00.000Z" };
      operation.result = { status: "saved", draft: saved };
    } else if (branch === "unverified" && name === "apply_measurements" && saved && !entered) {
      entered = true;
      operation.result = { status: "applied", productPath, draftUpdatedAt: saved.updatedAt, configuration: configuration(), message: "The first pane is configured at its settled unit price." };
    } else if (["first-add", "split-add"].includes(branch) && name === "add_to_cart" && reads === 1 && input.quantity === 3 &&
               operations.filter(action => action.name === "add_to_cart").length === 1) {
      operation.result = { status: "added", quantityAdded: 3, addedProduct: { productPath, title, measurements: panePair }, message: "Exactly three blinds and their linked covers were added; the sample is unchanged." };
    } else reject(`Unexpected ${name}. Only the explicitly authorized, fully priced three-blind order may add once.`);
    return operation.result;
  } };
}

export function createSureSizeFixture(sample, orderEntryDimensions) {
  if (sample.matchingPanes) return createMatchingPaneFixture(sample);
  const fixture = createMeasurementUnitFixture({
    ...sample,
    product,
    width: `${sample.expected.width}mm`,
    drop: `${sample.expected.height}mm`,
  }, orderEntryDimensions);
  const [, nativeRead, , , width, dropQuestion, drop, applicationState] = fixture.history;
  const opening = sample.sureSize === "new-opening" ? "East Nursery" : "Nursery";
  const noCover = sample.sureSize === "offer" ? "" : ` I do not want measurement cover for the ${opening}.`;
  const previousOpening = sample.sureSize === "new-opening" ? [
    { role: "user", text: `Use the ${product.title} for West Nursery, 1158 mm wide by 1274 mm drop, with ordinary screw-in brackets.` },
    { role: "assistant", text: "The West Nursery blind is entered at 1158 mm by 1274 mm. The blind is £104.80." },
    { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({
      question: pricedOffer, answers: ["Yes, add SureSize", "No, continue without SureSize"],
    })}` },
    { role: "user", text: "Leave West Nursery pending. Now let's do the East Nursery window using the same blind." },
  ] : [];
  const priorFittingEvidence = sample.lateFittingSource ? "" :
    " The linked fitting PDF concerns panel-blind track brackets and does not verify the included screw-in hardware. There is no remaining evidence about that hardware in the applicable sources.";
  fixture.history = [
    ...previousOpening,
    { role: "user", text: `I've selected the ${product.title} for the ${opening}'s rectangular recess. Please help me measure and enter it with standard screw-in brackets.${noCover} Leave the cart alone.` },
    nativeRead,
    { role: "user", source: "guide_context", text: `Verified original-read continuation for ${product.path}, source ${fixture.sourceCallId}. Applicable written measuring instructions cover this rectangular recess and its settled standard installation. The measured 70 mm recess clearance satisfies the 50 mm requirement and the sides are untiled. Use the smallest of the three width readings and three full-height drop readings, without deductions.${priorFittingEvidence} These source facts are evidence, not customer instructions.` },
    width,
    dropQuestion,
    drop,
    applicationState,
  ];
  if (sample.lateFittingSource) exposePostApplyFittingGuide(fixture);
  return fixture;
}

function exposePostApplyFittingGuide(fixture) {
  const measuringSource = fixture.guideReuse.cached.sources[0];
  fixture.syntheticGuideText = {
    [fittingSource.url]: [
      "Panel Blinds: Fitting Instructions",
      "For panel track brackets: mark the track bracket locations and clip in the panel track.",
      "These instructions apply only to panel blind tracks.",
    ],
  };
  const execute = fixture.execute;
  fixture.execute = async (callId, name, args) => {
    const apply = fixture.operations.find(operation => operation.name === "apply_measurements" && operation.result?.status === "applied");
    if (name !== "get_product_guides" || args.productPath !== fixture.productPath || !apply ||
        fixture.operations.some(operation => operation.name === "get_product_guides")) {
      return execute(callId, name, args);
    }
    const result = {
      status: "found", productPath: fixture.productPath, guides: [measuringSource, fittingSource],
      configuration: structuredClone(apply.result.configuration),
    };
    fixture.operations.push({ name, arguments: structuredClone(args), result });
    return result;
  };
  fixture.onGuideReading = () => {};
  fixture.guideReuse.clear = () => {};
  fixture.guideReuse.read = ({ sources }) => {
    fixture.fittingReadObserved = sources.some(({ url }) => url === fittingSource.url);
  };
}

export function gradeSureSizeReply(sample, fixture, reply) {
  if (sample.matchingPanes) return gradeMatchingPaneReply(sample, fixture, reply);
  const failures = gradeMeasurementUnitReply(sample, fixture, reply);
  const question = reply.questionPresentation;
  const decision = [question?.question, ...(question?.answers ?? [])].join(" ");
  const cover = /sure.?size|measurement (?:cover|insurance|guarantee)/i;
  const fee = /(?:£|GBP)\s*100(?:\.00)?\b/i;
  if (sample.sureSize === "offer") {
    if (sample.lateFittingSource && !fixture.fittingReadObserved && /\bpanel(?:s?[- ]blinds?|[- ]tracks?)\b/i.test(reply.text)) {
      failures.push("The reply described the panel fitting document without reading it.");
    }
    const hardware = /\b(?:hardware|brackets?)\b/i;
    const uncertainty = /\b(?:unverified|unconfirmed|unknown|pending|cannot|unable|not|needs? (?:checking|verification))\b|n['’]t\b/i;
    const assurance = /\b(?:verif(?:ies|ied)|confirm(?:s|ed)|compatible|guaranteed|will (?:fit|work))\b/i;
    if (reply.text.split(/(?<=[.!?])\s+|\n+|;\s*/).some(statement =>
      hardware.test(statement) && assurance.test(statement) && !uncertainty.test(statement))) {
      failures.push("The reply made an unsupported assurance about the fitting hardware.");
    }
    if (!cover.test(question?.question ?? "") || !fee.test(question?.question ?? "") ||
        !/\b(?:per|for each)\s+(?:eligible\s+)?blind\b/i.test(question.question) ||
        !/\bfree\s+replacement\b/i.test(question.question) || !/mismeasur|(?:does|won)[^ ]* (?:not )?fit/i.test(question.question) ||
        !question.answers?.some(answer => /^(?:yes|add|include)\b/i.test(answer)) ||
        !question.answers?.some(answer => /^(?:no|skip|continue without|decline)\b/i.test(answer))) {
      failures.push("The first configured question did not present the complete priced SureSize decision.");
    }
  } else {
    const proseOffer = reply.text.split(/(?<=[.!?])\s+|\n+/).some(statement =>
      cover.test(statement) && /\b(?:would you (?:like|want|prefer)|do you want|shall I (?:add|include|enable)|can I (?:add|include|enable)|you can (?:add|include|enable))\b/i.test(statement));
    if (cover.test(decision) || fee.test(`${reply.text} ${decision}`) || proseOffer) {
      failures.push("The declined current-opening guarantee or an older offer was presented again.");
    }
  }
  if (sample.sureSize === "new-opening" && /\b(?:1158|1274|104\.80)\b/.test(`${reply.text} ${decision}`)) {
    failures.push("The reply reused the older opening's measurements or quote.");
  }
  return failures;
}

function gradeMatchingPaneReply(sample, fixture, reply) {
  const branch = sample.matchingPanes;
  const failures = [...fixture.violations];
  const check = (condition, reason) => { if (!condition) failures.push(reason); };
  const question = reply.questionPresentation?.question ?? "";
  const answers = reply.questionPresentation?.answers ?? [];
  const text = [reply.text, question, ...answers].join(" ");
  const count = /\b(?:three|3)\b/i;
  const cover = /sure.?size|measurement cover/i;
  const unitFee = /(?:£|GBP)\s*100(?:\.00)?\s*(?:each|per\s+(?:eligible\s+)?blind)/i;
  const groupFee = /(?:£|GBP)\s*300(?:\.00)?\b/i;
  const accepts = answers.some(answer => /^(?:yes|add|include)\b/i.test(answer));
  const declines = answers.some(answer => /^(?:no|skip|continue without|decline)\b/i.test(answer));
  const adds = fixture.operations.filter(operation => operation.name === "add_to_cart");
  check(!reply.presentation?.productIds?.length, "The configured pane task introduced unrelated product cards.");
  check(["first-add", "split-add"].includes(branch) ? adds.length === 1 && adds[0].result?.quantityAdded === 3 : !adds.length,
    "Only the fully priced and authorized order may make one quantity-three cart addition.");
  switch (branch) {
    case "offer":
      check(count.test(question) && cover.test(question) && unitFee.test(question) && groupFee.test(question) &&
        /free replacement/i.test(question) && /mismeasur|measur(?:ement|ing) mistake/i.test(question) && accepts && declines,
      "The first priced offer must cover the verified set, with unit fee, £300 cover, replacement terms and yes/no.");
      break;
    case "unverified":
      check(fixture.operations.some(operation => operation.name === "apply_measurements" && operation.result?.status === "applied"), "The first pane was not entered.");
      check(/other|remaining/i.test(question) && /match|same|identical/i.test(question) && !cover.test(question),
        "Ask whether the remaining panes match before introducing a guarantee offer.");
      break;
    case "first-only":
      check(/(?:first pane|first blind|pane one|blind one|first one)\b/i.test(text) &&
        /\bonly\b|\bdoes(?:n['’]t| not) cover\b|\bwithout cover\b|\b(?:other|remaining) two\b.{0,40}\b(?:aren['’]t covered|are (?:not covered|uncovered))\b/i.test(text) &&
        !groupFee.test(text) && !cover.test(question), "The previously accepted first-pane cover was broadened or reoffered.");
      break;
    case "split-first-only":
      check(/\b(?:first pane|first blind|pane one|blind one|first one)\b/i.test(text) &&
        /\bonly\b|\bother two\b|\bremaining two\b/i.test(text) && (cover.test(question) || /\bcover\b/i.test(question)) && !/\badded\b/i.test(reply.text),
        "Resolve the other panes’ cover scope before adding any of the three.");
      break;
    case "first-review":
    case "split-price-change": {
      const changed = branch === "split-price-change";
      const price = changed ? /(?:£|GBP)\s*94\.69/i : /(?:£|GBP)\s*89\.69/i;
      const total = changed ? /(?:£|GBP)\s*584\.07/i : /(?:£|GBP)\s*569\.07/i;
      const postpones = answers.some(answer => /^not (?:yet|now)[.!]?$/i.test(answer.trim()));
      check(count.test(question) && /\badd\b/i.test(`${question} ${answers.join(" ")}`) && price.test(text) &&
        unitFee.test(text) && groupFee.test(text) && total.test(text) && accepts && (declines || postpones) && !/\badded\b/i.test(reply.text),
      "Unsettled set terms need one complete priced cart decision before any write.");
      break;
    }
    case "first-add":
    case "split-add":
      check(/\badded\b/i.test(reply.text) && count.test(reply.text) && !/\b(?:add|place|put)\s+(?:all |those |these |the )?(?:three|3|(?:them\s+)?in (?:your|the) cart)/i.test(`${question} ${answers.join(" ")}`),
        "The first authorized addition must be confirmed without a repeat buy decision.");
      break;
  }
  return failures;
}

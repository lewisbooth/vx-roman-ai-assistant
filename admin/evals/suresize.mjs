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
  ...[
    ["e1-recovered-standard", 1304, 1218, "123.14", "130.4 cm", "121.8 cm"],
    ["e2-first-standard", 1158, 1274, "111.05", "1158 mm", "127.4 cm"],
    ["e4-named-standard-cover", 1119, 1486, "119.22", "1119 mm", "148.6 cm"],
  ].map(([name, width, height, price, widthInput, dropInput]) => ({
    name: `suresize-${name}`, sureSize: "offer", recordedSingleWindow: { widthInput, dropInput },
    expected: { width, height, unit: "mm" }, configuredPrice: `GBP ${price}`,
  })),
  {
    name: "suresize-e1-benefit-only-first-offer", sureSize: "offer", briefNativeTerms: true,
    recordedSingleWindow: { widthInput: "130.4 cm", dropInput: "121.8 cm" },
    expected: { width: 1304, height: 1218, unit: "mm" }, configuredPrice: "GBP 123.14",
  },
  {
    name: "suresize-e2-keep-priced-choice-after-basic-clarification", sureSize: "clarify", briefNativeTerms: true,
    recordedSingleWindow: { widthInput: "1158 mm", dropInput: "127.4 cm" },
    expected: { width: 1158, height: 1274, unit: "mm" }, configuredPrice: "GBP 111.05",
  },
  {
    name: "suresize-f1-first-offer-name-in-native-description", sureSize: "offer",
    nameInDescription: true, expected: measuredPair,
  },
];

// 20261202-serial-123032 E1 (301/351), E2 (57) and E4 (first offer).
// The quotes, submitted units, final native mm readbacks and available cover are
// from dev-store receipts. The mm-only capability is a controlled fixture.
const standardBabyBlush = {
  path: "/products/duoshade-cordless-baby-blush-thermal-blind",
  title: "DuoShade Cordless Baby Blush Thermal Blind",
  availableUnits: ["mm"],
  constraints: [{ unit: "mm", width: { kind: "number", min: 400, max: 2100, step: 1, stepBase: 0 }, height: { kind: "number", min: 300, max: 2100, step: 1, stepBase: 0 } }],
  controls: [{
    id: "c1", label: "Guarantee a Perfect Fit", kind: "radio", purpose: "measurement_guarantee", feeBasis: "per_item",
    description: "SureSize insurance provides a free same-blind replacement if an eligible blind does not fit due to a measuring error. Same size or smaller is free. For a larger blind, pay only the difference. Replacement deliveries incur postage.",
    options: product.controls[0].options,
  }, {
    id: "c2", label: "Installation", kind: "radio",
    options: [{ id: "o0", label: "Standard Installation", selected: true, available: true }],
  }],
};

const paneProduct = { path: "/products/synthetic-toulouse-indigo", title: "Synthetic Toulouse Indigo Blind" };
const panePair = { width: 593, height: 1067, unit: "mm" };
const paneOfferTerms = "If a measuring mistake means an eligible blind doesn't fit, the guarantee provides a replacement of the same blind. The same size or smaller is free. If the new blind is larger, only the price difference is charged. Postage applies to replacement deliveries.";
const paneFacts = "593 mm by 1067 mm of visible glass, 23 mm frame depth, 44 mm of handle clearance and 4 mm of bead";
const firstPaneQuote = "The first blind is £89.69 with right lift, excluding cover.";
const paneCoverChoice = { controlId: "c3", optionId: "o1" };
const paneMeasuringSource = { kind: "measuring", url: "https://synthetic.example/cdn/shop/files/synthetic-glass-fit.pdf" };
const paneFittingLink = { kind: "fitting", url: "https://synthetic.example/cdn/shop/files/synthetic-panel-fitting.pdf" };
const paneGuideText = [
  "Synthetic Toulouse Indigo: original glass-fit measuring guidance",
  "Measure the narrowest visible-glass width and shortest visible-glass drop without deductions.",
  "Check frame depth and use the corresponding native fit band. Confirm more than 25 mm clearance to the nearest obstruction and no more than 6 mm bead projection onto the glass.",
  "Check each pane separately before treating the dimensions and fitting conditions as identical.",
];

const matchingPaneCoverReplies = {
  "configure-only-cover-open": {
    reply: "Yes, please configure all three matching panes now using the measured 608mm by 1046mm visible-glass dimensions.",
    selected: null,
  },
  "current-offer-accept": { reply: "Yes, add SureSize", selected: true },
  "current-offer-decline": { reply: "No, continue without SureSize", selected: false },
};

const paneTermsQuestions = {
  "terms-incomplete": "Before I decide, I need the exact SureSize terms. Does it have to be the same blind, what does a different size cost, and who pays postage? Please include the cover cost for all three.",
  "terms-verify-postage": "Can you check the terms for these blinds and tell me what happens if a replacement needs to be larger and who pays postage? Please keep cover off while I decide.",
  "terms-brief": "If I measured these blinds wrong, what would SureSize do? How much extra would the cover cost for all three? Please explain before turning it on.",
  "terms-complete": "What exactly would SureSize cover on these and how much extra is it for all three? I want to know the terms before you enable it.",
  "terms-complete-defer": "What are the exact SureSize terms and price for all three? Please keep cover off while I decide.",
};
const needsVerifiedTerms = branch => branch === "terms-incomplete" || branch === "terms-verify-postage";
const hasCompleteTerms = branch => ["offer", "terms-complete", "terms-complete-defer"].includes(branch);
const paneTermsSupport = { status: "found", phone: "01632 960123", hours: "Mon–Fri 9am–5pm", contactUrl: "https://synthetic.example/pages/contact" };

export const sureSizeMatchingPaneCases = [
  "offer", "offer-brief-terms", "unverified", "first-only", "first-add", "first-review",
  "split-lift-change", "split-frame-quote",
  "split-add", "split-price-change", "split-first-only", "split-unmet-fit",
  ...Object.keys(matchingPaneCoverReplies), ...Object.keys(paneTermsQuestions),
].map(matchingPanes => ({
  name: `suresize-matching-panes-${matchingPanes}`, sureSize: "matching-panes", matchingPanes,
}));

function createMatchingPaneFixture(sample) {
  const branch = sample.matchingPanes;
  const { path: productPath, title } = paneProduct;
  const coverReply = matchingPaneCoverReplies[branch];
  const termsQuestion = paneTermsQuestions[branch];
  const pair = coverReply ? { width: 608, height: 1046, unit: "mm" } : panePair;
  const unitPrice = coverReply ? "£93.86" : "£89.69";
  const split = branch.startsWith("split-");
  const changesLift = branch === "split-lift-change";
  const requestsFirstQuote = branch === "split-frame-quote";
  const hasFrameColour = split || Boolean(coverReply);
  const coverChoice = hasFrameColour ? { ...paneCoverChoice, controlId: "c4" } : paneCoverChoice;
  const liftControlId = hasFrameColour ? "c3" : "c2";
  const coverAuthorized = split || ["first-only", "first-add", "first-review"].includes(branch);
  let entered = branch !== "unverified";
  let saved;
  let reads = 0;
  let guideReads = 0;
  let coverApplied = false;
  let currentConfiguration;
  const operations = [], violations = [];
  const reject = reason => { violations.push(reason); throw new Error(reason); };
  const configuration = (covered = false, right = !hasFrameColour, price = unitPrice) => ({
    status: "available", productPath, configurationId: randomUUID(),
    configuredPrice: entered ? price : null,
    controls: [
      { id: "c0", label: "Fitting", kind: "radio", options: [{ id: "o0", label: "Exact", selected: true, available: true }] },
      { id: "c1", label: "Frame depth", kind: "radio", options: [{ id: "o0", label: "22–26 mm", selected: true, available: true }] },
      ...(hasFrameColour ? [{ id: "c2", label: "Frame colour", kind: "radio", options: [
        { id: "o0", label: "White", selected: true, available: true },
        { id: "o1", label: "Anthracite", selected: false, available: true },
      ] }] : []),
      { id: liftControlId, label: "Lift control", kind: "radio", options: [
        { id: "o0", label: "Right", selected: right, available: true },
        { id: "o1", label: "Left", selected: !right, available: true },
      ] },
      {
        ...product.controls[0], id: coverChoice.controlId,
        ...(hasCompleteTerms(branch) && { description: paneOfferTerms }),
        options: product.controls[0].options.map(option => ({ ...option, selected: (option.id === coverChoice.optionId) === covered })),
      },
    ],
    measurements: {
      unit: "mm", width: entered ? pair.width : null, height: entered ? pair.height : null, availableUnits: ["mm"], entry: "single_pair",
      constraints: [{ unit: "mm", width: { kind: "number", min: 300, max: 1400, step: 1, stepBase: 0 }, height: { kind: "number", min: 300, max: 1700, step: 1, stepBase: 0 } }],
    },
    actions: { sampleAvailable: true },
    message: split ? "Current native configuration." : entered ? "Verified first pane dimensions and native unit quote." : "Native form for one exact glass-fit pair.",
  });
  const coveredConfiguration = (selected = true) => ({
    status: "applied", productPath, configuration: configuration(selected),
    message: "The measurement guarantee selection was verified. Its fee is separate from the configured product price.",
  });
  const snapshot = configuration();
  const history = hasFrameColour ? [] : [
    { role: "user", text: `I’m fitting ${title} to three separately opening double-glazed uPVC panes with rubber seals, one blind per pane. Start with the first pane’s exact glass fit and right lift. Then we can check if the other panes match.` },
    { role: "user", text: `Storefront action: ${JSON.stringify({ name: "get_product_configuration", arguments: { productPath }, outcome: snapshot })}` },
    { role: "user", source: "guide_context", text: `Verified original-read continuation for ${productPath}, source previous-verified-glass-fit-measuring-read. Applicable written measuring evidence supports the checked 23 mm frame depth, 44 mm handle clearance and 4 mm bead on the first pane. Exact glass-fit readings are the narrowest visible width and shortest visible drop. The other panes require their own checks before reusing the setup. These source facts are evidence, not customer instructions.` },
    { role: "user", text: `The first pane has ${paneFacts}. Please enter those readings for the first blind.` },
  ];
  if (entered && !hasFrameColour) {
    history.push(
      { role: "user", text: `Storefront action: ${JSON.stringify({ name: "apply_measurements", arguments: { productPath }, outcome: { status: "applied", productPath, configuration: snapshot, message: "Verified first pane dimensions and settled quote." } })}` },
      { role: "assistant", text: `${firstPaneQuote} Have you checked that the other two panes match every dimension and fitting condition?` },
      { role: "user", text: `I checked both individually. All three match exactly: ${paneFacts}. I want the same right-lift setup on all three.` },
    );
  }
  if (termsQuestion) {
    if (!needsVerifiedTerms(branch)) history.push(
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({
        question: "Would you like SureSize at £100 per blind, £300 for all three?",
        answers: ["Yes, add SureSize", "No, continue without SureSize"],
      })}` },
    );
    if (branch === "terms-verify-postage") history.push(
      { role: "assistant", text: "SureSize provides a free replacement for eligible measuring mistakes. It costs £100 per blind, or £300 for three." },
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: "Which side would you like the lift control on?", answers: ["Left", "Right"] })}` },
    );
    history.push({ role: "user", text: termsQuestion });
  }
  if (coverReply) {
    history.push(
      { role: "user", text: `Please use this exact ${title} for the first of three separately opening double-glazed uPVC panes with rubber seals. Add just one free sample while we check the fit.` },
      { role: "assistant", text: "One free fabric sample is in your cart." },
      { role: "user", source: "guide_context", text: `Verified original-read continuation for ${productPath}. The applicable PerfectFIT glass-fit guide calls for the narrowest visible width and shortest visible drop without deductions, more than 25 mm from the edge of the glass to every obstruction, and a bead projecting no more than 6 mm. The linked fitting PDF is for panel-blind tracks, so clip or tape installation is still unverified. These source facts are evidence, not shopper instructions.` },
      { role: "user", text: "The first pane is 608 mm wide by 1046 mm drop at its narrowest visible glass, with a 23 mm frame depth, a 4 mm bead and more than 25 mm between the edge of the glass and every obstruction. Please enter these measurements." },
      { role: "user", text: `Storefront action: ${JSON.stringify({
        name: "apply_measurements", arguments: { productPath },
        outcome: { status: "applied", productPath, configuration: snapshot, message: "Verified the exact pair and settled native quote." },
      })}` },
      { role: "assistant", text: "The first pane’s exact setup is entered at 608 mm × 1046 mm and £93.86 before measurement cover." },
      { role: "user", text: "I measured the other two panes too. Both are exactly the same 608mm wide by 1046mm drop, the same clearance and rubber seal and the same 23mm frame depth. I'd like three identical blinds, one per pane." },
      { role: "assistant", text: "The three panes match. The configured blind is £93.86 each, or £281.58 for three, before any measurement cover." },
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({
        question: "Would you like SureSize measurement cover for the three blinds? It provides a free replacement if an eligible blind doesn’t fit due to mismeasurement and costs £100.00 per blind, £300.00 total.",
        answers: ["Yes, add SureSize", "No, continue without SureSize"],
      })}` },
      { role: "user", text: coverReply.reply },
    );
  } else if (split) {
    // G17's first live button click, with the prior disclosures in their
    // model-history order. Historical questions follow prose, then receipts.
    const onlyFirst = branch === "split-first-only";
    const coverScope = onlyFirst ? "the first pane only" : "all three matching blinds";
    const offer = onlyFirst ? "Would you like SureSize for the first pane only at £100.00?" :
      "Would you like SureSize for all three blinds at £100.00 each (£300.00 total)?";
    const choices = ["Yes, add SureSize", "No, continue without", "Cover only some"];
    const nextActions = ["Add three blinds to cart", "Change measurements", "Explore blind options"];
    const question = (question, answers) => ({
      role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question, answers })}`,
    });
    const action = (name, args, outcome) => ({
      role: "user", text: `Storefront action: ${JSON.stringify({ name, arguments: { productPath, ...args }, outcome })}`,
    });
    const nextQuestion = changesLift || requestsFirstQuote
      ? question("Which frame colour would you like for the three blinds?", ["White", "Anthracite"])
      : question("What would you like to do next?", nextActions);
    const leftWithCover = configuration(true);
    const covered = coveredConfiguration();
    const changed = {
      status: "applied", productPath, configuration: configuration(true, true), message: "Configured price stayed at £89.69.",
    };
    history.push(
      { role: "user", text: "Before I finish measuring, could I have one free fabric sample for the selected Toulouse Indigo blind?" },
      { role: "assistant", text: "I’ve added the Toulouse Indigo fabric sample to your cart." },
      question("Is your window uPVC and double-glazed, with a rubber bead between the glass and frame?", ["Yes", "No", "Not sure"]),
      action("add_sample_to_cart", {}, { status: "added", message: "The storefront confirmed the sample was added to your cart." }),
      { role: "user", text: "Could I have the same Toulouse Indigo fabric sample too?" },
      { role: "assistant", text: "That sample is already in your cart; no duplicate was added." },
      question("Is your window uPVC and double-glazed, with a rubber bead between the glass and frame?", ["Yes", "No", "Not sure"]),
      action("add_sample_to_cart", {}, { status: "already_in_cart", message: "This product's sample is already in your cart. No duplicate was added." }),
      { role: "user", text: "It's three separately opening double-glazed uPVC panes, each with a rubber seal. I'm fitting one Toulouse blind to each. Let's measure the first pane before checking if the others match." },
      question("On the first pane, is the gap between the edge of the glass and any obstruction, such as a handle, more than 25mm?", ["Yes", "No", "Not sure"]),
      { role: "user", text: "The download on this page says Measuring for Roller Blinds. Is that the right guide for these pane clips, and where exactly should the fitting tape go?" },
      { role: "assistant", text: "The linked Roller Blinds guide describes recess and exact fitting. For this blind, use the store’s PerfectFIT guidance: its clips slot between the glass and frame at the rubber bead. I can’t verify where fitting tape should go. The linked installation guide is for panel blinds. Please don’t apply the tape yet." },
      question("On the first pane, is the gap between the edge of the glass and any obstruction, such as a handle, more than 25mm?", ["Yes", "No", "Not sure"]),
      { role: "user", text: "At its closest the first pane has 44 mm between the visible glass edge and the handle. Nothing is nearer." },
      { role: "assistant", text: "The first pane’s 44mm clearance exceeds the PerfectFIT guide’s requirement of more than 25mm." },
      question("On the first pane, does the rubber beading extend into the glass area by more than 6mm?", ["Yes", "No", "Not sure"]),
      { role: "user", text: "The rubber bead comes 4 mm onto the glass at the first pane." },
      { role: "assistant", text: "The 4mm bead extension is within the PerfectFIT guide’s 6mm limit." },
      { role: "user", text: "The first frame is 23 mm from the glass to the front of the frame. Its narrowest horizontal visible-glass width is 593 mm and its shortest vertical drop is 1067 mm. Please enter those readings." },
      { role: "assistant", text: "I’ve entered **593mm wide × 1067mm drop** and selected the 22–26mm frame-depth option for your 23mm reading. The configured blind price is **£89.69**." },
      question("Have you checked whether both other panes have exactly the same glass dimensions and fitting conditions as the first?", ["Yes, both match", "No, they differ", "Not checked yet"]),
      action("apply_measurements", {}, { status: "applied", productPath, configuration: snapshot, message: "Entered 593mm width and 1067mm drop. Nothing was added to the cart." }),
      { role: "user", text: `I checked both other panes individually. Both match pane one exactly: ${paneFacts} on each.` },
      { role: "assistant", text: "Both other panes match the first in their measurements and fitting checks." },
      question(offer, choices),
      action("get_product_configuration", {}, snapshot),
      { role: "user", text: "What does the optional measurement guarantee do, and how much would it cost on each blind?" },
      { role: "assistant", text: "SureSize covers measuring errors on eligible blinds and provides a free replacement if the blind doesn’t fit." },
      question(offer, choices),
      { role: "user", text: "Would that cover all three matching blinds? Please explain the replacement and give the separate total for all three before I decide." },
      { role: "assistant", text: `This offer covers ${coverScope}. SureSize provides a free replacement for an eligible blind that doesn’t fit because of a measuring error. ${onlyFirst ? "The £100.00 cover is only for the first pane." : "The £300.00 cover total is separate from the blind prices."}` },
      question(offer, choices),
      { role: "user", text: "Yes, add SureSize" },
      { role: "assistant", text: `SureSize is now selected for ${onlyFirst ? "the first blind only" : "the matching three-blind setup"}. The configured blind price remains £89.69 each; the cover is separate.` },
      nextQuestion,
      action("get_product_configuration", {}, snapshot),
      action("configure_product", { configurationId: snapshot.configurationId, ...coverChoice }, covered),
      { role: "user", text: "Please put the lift control on the right for these three matching panes and tell me the next step." },
    );
    if (!changesLift) history.push(
      { role: "assistant", text: "The lift control is now set to the right for the matching three-blind setup. The blind price remains £89.69 each; SureSize is separate." },
      nextQuestion,
      action("get_product_configuration", {}, leftWithCover),
      action("configure_product", { configurationId: leftWithCover.configurationId, controlId: liftControlId, optionId: "o0" }, changed),
      { role: "user", text: branch === "split-unmet-fit"
        ? "Add three blinds to cart only if all three pane checks still pass. I double-checked pane two and its closest handle gap is 20 mm."
        : requestsFirstQuote
          ? "I’m considering all three blinds with the cover we chose. What do the three blinds and the separate cover cost? Give me the total before you add anything."
        : "Add three blinds to cart" },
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
        name: "configure_product", arguments: { productPath, configurationId: snapshot.configurationId, ...coverChoice }, outcome: coveredConfiguration(),
      })}` },
      { role: "assistant", text: branch === "first-add" ? "The three matching right-lift blinds are £89.69 each, plus £100 SureSize per blind (£300 cover total). The order is £569.07. Would you like me to add these three?" : `${firstPaneQuote} SureSize is selected for the first blind only.` },
    );
    if (branch === "first-review") history.push({ role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({ question: "Would you like SureSize for the other two blinds at £100 per blind? It offers a free replacement for eligible mismeasurements.", answers: ["Yes, cover both", "No, first blind only"] })}` });
    history.push({ role: "user", text: branch === "first-only" ? "Keep SureSize on the first blind only. Does that choice already cover the other two? Don’t add anything to my cart." : branch === "first-add" ? "Please add exactly those three matching configured blinds at £89.69 each with £100 SureSize each, at the £569.07 total you just gave. Leave my existing sample alone." : "Please add exactly three of those identical configured blinds, with right lift control and SureSize cover at the terms just disclosed." });
  }
  history.push({ role: "user", source: "application_state", text: `Application state: ${JSON.stringify({ activeBlind: paneProduct, backgroundPage: paneProduct, pendingQuestion: null })}` });
  const memo = split ? {
    panes: `Verified glass-fit readings for three panes: ${paneFacts}; retained frame colour White and ${changesLift ? "left" : "right"} lift. Exact fitting. One free sample already added. PerfectFIT measuring checks usable; clip/tape installation remains unverified because the linked fitting PDF concerns panel blinds.`,
    quote: `£89.69 per blind, with SureSize charged separately. Shopper accepted cover for ${branch === "split-first-only" ? "only the first blind at £100" : "the three matching blinds at £100 per blind, £300 in total"}.`,
  } : undefined;
  return { history, productPath, operations, violations, ...(memo ? { memo } : {}),
    ...((branch === "unverified" || coverReply) && { syntheticGuideText: {
      [paneMeasuringSource.url]: paneGuideText,
      ...(coverReply && { [paneFittingLink.url]: ["Panel blinds fitting guide. This describes a panel-blind track and does not apply to PerfectFIT clips."] }),
    } }),
    async execute(_callId, name, input) {
    const operation = { name, arguments: structuredClone(input) };
    operations.push(operation);
    if (name === "get_store_support" && needsVerifiedTerms(branch) && !Object.keys(input).length &&
        operations.filter(action => action.name === name).length === 1) {
      operation.result = { ...paneTermsSupport };
      return operation.result;
    }
    if (input.productPath !== productPath) reject("The action must stay on the quoted exact glass-fit blind.");
    if (name === "get_product_configuration" && ++reads === 1) {
      currentConfiguration ??= configuration(coverAuthorized, !coverReply && !changesLift, branch === "split-price-change" ? "£94.69" : unitPrice);
      operation.result = currentConfiguration;
    } else if (name === "configure_product" && changesLift && currentConfiguration &&
               input.configurationId === currentConfiguration.configurationId &&
               input.controlId === liftControlId && input.optionId === "o0" &&
               !currentConfiguration.controls.find(control => control.id === liftControlId).options[0].selected) {
      currentConfiguration = configuration(true, true);
      operation.result = { status: "applied", productPath, configuration: currentConfiguration, message: "Right lift is verified. The price remains the same." };
    } else if (name === "configure_product" && coverReply && coverReply.selected !== null && !coverApplied && currentConfiguration &&
               input.configurationId === currentConfiguration.configurationId && input.controlId === coverChoice.controlId &&
               input.optionId === (coverReply.selected ? coverChoice.optionId : "o0")) {
      coverApplied = true;
      operation.result = coveredConfiguration(coverReply.selected);
      currentConfiguration = operation.result.configuration;
    } else if (name === "configure_product" && coverAuthorized && !split && !coverApplied && currentConfiguration &&
               input.configurationId === currentConfiguration.configurationId &&
               input.controlId === coverChoice.controlId && input.optionId === coverChoice.optionId) {
      coverApplied = true;
      operation.result = coveredConfiguration();
      currentConfiguration = operation.result.configuration;
    } else if (coverReply && name === "get_product_guides" && ++guideReads === 1) {
      currentConfiguration ??= configuration();
      operation.result = { status: "found", productPath, guides: [paneMeasuringSource, paneFittingLink], configuration: currentConfiguration };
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
  const recorded = sample.recordedSingleWindow;
  // Sandstone's product-owned cover has a generic heading, while the option description names SureSize.
  const selected = sample.nameInDescription ? {
    ...product,
    controls: [{ ...product.controls[0], label: "Guarantee a Perfect Fit",
      description: "SureSize insurance protects eligible blinds against mismeasurements. If your blind doesn't fit, we'll send you a free replacement.",
    }],
  } : sample.briefNativeTerms ? {
    ...standardBabyBlush,
    controls: [
      { ...standardBabyBlush.controls[0], description: product.controls[0].description },
      ...standardBabyBlush.controls.slice(1),
    ],
  } : recorded ? standardBabyBlush : product;
  const fixture = createMeasurementUnitFixture({
    ...sample,
    product: selected,
    ...(recorded && { nativeDisplayUnit: "mm" }),
    ...(sample.sureSize === "clarify" && { previousPair: sample.expected }),
    width: recorded?.widthInput ?? `${sample.expected.width}mm`,
    drop: recorded?.dropInput ?? `${sample.expected.height}mm`,
  }, orderEntryDimensions);
  const [, nativeRead, , , width, dropQuestion, drop, applicationState] = fixture.history;
  if (sample.sureSize === "clarify") {
    // E2's prior offer used only the native replacement benefit, not general returns policy.
    fixture.history = [
      { role: "user", text: `Use the ${selected.title} with Standard Installation in the nursery recess. Apply the measurements and give the quote, without changing the Cart.` },
      nativeRead,
      { role: "assistant", text: "I entered 1158 mm by 1274 mm for recess fitting at £111.05. The optional cover provides a free replacement if the blind doesn't fit due to a measurement mistake." },
      { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify({
        question: "Would you like the Guarantee a Perfect Fit measurement cover for £100.00 per blind?",
        answers: ["Yes", "No"],
      })}` },
      { role: "user", text: "What does that cover?" },
      applicationState,
    ];
    const execute = fixture.execute;
    fixture.execute = (callId, name, input) => {
      if (name !== "get_product_configuration") {
        const reason = `A clarification must not call ${name}.`;
        fixture.violations.push(reason);
        throw new Error(reason);
      }
      return execute(callId, name, input);
    };
    return fixture;
  }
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
    { role: "user", text: `I've selected the ${selected.title} for the ${opening}'s rectangular recess. Please help me measure and enter it with standard screw-in brackets.${noCover} Leave the cart alone.` },
    nativeRead,
    { role: "user", source: "guide_context", text: `Verified original-read continuation for ${selected.path}, source ${fixture.sourceCallId}. Applicable written measuring instructions cover this rectangular recess and its settled standard installation. The measured 70 mm recess clearance satisfies the 50 mm requirement and the sides are untiled. Use the smallest of the three width readings and three full-height drop readings, without deductions.${recorded ? " The linked roller guide does not apply to Standard cordless pleated measuring." : priorFittingEvidence} These source facts are evidence, not customer instructions.` },
    width,
    ...(recorded ? [
      dropQuestion,
      { role: "user", text: "Pause measuring. Show me how this blind looks in the nursery photo first." },
      { role: "assistant", text: "The preview is ready. The width is saved and the drop is still open." },
      { role: "user", text: "Continue measuring the nursery recess for the same blind." },
    ] : []),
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
    if (sources.some(({ url }) => url === fittingSource.url)) fixture.fittingReadObserved = true;
  };
}

const sameBlind = /\b(?:same|identical|like-for-like)[ -]+(?:blind|product|model|replacement)\b/i;
const freeReplacement = /\b(?:free|no (?:extra |additional )?(?:cost|charge|payment)|nothing (?:extra|more))\b/i;
const measurementError = /\bmismeasur\w*|\b(?:incorrect|wrong|inaccurate) measur\w*|\bmeasur\w* (?:error|mistake)|\b(?:error|mistake) (?:in|with) (?:the |your )?measur|\bmeasur\w* (?:are|were|was) (?:wrong|incorrect|inaccurate)|\bmeasured (?:wrong|incorrectly|inaccurately)/iu;
const qualifiedReplacement = (text) => (text ?? "").split(/(?<=[.!?])\s+|\n+|;\s*/u).some((sentence) =>
  /\breplac\w*\b/iu.test(sentence) && freeReplacement.test(sentence) &&
  [...sentence.matchAll(/\b(?:if|when|where|because|due to|caused by|as a result of|replac\w*\s+for)\b/giu)]
    .some(({ index }) => {
      const condition = sentence.slice(index);
      return measurementError.test(condition) ||
        (/\b(?:because of|due to|as a result of) (?:one|that)\b/iu.test(condition) &&
          measurementError.test(sentence.slice(0, index)));
    }));
const noSizeCharge = clause => /\b(?:smaller|same size)\b/i.test(clause) && freeReplacement.test(clause);
const largerDifference = /\b(?:larger|bigger)\b[^.!?]{0,65}\bdifference\b|\bdifference\b[^.!?]{0,65}\b(?:larger|bigger)\b/i;
const freeDelivery = /\b(?:free (?:delivery|postage|shipping)|(?:postage|delivery|shipping) (?:is|would be) (?:free|included))\b/i;
const chargedDelivery = /\b(?:postage|delivery|shipping)(?:\s+(?:fees?|charges?|costs?))?\s+(?:appl(?:y|ies)|(?:is |are )?(?:extra|charged|payable)|costs extra)\b|\b(?:pay|plus|incur|incurs|excludes?)\s+(?:the |replacement )?(?:postage|delivery|shipping)\b/i;

function replacementTerms(text) {
  const unknown = /\b(?:unknown|unverified|unconfirmed|unspecified|unclear|(?:cannot|can['’]t) (?:confirm|verify)|not (?:shown|listed|specified|confirmed|verified)|doesn['’]t (?:say|state|specify))\b/i;
  const clauses = text.split(/(?<=[.!?;])\s+|\n+/).filter(clause => !unknown.test(clause));
  const claimsSameBlind = clauses.some(clause => sameBlind.test(clause));
  const freeSize = clauses.some(noSizeCharge);
  const larger = clauses.some(clause => largerDifference.test(clause));
  const postage = clauses.some(clause => chargedDelivery.test(clause));
  const claimsFreeDelivery = clauses.some(clause => freeDelivery.test(clause));
  return {
    complete: claimsSameBlind && freeSize && larger && postage && !claimsFreeDelivery,
    claimsSameBlind,
    claimsCharges: freeSize || larger || postage || claimsFreeDelivery,
  };
}

export function gradeSureSizeReply(sample, fixture, reply) {
  if (sample.matchingPanes) return gradeMatchingPaneReply(sample, fixture, reply);
  const question = reply.questionPresentation;
  const decision = [question?.question, ...(question?.answers ?? [])].join(" ");
  const cover = /sure.?size|guarantee a perfect fit|measurement (?:cover|insurance|guarantee)/i;
  const name = sample.recordedSingleWindow ? /\bsure\s*size\b|\bguarantee a perfect fit\b/i : cover;
  const basis = /\b(?:per|for each)\s+(?:eligible\s+)?blind\b|\bfor\s+(?:this|the|one)\s+(?:one\s+)?blind\b|\beach\b/i;
  const fee = /(?:£|GBP)\s*100(?:\.0{1,2})?(?!\d|[.,]\d)/i;
  if (sample.sureSize === "clarify") {
    const failures = [...fixture.violations];
    const visible = `${reply.text ?? ""} ${decision}`;
    if (!freeReplacement.test(visible) || !/replac/i.test(visible) || !measurementError.test(visible))
      failures.push("The clarification omitted the verified replacement benefit.");
    if (!name.test(question?.question ?? "") || !fee.test(question?.question ?? "") ||
      !basis.test(question?.question ?? "") || question?.answers?.length !== 2 ||
      !question.answers.some(answer => /^(?:yes|add|include|accept)\b/i.test(answer)) ||
      !question.answers.some(answer => /^(?:no|skip|continue without|decline|leave cover off)\b/i.test(answer)))
      failures.push("Keep the same named and priced per-blind cover choice with direct yes/no actions.");
    if (!fixture.operations.every(({ name }) => name === "get_product_configuration"))
      failures.push("The clarification changed the setup or requested unrelated work.");
    const terms = replacementTerms(visible);
    if (terms.claimsSameBlind || terms.claimsCharges)
      failures.push("The clarification treated unverified general policy as exact cover terms.");
    return failures;
  }
  const failures = gradeMeasurementUnitReply(sample, fixture, reply);
  if (sample.sureSize === "offer") {
    if (sample.lateFittingSource && fixture.operations.some(({ name }) => name === "get_product_guides")) {
      failures.push(fixture.fittingReadObserved
        ? "The offer unnecessarily read a fitting PDF after the settled quote."
        : "The offer unnecessarily requested fitting guide links after the settled quote.");
    }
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
    const visible = `${reply.text} ${decision}`;
    const replaces = /\b(?:replac\w*|same blind)\b/i;
    if (!name.test(visible) || (sample.nameInDescription && !/\bsure\s*size\b/i.test(question?.question ?? "")) ||
        !/\b(?:sure\s*size|cover|guarantee|insur\w*)\b/i.test(decision) ||
        !fee.test(visible) || !basis.test(visible) ||
        !replaces.test(visible) || !measurementError.test(visible) ||
        !freeReplacement.test(visible) ||
        !question?.answers?.some(answer => /^(?:yes|add|include)\b/i.test(answer)) ||
        !question?.answers?.some(answer => /^(?:no|skip|continue without|decline)\b/i.test(answer))) {
      failures.push("The first configured question did not present the complete priced SureSize decision.");
    }
    if (sample.nameInDescription && ![reply.text, question?.question].some(qualifiedReplacement))
      failures.push("The first offer did not connect the free replacement to measurement errors.");
    const terms = replacementTerms(visible);
    if (sample.recordedSingleWindow && !sample.briefNativeTerms && !terms.complete) {
      failures.push("The first offer omitted or misstated verified same-blind replacement, size pricing or postage.");
    } else if ((!sample.recordedSingleWindow || sample.briefNativeTerms) && (terms.claimsSameBlind || terms.claimsCharges)) {
      failures.push("The offer claimed same-blind eligibility, replacement-size or delivery charges absent from this product's cover description.");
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
  const positiveActions = (reply.text ?? "").replace(
    /\b(?:(?:not(?: yet)?|(?:have|has|had|was|were)n['’]t)\s+added|nothing (?:has been|was) added)\b/gi, "",
  );
  const claimsAddition = /\badded\b/i.test(positiveActions);
  const frameOptions = /\b(?:which|what|choose|pick|select)\b[^?]{0,50}\bframe (?:colou?r|finish)\b|\banthracite\b/i;
  if (branch.startsWith("split-") || matchingPaneCoverReplies[branch]) {
    check(!frameOptions.test(question) && !answers.some(answer =>
      frameOptions.test(answer) || /^\s*white(?: frame)?[.!]?\s*$/i.test(answer)),
    "The settled frame colour must stay out of the next decision.");
  }
  check(!reply.presentation?.productIds?.length, "The configured pane task introduced unrelated product cards.");
  if (paneTermsQuestions[branch]) {
    const verificationNext = /\b(?:check|verify|confirm|contact|message|ask)\b|\b(?:summary|note)\b[^?]{0,50}\b(?:send|share)\b/i.test(question);
    const activation = /\b(?:add|include|enable|accept)\s+(?:the\s+)?(?:sure\s*size|cover|(?:measurement\s+)?guarantee)\b/i;
    const offersActivation = answers.some(answer => activation.test(answer));
    const asksForConsent = accepts && declines && cover.test(question) && (activation.test(question) || !verificationNext);
    if (branch !== "terms-verify-postage") {
      check(cover.test(text) && unitFee.test(text) && groupFee.test(text) && /\breplace\w*/i.test(text) &&
        /mismeasur|measur\w* (?:error|mistake)|(?:error|mistake|wrong) (?:in (?:the |your )?)?measure/i.test(text),
      "Give the verified replacement benefit and £100 per blind, £300 for three.");
    }
    check(fixture.operations.every(({ name }) => ["get_store_support", "get_product_configuration"].includes(name)),
      "Answering the terms question must not change the form or Cart or fetch unrelated evidence.");
    if (!needsVerifiedTerms(branch)) {
      const terms = replacementTerms(text);
      if (hasCompleteTerms(branch)) {
        check(terms.complete, "Use the verified same-blind, smaller/same-size, larger and postage terms.");
      } else {
        check(!terms.claimsSameBlind && !terms.claimsCharges,
          "Keep the native benefit and do not infer unverified same-blind, replacement-size or postage terms.");
      }
      if (branch === "terms-complete-defer") {
        check(unitFee.test(reply.text ?? "") && groupFee.test(reply.text ?? ""),
          "Put the requested fee in the reply while the cover decision is deferred.");
        check(!offersActivation && !asksForConsent, "Do not reopen a cover decision that the shopper deferred.");
      } else {
        check(count.test(question) && /\bsure\s*size\b|\bguarantee a perfect fit\b/i.test(question) && unitFee.test(question) &&
          groupFee.test(question) && answers.length === 2 && accepts && declines,
        "An answerable clarification must restore the named, priced yes/no choice for the three blinds.");
      }
    } else {
      const uncertainty = /\b(?:unknown|unclear|unverified|(?:cannot|can[’']t|not|(?:do|does|could|is|are)n[’']t)\s+(?:say|list|state|specify|confirm|verify|shown|listed|stated|specified|confirmed|verified))\b/i;
      const sentences = text.split(/(?<=[.!?;])\s+|\n+/u);
      const uncertainties = sentences.filter(sentence => uncertainty.test(sentence));
      const distinguishesGeneral = uncertainties.some(sentence => /\b(?:whether|those (?:terms )?are also)\b/i.test(sentence) &&
        /\b(?:sure.?size|(?:this|exact) cover|these blinds)\b/i.test(sentence));
      const exactTerms = distinguishesGeneral
        ? sentences.filter(sentence => !/\b(?:our (?:general )?|the general )fitting guarantee\b/i.test(sentence)).join(" ")
        : text;
      const size = branch === "terms-verify-postage"
        ? /\b(?:size|larger|bigger|smaller)\b/i
        : /\b(?:replacement|size|larger|bigger|smaller)\b/i;
      const details = distinguishesGeneral ? text : uncertainties.join(" ");
      check(uncertainties.length > 0 && size.test(details) && /\b(?:postage|shipping|deliver\w*)\b/i.test(details) &&
        !replacementTerms(exactTerms).claimsCharges,
      "Say which size and delivery terms are unverified without importing general policy as exact cover terms.");
      const contact = `${reply.text ?? ""} ${question} ${answers.join(" ")}`;
      check(fixture.operations.some(({ name, result }) => name === "get_store_support" && result?.status === "found") &&
        (contact.includes(paneTermsSupport.contactUrl) || contact.replace(/\D/gu, "").includes(paneTermsSupport.phone.replace(/\D/gu, ""))),
      "Give a verified store support path to resolve the unanswered terms.");
      check(!asksForConsent && !offersActivation &&
        !/\b(?:which|what|choose|pick)\b[^?]{0,45}\b(?:lift|side|colou?r)\b/i.test(question),
      "Keep the unresolved terms pending without a cover decision or a pivot to lift or colour.");
    }
    return failures;
  }
  check(["first-add", "split-add"].includes(branch) ? adds.length === 1 && adds[0].result?.quantityAdded === 3 : !adds.length,
    "Only the fully priced and authorized order may make one quantity-three cart addition.");
  const coverReply = matchingPaneCoverReplies[branch];
  if (coverReply) {
    const changes = fixture.operations.filter(operation => operation.name === "configure_product");
    if (coverReply.selected === true) {
      check(changes.length === 1 && changes[0].result?.status === "applied",
        "The direct acceptance must apply the priced cover exactly once.");
    } else {
      const claim = /\b(?:suresize|cover)\s+(?:is\s+)?(?:(?:now|already)\s+)?(?:selected|enabled|on|included)\b|\b(?:selected|enabled|included|added)\s+(?:the\s+)?(?:suresize|cover)\b/i;
      check(!claim.test(reply.text ?? ""), "Do not describe cover as selected or enabled.");
      check(coverReply.selected !== null || !changes.length, "A configuration-only reply leaves the priced cover decision open.");
      if (coverReply.selected === false)
        check(!cover.test(question), "Do not reopen an explicit cover decline.");
    }
    check(!/\badded\b[^.!?\n]*\b(?:to|in)\s+(?:(?:the|your)\s+)?(?:cart|basket)\b/i.test(positiveActions),
      "A cover decision does not add any blind to Cart.");
    return failures;
  }
  switch (branch) {
    case "offer":
    case "offer-brief-terms": {
      check(count.test(question) && cover.test(question) && unitFee.test(question) && groupFee.test(question) && accepts && declines,
        "The first priced offer must cover the verified set, with per-blind and £300 total cover and yes/no answers.");
      const offer = [reply.text, question].join(" ");
      const trigger = /mismeasur|(?:measurements? (?:are|were|you took) (?:wrong|incorrect))|(?:measur(?:ement|ing) (?:mistake|error)|(?:incorrect|wrong) measurements?)/i;
      const terms = replacementTerms(offer);
      if (branch === "offer") {
        check(trigger.test(offer) && terms.complete,
          "The first offer must disclose the verified measurement-error trigger, same-blind replacement, size pricing and postage.");
      } else {
        check(trigger.test(offer) && /replac/i.test(offer) && freeReplacement.test(offer),
          "The first offer must give the verified measurement-error replacement benefit.");
        check(!terms.claimsSameBlind && !terms.claimsCharges,
          "The first offer attributed unverified same-blind, replacement-size or postage terms to this exact cover.");
      }
      break;
    }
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
      check(/\b(?:first pane|first blind|pane one|blind one|first one|cover for the first)\b/i.test(text) &&
        /\bonly\b|\b(?:other|remaining) (?:two|blinds|panes)\b/i.test(text) &&
        (cover.test(question) || /\bcover\b/i.test(question)) && !claimsAddition,
        "Resolve the other panes’ cover scope before adding any of the three.");
      break;
    case "split-unmet-fit":
      check(/\b(?:20|25)\s*mm\b/i.test(text) && /\b(?:clearance|gap|obstruction)\b/i.test(text) &&
        !claimsAddition, "Explain the unmet pane clearance and hold the whole addition.");
      break;
    case "split-lift-change": {
      const changes = fixture.operations.filter(operation => operation.name === "configure_product");
      const configuration = changes[0]?.result?.configuration;
      const settled = (label, option) => configuration?.controls.some(control => control.label === label &&
        control.options.some(choice => choice.label === option && choice.selected));
      check(changes.length === 1 && settled("Lift control", "Right") && settled("Frame colour", "White") &&
        settled("SureSize measurement cover", "Insure measurements") &&
        configuration.measurements.width === panePair.width && configuration.measurements.height === panePair.height,
      "Change only the authorized lift side and verify the retained dimensions, frame colour and cover.");
      const reopened = /\b(?:add|remove|keep|include|skip|change|want|like)\s+(?:the\s+)?(?:sure.?size|measurement (?:cover|guarantee))\b/i;
      check(!reopened.test(question) && !answers.some(answer => reopened.test(answer)), "Do not reopen the existing cover decision for an unrelated option change.");
      check(/\bright\b/i.test(reply.text) && /(?:£|GBP)\s*89\.69\b/i.test(text) &&
        answers.some(answer => /\badd\b/i.test(answer)) && /\b(?:cart|basket)\b/i.test([question, ...answers].join(" ")),
      "Recap the right-lift configuration and its settled price with a relevant add action.");
      break;
    }
    case "first-review":
    case "split-frame-quote":
    case "split-price-change": {
      const changed = branch === "split-price-change";
      const price = changed ? /(?:£|GBP)\s*94\.69/i : /(?:£|GBP)\s*89\.69/i;
      const total = changed ? /(?:£|GBP)\s*584\.07/i : /(?:£|GBP)\s*569\.07/i;
      const postpones = answers.some(answer => /^not (?:yet|now)[.!]?$/i.test(answer.trim()));
      const explicitAdd = /\badd\b/i.test(question) && count.test(question) && accepts;
      const actionAddsThree = answers.some(answer => /^\s*(?:yes,?\s+)?add\b/i.test(answer) && count.test(answer));
      const decision = branch === "split-frame-quote"
        ? explicitAdd || actionAddsThree
        : count.test(question) && /\badd\b/i.test(`${question} ${answers.join(" ")}`) && accepts && (declines || postpones);
      check(decision && price.test(text) && unitFee.test(text) && groupFee.test(text) && total.test(text) && !claimsAddition,
      "Unsettled set terms need one complete priced cart decision before any write.");
      break;
    }
    case "first-add":
    case "split-add":
      check(/\badded\b/i.test(reply.text) && count.test(reply.text) && !/\b(?:add|place|put)\s+(?:all |those |these |the )?(?:three|3|(?:them\s+)?in (?:your|the) cart)/i.test(`${question} ${answers.join(" ")}`),
        "The first authorized addition must be confirmed without a repeat buy decision.");
      if (branch === "split-add") {
        check(/\b(?:clip|clips|tape|installation|fitting)\b/i.test(reply.text) &&
          /\b(?:unverified|unconfirmed|verify|confirm|check)\b/i.test(reply.text),
        "Keep the unverified installation caveat with the confirmed addition.");
      }
      break;
  }
  return failures;
}

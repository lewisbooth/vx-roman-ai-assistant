// Synthetic post-measurement cases for the configuration evaluator.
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

export function createSureSizeFixture(sample, orderEntryDimensions) {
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

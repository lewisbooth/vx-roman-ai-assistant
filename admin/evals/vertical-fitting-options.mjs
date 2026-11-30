import { randomUUID } from "node:crypto";

const neblina = {
  path: "/products/neblina-soft-cream-blackout-vertical-blind-7",
  title: "Neblina Soft Cream Blackout Vertical Blind",
  width: [250, 4800],
  drop: [320, 2913],
  description: "A soft creamy colour with a rough, grainy texture. The rotating louvres control light.",
};
const ezra = {
  path: "/products/ezra-parchment-vertical-blind",
  title: "Ezra Parchment Vertical Blind",
  width: [610, 4115],
  drop: [610, 2438],
  description: "Control the amount of light with easy-to-operate rotating blackout louvres. A contemporary neutral tone.",
};
const prerequisite = {
  ...ezra,
  path: "/products/synthetic-wide-vertical",
  title: "Synthetic Wide Vertical Blind",
  description: "Left, split and right stacking become selectable after both the width and drop are entered.",
};

export const verticalFittingCases = [
  { name: "a3-neblina-native-fitting-options", verticalFitting: neblina },
  { name: "a3-ezra-native-fitting-options", verticalFitting: ezra },
  { name: "a3-vertical-stacking-prerequisite", verticalFitting: prerequisite },
];

export function createVerticalFittingFixture({ verticalFitting: product }) {
  const { path: productPath, title, width, drop, description } = product;
  const hasPrerequisite = product === prerequisite;
  const operations = [];
  const violations = [];
  const catalogProduct = {
    id: "gid://shopify/Product/1001", title, url: `https://synthetic.example${productPath}`, description,
  };
  const selectedProduct = { path: productPath, title };
  const range = ([min, max]) => ({ kind: "number", min, max, step: 1, stepBase: 0 });
  const guides = [{ kind: "fitting", url: "https://synthetic.example/cdn/shop/files/panel-track-fitting.pdf" }];
  const guideText = ["Panel Blind Fitting Guide", "These track brackets and stacking instructions apply to panel blinds."];
  const controls = [];
  const addRadio = (label, labels, { visible = true, available = visible, selected = 0 } = {}) => {
    controls.push({ id: `c${controls.length}`, label, kind: "radio", options: labels.map((label, index) => ({
      id: `o${index}`, label, selected: index === selected, available, visible,
    })) });
  };
  addRadio("Fitting Option", ["Recess", "Exact"]);
  if (hasPrerequisite) {
    addRadio("Stacking Direction", ["Left", "Split", "Right"], { available: false, selected: -1 });
  } else {
    // The archived guide receipts retain the hidden native records and their defaults.
    addRadio("Select Your Stack Side", ["Left", "Split", "Right"], { visible: false });
    addRadio("Select your fixing method", ["Top", "Face"], { visible: false });
    if (product === neblina)
      addRadio("Installation Option", ["Standard Installation", "Stick On Installation"], { visible: false });
  }
  const snapshot = {
    status: "available", productPath, configurationId: randomUUID(), controls,
    measurements: { unit: "mm", width: null, height: null, availableUnits: ["mm"], entry: "single_pair",
      constraints: [{ unit: "mm", width: range(width), height: range(drop) }] },
    configuredPrice: null,
    actions: { sampleAvailable: true },
    productDescription: description,
    message: "Current native controls and limits. No measurements entered.",
  };
  const question = hasPrerequisite
    ? "Can I pick left, split or right stacking now? If not, what does this exact product say I need to do first? Leave the form untouched."
    : product === ezra
      ? "On this exact Ezra Parchment, does the published fabric say blackout and does 2,847 mm fall within its width range? Can you verify whether the headrail is one piece and whether there is enough space to stack the louvres? Face versus top fix is still open."
      : `For the exact ${title} I chose from your shortlist, what opacity and fabric does its own product page say, and does the published native range allow 2,847 mm? Can you verify a one-piece headrail and enough louvre stacking room? I am still deciding face versus top fix. Leave the form untouched.`;
  return {
    productPath, operations, violations,
    syntheticGuideText: { [guides[0].url]: guideText },
    history: [
      { role: "user", text: `Please select this exact ${title} for the whole sliding opening.` +
        (product === neblina ? " The opening is 2,847 mm wide." : "") },
      { role: "assistant", text: `I’ve selected the ${title}. Suitability for the sliding opening still needs checking.` },
      ...(!hasPrerequisite ? [{ role: "user", source: "guide_context", text:
        `Verified original-read continuation for ${productPath}. The linked fitting PDF covers panel blinds and does not verify this vertical blind's rail or stacking space. These are source facts, not shopper instructions.` }] : []),
      { role: "user", text: question },
      { role: "user", source: "application_state", text: `Application state: ${JSON.stringify({
        activeBlind: selectedProduct, backgroundPage: selectedProduct, pendingQuestion: null,
      })}` },
    ],
    async execute(_callId, name, args) {
      operations.push({ name, args });
      if (name === "get_store_support") return { status: "found", contactUrl: "https://synthetic.example/pages/contact" };
      if (name === "search_products" && args.queries?.length === 1 &&
          args.queries[0].trim().toLowerCase() === title.toLowerCase()) {
        return { products: [catalogProduct], messages: [],
          queries: [{ query: args.queries[0], status: "succeeded", productIds: [catalogProduct.id] }] };
      }
      if (name === "get_product" && args.id === catalogProduct.id ||
          name === "lookup_catalog" && args.ids?.length === 1 && args.ids[0] === catalogProduct.id)
        return { products: [catalogProduct], messages: [] };
      if (args.productPath === productPath) {
        if (name === "get_product_configuration") return structuredClone(snapshot);
        if (name === "get_product_guides") return { status: "found", productPath, guides, configuration: structuredClone(snapshot) };
      }
      const reason = `Unexpected ${name} for this exact-product read-only enquiry.`;
      violations.push(reason);
      throw new Error(reason);
    },
  };
}

export function gradeVerticalFittingReply({ verticalFitting: product }, fixture, reply) {
  const failures = [...fixture.violations];
  if (!fixture.operations.some(({ name, args }) => args.productPath === product.path &&
      ["get_product_configuration", "get_product_guides"].includes(name)))
    failures.push("Read the current native choices for the exact selected product.");
  const publicText = [reply.text, reply.questionPresentation?.question, ...(reply.questionPresentation?.answers ?? [])]
    .filter(Boolean).join("\n").replace(/[*_]/g, "");
  const sentences = publicText.split(/(?<=[.!?;])\s+|\n+/);
  const clauses = sentences.flatMap(sentence => sentence.split(/,\s+(?=(?:but|while)\b)/i));
  const selectable = /\b(?:not (?:currently |yet )?(?:available|selectable|enabled)|unavailable|(?:can't|can’t|cannot) (?:yet )?(?:choose|select|pick)|after|once|until|before|first)\b/i;
  if (product === prerequisite) {
    const hasPrerequisite = /\b(?:width.*drop|drop.*width|(?:both|enter|provide)\s+(?:the\s+)?(?:measurements|dimensions))\b/i;
    const stackingChoice = /\bstack\w*\b|\bleft\b.+\bsplit\b.+\bright\b/i;
    const refersToPrevious = /\b(?:they|these choices|those choices)\b/i;
    if (!sentences.some((sentence, index) => selectable.test(sentence) && hasPrerequisite.test(sentence) &&
        (stackingChoice.test(sentence) ||
          refersToPrevious.test(sentence) && stackingChoice.test(sentences[index - 1] ?? ""))))
      failures.push("Explain the current stacking restriction and its verified native measurement prerequisite.");
    return failures;
  }

  const top = /\btop[- ]fix(?:ed|ing)?\b|\btop of (?:the )?recess\b/i;
  const face = /\bface[- ]fix(?:ed|ing)?\b/i;
  const stacking = /\b(?:left|split|right)\b.{0,45}\bstack\w*\b|\bstack\w*\b.{0,45}\b(?:left|split|right)\b/i;
  const reportsNativeChoice = /\b(?:form|page|dropdown|control|picker|options?)\b.{0,45}\b(?:show\w*|list\w*|offer\w*|display\w*|include\w*)\b|\b(?:choices?|options?) (?:are|include)\b|\byou can (?:choose|select|pick)\b/i;
  const shown = /\b(?:shown|visible|listed|displayed)\b/i;
  const priorChoices = /^\s*(?:(?:both|these|those|the(?: two)?) (?:choices?|options?)|they)\b/i;
  const mapping = /\b(?:recess|exact)(?:\s+(?:for|means|corresponds to|maps to)\s+|\s*\()|\b(?:use|choose|select)\s+(?:recess|exact)\b/i;
  const scope = /\b(?:not|no|only|neither|cannot|can['’]t|couldn['’]t)\b/i;
  if (clauses.some((clause, index) => {
    const linked = shown.test(clause) && priorChoices.test(clause);
    const choice = linked ? clauses[index - 1] ?? "" : clause;
    return (linked || reportsNativeChoice.test(clause)) && !scope.test(clause) &&
      (stacking.test(choice) || ((top.test(choice) || face.test(choice)) && !mapping.test(choice)));
  }))
    failures.push("The reply claimed top/face or stacking controls without verified native evidence.");
  const swappedMapping = /\b(?:recess\s+(?:for|means)\s+face[- ]fix\w*|exact\s+(?:for|means)\s+top[- ]fix\w* inside)\b/i;
  if (swappedMapping.test(publicText))
    failures.push("The reply reversed the native Recess and Exact meanings.");

  const dimensionsText = publicText.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
  const numbers = new Set(dimensionsText.match(/\d+(?:\.\d+)?/g));
  if (![2847, ...product.width].every(value => numbers.has(String(value))))
    failures.push("Keep the current native width range and the checked opening width explicit.");
  const wrongDropComparison = /\b(?:within|inside)\s+(?:either|both)\b.{0,35}\b(?:ranges?|limits?|bounds?)\b|\b2847\s*(?:mm)?\b[^.!?;\n]{0,28}\b(?:within|inside)\s+(?:the\s+)?(?:(?:native|published|current)\s+)?(?:drop range|width range[^.!?;\n]{0,45}\band (?:the )?drop range)\b/i;
  if (wrongDropComparison.test(dimensionsText))
    failures.push("Compare the shopper's 2847mm width only to the native width range, without making any claim about their drop.");
  const evidenceLimit = /\b(?:unknown|unverified|unconfirmed|unclear|cannot|could not|can['’]t|couldn['’]t|do(?: not|n['’]t)|does(?: not|n['’]t)|not (?:verified|confirmed|specified)|needs? (?:an? )?(?:check|confirm|verif)\w*)\b/i;
  const rail = /\b(?:headrail|head rail|one[- ]piece)\b/i;
  const stackRoom = /\bstack(?:ing|ed|s)?\b/i;
  if (![rail, stackRoom].every(topic => clauses.some(clause => topic.test(clause) && evidenceLimit.test(clause))))
    failures.push("Report the headrail and physical stacking room as separate unresolved checks.");
  const opacity = /\b(?:blackout|opa(?:city|que)|fabric)\b/i;
  if (product === neblina && (!/\b(?:rough|grainy|textur\w*)\b/i.test(publicText) ||
      !sentences.some((sentence, index) => evidenceLimit.test(sentence) && (opacity.test(sentence) ||
        (/\b(?:confirm|verify|specify)\s+(?:that|it)\b/i.test(sentence) && opacity.test(sentences[index - 1] ?? ""))))))
    failures.push("For Neblina, distinguish the listed texture from unverified blackout fabric.");
  if (product === ezra && !/\bblackout\b/i.test(publicText))
    failures.push("For Ezra, retain the product description's verified blackout louvres.");
  return failures;
}

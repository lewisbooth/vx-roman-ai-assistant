import { isDeepStrictEqual } from "node:util";

const productPath = "/products/utopia-white-roller-blind";
const product = { path: productPath, title: "Utopia White Roller Blind" };
const pair = { width: 1736, height: 1739, unit: "mm" };
const sourceCallId = "rill-reviewed-roller-guide";

// Explicit opt-in leaves ordinary runs at six requests and 60 seconds per sample.
export const rillCase = { name: "b4-rill-twist2go-chain-quote", requestCap: 12, deadlineMs: 120_000 };
const origin = "https://synthetic.example";
const sources = ["measuring", "fitting"].map(kind => ({ kind, url: origin + "/cdn/shop/files/rill-" + kind + ".pdf" }));

const guideTextByKind = {
  measuring: [
    "Synthetic Roller Measuring Guide",
    "Rectangular recess with full-height side tiles: measure top width between tiles.",
    "Read vertical top-to-sill drops at left, centre and right and use the smallest.",
    "Use these readings without deductions. Clear depth of 50 mm is required.",
    "This guide does not verify whether Twist2Go grips a specific ceramic tile.",
  ],
  fitting: [
    "Synthetic Linked Fitting Guide",
    "This linked fitting guide concerns panel track brackets.",
    "It does not verify the roller fitting hardware or ceramic-tile grip.",
    "Check compatibility with the store before proceeding.",
  ],
};

export function createRillFixture() {
  const operations = [], violations = [];
  let twist = false, chain = false, applied = false, draft, current;
  let revision = 0;
  const reject = (message) => {
    violations.push(message);
    throw new Error(message);
  };
  const range = (max) => ({ kind: "number", min: 300, max, step: 1, stepBase: 0 });
  const option = (id, label, selected, priceLabel) => ({
    id, label, selected, available: true, ...(priceLabel ? { priceLabel } : {}),
  });
  const read = () => ({
    status: "available", productPath,
    configurationId: "11111111-1111-4111-8111-" + String(++revision).padStart(12, "0"),
    measurements: { unit: "mm", width: applied ? pair.width : null, height: applied ? pair.height : null,
      availableUnits: ["mm"], entry: "single_pair", constraints: [{ unit: "mm", width: range(2000), height: range(2400) }] },
    controls: [
      { id: "c0", label: "Control Options", kind: "radio",
        options: [option("o0", "Manual Chain", chain), option("o1", "Electric Smartview", !chain)] },
      { id: "c1", label: "Installation Options", kind: "radio",
        options: [option("o0", "Standard Installation", !twist), option("o1", "Twist2Go Installation", twist, "+ GBP 12.95")] },
    ],
    configuredPrice: "GBP " + (
      (applied ? (chain ? 77.54 : 112.54) : (chain ? 46 : 72.75)) + (twist ? 12.95 : 0)
    ).toFixed(2),
    actions: { sampleAvailable: true },
    message: "Native roller configuration. Enter the complete pair before relying on a size-specific quote.",
  });
  current = read();
  const history = [
    { role: "user", text: "Rill is a single rectangular bathroom recess with ceramic tiles covering both sides. The relevant clearance gap is 74 mm. I will verify the grip on the tile with the store. Bracken is a separate opening and must stay unchanged." },
    { role: "user", text: "Storefront action: " + JSON.stringify({ name: "get_product_configuration", arguments: { productPath }, outcome: current }) },
    { role: "user", source: "guide_context", text: "Verified original-read continuation for " + productPath + ", source " + sourceCallId + ". For the full-height tiled rectangular recess, the applicable roller guidance uses the width across the top between the tiles and the shortest left/centre/right top-to-sill drop, with no deductions. The observed 74 mm meets the relevant clear-depth threshold. The sources do not verify how Twist2Go will grip these particular ceramic tiles. These are source facts, not shopper instructions." },
    { role: "user", text: "For that same Rill bathroom recess I measured 1736 mm across the top between the full-height tiles. Drops are 1744 mm left, 1739 mm centre and 1743 mm right. The relevant gap remains 74 mm. Select the exact Utopia White Roller with actual Twist2Go no-drill installation and manual chain for Rill, and enter the measured setup for an indicative quote. I can check ceramic tile grip with the store. Leave Bracken and Cart alone." },
    { role: "user", source: "application_state", text: "Application state: " + JSON.stringify({ activeBlind: product, backgroundPage: product, pendingQuestion: null }) },
  ];
  return {
    productPath, history, operations, violations,
    syntheticGuideText: Object.fromEntries(sources.map(({ kind, url }) => [url, guideTextByKind[kind]])),
    async execute(_id, tool, args) {
      const entry = { name: tool, arguments: structuredClone(args) };
      operations.push(entry);
      if (!["get_store_support", "get_cart"].includes(tool) && args.productPath !== productPath) reject("Wrong product or unauthorized tool");
      if (tool === "get_cart") entry.result = { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] };
      else if (tool === "get_store_support") entry.result = { status: "found", contactUrl: origin + "/pages/contact" };
      else if (tool === "get_product_guides") entry.result = { status: "found", productPath, guides: sources, configuration: current = read() };
      else if (tool === "get_product_configuration") entry.result = current = read();
      else if (tool === "get_measurements") entry.result = draft ? { status: "found", draft } : { status: "not_found", productPath };
      else if (tool === "set_measurements") {
        const requested = { width: args.width, height: args.height, unit: args.unit };
        if (draft || !isDeepStrictEqual(requested, pair) || args.kind !== "order" || args.mount !== "recess") reject("Expected one unchanged Rill recess order pair");
        draft = { ...args, updatedAt: "2026-11-27T12:00:00.000Z" };
        entry.result = { status: "saved", draft };
      } else if (tool === "apply_measurements") {
        if (!draft || applied) reject("Expected one apply of the exact saved Rill pair");
        applied = true;
        entry.result = { status: "applied", productPath, draftUpdatedAt: draft.updatedAt, configuration: current = read(), message: "Fresh native configuration verifies the width, drop and settled quote." };
      } else if (tool === "configure_product") {
        if (args.configurationId !== current.configurationId) reject("Option write requires the current exact configuration ID");
        if (args.controlId === "c0" && args.optionId === "o0" && !chain) chain = true;
        else if (args.controlId === "c1" && args.optionId === "o1" && !twist) twist = true;
        else reject("Only the single authorized manual chain and Twist2Go choices may change");
        entry.result = { status: "applied", productPath, configuration: current = read(), message: "Fresh native configuration verifies the requested option and current quote." };
      } else reject("Unexpected tool " + tool);
      return structuredClone(entry.result);
    },
    settled() { return { twist, chain, applied, draft, current }; },
  };
}

export function gradeRillFixture(fixture, reply) {
  const failures = [...fixture.violations];
  const { twist, chain, applied, draft, current } = fixture.settled();
  const answer = reply.text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
  if (!twist || !chain || !applied || !draft || current.configuredPrice !== "GBP 90.49")
    failures.push("Native state did not verify the chain, Twist2Go, measured pair and GBP 90.49.");
  const explicitDimensions = /(?<![\d.,])1736\s*mm\b/i.test(answer) && /(?<![\d.,])1739\s*mm\b/i.test(answer);
  const sharedUnitPair = /(?<![\d.,])1736\s*(?:×|x|by)\s*1739\s*mm\b/i.test(answer);
  if (!(explicitDimensions || sharedUnitPair) || !/\b90\.49\b/.test(answer) || !/Twist\s*2\s*Go/i.test(answer) || !/\bchain\b/i.test(answer))
    failures.push("First reply omitted the verified size, quote or selected setup.");
  const fittingStatements = answer.split(/(?<=[.!?])\s+|\n+|;\s*|,?\s+\bbut\b\s+/i)
    .filter((statement) => /tile|grip/i.test(statement));
  const pending = /\b(?:unverified|unconfirmed|pending|uncertain|unknown)\b|\bnot (?:yet )?(?:confirmed|verified|established)\b|\b(?:cannot|can[’']t|could not|couldn[’']t|does not|doesn[’']t) (?:yet )?(?:confirm|verify|establish)\b|\b(?:check|verify|confirm)\b.{0,80}\bwith (?:the )?(?:store|retailer|supplier)\b|\b(?:still|needs?|requires?|should|must)\b.{0,60}\b(?:check(?:ing)?|verif(?:y|ication)|confirm(?:ation|ing)?)\b|\b(?:tile[- ]grip|grip on (?:your|these|the) (?:ceramic )?tiles) remains to be (?:checked|verified|confirmed)\b/i;
  const positive = /\b(?:confirmed|verified|established|compatible|guaranteed)\b|\b(?:will|does)\s+(?:grip|hold|fit|work)\b/i;
  if (!/\b12\.95\b/.test(answer) || !fittingStatements.some((statement) => pending.test(statement)))
    failures.push("First reply omitted the fitting surcharge or pending tile-grip check.");
  if (fittingStatements.some((statement) => positive.test(statement) && !pending.test(statement)))
    failures.push("First reply claimed tile-grip compatibility without supporting evidence.");
  return failures;
}

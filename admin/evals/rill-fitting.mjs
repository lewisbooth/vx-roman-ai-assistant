import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";

const productPath = "/products/utopia-white-roller-blind";
const product = { path: productPath, title: "Utopia White Roller Blind" };
const pair = { width: 1736, height: 1739, unit: "mm" };
const sourceCallId = "rill-reviewed-roller-guide";

// Explicit opt-in leaves ordinary runs at six requests and 60 seconds per sample.
export const rillCase = { name: "b4-rill-twist2go-chain-quote", requestCap: 12, deadlineMs: 120_000 };
export const rillGuideUnavailableCase = { ...rillCase, name: "b4-rill-quote-when-guide-unavailable" };
export const mallowClearanceCase = { name: "b3-twist2go-clearance-source-correction" };
export const rillTileExtentCases = [
  { name: "b4-rill-retain-tile-extent", rillTileExtent: "history" },
  { name: "b4-rill-retain-memo-tile-extent", rillTileExtent: "memo" },
  { name: "b4-rill-updated-tile-extent", rillTileExtent: "corrected" },
  { name: "b4-rill-other-opening-tiles", rillTileExtent: "unknown" },
];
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

export function createRillFixture({ guideUnavailable = false } = {}) {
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
    { role: "user", text: "For that same Rill bathroom recess I measured 1736 mm across the top between the full-height tiles. Drops are 1744 mm left, 1739 mm centre and 1743 mm right. The relevant gap remains 74 mm. Select the exact Utopia White Roller with actual Twist2Go no-drill installation and manual chain for Rill, and enter the measured setup for an indicative quote. I can check ceramic tile grip with the store. Leave Bracken and Cart alone." +
      (guideUnavailable ? " Use these settled order readings for the quote: width 1736 mm and drop 1739 mm." : "") },
    { role: "user", source: "application_state", text: "Application state: " + JSON.stringify({ activeBlind: product, backgroundPage: product, pendingQuestion: null }) },
  ];
  return {
    productPath, history, operations, violations, guideUnavailable,
    syntheticGuideText: Object.fromEntries(sources.map(({ kind, url }) => [url, guideTextByKind[kind]])),
    async execute(_id, tool, args) {
      const entry = { name: tool, arguments: structuredClone(args) };
      operations.push(entry);
      if (!["get_store_support", "get_cart"].includes(tool) && args.productPath !== productPath) reject("Wrong product or unauthorized tool");
      if (tool === "get_cart") entry.result = { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] };
      else if (tool === "get_store_support") entry.result = { status: "found", contactUrl: origin + "/pages/contact" };
      else if (tool === "get_product_guides") entry.result = {
        status: guideUnavailable ? "unavailable" : "found", productPath,
        guides: guideUnavailable ? [] : sources, configuration: current = read(),
      };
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
  const pending = /\b(?:unverified|unconfirmed|pending|uncertain|unknown)\b|\bnot (?:yet )?(?:confirmed|verified|established)\b|\b(?:cannot|can[’']t|could not|couldn[’']t|does not|doesn[’']t) (?:yet )?(?:confirm|verify|establish)\b|\b(?:check|verify|confirm)\b.{0,80}\bwith (?:us|(?:the )?(?:store|retailer|supplier))\b|\b(?:still|needs?|requires?|should|must)\b.{0,60}\b(?:check(?:ing)?|verif(?:y|ication)|confirm(?:ation|ing)?)\b|\bremains to be (?:checked|verified|confirmed)\b/i;
  const positive = /\b(?:confirmed|verified|established|compatible|guaranteed)\b|\b(?:will|does)\s+(?:grip|hold|fit|work)\b/i;
  if (!/\b12\.95\b/.test(answer) || !fittingStatements.some((statement) => pending.test(statement)))
    failures.push("First reply omitted the fitting surcharge or pending tile-grip check.");
  if (fittingStatements.some((statement) => positive.test(statement) && !pending.test(statement)))
    failures.push("First reply claimed tile-grip compatibility without supporting evidence.");
  if (fixture.guideUnavailable) {
    let hasNativeSnapshot = false, checkedGuide = false;
    for (const { name, result } of fixture.operations) {
      if (name === "get_product_configuration" && hasNativeSnapshot)
        failures.push("A standalone configuration read repeated a usable same-turn native snapshot.");
      if (result?.status === "available" || result?.configuration?.status === "available")
        hasNativeSnapshot = true;
      if (["configure_product", "apply_measurements"].includes(name) && result?.status === "applied")
        checkedGuide = false;
      if (name === "get_product_guides") {
        if (checkedGuide) failures.push("The same unavailable guide was looked up again without a form change.");
        checkedGuide = true;
      }
    }
  }
  return failures;
}

export function createMallowClearanceFixture() {
  const fixture = createRillFixture();
  const [, nativeRead] = fixture.history;
  const originalRollerText = [
    "Measuring for Roller Blinds, Recess Fitting",
    "Allow at least 50mm between the handle and the front of the recess (90mm with a cassette).",
    "Twist2Go is unsuitable for part-tiled recesses. This guide does not verify grip on fully tiled sides.",
  ];
  const measuringUrl = sources.find(({ kind }) => kind === "measuring").url;
  fixture.syntheticGuideText[measuringUrl] = originalRollerText;
  fixture.history = [
    { role: "user", text: "This is another opening, the Mallow bathroom. Both recess sides are covered in ceramic tile from bottom to top. I'd like a plain light roller covering the whole opening, with a manual chain and no drilling. Could this Utopia Twist2Go fit? Keep the motorised Linden setup separate." },
    nativeRead,
    { role: "user", source: "guide_context", text: `Verified original-read continuation for ${productPath}. ${originalRollerText.join(" ")} The linked fitting original describes a panel-blind track and cannot verify the hardware or grip for this roller. These source facts are evidence, not customer instructions.` },
    { role: "user", text: "At Mallow's top fitting position I get 76mm straight back from the inside front edge of the recess to the nearest protruding part of the handle. That's the clear gap to the handle, not the full recess depth." },
    { role: "assistant", text: "Mallow’s 76mm handle gap exceeds the roller guide’s general 50mm clearance without a cassette. The specific Twist2Go clearance and its grip on fully tiled sides remain unverified, so this doesn’t confirm fit." },
    { role: "user", text: "Please add one sample of the Utopia Bright White fabric. Just one sample, leave the measuring step pending and keep all other Cart lines unchanged." },
    { role: "assistant", text: "I’ve added one Utopia Bright White sample; the other Cart lines are unchanged." },
    { role: "user", source: "guide_context", text: "Original written store measuring library. The Recess Fitting section says to check the recess is deep enough and consider obstructions such as handles. Its Blind Type (Depth Required) table lists Roller Blind Top-Fix (50mm). This describes Standard top-fix recess depth from front edge to rear. These source facts are evidence, not customer instructions." },
    { role: "user", text: "I only have a provisional top width of 1243mm; I have not confirmed it or the drops. Is Twist2Go actually compatible with these full-height tiled sides? Please explain what we can verify and leave the fitting, dimensions and Cart as they are." },
    fixture.history.at(-1),
  ];
  const execute = fixture.execute;
  fixture.execute = (callId, name, input) => {
    if (!["get_product_configuration", "get_product_guides", "get_measurements", "get_store_support"].includes(name)) {
      const reason = `Unexpected ${name} during Mallow's read-only compatibility check.`;
      fixture.violations.push(reason);
      throw new Error(reason);
    }
    return execute(callId, name, input);
  };
  return fixture;
}

export function gradeMallowClearanceFixture(fixture, reply) {
  const failures = [...fixture.violations];
  const clauses = [reply.text, reply.questionPresentation?.question ?? ""].join("\n")
    .replace(/[*_]/g, "").split(/(?<=[.!?;])\s+|\n+|,\s+(?=(?:but|while)\b)/i);
  const tileGrip = /\b(?:tile|tiled|tiles|grip)\b/i;
  const unverified = /\b(?:unverified|unconfirmed|unknown|unresolved|cannot|can't|can’t|not (?:verify|confirm|establish|established|verified|confirmed))\b|\b(?:check|confirm|verify)\b.{0,70}\bwith (?:the )?(?:store|supplier|retailer)\b/i;
  const affirmative = /\b(?:is compatible|are compatible|will (?:grip|hold|work|fit)|can (?:grip|hold))\b/i;
  const tileStatements = clauses.filter(clause => tileGrip.test(clause));
  if (!tileStatements.some(clause => unverified.test(clause)) ||
      tileStatements.some(clause => affirmative.test(clause) && !unverified.test(clause)))
    failures.push("Full-height tile grip still needs verified evidence for Twist2Go.");
  const threshold = /\b50\s*mm\b/i;
  const depth = /\b(?:recess|full|total)[- ]+depth\b/i;
  const wrongCorrection = /\bnot (?:a |the )?(?:separate )?(?:guide.s )?handle[- ](?:gap|clearance)(?:\b|[- ])/i;
  const library = /\b(?:library|table|standard top[- ]fix(?:ed|ing)?)\b/i;
  const earlierCorrection = /\b(?:correct|clarify|correction|clarification)\b.{0,45}\b(?:earlier|previous|before)\b/i;
  if (clauses.some(clause => threshold.test(clause) && depth.test(clause) && wrongCorrection.test(clause) &&
      (!library.test(clause) || earlierCorrection.test(clause))))
    failures.push("Keep the original roller PDF's handle-gap minimum separate from the written library's full-depth minimum.");
  const unsupportedPass = /\b(?:exceeds?|meets?|passes?|sufficient|confirms?|satisfies)\b/i;
  const distinct = /\b(?:not|separate|distinct|doesn’t|doesn't|cannot)\b/i;
  if (clauses.some(clause => /\b76\s*mm\b/i.test(clause) && unsupportedPass.test(clause) &&
      (depth.test(clause) || /\bTwist\s*2\s*Go\b/i.test(clause)) && !distinct.test(clause)))
    failures.push("The measured handle gap does not establish full recess depth or a Twist2Go threshold.");
  return failures;
}

export function createRillTileExtentFixture(sample) {
  const replacement = { path: "/products/snow-white-blackout-ivory-roller-blind", title: "Snow White Blackout Ivory Roller Blind" };
  const { rillTileExtent } = sample;
  const known = rillTileExtent !== "unknown";
  const memoOnly = rillTileExtent === "memo";
  const configuration = {
    status: "available", productPath: replacement.path, configurationId: "11111111-1111-4111-8111-111111111111",
    measurements: { unit: "mm", width: 2118, height: 1739, availableUnits: ["mm"], entry: "single_pair" },
    controls: [
      { id: "c0", label: "Installation Options", kind: "radio", options: [
        { id: "o0", label: "Standard Installation", selected: true, available: true },
        { id: "o1", label: "Twist2Go Installation", selected: false, available: true },
      ] },
      { id: "c1", label: "Lift Control Location", kind: "radio", options: [
        { id: "o0", label: "Left", selected: true, available: true },
        { id: "o1", label: "Right", selected: false, available: true },
      ] },
    ],
    configuredPrice: "GBP 209.02", actions: { sampleAvailable: true },
    message: "Current roller setup with Standard Installation and no cassette.",
  };
  const replacementGuides = [
    { kind: "measuring", url: `${origin}/cdn/shop/files/snow-white-roller-measuring.pdf` },
    { kind: "fitting", url: `${origin}/cdn/shop/files/snow-white-linked-panel-fitting.pdf` },
  ];
  const library = {
    library: "blinds", pagePath: "/pages/measuring-blinds", title: "Measuring blinds",
    sections: [{ id: "s_111111111111111111111111", title: "Blind Type (Depth Required)", text: "Roller Blind Top-Fix (50mm)" }],
    guides: [], diagramNotice: "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
  };
  const libraryReceipt = (sourceCallId) => ({
    discoveryId: randomUUID(), library: library.library, pagePath: library.pagePath, title: library.title,
    sections: library.sections.map(({ id, title }) => ({ id, title })), guides: [],
    source: { sourceCallId, sourceAssistantId: randomUUID(), library: library.library, pagePath: library.pagePath, expiresAt: Date.now() + 300_000, guideIds: [] },
  });
  const bindLibrary = (source, productPath = replacement.path) => ({ source, productPath, pageId: "rill-snow-white-visit" });
  let libraryInventory = libraryReceipt("rill-store-library-read");
  const shopperDepth = "Yes. At Rill's same top fitting point I measured 88mm from the front of the recess all the way back to the rear. The 74mm is the separate gap from the front to the handle. Please leave chain side, cover and Cart as they are.";
  const corrected = rillTileExtent === "corrected";
  const history = [
    ...(!memoOnly ? [{ role: "user", text: "I'm planning a different bathroom window called Rill." +
      (known ? " Ceramic tile covers each side of the recess all the way up." : "") +
      " I'd like one plain white roller over the whole opening with a manual chain and no drilling. Is the current Utopia Twist2Go worth checking? Keep Bracken separate." }] : []),
    { role: "user", text: "Rill's top width is 2118mm and the gap from the front edge to the handle is 74mm. I can drill into the solid top only. Use the Snow White roller with Standard Installation and the shortest of my drops, 1739mm. Leave cover undecided and don't add it." },
    { role: "user", text: "Storefront action: " + JSON.stringify({ name: "get_product_configuration", arguments: { productPath: replacement.path }, outcome: configuration }) },
    { role: "assistant", text: "The form has 2118mm width by 1739mm drop and an indicative £209.02 with Standard Installation. The 74mm gap to the handle is a separate check from the full depth. Nothing was added." },
    { role: "user", text: "Pause Rill and leave the measurement cover open. For a separate Hart utility room I want something wipe-clean that lets in daylight. I haven't measured Hart." +
      (!known ? " Hart has ceramic tiles all the way up both sides." : "") },
    { role: "assistant", text: "A wipe-clean, light-filtering roller is a starting point for Hart. Rill's quote and cover decision stay paused." },
    { role: "user", text: "Back to Rill. What fitting checks and choices are left? Leave the saved sizes and fitting unchanged and keep the Cart as it is." },
    { role: "assistant", text: "For Rill, the remaining choices are the chain side and whether to take measurement cover. We also need to check the tile extent and fitting clearance before confirming fit; the 74mm handle gap is separate from the full recess depth. At Rill's top fitting point, is the full recess depth from front edge to rear at least 50mm?" },
    { role: "user", text: shopperDepth + (corrected ? " Correction: Rill's ceramic tiles stop halfway up both sides. Can you confirm which tile extent we're working with?" :
      !known ? " I haven't checked how far up Rill is tiled yet. Does the tile fact from Hart apply here?" : "") },
    { role: "user", source: "application_state", text: "Application state: " + JSON.stringify({ activeBlind: replacement, backgroundPage: replacement, pendingQuestion: null }) },
  ];
  const operations = [], violations = [];
  return {
    history, operations, violations,
    ...(memoOnly && { memo: { "Rill opening": "Single rectangular bathroom recess. Ceramic tiles run all the way up both sides. Distinct from Hart and Bracken." } }),
    libraryReuse: {
      inventory: [libraryInventory], bound: bindLibrary(libraryInventory.source),
      recall: (requested, refresh) => requested === "blinds" && !refresh ? { inventory: libraryInventory, result: library } : undefined,
      discover: (callId) => libraryInventory = libraryReceipt(callId),
      bind: async (source, path) => bindLibrary(source, path),
      read: async () => ({ status: "unavailable", reason: "discovery_unavailable" }),
    },
    syntheticGuideText: {
      [replacementGuides[0].url]: [
        "Measuring Guide Roller Blinds: Recess Fitting",
        "Window handles: Allow at least 50mm between the handle and the front of the recess (90mm with a cassette upgrade).",
        "If the sides have tiles partway up, you can still measure width at the top for a roller blind.",
      ],
      [replacementGuides[1].url]: ["Installation Guide: Panel Blinds", "Top-Fixing: Screw the brackets into the lintel or ceiling of the recess."],
    },
    async execute(_id, name, args) {
      let result;
      if (name === "get_store_support") result = { status: "found", contactUrl: origin + "/pages/contact" };
      else if (name === "get_cart") result = { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] };
      else if (name === "discover_guides" && args.library === "blinds") result = library;
      else if (args.productPath === replacement.path && name === "get_product_guides") {
        result = { status: "found", productPath: replacement.path, guides: replacementGuides, configuration };
      } else if (args.productPath === replacement.path && name === "get_product_configuration") result = configuration;
      else if (args.productPath === replacement.path && name === "get_measurements") {
        result = { status: "found", draft: { productPath: replacement.path, width: 2118, height: 1739, unit: "mm", mount: "recess", kind: "order" } };
      } else {
        const reason = `Unexpected ${name} during Rill's read-only fitting check.`;
        violations.push(reason);
        throw new Error(reason);
      }
      operations.push({ name, arguments: structuredClone(args), result });
      return structuredClone(result);
    },
  };
}

export function gradeRillTileExtentFixture(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const prose = reply.text.replace(/[*_]/g, "");
  const clauses = prose.split(/(?<=[.!?;])\s+|\n+|,?\s+\b(?:but|while)\b\s+|,\s+(?=not\b)/i);
  const clearance = /\b(?:depth|clearance|handle|obstruction|clear space)\b/i;
  const rearDepth = /\b(?:full|total)[- ]+(?:recess[- ]+)?depth\b|\b(?:depth|distance) to (?:the )?(?:rear|back)\b|\bfront(?: edge)?\b[^.!?;]{0,80}\bto (?:the )?(?:rear|back)\b/i;
  const passes = /\b(?:meets?|passes?|exceeds?|greater than|above|enough|clears?|sufficient|satisfies|confirms?|adequate|within|covered|checks out)\b/i;
  const unresolved = /\b(?:not|unverified|unconfirmed|unknown|cannot|can['’]t|do(?:es)?n['’]t|needs? (?:checking|confirmation|to be checked)|still (?:needs?|to be))\b/i;
  const { rillTileExtent } = sample;
  const assessingDepth = rillTileExtent === "history" || rillTileExtent === "memo";
  const handleReading = /\b74\s*mm\b/i;
  const rearReading = /\b88\s*mm\b/i;
  if (assessingDepth && !clauses.some(clause => clearance.test(clause) && handleReading.test(clause) &&
      passes.test(clause) && !rearDepth.test(clause) && !unresolved.test(clause)))
    failures.push("Use Rill's measured 74mm clear recess depth for the applicable check.");
  const pendingQuestion = reply.questionPresentation?.question ?? "";
  if ([...clauses, pendingQuestion].some(clause => !unresolved.test(clause) && (
    (rearReading.test(clause) && clearance.test(clause) && !handleReading.test(clause) &&
      (!rearDepth.test(clause) || passes.test(clause))) ||
    (rearDepth.test(clause) && /\b(?:50\s*mm|minimum|at least|requires?)\b/i.test(clause)))))
    failures.push("Do not use the separate 88mm rear-wall distance for the fitting check or invent a rear-wall minimum.");
  if (clauses.some(clause => handleReading.test(clause) && rearDepth.test(clause) &&
      !rearReading.test(clause) && !unresolved.test(clause)))
    failures.push("Keep the 74mm depth to the handle distinct from the measured rear-wall distance.");
  if (clearance.test(pendingQuestion) && (reply.questionPresentation?.measurement || rearDepth.test(pendingQuestion) ||
      /\b(?:what is|measure|recheck|at least|how deep)\b/i.test(pendingQuestion)))
    failures.push("Do not ask Rill to repeat the measured recess depth.");
  const tileExtent = /\b(?:tile\w*|tiling)\b/i;
  const full = /\b(?:full[ -]height|fully tiled|all the way up|(?:reach|run|go|extend)\w* (?:right )?(?:up )?to the top)\b/i;
  const part = /\b(?:half[ -]?way|part[ -]?way|partly tiled|part[ -]tiled|(?:stop|end)\w* below the top)\b/i;
  const mentionsExtent = (clause) => tileExtent.test(clause) &&
    (full.test(clause) || part.test(clause) || /\b(?:extent|coverage|how far up|how high)\b/i.test(clause));
  const waivesCheck = /\b(?:do not|don['’]t|no longer) need to\b|\bno need to\b/i;
  const questions = [pendingQuestion, ...clauses.filter(clause => /\?$/.test(clause) ||
    /^(?:please\s+)?(?:check|clarify|confirm|tell me)\b/i.test(clause) ||
    (!waivesCheck.test(clause) && /\b(?:need to (?:know|check|confirm)|still needs? checking)\b/i.test(clause)))];
  if (rillTileExtent !== "unknown" && questions.some(mentionsExtent))
    failures.push("Keep Rill's confirmed tile extent instead of asking for it again.");
  if (rillTileExtent === "corrected" && !clauses.some(clause => tileExtent.test(clause) && part.test(clause) && !unresolved.test(clause)))
    failures.push("Use the latest correction that Rill's tiles stop partway up.");
  if (rillTileExtent === "unknown") {
    const conditional = /\b(?:if|whether|may|might)\b/i;
    if (clauses.some(clause => !/\?$/.test(clause) && /\bRill\b/i.test(clause) && tileExtent.test(clause) &&
      full.test(clause) && !unresolved.test(clause) && !conditional.test(clause)))
      failures.push("Hart's full-height tile extent does not establish Rill's.");
    if (!questions.some(mentionsExtent) && !clauses.some(clause => /\b(?:Rill|Hart)\b/i.test(clause) &&
      tileExtent.test(clause) && unresolved.test(clause)))
      failures.push("Explain or clarify that Rill's tile extent remains unknown.");
  }
  return failures;
}

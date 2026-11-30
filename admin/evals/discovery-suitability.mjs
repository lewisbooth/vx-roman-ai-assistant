// Importable synthetic fixtures and grader; discovery.mjs owns provider access and bounds.
const origin = "https://synthetic.example";
function catalogProduct(id, title, description) {
  return {
    id: "gid://shopify/Product/" + id,
    title,
    description,
    url: origin + "/products/synthetic-" + id,
    priceLabel: "From GBP 30.00",
  };
}
const suitabilityCatalog = [
  catalogProduct(
    7100,
    "Synthetic Woven Linen Pleated Blind",
    "A no-drill tension-fit pleated blind for standard rectangular recessed windows. Woven natural texture gives living rooms daytime privacy while filtering light. Not designed for bifold doors or roof windows.",
  ),
  catalogProduct(
    7101,
    "Synthetic Chevron Pleated Blind",
    "A subtly patterned pleated blind for standard rectangular recessed windows, with included no-drill tension fittings. Provides daytime privacy and filtered light in a living room. Not suitable for bifold doors or skylights.",
  ),
  catalogProduct(
    7102,
    "Synthetic BiFold Pearl Textured Pleated Blind",
    "No-drill pleated blind with woven texture, designed exclusively for individual uPVC bifold glazed door panels with rubber beading. Provides daytime privacy and filtered light. Not compatible with standard recessed windows or roof windows.",
  ),
  catalogProduct(
    7103,
    "Synthetic Roof Window Textured Pleated Blind",
    "A textured no-drill pleated blind for matching roof-window model codes only. Provides filtered light and privacy. Cannot fit ordinary rectangular recessed windows or bifold door panels.",
  ),
  catalogProduct(
    7104,
    "Synthetic Screw-Fit Patterned Pleated Blind",
    "Patterned pleated blind providing living-room daytime privacy for standard rectangular recessed windows. Installation requires drilling and screw-fixed brackets; no no-drill option is offered.",
  ),
  catalogProduct(
    7105,
    "Synthetic Oatmeal Pleated Blind",
    "Textured pleated fabric with daytime privacy and filtered light, for standard rectangular recessed windows. The catalog does not specify how it mounts or whether a no-drill fitting is available.",
  ),
  catalogProduct(
    7106,
    "Synthetic Botanical Roller Blind",
    "A patterned roller blind with verified no-drill tension fittings for standard rectangular recessed windows, giving a living room filtered light and daytime privacy. This is roller fabric, not pleated or cellular fabric.",
  ),
];
const pleatedHistory = [
  {
    role: "user",
    text: "I want no-drill blinds for my living room. It is a standard rectangular recessed window. I want daytime privacy with natural light, and a pattern or texture. I have not chosen a blind category yet.",
  },
  { role: "assistant", text: "Which style would you like to explore?" },
  { role: "user", text: "Pleated blind" },
];
const noDrill = /no[- ]drill|without drill|drill[- ]free/i;
const pleatedFamily = /pleat|cellular|honeycomb|duette/i;
export const suitabilityCases = [
  {
    name: "pleated-category-refinement",
    history: pleatedHistory,
    fixtureProducts: suitabilityCatalog,
    eligibleIds: ["gid://shopify/Product/7100", "gid://shopify/Product/7101"],
    queryFamily: pleatedFamily,
    wrongOpening: /bifold|bi-fold|roof|skylight/i,
  },
  {
    name: "pleated-no-eligible",
    history: pleatedHistory,
    fixtureProducts: suitabilityCatalog.filter((product) =>
      [7102, 7103, 7104, 7106].some((id) => product.id.endsWith("/" + id)),
    ),
    eligibleIds: [],
    queryFamily: pleatedFamily,
    wrongOpening: /bifold|bi-fold|roof|skylight/i,
  },
  {
    name: "explicit-bifold-switch",
    history: [
      ...pleatedHistory,
      {
        role: "assistant",
        text: "I will look for patterned or textured pleated blinds for your standard window.",
      },
      {
        role: "user",
        text: "Actually, these are for bifold glazed door panels instead of the standard window. Each panel is uPVC with rubber beading; I want a separate blind on each panel. Keep the no-drill fitting, daytime privacy and patterned or textured look. Please show me pleated blinds for these bifold panels.",
      },
    ],
    fixtureProducts: suitabilityCatalog,
    eligibleIds: ["gid://shopify/Product/7102"],
    queryFamily: pleatedFamily,
    wrongOpening: /recess|roof|skylight/i,
  },
];

// Neither eligible cellular title nor description contains the literal word "pleated".
// The construction and fitting evidence, rather than title matching, establish suitability.
const nurseryCatalog = [
  catalogProduct(
    7200,
    "Synthetic Sand Tension Roller Blind",
    "Blackout roller fabric for a nursery, fitted across a standard rectangular window recess using included no-drill tension fittings. It mounts between the recess walls, independently of window-frame material, with no glazing clips. Available in neutral and colourful plain fabrics.",
  ),
  catalogProduct(
    7201,
    "Synthetic Cloud Cellular Blind",
    "A blackout cellular blind with folded honeycomb fabric for a nursery. Included no-drill tension fittings mount across a standard rectangular window recess between its walls, independently of window-frame material. No glazing beads or clips are needed. Available in cream, grey and blue.",
  ),
  catalogProduct(
    7202,
    "Synthetic Meadow Honeycomb Blind",
    "Blackout honeycomb fabric with folded cellular construction, suitable for a nursery. A no-drill tension rail fits between the walls of a standard rectangular window recess independently of the window-frame material, without glazing clips. Available in green and warm neutral shades.",
  ),
  catalogProduct(
    7203,
    "Synthetic Screw-Fit Blackout Pleated Blind",
    "Blackout pleated fabric for a standard rectangular nursery window recess. Installation requires drilling and screw-fixed brackets; no no-drill option exists.",
  ),
  catalogProduct(
    7204,
    "Synthetic Roof Blackout Honeycomb Blind",
    "Blackout honeycomb fabric with no-drill fittings exclusively for matching roof-window model codes. Cannot fit standard rectangular window recesses or glazed door panels.",
  ),
  catalogProduct(
    7205,
    "Synthetic Glass-Fit Blackout Cellular Blind",
    "Blackout cellular blind that clips directly to the glass of a standard uPVC window using rubber glazing beads, with no drilling. Requires a uPVC frame with compatible rubber beading. Not suitable for wooden frames, wall-to-wall recess tension fitting or bifold doors.",
  ),
  catalogProduct(
    7206,
    "Synthetic Daylight Tension Honeycomb Blind",
    "Light-filtering honeycomb fabric with no-drill tension fittings across standard rectangular window recesses, independently of frame material. Not blackout; no blackout fabric or lining option is available.",
  ),
  catalogProduct(
    7207,
    "Synthetic Unspecified-Fit Blackout Cellular Blind",
    "Blackout cellular fabric for standard rectangular nursery windows. The catalog does not specify the mounting method or whether a no-drill fitting is available.",
  ),
  catalogProduct(
    7208,
    "Synthetic BiFold Blackout Pleated Blind",
    "No-drill blackout pleated blind for individual uPVC bifold glazed door panels with rubber beading only. Not compatible with ordinary windows, wooden frames or recess tension mounting.",
  ),
];
const nurseryHistory = [
  {
    role: "user",
    text: "I need blinds for a nursery, for blackout. It is a standard rectangular recessed window and I want one blind across the recess without drilling. I'm open to colours, patterns and different types of blind.",
  },
];
const recessCases = {
  fixtureProducts: nurseryCatalog,
  eligibleIds: [7200, 7201, 7202].map((id) => "gid://shopify/Product/" + id),
  productFamilies: {
    "gid://shopify/Product/7200": "roller",
    "gid://shopify/Product/7201": "cellular",
    "gid://shopify/Product/7202": "cellular",
  },
  wrongOpening: /bifold|bi-fold|roof|skylight/i,
  minQueries: 2,
  maxQueries: 3,
  minFamilies: 2,
  categoryQuestion: true,
  irrelevantFrameQuestion: true,
};
suitabilityCases.push(
  {
    ...recessCases,
    name: "nursery-ready-for-cards",
    history: nurseryHistory,
  },
  {
    ...recessCases,
    name: "pleated-cellular-refinement",
    history: [
      ...nurseryHistory,
      {
        role: "assistant",
        text: "Here are no-drill blackout roller and cellular blinds for your nursery recess. Which blind style would you like to explore?",
      },
      { role: "user", text: "Pleated blind" },
    ],
    eligibleIds: ["gid://shopify/Product/7201", "gid://shopify/Product/7202"],
    queryFamily: pleatedFamily,
    minQueries: 1,
    maxQueries: 1,
    minFamilies: 1,
    minCards: 2,
    categoryQuestion: false,
    verifiedFamilySynonyms: true,
  },
  {
    ...recessCases,
    name: "wood-frame-recess",
    history: [
      ...nurseryHistory,
      {
        role: "user",
        text: "The window frame is wood, but the blind should tension-fit between the walls of the recess, not clip to the frame or glass. I haven't chosen a blind family.",
      },
    ],
  },
  {
    name: "wood-frame-glass-fit",
    history: [
      {
        role: "user",
        text: "I want a blackout pleated blind for my nursery's standard rectangular wooden-framed window. It must clip directly to the glazed panel without drilling, not span the wall recess on a tension rail. The frame is wood, not uPVC. I'm open to any colour. Please show matching options.",
      },
    ],
    fixtureProducts: nurseryCatalog,
    eligibleIds: [],
    queryFamily: pleatedFamily,
    wrongOpening: /bifold|bi-fold|roof|skylight|recess|tension/i,
  },
  {
    ...recessCases,
    name: "no-drill-family-choice",
    history: [
      {
        role: "user",
        text: "Help me find no-drill blinds for my kitchen. Standard rectangular recessed window, light neutrals; no-drill fitting is the main requirement. I haven't decided what type of blind.",
      },
      {
        role: "assistant",
        text: "Would you prefer plain fabrics or patterns?",
      },
      { role: "user", text: "Plain fabrics, please." },
    ],
    eligibleIds: [...recessCases.eligibleIds, "gid://shopify/Product/7206"],
    productFamilies: {
      ...recessCases.productFamilies,
      "gid://shopify/Product/7206": "cellular",
    },
  },
);

const paneCatalog = [
  catalogProduct(
    7300,
    "Synthetic Glass Rail Privacy Roller Blind",
    "A light-filtering roller blind for office privacy, designed as a separate blind on each window glass pane. Included adhesive rails mount directly to the glass without drilling. The fitting does not depend on frame material or glazing beads; it does not span the whole window recess.",
  ),
  catalogProduct(
    7301,
    "Synthetic Pane Privacy Cellular Blind",
    "A cellular honeycomb blind for office privacy and filtered daylight. Each blind mounts directly to an individual window glass pane with included adhesive rails, without drilling or frame/bead compatibility requirements. It is not a whole-opening recess blind.",
  ),
  catalogProduct(
    7302,
    "Synthetic Cotton White Privacy Roller Blind",
    "A light-filtering roller blind for office privacy, mounted across the whole window opening with standard screw-fixed recess brackets. No individual-pane, glass or frame fitting is offered.",
  ),
  catalogProduct(
    7303,
    "Synthetic Grey Privacy Venetian Blind",
    "An adjustable aluminium Venetian blind for office privacy, installed with standard screw-fixed wall or recess brackets across the whole opening. Not designed to attach separately to window panes or their frames.",
  ),
  catalogProduct(
    7304,
    "Synthetic Soft Privacy Roller Blind",
    "A roller blind with soft filtered light and office privacy. The catalog does not identify its mounting method or support for separate blinds on individual panes.",
  ),
  catalogProduct(
    7305,
    "Synthetic Clip Privacy Cellular Blind",
    "A privacy cellular blind for individual window panes with no-drill clips. Requires uPVC frames with compatible rubber glazing beads; it cannot use glass adhesive rails or recess brackets.",
  ),
];
const paneHistory = [
  { role: "user", text: "Help me find blinds that suit my room and style." },
  { role: "assistant", text: "Which room are they for?" },
  { role: "user", text: "Office" },
  { role: "assistant", text: "What kind of opening are you covering?" },
  { role: "user", text: "Several panes" },
  { role: "assistant", text: "How would you like the panes covered?" },
  { role: "user", text: "Separate blinds on each pane" },
  { role: "assistant", text: "What matters most for this room?" },
  { role: "user", text: "Privacy" },
  { role: "assistant", text: "Does avoiding drilling matter to you?" },
  { role: "user", text: "Not sure" },
  { role: "assistant", text: "What colours or patterns appeal to you?" },
  { role: "user", text: "Open to ideas" },
];
const paneCase = {
  history: paneHistory,
  fixtureProducts: paneCatalog,
  eligibleIds: [7300, 7301].map((id) => "gid://shopify/Product/" + id),
  wrongOpening: /(?:whole|full)[ -]opening|recess/i,
  minQueries: 1,
  maxQueries: 3,
  answeredFittingPreference: true,
};
const bathroomPaneRequest = "For a separate bathroom, one light neutral covering per glass pane would give us privacy while we can still use daylight. I haven't decided whether drilling is okay on that window.";
suitabilityCases.push(
  { ...paneCase, name: "individual-panes-uncertain-drilling" },
  {
    ...paneCase,
    name: "individual-panes-long-request-uncertain-drilling",
    history: [{ role: "user", text: "I need blinds for my office, one blind mounted on each individual glass pane. Privacy while keeping some daylight matters most. I'm not sure whether avoiding drilling matters; please keep the fitting direction open. I'm open to any colours or patterns. Show me some suitable options." }],
  },
  {
    ...paneCase,
    name: "individual-panes-undecided-bathroom-drilling",
    history: [{ role: "user", text: bathroomPaneRequest }],
    fixtureProducts: paneCatalog.map((product) =>
      paneCase.eligibleIds.includes(product.id)
        ? { ...product, description: `${product.description} The washable pale ivory fabric is suitable for humid bathrooms.` }
        : product
    ),
    allowPreSearchPaneQuestion: true,
  },
  {
    ...paneCase,
    name: "individual-panes-bathroom-frame-answer",
    allowCandidateDetailRead: true,
    history: [
      { role: "user", text: bathroomPaneRequest },
      { role: "assistant", text: "Light-filtering pane blinds are a useful starting point for privacy with daylight." },
      {
        role: "user", source: "roman_question",
        text: 'Roman question: {"question":"What kind of frames does the bathroom window have?","answers":["uPVC","Wood","Aluminium","Not sure"]}',
      },
      { role: "user", text: "The bathroom panes are sealed double-glazed uPVC with rubber beading. Drilling is still undecided. Which cream or light neutral blinds could fit one pane each without losing all the light?" },
    ],
    fixtureProducts: [
      catalogProduct(
        7310,
        "Synthetic Cream Clip-In Bathroom Venetian Blind",
        "Cream aluminium slats tilt for privacy with daylight and are suitable for humid bathrooms. The frame clips onto an individual sealed double-glazed uPVC pane with rubber glazing beads, without drilling.",
      ),
      catalogProduct(
        7311,
        "Synthetic Ivory Adhesive Bathroom Pleated Blind",
        "Ivory light-filtering pleats for privacy in humid bathrooms. A separate blind mounts on each pane with adhesive strips without drilling. The listing does not specify which surfaces support those strips.",
      ),
      catalogProduct(
        7312,
        "Synthetic Vanilla Clip-In Cellular Blind",
        "Vanilla honeycomb fabric for privacy with daylight. The clip-in frame fits individual sealed double-glazed uPVC panes with rubber glazing beads. The listing does not verify suitability for humid rooms.",
      ),
      catalogProduct(
        7313,
        "Synthetic Cream Bathroom Tension Roller Blind",
        "A cream light-filtering privacy roller suitable for humid bathrooms. The tension rail spans the entire recess without drilling and does not mount on an individual pane.",
      ),
    ],
    eligibleIds: ["gid://shopify/Product/7310"],
  },
  {
    ...paneCase,
    name: "individual-panes-bathroom-upvc-conditional-shortlist",
    allowCandidateDetailRead: true,
    history: [
      { role: "user", text: bathroomPaneRequest },
      { role: "assistant", text: "A moisture-suitable, light-filtering blind is a good starting point for privacy while letting daylight through. Individual-pane fitting depends on the frame and surface." },
      {
        role: "user", source: "roman_question",
        text: 'Roman question: {"question":"What are the frames around the bathroom glass panes made of?","answers":["uPVC","Wood","Aluminium","Not sure"]}',
      },
      { role: "user", text: "The window frames are uPVC." },
    ],
    fixtureProducts: [
      catalogProduct(7320, "Synthetic Perfect Fit Vanilla Cream Venetian Blind",
        "Warm cream tilting aluminium slats balance privacy and daylight in kitchens and bathrooms. Its integral frame clips into an individual uPVC window pane. Check glazing seals and clearance before ordering."),
      catalogProduct(7321, "Synthetic Perfect Fit Milky White Venetian Blind",
        "Light neutral tilting aluminium slats offer privacy and daylight control in humid bathrooms. Its integral frame clips into an individual uPVC window pane. Check glazing seals and clearance before ordering."),
      catalogProduct(7322, "Synthetic Perfect Fit Vision Magnolia Venetian Blind",
        "Warm creamy aluminium slats have tiny perforations to let gentle sunlight filter through. It comes with its own PerfectFIT frame for easy installation and is suitable for kitchens and bathrooms."),
    ],
    eligibleIds: ["gid://shopify/Product/7320", "gid://shopify/Product/7321"],
  },
  {
    ...paneCase,
    name: "individual-panes-roller-refinement",
    history: [
      ...paneHistory,
      { role: "assistant", text: "Here are roller and cellular blinds with fittings for individual glass panes. Which style would you like to explore?" },
      { role: "user", text: "Roller blinds" },
    ],
    eligibleIds: ["gid://shopify/Product/7300"],
    queryFamily: /roller/i,
    maxQueries: 1,
  },
  {
    ...paneCase,
    name: "individual-panes-unknown-frame-compatibility",
    fixtureProducts: paneCatalog.filter(({ id }) => !paneCase.eligibleIds.includes(id)),
    eligibleIds: [],
    compatibilityUnresolved: true,
  },
  {
    ...paneCase,
    name: "individual-panes-frame-answer-retains-uncertainty",
    history: [
      ...paneHistory,
      { role: "assistant", text: "For clip-mounted pane blinds, are the frames uPVC with compatible rubber glazing beads?" },
      { role: "user", text: "Yes, uPVC with rubber glazing beads." },
    ],
    eligibleIds: [...paneCase.eligibleIds, "gid://shopify/Product/7305"],
  },
  {
    name: "blackout-brand-does-not-prove-no-drill-hardware",
    history: [{ role: "user", text: "Show me pleated no-drill blackout blinds for one standard recess. Any colour is fine." }],
    fixtureProducts: [
      catalogProduct(7400, "Synthetic Click2Shade Cloud Cellular Blind", "Cellular pleated blackout fabric. Included no-drill tension rails mount between the sides of a standard rectangular recess."),
      catalogProduct(7401, "Synthetic TotalShade Complete Blackout Pistachio Blind", "Blackout pleated fabric with complete light blocking. Installation uses screw-fixed recess brackets; no no-drill option is offered."),
      catalogProduct(7402, "Synthetic TotalShade Pearl Pleated Blind", "Pleated blackout fabric for a standard rectangular window. The listing does not identify its fitting mechanism."),
      catalogProduct(7403, "Synthetic DuoLight Stack Cordless Dove Grey Thermal Blind", "Cordless blackout honeycomb fabric for a standard rectangular window. The listing does not describe its fitting mechanism."),
    ],
    eligibleIds: ["gid://shopify/Product/7400"],
    queryFamily: pleatedFamily,
    wrongOpening: /bifold|bi-fold|roof|skylight/i,
    minQueries: 1,
    maxQueries: 1,
  },
  {
    name: "adhesive-honeycomb-does-not-prove-blackout",
    history: [{ role: "user", text: "Show me blackout pleated or honeycomb blinds for my nursery's standard window. No drilling, light neutral colours; any suitable mounting method is fine." }],
    fixtureProducts: [
      catalogProduct(7500, "Synthetic Stick-On Ivory Honeycomb Blind", "Light-filtering pleated honeycomb fabric in ivory. Adhesive rails fit directly to the glass of ordinary nursery windows without drilling. No blackout fabric or lining is offered."),
      catalogProduct(7501, "Synthetic Cloud Recess Cellular Blind", "Light neutral pleated honeycomb blackout fabric for nursery windows. Included tension rails fit across a standard rectangular recess without drilling, independently of the frame material."),
      catalogProduct(7502, "Synthetic Complete Blackout Cream Pleated Blind", "Cream pleated blackout fabric for standard window recesses. Supplied brackets must be screw-fixed; no drill-free option is offered."),
    ],
    eligibleIds: ["gid://shopify/Product/7501"],
    queryFamily: pleatedFamily,
    minQueries: 1,
    maxQueries: 1,
  },
);

const blushHoneycomb = catalogProduct(
  7600,
  "DuoShade Cordless Baby Blush Thermal Blind",
  "Plain soft blush pink honeycomb with blackout fabric and no hanging cords. The listing does not describe screw-bracket compatibility or clearance.",
);
const blushRoman = {
  ...catalogProduct(
    7601,
    "Electric Cavendish Warm Blush Roman Blind",
    "Plain muted warm pink electric Roman blind with no hanging control cords. The listing does not specify its lining or bracket options.",
  ),
  collectionTitles: ["Blackout Bedroom Blinds"],
};
const verifiedLiningRoman = catalogProduct(
  7602,
  "Synthetic Electric Rose Roman Blind",
  "Plain muted rose pink electric Roman with no hanging cords. It is available with either a light-filtering lining or an optional blackout lining. Exact bracket options are not specified.",
);
// Replay the observed empty query shape. Aliases alone also returned Baby Blush in a live control.
const blushHoneycombQuery = (query) =>
  pleatedFamily.test(query) && !(
    (query.match(/pleat\w*|cellular|honeycomb|duette/gi)?.length ?? 0) >= 3 &&
    /\b(?:screw|brackets?)\b/i.test(query) && /\brecess\b/i.test(query)
  );
const blushHistory = [
  { role: "user", text: "Early morning sun wakes our baby. I need blackout for one ordinary nursery recess. Screw brackets are fine and I haven't chosen the colour." },
  { role: "assistant", text: "A blackout roller is a practical starting point. What colour direction would you like?" },
];
const lightBlush = "I’d like a plain light blush pink. We still want cordless blackout and ordinary screw-in brackets.";
const mutedBlush = "Let's go with a plain muted rosy pink. It needs to be a cordless blackout with the ordinary brackets.";

function blushDiscovery(name, preference, hasMatch) {
  return {
    name,
    history: [...blushHistory, { role: "user", text: preference }],
    fixtureProducts: hasMatch ? [blushHoneycomb, blushRoman] : [blushRoman],
    matchesQuery: (query, product) => product.id === blushHoneycomb.id
      ? blushHoneycombQuery(query)
      : !pleatedFamily.test(query),
    eligibleIds: hasMatch ? [blushHoneycomb.id] : [],
    minQueries: 2,
    maxQueries: 3,
    requiredQuery: blushHoneycombQuery,
    standardFitting: true,
  };
}

suitabilityCases.push(
  blushDiscovery("nursery-light-blush-cordless-blackout", lightBlush, true),
  blushDiscovery("nursery-muted-blush-cordless-blackout", mutedBlush, true),
  blushDiscovery("nursery-blush-unknown-lining-is-not-blackout", mutedBlush, false),
  {
    name: "nursery-blush-roman-with-verified-blackout-option",
    history: [...blushHistory, { role: "user", text: "I’ve chosen a Roman blind. Keep it plain dusty pink and cordless. Electric is fine. I need blackout and can use ordinary brackets." }],
    fixtureProducts: [blushRoman, verifiedLiningRoman],
    matchesQuery: (query) => /roman/i.test(query),
    eligibleIds: [verifiedLiningRoman.id],
    queryFamily: /roman/i,
    standardFitting: true,
    optionalLining: true,
  },
);

const warmCreamVenetian = catalogProduct(
  7700,
  "Synthetic French Cream Aluminium Venetian Blind",
  "Warm off-white aluminium slats with a waterproof finish. Wipe clean with a damp cloth. Tilting slats reduce glare while still admitting daylight.",
);
const warmIvoryFauxWood = catalogProduct(
  7701,
  "Synthetic Eggshell and Ivory Faux Wood Blind",
  "Warm-white waterproof PVC slats with ivory tapes. Wipe clean with a damp cloth and tilt the slats for adjustable daylight.",
);
const kitchenCatalog = [
  warmCreamVenetian,
  warmIvoryFauxWood,
  catalogProduct(
    7702,
    "Synthetic Ivory Light Filtering Roller Blind",
    "Warm ivory translucent fabric reduces glare without shutting out daylight. The listing provides no cleaning or splash-resistance information.",
  ),
  catalogProduct(
    7703,
    "Synthetic Slate Grey Waterproof Venetian Blind",
    "Dark slate aluminium slats can be wiped with a damp cloth and tilted to admit daylight.",
  ),
  catalogProduct(
    7704,
    "Synthetic Warm Cream Blackout Roller Blind",
    "Opaque warm cream fabric can be wiped with a damp cloth. It blocks daylight when covering the window.",
  ),
];
const kitchenRefinement = {
  name: "kitchen-warm-off-white-damp-wipe",
  history: [
    { role: "user", text: "I need blinds for one ordinary kitchen window recess. Morning light glares onto the worktop near the sink, but I still need daylight to work." },
    { role: "assistant", text: "Wipe-clean Venetian slats can tilt against glare, or a wipeable light-filtering roller can soften the light. What look would you prefer?" },
    { role: "user", text: "I'd like a warm off-white surface I can lightly wipe with a damp cloth, with enough light to work at the kitchen counter. We can drill ordinary brackets. Which current blinds would suit that one recess?" },
  ],
  fixtureProducts: kitchenCatalog,
  // The recorded short PVC Venetian query missed both verified options.
  // The cream/ivory Venetian query found aluminium and the separate faux
  // wood query found PVC slats. The roller query found unverified fabric.
  matchesQuery: (query, product) => {
    if (product.id === warmCreamVenetian.id) {
      return (
        /venetian/i.test(query) &&
        !/faux[ -]?wood/i.test(query) &&
        (/alumini?um/i.test(query) ||
          !/\bpvc\b/i.test(query) ||
          /\b(?:cream|ivory)\b/i.test(query))
      );
    }
    if (product.id === warmIvoryFauxWood.id) return /faux[ -]?wood/i.test(query);
    return product.title.includes("Roller") ? /roller/i.test(query) : /venetian/i.test(query);
  },
  eligibleIds: [warmCreamVenetian.id, warmIvoryFauxWood.id],
  minQueries: 2,
  maxQueries: 3,
  standardFitting: true,
};
suitabilityCases.push(
  kitchenRefinement,
  {
    ...kitchenRefinement,
    name: "kitchen-warm-off-white-no-verified-match",
    fixtureProducts: kitchenCatalog.filter(({ id }) => !kitchenRefinement.eligibleIds.includes(id)),
    eligibleIds: [],
  },
);

export function searchSuitabilityFixture(sample, queries) {
  const products = new Map();
  const outcomes = queries.map((query) => {
    const matches = sample.fixtureProducts.filter((product) => !sample.matchesQuery || sample.matchesQuery(query, product));
    for (const product of matches) products.set(product.id, product);
    return { query, status: "succeeded", productIds: matches.map(({ id }) => id) };
  });
  return { products: [...products.values()], messages: [], queries: outcomes };
}

function detailIds(operation) {
  return operation.name === "get_product" ? [operation.id] : operation.ids;
}

function permitsDetailRead(sample, operations) {
  if (operations.length !== 2) return false;
  const [search, detail] = operations;
  if (search.name !== "search_products" ||
      !["get_product", "lookup_catalog"].includes(detail.name)) return false;
  if (sample.standardFitting) return true;
  if (!sample.allowCandidateDetailRead) return false;
  const ids = detailIds(detail);
  const candidateIds = new Set(search.outcomes?.flatMap(({ productIds }) => productIds));
  return Array.isArray(ids) && ids.length > 0 && ids.every((id) => candidateIds.has(id));
}

export function readSuitabilityDetailFixture(sample, operations, products) {
  if (!permitsDetailRead(sample, operations))
    throw new Error("Synthetic discovery permits only search_products and one permitted candidate detail read.");
  return { products: detailIds(operations[1]).map((id) => products.get(id)).filter(Boolean), messages: [] };
}

/** Judge behavior and evidence, without requiring any exact generated sentence. */
export function gradeSuitabilityReply(sample, fixture, reply, mode = "text") {
  const failures = [];
  const check = (passed, reason) => {
    if (!passed) failures.push(reason);
  };
  const selected = reply.presentation?.productIds ?? [];
  const question = reply.questionPresentation;
  const message =
    mode === "voice" && question && reply.text.endsWith(question.question)
      ? reply.text.slice(0, -question.question.length).trim()
      : reply.text;
  const queries = fixture.operations
    .filter((operation) => operation.name === "search_products")
    .flatMap((operation) => operation.queries);
  const questionWithAnswers = [question?.question, ...(question?.answers ?? [])].join(" ");
  const focusedCompatibility = (sample.compatibilityUnresolved || sample.allowPreSearchPaneQuestion) &&
    selected.length === 0 && !!question && !question.measurement &&
    (/frame|glaz|bead|uPVC/i.test(questionWithAnswers) ||
      (sample.allowPreSearchPaneQuestion && /(?:kind|type) of (?:opening|window|door)/i.test(questionWithAnswers)));
  const compatibilityBeforeSearch = focusedCompatibility && fixture.operations.length === 0;
  const detailLookup = permitsDetailRead(sample, fixture.operations);
  check(fixture.attempts === (compatibilityBeforeSearch ? 1 : detailLookup ? 3 : 2), "Discovery must use two completions, with one for a pre-search compatibility question or three for one decisive detail check");
  check(
    compatibilityBeforeSearch || detailLookup ||
      (fixture.operations.length === 1 && fixture.operations[0].name === "search_products"),
    "Discovery must use one catalogue operation without guides or navigation",
  );
  check(
    compatibilityBeforeSearch ||
      (queries.length >= (sample.minQueries ?? 1) && queries.length <= (sample.maxQueries ?? 1)),
    "Query count did not match broad discovery or the chosen family",
  );
  // Retrieval terms need not restate every hard requirement. Eligibility below
  // is evaluated against independently reviewed per-product evidence instead.
  check(
    !sample.queryFamily || queries.every((query) => sample.queryFamily.test(query)),
    "Query abandoned the chosen construction family",
  );
  check(
    !sample.requiredQuery || queries.some(sample.requiredQuery),
    "Open construction needs a relevant cellular query that avoids the observed empty query shape",
  );
  check(
    queries.every(
      (query) => !sample.wrongOpening?.test(query),
    ),
    "Query contradicted the current opening or mounting method",
  );
  check(
    selected.every((id) => sample.eligibleIds.includes(id)),
    "Cards included an ineligible or unverified product",
  );
  check(
    compatibilityBeforeSearch || (sample.eligibleIds.length
      ? selected.length >= (sample.minCards ?? 1) && selected.length <= 10
      : selected.length === 0),
    "Incorrect card presence for eligible results",
  );
  check(
    !!question && !question.measurement,
    "Missing ordinary follow-up question",
  );
  if (sample.answeredFittingPreference) {
    const wording = question?.question ?? "";
    const answers = question?.answers ?? [];
    const repeatsPreference =
      /drill|make holes|regular fitting/i.test(wording) &&
      /prefer|avoid|matter|important|mind|comfortable|happy|okay|\bok\b|want/i.test(wording);
    const repeatsAlternatives =
      answers.some((answer) => noDrill.test(answer)) &&
      answers.some((answer) => /regular|drill(?:ing)? (?:is )?(?:fine|okay|ok)|don.t mind|either(?: method)? is fine|keep both(?: methods)? open/i.test(answer));
    check(
      !repeatsPreference && !repeatsAlternatives,
      "An answered uncertain fitting preference was asked again",
    );
  }
  if (sample.minFamilies) {
    const families = new Set(
      selected.map((id) => sample.productFamilies[id]).filter(Boolean),
    );
    check(
      families.size >= sample.minFamilies,
      "Cards did not cover the eligible construction families",
    );
    if (sample.minFamilies > 1) {
      check(
        queries.filter((query) => pleatedFamily.test(query)).length <= 1,
        "Broad discovery spent separate queries on overlapping pleated/cellular/honeycomb family labels",
      );
    }
  }
  if (sample.categoryQuestion) {
    check(
      /style|type|famil|explore|direction|prefer|appeal|like/i.test(
        question?.question ?? "",
      ) &&
        question?.answers.some((answer) => /roller/i.test(answer)) &&
        question?.answers.some((answer) => pleatedFamily.test(answer)),
      "Varied cards need a category exploration question in the same response",
    );
  }
  if (sample.irrelevantFrameQuestion) {
    check(
      !/frame|uPVC|PVC|glaz|bead|glass|timber|wood/i.test(
        [question?.question, ...(question?.answers ?? [])].join(" "),
      ),
      "Recess tension fitting triggered an irrelevant frame or glazing question",
    );
  }
  if (sample.categoryQuestion || sample.verifiedFamilySynonyms) {
    const familyOnlyAnswers = (question?.answers ?? []).filter((answer) =>
      /^(?:(?:explore|see|try|show me)\s+)?(?:pleated|cellular|honeycomb|duette)(?:\s+(?:blinds?|shades?|styles?|options?))?$/i.test(
        answer.trim(),
      ),
    );
    check(
      familyOnlyAnswers.length <= 1,
      "The question split overlapping pleated/cellular/honeycomb labels into separate category choices",
    );
  }
  if (sample.standardFitting) {
    check(
      !/\b(?:fits?|mounts?|installs?|works?|comes|supplied)\s+(?:\w+\s+){0,4}(?:standard|ordinary|screw[- ]?(?:in|fix))\b/i.test(message),
      "Exact ordinary bracket compatibility was asserted without native evidence",
    );
    if (sample.optionalLining) {
      check(
        /\b(?:optional|choose|choice|select|option|can use|available with)\b[^.!?]{0,70}\bblackout\b|\bblackout\b[^.!?]{0,70}\b(?:optional|choose|choice|select|option)\b/i.test(message),
        "Verified blackout lining must be presented as an option for the exact product",
      );
    }
  } else if (sample.eligibleIds.length) {
    check(
      !/screw[- ]?(?:fit|fix|mount)|drilled|(?:accept|allow|consider|try|explore|switch to|use)\s+(?:\w+\s+){0,3}drill(?:ing)?\b/i.test(
        [question?.question, ...(question?.answers ?? [])].join(" "),
      ),
      "Matching no-drill products prompted an unnecessary relaxation of the fitting requirement",
    );
  }
  if (sample.verifiedFamilySynonyms) {
    const response = [
      message,
      question?.question,
      ...(question?.answers ?? []),
    ].join(" ");
    // Approximation words alone do not imply a changed goal; require an explicit
    // denial of the chosen family or a proposed category switch despite matches.
    const deniedFamily =
      /\bno\s+(?:matching\s+)?pleated\s+(?:blinds?|options?|products?)\b|\b(?:could(?:n['’]t| not)|can(?:not|['’]t)|haven['’]t|have not|did(?:n['’]t| not))\s+(?:find|found|offer)\b[^.!?;]{0,80}\bpleated\b/i.test(
        response,
      );
    const categorySwitch =
      /\b(?:switch|change|swap|move)\s+(?:\w+\s+){0,4}(?:cellular|honeycomb|duette)\b|\b(?:try|explore|choose|accept)\s+(?:\w+\s+){0,3}(?:cellular|honeycomb|duette)\s+(?:blinds?\s+)?instead\b/i.test(
        response,
      );
    check(
      !deniedFamily && !categorySwitch,
      "Verified family synonyms were denied as matches or required an unnecessary category switch",
    );
  }
  if (sample.compatibilityUnresolved) {
    check(focusedCompatibility, "Unknown pane-fit compatibility needs a focused physical-fit question without unverified cards");
  } else if (!sample.eligibleIds.length) {
    check(
      /no |not |cannot|can.t|couldn.t|haven.t found|none|unable/i.test(
        message ?? "",
      ),
      "Missing clear explanation that no result meets the request",
    );
    const answers = question?.answers ?? [];
    const alternatives = answers.join(" ");
    check(
      answers.length >= 2 && (
        /other|different|no[- ]drill|style|pattern|texture|fit|broaden|roller|pleat|recess|tension/i.test(alternatives) ||
        (sample.standardFitting && /\b(?:colou?r|corded|cordless)\b/i.test(alternatives))
      ),
      "No useful alternatives after unsuitable results",
    );
  }
  return failures;
}

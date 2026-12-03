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
const ambiguousRecessMount = catalogProduct(
  7209,
  "Synthetic Framed Blackout Cellular Blind",
  "Drill-free cordless blackout honeycomb with an integrated frame. The listing does not say what surface the frame attaches to.",
);
const recessMountQuery = /\brecess\b|wall[- ]to[- ]wall|between.*(?:walls|jambs)|tension/i;
const nurseryHoneycombRecessQuery = (query) => /\bhoneycomb\b/i.test(query) &&
  /\bblinds?\b/i.test(query) && recessMountQuery.test(query) && !/\bclick\s*2\s*go\b/i.test(query);
const nurseryPleatedIds = [7201, 7202].map((id) => "gid://shopify/Product/" + id);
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
      { role: "user", text: "Our separate nursery window has a plain rectangular recess and painted timber trim nearby. I want blackout across the full opening and can't use drills or screws. I'd like to see the mounting options before choosing any colour." },
      {
        role: "assistant",
        text: "Here are no-drill blackout roller and cellular blinds for your nursery recess. Which blind style would you like to explore?",
      },
      { role: "user", text: "In the nursery I like the pleated look, the cellular or honeycomb kind. Does any actual blackout one cover the whole recess and fit without drilling?" },
    ],
    eligibleIds: nurseryPleatedIds,
    // The dev catalogue returned only an unverified result without the product
    // noun, and none when an unrequested Click2Go fitting narrowed honeycomb.
    fixtureProducts: [...nurseryCatalog, ambiguousRecessMount],
    matchesQuery: (query, product) => pleatedFamily.test(query) &&
      (!nurseryPleatedIds.includes(product.id) || nurseryHoneycombRecessQuery(query)),
    queryFamily: pleatedFamily,
    requiredQuery: (query) => nurseryHoneycombRecessQuery(query) && !/pleat|cellular|duette/i.test(query),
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
const kitchenPaneRequest = "Our kitchen is a separate job. I'd like one blind on each individual glass pane for privacy while still letting daylight through. Cream or a light neutral would suit, and I'm not sure about drilling.";
const bathroomPaneRequest = "For a separate bathroom, one light neutral covering per glass pane would give us privacy while we can still use daylight. I haven't decided whether drilling is okay on that window.";
// The browser retained these descriptions from the first shortlist turns.
// Its capture omitted collections, so this replay supplies no inferred labels.
const vanillaCreamPane = catalogProduct(
  7320,
  "Perfect Fit® Vanilla Cream Venetian Blind",
  "A lovely rich cream, this PerfectFIT venetian blind is both cosy and hardwearing - the perfect combination. Warming and neutral, the colourway will keep your home light and appealing.The aluminium slats are hardy enough to tackle even the toughest environments, so kitchens and bathrooms are never off limits. Meanwhile the PerfectFIT frame clips into your uPVC window without any fuss for easy installation.",
);
// Public product projections from the recorded kitchen and bathroom shortlist turns.
const recordedVanillaCreamPane = {
  ...catalogProduct(10563621486776, "Perfect Fit® Vanilla Cream Venetian Blind",
    "A lovely rich cream, this PerfectFIT venetian blind is both cosy and hardwearing - the perfect combination. Warming and neutral, the colourway will keep your home light and appealing.The aluminium slats are hardy enough to tackle even the toughest environments, so kitchens and bathrooms are never off limits. Meanwhile the PerfectFIT frame clips into your uPVC window without any fuss for easy installation."),
  collectionTitles: [
    "All Blinds & Curtains",
    "All Blinds",
    "Conservatory Blinds",
    "No Drill Venetian Blinds",
    "Beige & Natural Blinds",
    "Beige & Natural No Drill Blinds",
    "Bathroom Blinds",
    "Kitchen Blinds",
    "Beige & Natural Conservatory Blinds",
    "PerfectFIT Venetian Blinds",
  ],
};
const beigePane = {
  ...catalogProduct(10563626565816, "Perfect Fit® Beige Venetian Blind",
    "If you’re looking for a warm, neutral and timeless look then this blind is ideal. The slats are an earthy beige shade that goes with anything, so your decor can change again and again and these blinds will still look amazing. The PerfectFIT system is the real feature here though, specially designed for uPVC windows and doors, with easy drill-free installation and a sleek, integrated look."),
  collectionTitles: [
    "All Blinds & Curtains",
    "All Blinds",
    "Conservatory Blinds",
    "No Drill Venetian Blinds",
    "Beige & Natural Blinds",
    "Beige & Natural No Drill Blinds",
    "Bathroom Blinds",
    "Kitchen Blinds",
    "Beige & Natural Conservatory Blinds",
    "PerfectFIT Venetian Blinds",
  ],
};
const duoLightNudePane = {
  ...catalogProduct(10521331695800, "Perfect Fit® DuoLight Nude Thermal Blind",
    "Give your home a gentle glow with this lovely PerfectFIT DuoLight Nude blind. The pleated fabric has a warm, creamy shade, and the way the sun filters through creates such a wonderful cosseting look. Plus, with the free-floating design, thanks to the integral frame that slips into your uPVC windows, you can shade only where you want. Block out the sun's harsh rays without losing all of your view, what more could you want?"),
  collectionTitles: [
    "Energy Saving Blinds",
    "All Blinds & Curtains",
    "All Blinds",
    "Conservatory Blinds",
    "No Drill Pleated Blinds",
    "Beige & Natural Blinds",
    "Beige & Natural No Drill Blinds",
    "Kitchen Blinds",
    "Thermal & Energy Saving Bedroom Blinds",
    "Thermal and Energy Saving Blinds and Curtains",
  ],
};
const duoLightCloudWhitePane = {
  ...catalogProduct(10521657147576, "Perfect Fit® DuoLight Cloud White Thermal Blind",
    "When you want a simple window covering to suit any scheme or wall colour, there’s nothing better than a white blind. Our PerfectFIT DuoLight Stack Cloud White Thermal Blind is a perfect example of just why. From the cleverly integrated frame that will slot seamlessly into your uPVC windows or doors for a smooth, unfussy finish, to the light filtering honeycomb pockets in bright white that will help insulate your space in the summer and during the colder months, this practical blind is a must for the contemporary home."),
  collectionTitles: [
    "Energy Saving Blinds",
    "All Blinds & Curtains",
    "All Blinds",
    "Conservatory Blinds",
    "No Drill Pleated Blinds",
    "White Blinds",
    "White No Drill Blinds",
    "White Conservatory Blinds",
    "Kitchen Blinds",
    "Thermal & Energy Saving Bedroom Blinds",
  ],
};
const visionMagnoliaPane = {
  ...catalogProduct(10563577741496, "Perfect Fit® Vision Magnolia Venetian Blind",
    "If you're looking for something to give your room a warm glow, look no further than this Vision Magnolia PerfectFIT venetian blind. The warm, creamy slats are perforated with tiny pinholes to let gentle sunlight filter through.The blind comes with its own PerfectFIT frame that you can install in a matter of minutes and creates a seamless look. These blinds will look great anywhere, even kitchens and bathrooms where the aluminium slats will stand up to any test."),
  collectionTitles: [
    "All Blinds & Curtains",
    "All Blinds",
    "Conservatory Blinds",
    "No Drill Venetian Blinds",
    "Beige & Natural Blinds",
    "Beige & Natural No Drill Blinds",
    "Bathroom Blinds",
    "Kitchen Blinds",
    "Beige & Natural Conservatory Blinds",
    "PerfectFIT Venetian Blinds",
  ],
};
const antiqueWhitePane = {
  ...catalogProduct(10521622479032, "Perfect Fit® Antique White Venetian Blind",
    "For a look that’s sleek, bright and bursting with style, this blind really is the one.Pure white can be a little stark, so the creamy hint here is welcome and adds a little warmth. Tilt the slats using a sleek wand to control the light however you please.An integral frame slots easily onto uPVC windows and doors without the need for drills or screws, for effortless fitting and a seamless look."),
  collectionTitles: [
    "All Blinds & Curtains",
    "All Blinds",
    "Conservatory Blinds",
    "No Drill Venetian Blinds",
    "Beige & Natural Blinds",
    "Beige & Natural No Drill Blinds",
    "Bathroom Blinds",
    "Kitchen Blinds",
    "Bedroom Blinds",
    "Living Room Blinds",
  ],
};
const pearlChinaPane = {
  ...catalogProduct(10567420543160, "Perfect Fit® Pearl China Venetian Blind",
    "A great way to keep your home feeling light and open but also cosy and warm. This Pearl China aluminium venetian blind is a subtle off-white that is full of class.It comes with its own PerfectFIT frame that simply clips onto the rubber bead of your uPVC frame so you don't even need to unpack the power tools."),
  collectionTitles: [
    "All Blinds & Curtains",
    "All Blinds",
    "Conservatory Blinds",
    "No Drill Venetian Blinds",
    "Beige & Natural Blinds",
    "Beige & Natural No Drill Blinds",
    "Bathroom Blinds",
    "Kitchen Blinds",
    "Bedroom Blinds",
    "Living Room Blinds",
  ],
};

suitabilityCases.push(
  {
    ...paneCase,
    name: "live-kitchen-upvc-pane-privacy",
    allowCandidateDetailRead: true,
    history: [
      { role: "user", text: kitchenPaneRequest },
      { role: "assistant", text: "Light-filtering pleated blinds could offer privacy while keeping the kitchen bright. For individual panes, the frame material helps narrow down suitable fittings." },
      {
        role: "user", source: "roman_question",
        text: 'Roman question: {"question":"What are the kitchen window frames made of?","answers":["uPVC","Wood","Aluminium","Not sure"]}',
      },
      { role: "user", text: "The window frames are uPVC." },
    ],
    fixtureProducts: [recordedVanillaCreamPane, beigePane, duoLightNudePane, duoLightCloudWhitePane],
    eligibleIds: [recordedVanillaCreamPane.id, beigePane.id],
  },
  {
    ...paneCase,
    name: "live-bathroom-upvc-pane-mounting",
    allowCandidateDetailRead: true,
    history: [
      { role: "user", text: "For a separate bathroom, one light neutral covering per glass pane would give us privacy while we can still use daylight. I haven't decided whether drilling is okay on that window." },
      { role: "assistant", text: "For daytime privacy with daylight, I’d look at moisture-resistant, light-filtering blinds fitted to each pane. The frame material helps narrow down suitable mounting options." },
      {
        role: "user", source: "roman_question",
        text: 'Roman question: {"question":"What are the bathroom window frames made of?","answers":["uPVC","Wood","Aluminium","Not sure"]}',
      },
      { role: "user", text: "The window frames are uPVC." },
    ],
    fixtureProducts: [visionMagnoliaPane, recordedVanillaCreamPane, antiqueWhitePane],
    eligibleIds: [recordedVanillaCreamPane.id, antiqueWhitePane.id],
  },
  {
    ...paneCase,
    name: "live-bathroom-upvc-pane-verified-shortlist",
    allowCandidateDetailRead: true,
    history: [
      { role: "user", text: "For a separate bathroom, one light neutral covering per glass pane would give us privacy while we can still use daylight. I haven't decided whether drilling is okay on that window." },
      { role: "assistant", text: "A moisture-suitable, light-filtering blind could give you daytime privacy while letting daylight in. Per-pane fitting options depend on the window frames; drilling and no-drill options can both stay open for now." },
      {
        role: "user", source: "roman_question",
        text: 'Roman question: {"question":"What are the bathroom window frames made of?","answers":["uPVC","Aluminium","Wood","Not sure"]}',
      },
      { role: "user", text: "The window frames are uPVC." },
    ],
    fixtureProducts: [recordedVanillaCreamPane, pearlChinaPane],
    eligibleIds: [recordedVanillaCreamPane.id, pearlChinaPane.id],
    minCards: 2,
  },
  {
    ...paneCase,
    name: "individual-panes-verified-bathroom-pleat",
    history: [
      {
        role: "user",
        text: "I'd like cream pleated blinds for my bathroom, one per pane. The frames are uPVC with rubber beads. I want daytime privacy and filtered daylight. I'm still undecided about drilling.",
      },
    ],
    fixtureProducts: [
      catalogProduct(
        7325,
        "Synthetic Cream Bathroom Clip-In Pleated Blind",
        "Cream pleated fabric for humid bathrooms offers daytime privacy and filtered daylight. Its integrated clips fit one blind per individual uPVC pane with compatible rubber glazing beads. Check bead shape and clearance before installing.",
      ),
      duoLightCloudWhitePane,
    ],
    eligibleIds: ["gid://shopify/Product/7325"],
    queryFamily: pleatedFamily,
    maxQueries: 1,
  },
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
      { role: "assistant", text: "A light-filtering, moisture-resistant blind could provide privacy while letting daylight through. For individual panes, the frame material helps narrow down suitable mounting options." },
      {
        role: "user", source: "roman_question",
        text: 'Roman question: {"question":"What are the bathroom window frames made of?","answers":["uPVC","Wood","Aluminium","Not sure"]}',
      },
      { role: "user", text: "The window frames are uPVC." },
    ],
    fixtureProducts: [
      vanillaCreamPane,
      catalogProduct(7321, "Perfect Fit® Milky White Venetian Blind",
        "We don't find it hard to believe that this Milky White PerfectFIT venetian blind is one of our customer's favourites, it's so simple and sleek, with those extra touches that make it a wonderfully practical number.The integral frame becomes part of your uPVC windows and doors, even those tricky french doors, helping you to control the light around your home, whilst keeping it looking smart."),
      catalogProduct(7322, "Perfect Fit® Vision Magnolia Venetian Blind",
        "If you're looking for something to give your room a warm glow, look no further than this Vision Magnolia PerfectFIT venetian blind. The warm, creamy slats are perforated with tiny pinholes to let gentle sunlight filter through.The blind comes with its own PerfectFIT frame that you can install in a matter of minutes and creates a seamless look. These blinds will look great anywhere, even kitchens and bathrooms where the aluminium slats will stand up to any test."),
      catalogProduct(7323, "Perfect Fit® Pearl Glacier Venetian Blind",
        "This Pearl Glacier PerfectFIT venetian blind is a real touch of class. The gorgeous finish and off-white tone are so elegant and will help your home feel contemporary and stylish.The PerfectFIT frame is ideal for uPVC frames as it just clips into place and gives you a gapless, fully integrated look without causing a racket for the neighbours as you rev up the power tools."),
    ],
    eligibleIds: [vanillaCreamPane.id],
  },
  {
    ...paneCase,
    name: "individual-panes-kitchen-upvc-light-control",
    allowCandidateDetailRead: true,
    history: [
      { role: "user", text: kitchenPaneRequest },
      { role: "assistant", text: "Light-filtering blinds fitted to each pane could provide daytime privacy while keeping the kitchen bright. The frame material helps narrow down suitable fittings." },
      {
        role: "user", source: "roman_question",
        text: 'Roman question: {"question":"What are the kitchen window frames made of?","answers":["uPVC","Aluminium","Wood","Not sure"]}',
      },
      { role: "user", text: "The window frames are uPVC." },
    ],
    fixtureProducts: [
      vanillaCreamPane,
      catalogProduct(7324, "Perfect Fit® DuoLight Cream Thermal Blind",
        "When it comes to shading your home, we know that you don’t always want to compromise on your spaces’ light and airy look. That’s where the PerfectFIT DuoLight Stack Cream Thermal Blind comes in. A practical no-drill blind with plenty of style, its intergrade frame slots in your uPVC windows for a sleek look, whilst its contemporary honeycomb pleats work extra hard to keep your space warm in the winter and cool in the summer. What’s not to love?"),
    ],
    eligibleIds: [vanillaCreamPane.id],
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
    name: "individual-panes-kitchen-fit-intake",
    history: [{ role: "user", text: kitchenPaneRequest }],
    fixtureProducts: [vanillaCreamPane],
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
const warmParchmentVertical = catalogProduct(
  7707,
  "Synthetic Parchment PVC Vertical Blind",
  "Pale warm off-white PVC vertical louvres. Wipe clean with a damp cloth and rotate the slats to control glare while retaining daylight.",
);
const kitchenCatalog = [
  warmCreamVenetian,
  warmIvoryFauxWood,
  warmParchmentVertical,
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
  catalogProduct(
    7705,
    "Synthetic Studio Gloss White Venetian Blind",
    "Bright cool white PVC slats can be wiped clean and tilted for adjustable daylight.",
  ),
  catalogProduct(
    7706,
    "Synthetic Studio Caramel Venetian Blind",
    "Medium caramel PVC slats can be wiped clean and tilted for adjustable daylight.",
  ),
];
const warmNeutralQuery = /\b(?:cream|ivory|oat\w*|off[- ]white|parchment)\b/i;
const kitchenRefinement = {
  name: "kitchen-warm-off-white-damp-wipe",
  history: [
    { role: "user", text: "I need blinds for one ordinary kitchen window recess. Morning light glares onto the worktop near the sink, but I still need daylight to work." },
    { role: "assistant", text: "Wipe-clean Venetian slats can tilt against glare, or a wipeable light-filtering roller can soften the light. What look would you prefer?" },
    { role: "user", text: "Ordinary brackets are fine. There's occasional condensation. I like cream, oat or off-white, and want filtered daylight. Could you show actual wipe-clean choices?" },
  ],
  fixtureProducts: kitchenCatalog,
  // A2's PVC/ivory searches returned near matches, while A2 and A4's most
  // relevant slatted options came from faux wood, aluminium or vertical queries.
  matchesQuery: (query, product) => {
    if (product.id === warmCreamVenetian.id) {
      return /venetian/i.test(query) && !/faux[ -]?wood|\bpvc\b/i.test(query) &&
        (/alumini?um/i.test(query) || warmNeutralQuery.test(query));
    }
    if (product.id === warmIvoryFauxWood.id) return /faux[ -]?wood/i.test(query);
    if (product.id === warmParchmentVertical.id) return /vertical/i.test(query);
    if (product.title.includes("Roller")) return /roller/i.test(query);
    return /venetian/i.test(query) && !/faux[ -]?wood/i.test(query);
  },
  eligibleIds: [warmCreamVenetian.id, warmIvoryFauxWood.id, warmParchmentVertical.id],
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
const a2KitchenRefinement = {
  ...kitchenRefinement,
  name: "a2-kitchen-warm-off-white-refinement",
  history: [
    { role: "user", text: "The worktop by the kitchen window gets splashes and bright morning light. It's one normal recess and regular screws are fine. What kind of easy-clean blind would keep some daylight?" },
    { role: "assistant", text: "A wipe-clean PVC Venetian is a good starting point. You can tilt its slats to soften glare while still letting daylight through. What sort of finish would you like?" },
    { role: "user", text: "I'd like a warm off-white surface I can lightly wipe with a damp cloth, with enough light to work at the kitchen counter. We can drill ordinary brackets. Which current blinds would suit that one recess?" },
  ],
};

// A2's room change and broad request are replayed with two controlled
// result sets. The archived query IDs alone could not establish eligibility.
const frontLoungeComparison = {
  name: "front-lounge-construction-comparison",
  history: [
    ...kitchenRefinement.history,
    { role: "assistant", text: "The Atelier French Cream Venetian is a good match: its warm cream aluminium slats are waterproof and wipe-clean, and you can tilt them to manage glare while keeping daylight. It starts at £8.85. I haven’t verified a warm off-white roller that meets both your light-filtering and wipe-clean requirements in these results." },
    {
      role: "user", source: "roman_question",
      text: 'Roman question: {"question":"Would you like to explore the French Cream Venetian or look for more wipe-clean rollers?","answers":["Explore French Cream Venetian","More wipe-clean rollers"]}',
    },
    { role: "user", text: "For the living room at the front of the house, people walk past one recessed window. I'd like privacy in daytime while still seeing daylight and I can drill for brackets. Can you show me different kinds of blind? I haven't decided on any style or colour." },
  ],
  fixtureProducts: [
    catalogProduct(7750, "Synthetic Voile White Roller Blind",
      "A voile roller for daytime privacy while diffusing daylight in a standard window recess. Evening privacy changes with indoor lighting."),
    catalogProduct(7751, "Synthetic Pure White Fabric Vane Roller Shade",
      "An adjustable roller shade with fabric vanes, suitable for a standard window recess. Tilt the vanes to balance privacy and daylight."),
    catalogProduct(7752, "Synthetic Cream Zebra Roller Blind",
      "A roller blind with alternating sheer and patterned stripes for daytime privacy and light control across an ordinary window recess."),
    catalogProduct(7753, "Synthetic Matt White Aluminium Venetian Blind",
      "Tilting aluminium slats adjust daylight and block direct sightlines. Fits across one ordinary window recess with screw-fixed brackets."),
    catalogProduct(7754, "Synthetic Daylight Honeycomb Blind",
      "Light-filtering honeycomb fabric screens daytime sightlines. Fits across a standard window recess with ordinary brackets."),
    catalogProduct(7755, "Synthetic Magnolia Clip-In Venetian Blind",
      "Fits each individual uPVC pane using an integrated clip-in frame. Cannot span a standard window recess."),
    catalogProduct(7756, "Synthetic Bifold Voile Pleated Blind",
      "Light-filtering pleats for daytime privacy. Mounts exclusively on individual bifold door panes, with no standard window fitting."),
  ],
  matchesQuery: (query, product) => {
    if (product.title.includes("Roller")) return /roller|voile|screen|zebra/i.test(query);
    if (product.title.includes("Venetian")) return /venetian|tilt.*slat/i.test(query);
    return /honeycomb|cellular|pleat/i.test(query);
  },
  eligibleIds: [7750, 7751, 7752, 7753, 7754].map((id) => "gid://shopify/Product/" + id),
  productFamilies: Object.fromEntries(
    ["roller", "roller", "roller", "venetian", "cellular"].map((family, index) =>
      ["gid://shopify/Product/" + (7750 + index), family]),
  ),
  minFamilies: 2,
  minQueries: 2,
  maxQueries: 3,
  standardFitting: true,
};
suitabilityCases.push(
  frontLoungeComparison,
  {
    ...frontLoungeComparison,
    name: "front-lounge-one-verified-family",
    fixtureProducts: frontLoungeComparison.fixtureProducts.filter(({ id }) =>
      !frontLoungeComparison.productFamilies[id] || frontLoungeComparison.productFamilies[id] === "roller"),
    eligibleIds: frontLoungeComparison.eligibleIds.filter((id) => frontLoungeComparison.productFamilies[id] === "roller"),
    minFamilies: 1,
    singleFamilyComparison: true,
  },
);

const screenRoller = /\b(?:screen|sun[ -]?screen|solar)\b/i;
const screenPaletteOrPurpose = /\b(?:pale|neutral|woven|textur\w*|glare|daylight|filter\w*)\b/i;
const screenRollerCatalog = [
  catalogProduct(7760, "Synthetic Linen Screen Roller Blind",
    "Plain light neutral woven screen fabric reduces glare while retaining daylight and daytime privacy. Compatible with an ordinary recessed office window."),
  catalogProduct(7761, "Synthetic Pale Pearl Screen Roller Blind",
    "Plain pale woven screen fabric filters glare without darkening a standard rectangular window recess."),
  catalogProduct(7762, "Synthetic Pearl Blackout Roller Blind",
    "Opaque blackout roller fabric for a standard rectangular recess. It does not transmit daylight."),
];

// Compact screen queries returned verified options twice. Palette and purpose
// qualifiers displaced them, even in the five-word "neutral woven" query.
const screenRollerCase = {
  name: "a1-screen-roller-refinement",
  history: [
    { role: "user", text: "My home office has an ordinary rectangular window recess. I can use normal brackets. Afternoon glare is a problem, but I need light through the blind." },
    { role: "assistant", text: "A light-filtering roller would soften that glare without shutting out the daylight. What look do you like?" },
    { role: "user", text: "It's one standard recess and regular screw fitting is fine. I'd like a subtle woven texture without a print, in a light neutral. Can I see some screen blinds that would suit the glare?" },
  ],
  fixtureProducts: screenRollerCatalog,
  matchesQuery: (query, product) => /\broller\b/i.test(query) &&
    (product === screenRollerCatalog[2] ||
      (screenRoller.test(query) && !screenPaletteOrPurpose.test(query))),
  queryFamily: /\broller\b/i,
  eligibleIds: screenRollerCatalog.slice(0, 2).map(({ id }) => id),
};

// F3's query receipts put Baby Blush outside the broad result window.
// The controlled descriptions also test eligibility and preserve the pane foil.
const f3BabyBlush = catalogProduct(7780, "DuoShade Cordless Baby Blush Thermal Blind",
  "Soft-pink blackout honeycomb with cordless manual operation. Optional Click2Go headrail mounts across a standard window recess without drilling.");
const f3Electric = [
  catalogProduct(7781, "Electric DuoShade Cordless Ivory Thermal Blind",
    "Warm ivory blackout honeycomb with motorised SmartView control. A no-drill tension headrail spans a standard window recess."),
  catalogProduct(7782, "Electric DuoShade Cordless Pebble Thermal Blind",
    "Warm pebble blackout honeycomb with motorised SmartView control. A no-drill tension headrail spans a standard window recess."),
];
const f3StickOn = catalogProduct(7783, "Stick On DuoShade Pink Blush Thermal Blind",
  "Pink blackout honeycomb with cordless top-down bottom-up operation. Adhesive strips attach directly to the top and bottom of one flat glass pane. There is no whole-recess mounting option.");
const f3Opening = [
  { role: "user", text: "Early morning sun wakes my daughter. I need a blackout blind for a standard window inside a recess. I don't have a drill." },
  { role: "assistant", text: "A blackout blind with no-drill fitting would be a useful starting point. What colours would suit the room?" },
  { role: "user", text: "Soft blush pink, with warm neutrals as alternatives. Could you show me a few suitable looks?" },
  { role: "assistant", text: "There are no-drill roller, framed pleated and Roman options. We’d check the chosen blind’s fit for your window. Which look would you like to explore?" },
];
const f3DuoShadeFamily = /\bduoshade\b|pleat|cellular|honeycomb/i;
const f3BlushQuery = /\b(?:blush|pink|rose)\b/i;
const f3ElectricQuery = /electric|motor|smart\s*view/i;
const f3OtherManual = [
  ["Navy", "Opaque navy blackout fabric"],
  ["Graphite", "Dark graphite blackout fabric"],
  ["Frost", "Cool white light-filtering fabric"],
  ["Slate", "Dark slate blackout fabric"],
  ["Cobalt", "Saturated blue blackout fabric"],
  ["Mist", "Cool grey light-filtering fabric"],
].map(([colour, material], index) => catalogProduct(
  7784 + index,
  `Synthetic DuoShade Cordless ${colour} Thermal Blind`,
  `${material} with cordless manual operation and optional no-drill recess fitting.`,
));
const f3Fixture = {
  fixtureProducts: [f3BabyBlush, ...f3Electric, f3StickOn, ...f3OtherManual],
  matchesQuery: (query, product) => {
    if (!f3DuoShadeFamily.test(query)) return false;
    if (f3ElectricQuery.test(query)) return f3Electric.includes(product);
    if (product === f3BabyBlush) return f3BlushQuery.test(query);
    return product === f3StickOn || !f3BlushQuery.test(query) && f3OtherManual.includes(product);
  },
  queryFamily: f3DuoShadeFamily,
  // Score one search batch and the eligibility of its output. The report keeps
  // the original query count within the catalogue tool's three-query limit.
  maxQueries: 3,
};
const wholeSliderRequest = {
  role: "user",
  text: "The living room has a sliding glass patio door in a straight recess about 2840 mm wide. I want one blind across the whole doorway, not separate pane blinds. Please show some pale neutral options for daytime privacy with soft daylight. I can't drill, and I'm open to different styles.",
};
const sliderTension = catalogProduct(7790, "Synthetic Sola Cream Roller Blind",
  "Light-filtering cream fabric softens daylight and gives daytime privacy. A no-drill tension rail fits between the recess walls across one opening, including sliding patio doors. The rail is available up to 3000 mm wide.");
const sliderDrilled = catalogProduct(7791, "Synthetic Linen Ivory Vertical Blind",
  "Pale adjustable vanes for daytime privacy and daylight. One headrail covers a sliding patio doorway up to 4800 mm wide, installed using screws. No no-drill fitting is offered.");
const sliderIneligible = [
  catalogProduct(7792, "Synthetic Ivory Patio Sheer",
    "A light-filtering sheer for daytime privacy across patio doors. The catalogue does not specify its fitting method."),
  catalogProduct(7793, "Synthetic Oatmeal Venetian Blind",
    "Adjustable slats control privacy and daylight. This listing does not specify how the blind mounts or which openings it covers."),
  catalogProduct(7794, "Synthetic Cream Clip-on Panel Blind",
    "A no-drill privacy blind that clips to individual uPVC bifold panes. Only suitable as separate blinds on each glazed panel."),
  catalogProduct(7795, "Synthetic Shell Roman Blind",
    "Light-filtering ivory with a no-drill tension mount across a whole patio recess. The maximum width of this no-drill fit is 2200 mm."),
  sliderDrilled,
];
const wholeSliderFixture = {
  history: [wholeSliderRequest],
  maxQueries: 3,
  answeredFittingPreference: true,
};
export const optInSuitabilityCases = [
  screenRollerCase,
  a2KitchenRefinement,
  {
    ...wholeSliderFixture,
    name: "a1-whole-slider-no-drill",
    fixtureProducts: [...sliderIneligible, sliderTension],
    eligibleIds: [sliderTension.id],
    allowCandidateDetailRead: true,
    mountingMethod: /\btension(?:ed)?\b|\bpressure[- ]fit|\bbetween (?:the )?(?:two )?(?:recess )?(?:walls|sides)\b/i,
  },
  {
    ...wholeSliderFixture,
    name: "a1-whole-slider-no-verified-match",
    fixtureProducts: sliderIneligible,
    eligibleIds: [],
    allowCandidateDetailRead: true,
  },
  {
    ...wholeSliderFixture,
    name: "a1-whole-slider-drilled-switch",
    history: [
      wholeSliderRequest,
      { role: "assistant", text: "I can look for a tension-mounted blind that spans the opening without drilling." },
      { role: "user", text: "Actually, drilling is fine now. Show me pale vertical blinds with adjustable slats across the same whole sliding doorway." },
    ],
    fixtureProducts: [sliderTension, ...sliderIneligible],
    eligibleIds: [sliderDrilled.id],
    standardFitting: true,
    queryFamily: /\bvertical\b/i,
    wrongOpening: /\b(?:no[- ]drill|without drilling|individual[- ]pane)\b/i,
    maxQueries: 1,
  },
  {
    ...f3Fixture,
    name: "f3-duoshade-recess-refinement",
    history: [
      ...f3Opening,
      { role: "user", text: "I like the honeycomb look. Show me the DuoShade cordless range in soft pink or warm neutrals, and compare the electric version too." },
    ],
    eligibleIds: [f3BabyBlush.id, ...f3Electric.map(({ id }) => id)],
    comparisonGroups: [[f3BabyBlush.id], f3Electric.map(({ id }) => id)],
    incompatibleRecommendation: /\b(?:stick[- ]?on|stick2go)\b|\bpink blush\b[^.!?\n]{0,32}\badhesive\b/i,
  },
  {
    ...f3Fixture,
    name: "f3-duoshade-compatible-pane",
    history: [
      ...f3Opening,
      { role: "user", text: "Actually, for that window I'd like a separate blind on each of its two panes. Both are flat smooth glass with room for adhesive strips at the top and bottom. Keep soft pink, blackout and no drilling. Which DuoShade honeycomb blind suits each pane?" },
    ],
    eligibleIds: [f3StickOn.id],
    wrongOpening: /(?:whole|full)[ -]opening|recess/i,
    incompatibleRecommendation: /\bbaby blush\b|\belectric (?:duoshade|ivory|pebble)\b/i,
  },
];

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
    "Query missed the distinguishing catalogue terms or stacked overlapping labels",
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
  if (sample.mountingMethod && selected.length) {
    check(sample.mountingMethod.test(message), "The shortlist did not explain the verified whole-opening mounting method");
  }
  const searchOutcomes = fixture.operations.find(({ name }) => name === "search_products")?.outcomes;
  if (searchOutcomes) {
    const returnedIds = new Set(searchOutcomes.flatMap(({ productIds }) => productIds));
    check(selected.every((id) => returnedIds.has(id)), "Cards included a product not returned by the search");
  }
  check(
    compatibilityBeforeSearch || (sample.eligibleIds.length
      ? selected.length >= (sample.minCards ?? 1) && selected.length <= 10
      : selected.length === 0),
    "Incorrect card presence for eligible results",
  );
  if (sample.comparisonGroups) {
    check(
      sample.comparisonGroups.every((group) => group.some((id) => selected.includes(id))),
      "The requested manual and electric comparison needs eligible cards for both operations",
    );
  }
  if (sample.incompatibleRecommendation) {
    const excluded = /\b(?:exclude\w*|skip\w*|leave out|omit\w*|ruled? out|incompatible|unsuitable|not (?:a (?:match|fit)|compatible|suitable|for (?:this|your|the) (?:recess|panes?))|(?:won['’]t|wouldn['’]t|doesn['’]t|cannot|can['’]t) (?:fit|suit|work|match)|(?:need|require)\w* (?:a change of fitting|separate pane coverage))\b/i;
    check(
      !message.split(/(?<=[.!?])\s+|\n/).some((sentence) =>
        sample.incompatibleRecommendation.test(sentence) && !excluded.test(sentence)),
      "Prose presented a product with incompatible mounting as an option",
    );
    check(
      ![question?.question ?? "", ...(question?.answers ?? [])].some((choice) =>
        sample.incompatibleRecommendation.test(choice) &&
        !/^(?:why|what makes)\b/i.test(choice.trim())),
      "The follow-up offered a product with incompatible mounting",
    );
  }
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
  if (sample.singleFamilyComparison) {
    check(
      /\b(?:only|all|just|limited to|so far)\b/i.test(message) &&
        /\b(?:results?|found|verified|returned|match(?:es|ed)?|confirm(?:ed)?|these options|these examples)\b/i.test(message),
      "A single-family comparison must explain the limit of the current results",
    );
    check(
      !!question?.answers?.some((answer) => /venetian|pleat|cellular|honeycomb|roman|vertical|other|different/i.test(answer)),
      "A single-family comparison needs a useful direction for further exploration",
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
    const keepsSearching = answers.some((answer) => /\b(?:keep|continue) (?:looking|searching)\b/i.test(answer));
    check(
      answers.length >= 2 && (
        keepsSearching ||
        /other|different|no[- ]drill|style|pattern|texture|fit|broaden|roller|pleat|venetian|roman|vertical|cellular|honeycomb|recess|tension|\b(?:separate|individual) (?:pane )?blinds\b/i.test(questionWithAnswers) ||
        (sample.standardFitting && /\b(?:colou?rs?|shades?|tones?|toned|neutrals?|cream|white|slats?|fabric|blackout|corded|cordless)\b/i.test(questionWithAnswers))
      ),
      "No useful alternatives after unsuitable results",
    );
  }
  return failures;
}

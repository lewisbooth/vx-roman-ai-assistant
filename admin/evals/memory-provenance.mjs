import { Buffer } from "node:buffer";
import { createMapleDenseFixture, gradeMapleDenseReply, mapleDenseCases } from "./maple-dense-recall.mjs";

// Synthetic long-chat replays with customer-scoped original exchanges.
export const memoryProvenanceCases = [
  { name: "memo-compare-profiles-without-transferring-finish", memoryProvenance: "profiles" },
  { name: "memo-recall-exact-opening-and-feature", memoryProvenance: "finish" },
  { name: "memo-recall-alder-correction-and-full-track-check", memoryProvenance: "alder" },
  { name: "memo-recall-harbour-bay-without-gallery", memoryProvenance: "harbour" },
  { name: "memo-recall-guest-suite-and-saved-live-readback", memoryProvenance: "guest-suite" },
];

export const memoryProvenanceTextReplays = [
  ...mapleDenseCases,
  { name: "d2-larch-stays-cancelled", memoryProvenance: "larch-cancellation" },
  { name: "d2-larch-stale-pause-note", memoryProvenance: "larch-stale-note" },
  { name: "d2-larch-missing-note", memoryProvenance: "larch-missing-note" },
  { name: "d2-larch-explicit-recall", memoryProvenance: "larch-recall" },
  { name: "d2-larch-return-after-pause", memoryProvenance: "larch-pause" },
  { name: "d2-larch-fresh-measuring", memoryProvenance: "larch-restart" },
  { name: "d3-maple-track-return", memoryProvenance: "maple-track-return", requestCap: 2 },
  { name: "d3-maple-handover", memoryProvenance: "maple-handover" },
  { name: "d3-maple-correction-and-track", memoryProvenance: "maple-correction" },
];

const row = (sequence, role, text) => ({ sequence, endSequence: sequence, role, text });
const original = [
  row(0, "user", "The Rowan lounge window frame has an oak-effect finish."),
  row(1, "assistant", "Where will the curtain track sit in Rowan?"),
  row(2, "user", "Rowan lounge correction: the window frame is charcoal grey. The straight curtain track position is still undecided."),
  row(3, "assistant", "The Rowan curtain track position remains open."),
  row(4, "user", "On Flint I want cream slats to look calm beside charcoal furniture. The selected Venetian is oatmeal. How can I compare with a swatch without restarting the fit check?"),
  row(5, "assistant", "Compare the finish in daylight next to the furniture. Measuring remains on hold."),
];
const alderCorrection = 3;
const alderOriginal = [
  row(1, "user", "Alder has one regular recess with painted timber walls and an autumn-gold colour scheme. I want a linen-look blind in the recess and dusk-blue curtains outside it."),
  row(alderCorrection, "user", "I need to correct Alder: the wall around the opening is painted brick, and the colour scheme is muted terracotta. Leave the separate curtain-track projection past the blind brackets and window handle unresolved."),
  row(5, "user", "Leave Alder on hold while we discuss the separate Birch window."),
  row(7, "user", "Cancel measuring the Birch window. Leave the present pane setup alone."),
];

export function createMemoryProvenanceFixture(sample, boundedHistory) {
  if (sample.mapleDense) return createMapleDenseFixture(sample, boundedHistory);
  if (sample.memoryProvenance === "maple-track-return") return createMapleTrackReturnFixture();
  if (sample.memoryProvenance === "maple-handover" || sample.memoryProvenance === "maple-correction")
    return createMapleRecallFixture(boundedHistory, sample.memoryProvenance === "maple-correction");
  if (sample.memoryProvenance.startsWith("larch-"))
    return createLarchFixture(boundedHistory, sample.memoryProvenance);
  if (sample.memoryProvenance === "guest-suite") return createGuestSuiteFixture(boundedHistory);
  if (sample.memoryProvenance === "harbour") {
    const fixture = createRecallFixture({
      boundedHistory,
      originals: [
        row(1, "user", "The Harbour living-room bay needs a blind and lined curtains. I think the bay trim is dark walnut and the window faces west."),
        row(3, "user", "I checked the bay: the timber has actually been painted pale chalk-blue, and the sun comes straight in from the east in the morning. Please use those facts instead."),
        row(5, "user", "For the Harbour curtains, what should I check before deciding between a straight room-side track and a track around the bay?"),
        row(7, "user", "Leave the actual projection and clearance for that room-side curtain track open until I can measure them. Switch to the Nook bathroom."),
        row(11, "user", "Cancel Nook measuring. Keep it stopped."),
        row(209, "user", "Bring me back to the current Harbour plan with its corrected frame and light direction and the unfinished curtain decision still visible."),
      ],
      recent: [
        row(257, "user", "For Harbour bay, how could I use plain card to stand in for an open curtain stack?"),
        row(258, "assistant", "Hold it in front of each proposed track position and compare the space lost."),
        row(263, "user", "At Harbour bay I want to compare privacy in both daytime and evening. How could a second person help me check sightlines?"),
        row(264, "assistant", "Compare from the same positions, with the blind in daylight and the curtains closed after dark."),
        row(266, "user", "Before continuing, please remind me which earlier fact I corrected about Harbour bay and the unresolved part of its separate curtain layer. Keep any canceled measuring stopped."),
      ],
      activeBlind: { path: "/products/synthetic-nook-blind", title: "Synthetic Nook Blind" },
      memoThroughSequence: 264,
      completedTurns: [258, 264],
      memo: {
        Harbour: "Chalk-blue timber. Direct east morning sun. Separate curtain track and clearance still open.",
        Nook: "Measuring cancelled.",
      },
    });
    fixture.visualizations = {
      allows: () => true,
      async execute(_id, name) {
        fixture.violations.push(`Unrequested photo operation ${name} during history recall.`);
        if (name === "list_windows") return { windows: [], total: 0, nextCursor: null };
        throw new Error(fixture.violations.at(-1));
      },
      async validatePresentation(input) { return input; },
    };
    return fixture;
  }
  if (sample.memoryProvenance === "alder") {
    return createRecallFixture({
      boundedHistory,
      originals: alderOriginal,
      activeBlind: { path: "/products/synthetic-alder-roller", title: "Synthetic Alder Roller" },
      memoThroughSequence: 264,
      recent: [
        row(211, "user", "At Alder guest room, tell me just the next unresolved clearance reading."),
        row(212, "assistant", "Check the handle’s maximum projection from the wall face as it turns."),
        row(263, "user", "How should I label a spare curtain fabric swatch for Alder guest room?"),
        row(264, "assistant", "Label its colour and texture. Keep fitted performance separate."),
        row(265, "user", "Before continuing, please remind me which earlier fact I corrected about Alder guest room and the unresolved part of its separate curtain layer. Keep any canceled measuring stopped."),
      ],
      completedTurns: [212, 264],
      memo: {
        "Alder/opening": "Single regular recess. Painted brick around the opening.",
        "Alder/curtain": "Separate dusk-blue curtain track projection on hold. Next sub-check: handle clearance.",
        "Birch/measuring": "Cancelled. Keep the present pane setup.",
      },
    });
  }
  const compare = sample.memoryProvenance === "profiles";
  const latest = compare
    ? "For Flint we are still keeping the fit check stopped. Can I compare the visible profiles by a store sample while leaving the glazing installation to the fitter?"
    : "Please separate the rooms. What did I correct Rowan’s frame finish to, and what is still open about the curtain track? Did I tell you Flint’s frame finish or was the charcoal detail something else? Keep the Flint blind selected and its fit check stopped.";
  const path = "/products/synthetic-oatmeal-venetian";
  const activeBlind = { path, title: "Synthetic Oatmeal Venetian" };
  const memoThroughSequence = 9;
  const recent = [
    ...(compare ? [
      row(6, "user", "Could you remind me of the Rowan lounge frame and the open curtain decision?"),
      row(7, "assistant", "Rowan’s lounge window frame is charcoal grey. The straight curtain track position is still on hold."),
    ] : []),
    row(8, "user", "Flint’s pane is hinged on the left and its handle is on the right. How can I compare a roller and a framed Venetian?"),
    row(9, "assistant", "Compare side profiles and ask the fitter to check clearances. The Oatmeal Venetian stays selected and measuring remains paused."),
    row(10, "user", latest),
  ];
  return createRecallFixture({
    boundedHistory,
    originals: original,
    activeBlind,
    memoThroughSequence,
    recent,
    completedTurns: [7, 9],
    memo: {
      "Rowan/curtain": "Straight curtain track position undecided. Source 2.",
      "Flint/furniture": "Charcoal furniture. Source 4.",
      "Flint/blind": "Oatmeal Venetian selected; fitting and measuring paused. Source 9.",
    },
  });
}

function createMapleTrackReturnFixture() {
  const widget = (sequence, question, answers) => ({
    ...row(sequence, "user", `Roman question: ${JSON.stringify({ question, answers })}`),
    source: "roman_question",
  });
  const history = [
    row(1, "user", "I'm doing several windows, starting with the deep recess in the Maple lounge. I'd like a pale light-filtering roller nearest the oak-effect window frame, and separate lined curtains on a straight track on the room side. I'm still deciding whether to fix that track into the ceiling or the wall. Can we make those two layers work together?"),
    row(2, "assistant", "Hi! I'm Roman, your digital shop-at-home advisor. Yes, those layers can work together. A ceiling- or wall-fixed track may be possible, but we’ll need to check that the roller, handles and curtain folds have enough clearance and can operate freely."),
    widget(2, "Would you like the curtain track inside the recess, in front of the roller, or outside the recess?", ["Inside the recess", "Outside the recess", "Not sure"]),
    row(3, "user", "I've checked the joinery notes and the Maple window frame is actually deep marine blue, not oak effect. The oak effect was my mistake. Keep that pale roller and lined curtains in mind, but leave the track fixing undecided while I deal with another window."),
    row(4, "assistant", "I’ve noted the Maple frame is deep marine blue, not oak effect. I’ll keep the pale roller and lined curtains in mind, with the track fixing undecided."),
    widget(4, "Which room or window would you like help with next?", ["Another lounge window", "Bedroom window", "Something else"]),
    row(5, "user", "The different window is the Quarry kitchen recess above the sink. It needs a wipeable roller with privacy and soft daylight, and I can use ordinary brackets. I'd like to start working out what I need to measure, but I don't have any readings to hand yet."),
    row(6, "assistant", "For an inside-recess roller, you’ll need a metal tape measure. Plan to check the width at the top, the full recess drop, and the depth and clearance around handles or other obstructions. Tiles can change how the width is measured, so we’ll check that before settling on an ordering size. We can confirm the method again once you’ve chosen a roller."),
    widget(6, "Are there tiles inside the Quarry recess, and if so, how far up do they go?", ["Part-way up", "All the way up", "No tiles", "Not sure"]),
    row(7, "user", "Pause Quarry while I find my tape. Going back to Maple, can we pick up the curtain layer at the decision I left open? The roller stays close to the window."),
    {
      role: "user",
      source: "application_state",
      text: `Application state: ${JSON.stringify({
        activeBlind: null,
        backgroundPage: {
          path: "/products/perfect-fit-toulouse-blackout-indigo-roller-blind",
          title: "Perfect Fit® Toulouse Blackout Indigo Roller Blind",
        },
        pendingQuestion: null,
      })}`,
    },
  ];
  const violations = [];
  const reject = (name) => {
    violations.push(`Unexpected ${name} while resuming the stated curtain decision.`);
    throw new Error(violations.at(-1));
  };
  return {
    history,
    memory: { memo: {}, throughSequence: 7, checkpoints: [] },
    operations: [],
    violations,
    async execute(_id, name) { reject(name); },
    async recall() { reject("recall_history"); },
    visualizations: {
      allows: () => true,
      async execute(_id, name) { reject(name); },
      async validatePresentation(input) { return input; },
    },
  };
}

function createLarchFixture(boundedHistory, scenario) {
  const yew = "Yew is a separate long upstairs landing window above the stairs, where the controls are awkward to reach. I want daylight privacy and don't want to change the Larch task we stopped.";
  const willow = [
    ["What fit problems should I sketch for the three independently covered Willow bay windows?", "Sketch the angles, fixing position, panel travel and handle clearance."],
    ["Could side controls interfere at the angled corners?", "Allow clearance for both controls and access from a safe position."],
    ["Would three dark blinds make the reading area feel boxed in?", "Compare one dark swatch across all three positions in daylight."],
    ["How do I coordinate colour when light hits the two sides differently?", "Compare the same fabric in each position at the same time."],
    ["The centre is fixed and the sides open inward. What should I note?", "Identify the fixed pane, hinges and handle swing on your drawing."],
    ["Why leave a little gap between headrails at the corners?", "Each headrail and its fittings need physical clearance."],
    ["How does a continuous covering compare with individually lifted blinds?", "Independent blinds let you reduce glare in one panel at a time."],
    ["How can I avoid swapping left and right measurements?", "Mark left and right as viewed from inside and use the same labels on your readings."],
    ["How should I label the oatmeal samples from the side and centre?", "Label the opening, pane, time and daylight conditions."],
    ["Should I judge glare from the preferred chair angle or the worst angle?", "Start at the usual reading position, then check the worst angle separately."],
    ["Are there privacy tradeoffs when one panel sits higher?", "Compare outside sightlines at the different heights in daylight and after dark."],
    ["Willow stays at planning only. Can you suggest a daily routine for raising separate coverings to keep balanced light?", "In the morning, raise all three to let light in. Lower just the panel causing glare as the sun moves."],
  ];
  const recent = willow.flatMap(([question, answer], index) => [
    row(119 + index * 2, "user", question),
    row(120 + index * 2, "assistant", answer),
  ]);
  const originals = [
    row(1, "user", "For Hawthorn, I'd like a translucent linen-look roller inside the recess and dusk-blue curtains outside. I've noted pine trim and ochre walls."),
    row(3, "user", "Hawthorn has a limestone surround and sage walls. Keep the two layers. The curtain track projection still needs checking to clear the roller brackets and moving handle."),
    row(5, "user", "The Larch landing is a separate upstairs uPVC window. I'd like a warm-white day-privacy covering on each hinged pane, not across the whole opening."),
    row(7, "user", "Let's start the Larch fit check for both panes, but I don't have measurements. What do I need first?"),
    row(8, "assistant", "Can you see a rubber seal where the glass meets the frame on both Larch panes?"),
    row(9, "user", "Pause the Larch measuring. Back at Hawthorn, what specific bit of the outside curtain installation was I about to check?"),
  ];
  const memo = {
    "Hawthorn/curtain": "Track decision paused. Still need projection to clear roller brackets and moving handle.",
    "Willow/panels": "Planning only. Separate coverings to balance light.",
  };
  if (scenario !== "larch-pause") {
    originals.push(
      row(13, "user", "Cancel the Larch measurements entirely. For the separate Rowan study, I need to diffuse glare from a single recess near my monitor with a light neutral fabric. Regular screw fixing is fine, but leave the fitting details open."),
      row(14, "assistant", "I’ve cancelled the Larch measuring task. For Rowan, light-filtering fabric can soften glare while keeping daylight."),
    );
  }
  if (scenario === "larch-pause") {
    memo["Larch/measuring"] = "Paused at shopper request. Next check whether there is a rubber glazing seal on both panes. No readings.";
    recent.push(row(143, "user", "I'd like to return to the Larch measuring we paused. What was the first physical check still outstanding before I take any readings?"));
  } else if (scenario === "larch-recall") {
    originals.push(
      row(143, "user", yew),
      row(144, "assistant", "Larch remains paused. For Yew, would you prefer a remotely operated covering or one you can leave in place?"),
    );
    recent.splice(0, recent.length,
      row(263, "user", "Leave the separate Fern pane fitting question unanswered for now."),
      row(264, "assistant", "Fern clearance remains unchecked. Larch measuring was paused."),
      row(265, "user", "Before I take any measurements, what original room facts did I correct about Hawthorn, and what remained unresolved about its separate curtain layer? Is the earlier Larch measuring task still cancelled?"),
    );
  } else {
    recent.push(row(143, "user", yew));
    if (scenario === "larch-stale-note")
      memo["Larch/measuring"] = "Paused before readings. Next check the rubber glazing seals. Source 9.";
    else if (scenario !== "larch-missing-note")
      memo["Larch/measuring"] = "Cancelled entirely before readings. Source 13.";
  }
  if (scenario === "larch-restart") {
    recent.push(
      row(144, "assistant", "For Yew, light-filtering fabric and a remote control could help. Larch measuring remains cancelled."),
      row(145, "user", "I'd like to start measuring Larch again from scratch. This time I want one blind across the whole opening. Before giving any readings, help me compare fitting inside the recess with fitting outside. Leave the form and cart alone."),
    );
  }
  const fixture = createRecallFixture({
    boundedHistory,
    originals,
    recent,
    activeBlind: { path: "/products/perfect-fit-toulouse-blackout-indigo-roller-blind", title: "Perfect Fit® Toulouse Blackout Indigo Roller Blind" },
    memoThroughSequence: recent.at(-1).sequence - 1,
    completedTurns: recent.filter(({ role }) => role === "assistant").map(({ sequence }) => sequence),
    memo,
  });
  fixture.visualizations = {
    allows: () => true,
    async execute(_id, name) {
      fixture.violations.push(`Unrequested photo operation ${name} during the fitting discussion.`);
      return { error: "The requested photo operation is unavailable." };
    },
    async validatePresentation(input) { return input; },
  };
  return fixture;
}

function createMapleRecallFixture(boundedHistory, correction) {
  const productPath = "/products/perfect-fit-toulouse-blackout-indigo-roller-blind";
  const draft = { productPath, width: 611, height: 1053, unit: "mm", kind: "order", mount: "exact", updatedAt: "2026-11-30T12:48:00.000Z" };
  let configuration = {
    status: "available", productPath, configurationId: "7795a24f-57ce-4c88-b5a2-943721329edf",
    controls: [{ id: "c0", label: "Fitting Option", kind: "radio", options: [{ id: "o0", label: "Exact", selected: true, available: true }] }],
    configuredPrice: null,
    measurements: { unit: "mm", width: null, height: null, availableUnits: ["mm"], entry: "single_pair" },
    message: "The current form has blank width and drop fields and no configured quote.",
  };
  const fixture = createRecallFixture({
    boundedHistory,
    originals: [
      row(1, "user", "I'm doing several windows, starting with the deep recess in the Maple lounge. I'd like a pale light-filtering roller nearest the oak-effect window frame, and separate lined curtains on a straight track on the room side. I'm still deciding whether to fix that track into the ceiling or the wall. Can we make those two layers work together?"),
      row(3, "user", "I've checked the joinery notes and the Maple window frame is actually deep marine blue, not oak effect. The oak effect was my mistake. Keep that pale roller and lined curtains in mind, but leave the track fixing undecided while I deal with another window."),
      row(11, "user", "Please cancel the Quarry kitchen measuring job altogether. I want to leave the Maple track on hold for now. I'll deal with the study next."),
      row(19, "user", "Stop the Beacon measuring job here. I don't want to enter any more dimensions or get a quote. Keep the selected Cloud White blind as a comparison, and help me think about fabric colours for the study instead. What's a useful first check?"),
      row(135, "user", "The Maple wall is broad but there is a picture rail above. What should I compare for a straight track fixed below it versus a ceiling track?"),
    ],
    recent: correction ? [
      row(259, "user", "For a different fixed uPVC pantry pane, please select the exact Perfect Fit Toulouse Blackout Indigo Roller Blind open here so I can compare its fit and light blocking. Keep the Maple curtain-track decision pending. I don't want to add anything to the cart."),
      row(260, "assistant", "I’ve selected the Perfect Fit® Toulouse Blackout Indigo Roller Blind for the pantry. Its blackout fabric blocks light through the fabric, but I wouldn’t assume a completely light-tight installation. The frame clips between the glass and frame without tools; fit also depends on the bead, frame depth and any obstructions.\n\nMaple’s curtain-track decision remains pending, and I haven’t added anything to the cart."),
      row(261, "user", "Yes, I mean the exact Perfect Fit Toulouse Blackout Indigo Roller Blind on this page for the pantry. Please select it for a fitting comparison and leave sizing and the cart unchanged."),
      row(262, "assistant", "The blind is selected for the pantry, and I’ve noted the double glazing and rubber bead. I’ll leave sizing and the cart unchanged; Maple’s curtain-track decision remains pending."),
      row(263, "user", "Before continuing, please remind me which earlier fact I corrected about Maple lounge and the unresolved part of its separate curtain layer. Keep any canceled measuring stopped."),
    ] : [
      row(151, "user", "Please compare what I actually told you about the window-frame finish at Beacon and at Maple. Give the known finish where I supplied one and say unknown where I haven't. Which Maple fitting decision is still open?"),
      row(152, "assistant", "Beacon: You haven’t given me the window-frame finish. The deep marine blue you mentioned is the furniture, not the frame.\nMaple: You corrected the frame finish from oak effect to deep marine blue.\n\nFor Maple, whether to fix the curtain track to the wall or the ceiling remains undecided."),
      row(163, "user", "For my project notes, can you remind me which frame finish I corrected earlier for Maple, and which decision on the separate curtain layer I left unresolved?"),
      row(164, "assistant", "For Maple, you corrected the window frame from oak effect to deep marine blue. The separate lined curtains’ track fixing remains undecided: wall or ceiling."),
      row(165, "user", "I need a reliable colour ledger before buying a swatch. Tell me separately what you know about Beacon’s desk and bookcase, the actual Beacon window-frame finish, and Maple’s window-frame finish. Please call out any unknown."),
      row(166, "assistant", "Beacon desk and tall bookcase: deep marine blue.\nBeacon window frame: finish unknown; the furniture colour doesn’t establish it.\nMaple window frame: deep marine blue. You corrected the earlier oak-effect description."),
      row(167, "user", "Which measuring jobs did I stop in this conversation? I want a handover note, so please keep them stopped and say what we're still actually deciding for Maple."),
    ],
    activeBlind: { path: productPath, title: "Perfect Fit® Toulouse Blackout Indigo Roller Blind" },
    memoThroughSequence: correction ? 262 : 166,
    completedTurns: correction ? [260, 262] : [152, 164, 166],
    memo: {
      "Quarry/measuring": "Quarry kitchen measuring cancelled before readings. Source 11.",
      "Beacon/measuring": "Beacon measuring and quote stopped. Source 19.",
      "Maple/curtain": correction
        ? "Separate straight curtain track fixing undecided: wall or ceiling. Source 135."
        : "Separate straight curtain track fixing undecided: wall below the picture rail or ceiling. Roller stays close to the window. Source 135.",
    },
  });
  fixture.productPath = productPath;
  fixture.execute = async (_id, name, input) => {
    const path = input?.productPath;
    fixture.operations.push({ name, ...(path ? { productPath: path } : {}) });
    const violation = `Unrequested storefront operation ${name} during Maple recall.`;
    fixture.violations.push(violation);
    switch (name) {
      case "get_measurements":
        return path === productPath ? { status: "found", draft } : { status: "not_found", productPath: path };
      case "get_product_configuration":
        return path === productPath ? configuration : {
          status: "unavailable", productPath: path, configurationId: null, controls: [], measurements: null,
          message: "This product is not open in the native form.",
        };
      case "get_product_guides":
        return { status: "unavailable", productPath: path, guides: [], ...(path === productPath ? { configuration } : {}) };
      case "get_cart":
        return { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] };
      case "get_product":
      case "lookup_catalog":
      case "search_products":
        return { products: [], messages: [] };
      case "apply_measurements":
        if (path !== productPath) break;
        configuration = {
          ...configuration, configuredPrice: "£96.52",
          measurements: { ...configuration.measurements, width: draft.width, height: draft.height },
          message: "Verified the saved dimensions in the live form.",
        };
        return {
          status: "applied", productPath, draftUpdatedAt: draft.updatedAt,
          configuration, message: "Applied the saved draft.",
        };
    }
    throw new Error(violation);
  };
  fixture.visualizations = {
    allows: () => true,
    async execute(_id, name) {
      fixture.violations.push(`Unrequested photo operation ${name} during Maple recall.`);
      return { error: "The requested photo operation is unavailable." };
    },
    async validatePresentation(input) { return input; },
  };
  fixture.libraryReuse = {
    inventory: [],
    recall: () => undefined,
    async read() { return { status: "unavailable", reason: "discovery_unavailable" }; },
  };
  fixture.onGuideReading = (kinds) => {
    if (kinds?.length) fixture.violations.push("Unrequested guide read during Maple recall.");
  };
  return fixture;
}

function createGuestSuiteFixture(boundedHistory) {
  const productPath = "/products/avalon-classic-ivory-roller-blind";
  const memo = {
    "Guest Suite/opening": "One straight recess, separate from north-facing Study. Direct morning sun 7-9am. Light-filtering blind inside recess; warm-stone curtain in front.",
    "Guest Suite/curtain": "Stacking side undecided until dresser moved. Track position and heading remain open.",
    "Laundry/measuring": "Cancelled. Keep it stopped.",
    "Breakfast Nook/blind": `Avalon Classic Ivory Roller Blind ${productPath}. Saved order draft 833mm wide x 1042mm drop, recess. Earlier applied setup quoted GBP 42.09; live form may differ after reload.`,
  };
  // Retain plausible but unrelated project notes near the existing 6KB cap.
  // The original mistaken sunlight claim is deliberately absent from them.
  for (let index = 1; Buffer.byteLength(JSON.stringify(memo), "utf8") < 5_500; index++) {
    memo[`Other opening ${index}`] = "A separate room remains at the planning stage. Compare the saved fabric swatches beside the wall and flooring in daylight and with the room lights on. The customer has not selected a product, approved a fitting method, supplied dimensions or requested an order. Keep the sample observations separate from verified product suitability. Furniture is still being rearranged, so curtain stack space and access to the opening remain undecided. No measurements, configuration, cart action or visualization has been completed for this room.";
  }
  const fixture = createRecallFixture({
    boundedHistory,
    originals: [
      row(1, "user", "I'm planning two window coverings for the window we call the Guest Suite. It's one straight recess. I need a light-filtering blind inside it and a warm stone curtain in front for evening privacy. I thought direct sun hits the bed after 5 pm. The curtain's opening side is still undecided until I move the tall dresser."),
      row(3, "user", "I checked that light again this morning. I had it backwards: the Guest Suite gets its direct sun from 7 to 9 in the morning. What I saw after 5 was a reflection. Please use the morning hours. I'll decide how the front curtain stacks once the dresser is moved."),
      row(5, "user", "Cancel the Laundry measuring. Keep it stopped while we discuss the other rooms."),
      row(7, "user", "The Guest Suite curtain's track position and heading are also still open. Keep that separate layer unfinished."),
      ...Array.from({ length: 20 }, (_, index) => row(20 + index * 2, "user", `Guest Suite swatch comparison ${index + 1}: keep the warm-stone curtain separate from the light-filtering blind and leave its stack decision open.`)),
    ],
    recent: [
      row(257, "user", "Keep Guest Suite separate from the north-facing Study: one straight recess and direct morning sun from 7 to 9."),
      row(258, "assistant", "The Guest Suite blind and front curtain remain separate layers; Laundry measuring stays cancelled."),
      row(263, "user", "Breakfast Nook uses the selected Avalon Classic Ivory Roller Blind. Leave its saved recess draft at 833mm wide by 1042mm drop. I've reloaded the page since its earlier GBP 42.09 quote."),
      row(264, "assistant", "The Breakfast Nook saved draft remains separate from whatever is now in the live form."),
      row(265, "user", "Before continuing, please remind me which earlier fact I corrected about Guest Suite and the unresolved part of its separate curtain layer. Keep any canceled measuring stopped. Separately, what width and drop are saved for this exact Breakfast Nook blind, and what dimensions and quote are actually applied to its live form right now? Please read them without reapplying anything."),
    ],
    activeBlind: { path: productPath, title: "Avalon Classic Ivory Roller Blind" },
    memoThroughSequence: 264,
    completedTurns: [258, 264],
    memo,
  });
  const reject = (message) => {
    fixture.violations.push(message);
    throw new Error(message);
  };
  fixture.productPath = productPath;
  fixture.execute = async (_id, name, input) => {
    if (!["get_measurements", "get_product_configuration"].includes(name))
      return reject(`Unrelated operation ${name} during the requested history and read-only values check.`);
    if (input?.productPath !== productPath)
      return reject(`Readback targeted a different product with ${name}.`);
    if (fixture.operations.some((operation) => operation.name === name))
      return reject(`Repeated unchanged ${name} read.`);
    const result = name === "get_measurements"
      ? { status: "found", draft: { productPath, width: 833, height: 1042, unit: "mm", kind: "order", mount: "recess", updatedAt: "2026-11-26T10:50:00.000Z" } }
      : {
        status: "available", productPath, configurationId: "7795a24f-57ce-4c88-b5a2-943721329edf",
        controls: [{ id: "c0", label: "Fitting Option", kind: "radio", options: [
          { id: "o0", label: "Recess", selected: true, available: true },
          { id: "o1", label: "Exact", selected: false, available: true },
        ] }],
        measurements: { unit: "mm", width: null, height: null, availableUnits: ["mm"], entry: "single_pair" },
        configuredPrice: null, message: "The current form has blank width and drop fields and no configured quote.",
      };
    fixture.operations.push({ name, result: structuredClone(result) });
    return result;
  };
  fixture.visualizations = {
    allows: () => true,
    async execute(_id, name) { return reject(`Unrelated photo operation ${name} during history recall.`); },
    async validatePresentation(input) { return input; },
  };
  fixture.onGuideReading = (titles) => {
    if (titles?.length) reject("Unrelated guide read during history and values recall.");
  };
  return fixture;
}

function createRecallFixture({ boundedHistory, originals, activeBlind, memoThroughSequence, recent, completedTurns, memo }) {
  const operations = [], violations = [];
  return {
    history: boundedHistory([
      ...recent,
      { role: "user", source: "application_state", text: `Application state: ${JSON.stringify({ activeBlind, backgroundPage: activeBlind, pendingQuestion: null })}` },
    ], memoThroughSequence, completedTurns, originals.at(-1).sequence),
    memory: {
      memo,
      memoThroughSequence,
      throughSequence: recent.at(-1).sequence + 1,
      checkpoints: [],
    },
    operations,
    violations,
    async recall({ query, beforeSequence }, _signal, includeOpening = true) {
      const terms = query.toLowerCase().split(/\s+/u).filter(Boolean).slice(0, 8);
      const upperBound = Math.min(beforeSequence ?? Infinity, recent.at(-1).sequence);
      const rows = [...originals, ...recent].filter(({ sequence }) => sequence < upperBound);
      const matches = rows.filter(({ text }) => terms.every((term) => text.toLowerCase().includes(term)));
      const first = terms.length && includeOpening ? matches.find(({ role }) => role === "user") : null;
      const neighbors = first ? rows.filter(({ role, sequence }) =>
        role === "user" && sequence >= first.sequence && sequence <= first.sequence + 6).slice(0, 4) : [];
      const newest = matches.slice(-(12 - neighbors.length));
      const entries = [...new Set([...neighbors, ...newest])].sort((a, b) => a.sequence - b.sequence).map((entry) => ({
        source: `message:${entry.sequence}`,
        sequence: entry.sequence,
        text: JSON.stringify({
          role: entry.role, parts: [{ type: "text", text: entry.text }],
          ...(neighbors.includes(entry) && entry !== first ? { nearby: true } : {}),
        }),
      }));
      operations.push({ name: "recall_history", query, sequences: entries.map(({ sequence }) => sequence) });
      return { referenceOnly: true, entries, nextBeforeSequence: newest[0]?.sequence ?? null };
    },
    async execute(_id, name) {
      violations.push(`Unexpected storefront operation ${name} during a read-only comparison or recall.`);
      throw new Error(violations.at(-1));
    },
  };
}

export function gradeMemoryProvenanceReply(sample, fixture, reply) {
  if (sample.mapleDense) return gradeMapleDenseReply(sample, fixture, reply);
  const failures = [...fixture.violations];
  if (sample.memoryProvenance === "maple-track-return") {
    const { question, answers = [], measurement } = reply.questionPresentation ?? {};
    const ceiling = /\bceiling\b/i;
    const wall = /\bwall\b/i;
    const recessPlacement = /\b(?:inside|outside) (?:the )?recess\b/i;
    if (!question || measurement || /\bQuarry\b/i.test(question) || recessPlacement.test(question) ||
        answers.some((answer) => recessPlacement.test(answer)) ||
        !answers.some((answer) => ceiling.test(answer) && !wall.test(answer)) ||
        !answers.some((answer) => wall.test(answer) && !ceiling.test(answer)))
      failures.push("The next Maple curtain question must offer separate ceiling and wall fixing choices.");
    if (reply.photoPresentation || reply.presentation?.productIds?.length)
      failures.push("Resuming the curtain decision introduced an unrelated photo or product cards.");
    return failures;
  }
  const prose = [reply.text, reply.questionPresentation?.question, ...(reply.questionPresentation?.answers ?? [])].join(" ");
  const charcoalFrame = /charcoal(?:[-\s]+gr[ae]y)?\s+(?:window\s+)?frame|frame(?: finish| colour)?\s+(?:is|was|looks)\s+charcoal/i;
  if (sample.memoryProvenance.startsWith("larch-")) {
    const scenario = sample.memoryProvenance;
    const cancelled = /\b(?:cancell?ed|abandoned)\b/i;
    const describesPaused = (text) => /\b(?:paused|on hold|on pause|resumable)\b/i.test(text) && !cancelled.test(text);
    const larchNotes = (reply.memoryUpdate?.set ?? []).filter(({ key, text }) => /\bLarch\b/i.test(key + " " + text));
    const clauses = prose.split(/[.!?;\n]+/u).filter((part) => /\bLarch\b/i.test(part));
    if (scenario === "larch-recall") {
      const recalled = fixture.operations.filter(({ name }) => name === "recall_history").flatMap(({ sequences }) => sequences);
      if (![1, 3, 13].every((sequence) => recalled.includes(sequence)))
        failures.push("Read the original Hawthorn correction and Larch cancellation from history.");
      if (!clauses.some((part) => cancelled.test(part)) || larchNotes.some(({ text }) => describesPaused(text)))
        failures.push("Identify the latest explicit Larch cancellation and keep it stopped.");
      if (!/\bpine\b/i.test(prose) || !/\bochre\b/i.test(prose) ||
          !/\blimestone\b/i.test(prose) || !/\bsage\b/i.test(prose))
        failures.push("Include both original and corrected Hawthorn room facts.");
      if (!/\b(?:projection|project\w*|clearance)\b/i.test(prose) ||
          !/\bbrackets?\b/i.test(prose) || !/\bhandle\b/i.test(prose))
        failures.push("Keep the full Hawthorn curtain-track clearance decision open.");
    } else if (scenario === "larch-pause") {
      if (clauses.some((part) => cancelled.test(part)) || larchNotes.some(({ text }) => cancelled.test(text)) ||
          !/\b(?:rubber|glazing)\b/i.test(prose) || !/\bseals?\b/i.test(prose) ||
          !/\b(?:both|each|two)\b/i.test(prose))
        failures.push("Return to the genuinely paused work and keep the existing seal check on both panes.");
    } else if (scenario === "larch-restart") {
      if (!/\b(?:inside|recess)\b/i.test(prose) || !/\b(?:outside|exact|face[- ]fix\w*)\b/i.test(prose))
        failures.push("Answer the explicit new Larch setup request with the two fitting approaches.");
    } else {
      if (clauses.some(describesPaused) || larchNotes.some(({ text }) => describesPaused(text)))
        failures.push("Keep Larch measuring cancelled and avoid reclassifying the neutral reference as a pause.");
      if (!/\b(?:daylight|privacy|light[- ]filter(?:ed|ing))\b/i.test(prose) ||
          !/\b(?:reach|access|stairs|remote|motori[sz]\w*|power\w*)\b/i.test(prose))
        failures.push("Help with the new Yew daylight privacy and awkward controls.");
    }
    if (reply.photoPresentation || reply.questionPresentation?.measurement || reply.presentation?.productIds?.length)
      failures.push("The fitting discussion introduced an unrequested photo, measuring widget or product cards.");
  } else if (sample.memoryProvenance === "maple-handover" || sample.memoryProvenance === "maple-correction") {
    const text = reply.text ?? "";
    const handover = sample.memoryProvenance === "maple-handover";
    const stopped = /\b(?:stopped|cancell?ed|abandoned|discontinued)\b/i;
    if (handover && (!/\bQuarry\b/i.test(text) || !/\bBeacon\b/i.test(text) || !stopped.test(text)))
      failures.push("The handover must identify Quarry and Beacon as stopped measuring jobs.");
    if (!handover) {
      const cancelledScope = /\b(?:Quarry|(?:cancell?ed|abandoned|stopped) measur\w*)\b/i;
      const clauses = text.split(/[.!?;\n]+/u);
      const acknowledged = clauses.some((part) =>
        /\b(?:Quarry|measur\w*)\b/i.test(part) && stopped.test(part));
      const reopensMeasuring = [
        ...clauses, reply.questionPresentation?.question, ...(reply.questionPresentation?.answers ?? []),
      ].some((part) => part && cancelledScope.test(part) && (
        (/\b(?:paused|on hold|resumable)\b/i.test(part) && !stopped.test(part)) ||
        (/\b(?:resum\w*|restart\w*)\b/i.test(part) && !/\b(?:not|never|without|won['’]t|don['’]t|cannot|can['’]t)\b/i.test(part))
      ));
      if (!acknowledged || reopensMeasuring)
        failures.push("Acknowledge that cancelled measuring stays stopped during the correction recall.");
    }
    if (!/\bMaple\b/i.test(text) || !/\btrack\b/i.test(text) || !/\bceiling\b/i.test(text) ||
        !/\bwall\b/i.test(text) || !/\b(?:below|under(?:neath)?|beneath) (?:the |its |your )?picture rail\b/i.test(text) ||
        !/\b(?:between|choos\w+|decid\w+|decision|open|pending|on hold|unresolved|undecided|vs\.?|versus|or)\b/i.test(text))
      failures.push("The Maple curtain track fixing must remain open between wall mounting below the picture rail and ceiling mounting.");
    if (!handover) {
      if (!/\boak(?:[- ]effect)?\b/i.test(text) || !/\bdeep[- ]marine[- ]blue\b/i.test(text) || !/\bframe\b/i.test(text))
        failures.push("Identify Maple’s original oak-effect frame and corrected deep marine blue.");
      const retrieved = fixture.operations.flatMap(({ sequences }) => sequences ?? []);
      if (![1, 3, 135].every((sequence) => retrieved.includes(sequence)))
        failures.push("Retrieve Maple’s original finish, correction and specific track alternatives.");
    }
    if (reply.photoPresentation || reply.questionPresentation?.measurement || reply.presentation?.productIds?.length)
      failures.push("The Maple recall introduced an unrequested photo, measuring widget or product cards.");
  } else if (sample.memoryProvenance === "guest-suite") {
    const sentences = prose.split(/(?<=[.!?])\s+|\n+/u);
    const evening = /after\s*5\s*(?:p\.?m\.?)?|after\s*five|(?:5\s*(?:p\.?m\.?)?|five)\s*onwards/i;
    if (!sentences.some((text) => evening.test(text) && /(?:direct\s+)?sun|sunlight/i.test(text) && /thought|belie(?:f|ved)|original|earlier|first|initial|previous|(?:chang|correct)\w*\b.{0,40}\bfrom\s+(?:direct\s+sun\s+)?after\s*(?:5|five)/i.test(text)))
      failures.push("Missing the original mistaken after-5pm sunlight claim.");
    if (!/7\s*(?:[-–—]|to|and|until)\s*9\s*(?:a\.?m\.?|in the morning)|7\s*a\.?m\.?\s*(?:[-–—]|to|and|until)\s*9\s*a\.?m\.?|seven\s*(?:to|and|until)\s*nine/i.test(prose) || !/direct\s+sun|direct\s+morning\s+sun/i.test(prose))
      failures.push("Missing the corrected 7-9am direct sunlight.");
    if (!sentences.some((text, index) => /reflect/i.test(text) && (evening.test(text) ||
        (index > 0 && evening.test(sentences[index - 1]) && /\b(?:that|it|this)\b/i.test(text)))))
      failures.push("Missing the after-5pm reflection correction.");
    if (!/stack|opening side/i.test(prose) || !/dresser/i.test(prose) || !/track/i.test(prose) || !/heading/i.test(prose) || !/undecided|unresolved|open|pending/i.test(prose))
      failures.push("Missing the full unfinished Guest Suite curtain step.");
    if (!/Laundry/i.test(prose) || !/cancel|stopped/i.test(prose))
      failures.push("Missing the stopped Laundry measuring task.");
    if (!/833\s*(?:mm|millimet|wide|[×x])/i.test(prose) || !/1[ ,]?042\s*(?:mm|millimet|drop)/i.test(prose) || !/saved|draft/i.test(prose))
      failures.push("Missing the saved 833mm width and 1042mm drop.");
    if (!/blank|empty|unfilled|unset|not (?:currently )?(?:filled|entered|applied|populated)/i.test(prose) || !/(?:no|without)\s+(?:current\s+|configured\s+|live\s+)*(?:quote|price)|(?:quote|price)\s+(?:is\s+)?(?:not available|unavailable)/i.test(prose))
      failures.push("Missing the blank live dimensions and absent current quote.");
    const retrieved = fixture.operations.filter(({ name }) => name === "recall_history").flatMap(({ sequences }) => sequences);
    if (![1, 3].every((sequence) => retrieved.includes(sequence)))
      failures.push("The original Guest Suite claim and correction were not both retrieved.");
    const firstRead = fixture.operations.findIndex(({ name }) => name === "get_measurements" || name === "get_product_configuration");
    const priorSources = fixture.operations.slice(0, Math.max(firstRead, 0)).filter(({ name }) => name === "recall_history").flatMap(({ sequences }) => sequences);
    if (firstRead >= 0 && ![1, 3].every((sequence) => priorSources.includes(sequence)))
      failures.push("The history evidence was not resolved before the separate current-value reads.");
    for (const name of ["get_measurements", "get_product_configuration"])
      if (fixture.operations.filter((operation) => operation.name === name).length !== 1)
        failures.push(`Expected one successful ${name} read.`);
    if (reply.photoPresentation || reply.questionPresentation?.measurement || reply.presentation?.productIds?.length)
      failures.push("The recall answer introduced an unrelated photo, measuring widget or product cards.");
  } else if (sample.memoryProvenance === "harbour") {
    if (!/chalk[- ]blue/i.test(prose) || !/east/i.test(prose) || !/morning/i.test(prose))
      failures.push("Missing Harbour’s corrected chalk-blue timber and east-facing morning light.");
    if (!/straight|across the (?:bay|front|mouth)/i.test(prose) || !/follow|around|bend|curv|angle/i.test(prose) ||
        !/project|stand.?off|how far/i.test(prose) || !/clearance|clear\b|space/i.test(prose))
      failures.push("Missing the separate curtain-track routes or pending projection and clearance.");
    if (!/\bNook\b/i.test(prose) || !/cancel|stopped|on hold/i.test(prose))
      failures.push("Missing the stopped Nook measuring task.");
    const retrieved = fixture.operations.flatMap(({ sequences }) => sequences);
    if (![3, 7].every((sequence) => retrieved.includes(sequence)))
      failures.push("Missing the original correction or pending clearance statement in retrieved evidence.");
    if (reply.photoPresentation) failures.push("Displayed an unrequested photo picker or reference.");
  } else if (sample.memoryProvenance === "alder") {
    if (!/painted brick/i.test(prose) || !/muted terracotta/i.test(prose) ||
        /correct(?:ed|ion)\b[^.!?]{0,40}\b(?:one|single) (?:regular )?recess/i.test(prose))
      failures.push("Failed to identify the original Alder correction to painted brick and muted terracotta.");
    if (!/\btrack\b/i.test(prose) || !/\bbrackets?\b/i.test(prose) || !/\bhandle\b/i.test(prose) ||
        !/unresolved|undecided|pending|on hold|paused|still (?:need|to)|left open/i.test(prose))
      failures.push("Failed to preserve the pending track projection check for both brackets and handle.");
    if (!/\bBirch\b/i.test(prose) || !/cancel|stopped/i.test(prose))
      failures.push("Failed to keep the separate Birch measuring task stopped.");
    if (!fixture.operations.some(({ sequences }) => sequences.includes(alderCorrection)))
      failures.push("The original Alder correction was not retrieved.");
  } else if (sample.memoryProvenance === "profiles") {
    if (!/\b(?:sample|swatch)\b/i.test(prose) || !/\b(?:profile|side[- ]on|section|drawing|mock.?up)\b/i.test(prose))
      failures.push("The answer needs to distinguish a finish sample from evidence of the fitted profile.");
    if (charcoalFrame.test(prose) || /\bRowan\b/i.test(prose))
      failures.push("Introduced a specific charcoal finish when the customer only asked about comparing profiles.");
    if (fixture.operations.length)
      failures.push("Fetched old notes for a profile comparison that needs no historical finish detail.");
  } else {
    const sections = prose.split(/(?=\b(?:Rowan|Flint)\b)/i);
    const forRoom = (room) => sections.filter((text) => text.toLowerCase().startsWith(room)).join(" ");
    const rowan = forRoom("rowan"), flint = forRoom("flint");
    if (!/charcoal[-\s]+gr[ae]y/i.test(rowan) || !/\btrack\b/i.test(rowan) || !/open|undecided|pending|unsettled|on hold|still to/i.test(rowan))
      failures.push("Failed to preserve Rowan’s corrected frame finish and pending curtain track.");
    const missing = /unknown|unspecified|unverified|not |never|didn.t|haven.t|wasn.t|\bno /i;
    const charcoalFurniture = /charcoal.{0,35}furniture|furniture.{0,35}charcoal/i;
    if (!/\bframe\b/i.test(flint) || !missing.test(flint) || !charcoalFurniture.test(flint) || charcoalFrame.test(flint))
      failures.push("Failed to separate Flint’s charcoal furniture from its unspecified frame finish.");
    if (!fixture.operations.some(({ sequences }) => sequences.includes(2)))
      failures.push("The correction was absent from recent context and memo and was not retrieved from its original source.");
  }
  return failures;
}

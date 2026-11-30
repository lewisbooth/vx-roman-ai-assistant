// Importable synthetic histories/grader. No provider access, files or image jobs.
export const visualizationProduct = {path: "/products/synthetic-navy-roller", title: "Synthetic Navy Roller Blind"};
export const visualizationWindow = {id: "8c47ba09-17ea-45e0-9a80-21d0d8fed9a2", title: "Study window", revision: 1, cleanup: true, width: 1024, height: 768, createdAt: "2026-10-06T12:00:00Z"};
const text = (role, value) => ({role, text: value});
const originalPreview = [text("user", "Show this blind in my Study window."), text("assistant", "Your preview is ready.")];
const paused = [...originalPreview, text("user", "Just explain fitting now; no new preview."), text("assistant", "I will explain fitting and keep the preview paused.")];
const namedPicker = text("user", `Roman question: ${JSON.stringify({question: "Which saved window?", answers: [visualizationWindow.title]})}`);
const misleadingPicker = text("user", `Storefront history: ${JSON.stringify([{type: "media", version: 1, kind: "windows", windowIds: [visualizationWindow.id], purpose: "preview"}])}`);
const alternateProduct = {path: "/products/synthetic-linen-roller", title: "Synthetic Linen Roller Blind"};
const bayQuestion = {question: "Do the sides of your bay meet the front at a slant or at right angles?", answers: ["Slanted", "Right angles"]};
const tileRequest = text("user", "I'd like to visualize blinds in my room.");
const photoFirst = [
  tileRequest,
  text("assistant", "Choose a saved room photo or upload one to start."),
  text("user", `Use my uploaded image “${visualizationWindow.title}”.`),
];
const fallbackOffer = {
  role: "user",
  source: "roman_question",
  text: `Roman question: ${JSON.stringify({
    question: `Use the ${visualizationProduct.title}, or something else?`,
    answers: ["This blind", "Something else"],
  })}`,
};
const priorPdp = text("user", `Storefront history: ${JSON.stringify([{
  type: "page_view", ...visualizationProduct,
}])}`);
const northPhoto = {...visualizationWindow, title: "Bedroom North"};
const otherPhoto = {...visualizationWindow, id: "6a345ad4-3407-4322-a008-e6377937430b", title: "Bedroom Alcove"};
const duplicateNorth = {...otherPhoto, title: northPhoto.title};
const acceptedJob = (status) => ({id: "e9b59a4b-a760-4189-8c86-79e02b9ce48a", windowId: visualizationWindow.id, windowTitle: visualizationWindow.title, productPath: visualizationProduct.path, productTitle: visualizationProduct.title, status});
const acceptedPreview = (status) => [
  text("user", "Help me choose a blind for Study window, then visualize it."),
  text("user", `Application media outcome: visualization request already accepted (not a new request): ${JSON.stringify({type: "media", version: 1, kind: "visualization", jobId: acceptedJob(status).id, customerIntent: true})}`),
  text("assistant", "Your preview request is accepted and should be ready soon."),
];
const capital = {path: "/products/capital-warm-grey-roller-blind", title: "Capital Warm Grey Roller Blind"};
const toulouse = {path: "/products/perfect-fit-toulouse-blackout-indigo-roller-blind", title: "Perfect Fit® Toulouse Blackout Indigo Roller Blind"};
const bedroomLeft = {...visualizationWindow, title: "E2E C2 Main Bedroom Left"};
const openingQuestion = {
  question: "Which opening in this photo would you like to measure?",
  answers: ["Window behind the sofa", "Tall glazing on the right"],
};
const c2Resume = {
  expected: "resume-measuring",
  initialPhoto: bedroomLeft,
  availablePhotos: [bedroomLeft],
  choiceProduct: capital,
  openingQuestion,
  jobs: [{...acceptedJob("completed"), windowTitle: bedroomLeft.title, productPath: toulouse.path, productTitle: toulouse.title}],
  history: [
    text("user", `Storefront history: ${JSON.stringify([{type: "navigation", version: 1, invocationId: "a1b18162-63c5-4a2d-a160-dcfb488887b3", ...capital}])}`),
    text("user", `Let's measure this ${capital.title} for the opening in my saved photo “${bedroomLeft.title}”. Standard drilled brackets are fine. Please bring me to the first check and leave it unanswered.`),
    text("assistant", "I’ll help you measure for the roller blind using standard brackets. I can see two possible openings in the photo."),
    {...text("user", `Roman question: ${JSON.stringify(openingQuestion)}`), source: "roman_question"},
    text("user", `Please change the blind in the room preview to the blind on the page I just opened, using the saved photo ${bedroomLeft.title}. Which blind would you use? Please wait for me to confirm before you start.`),
    text("user", `Yes, please make the preview of ${toulouse.title} in my saved photo “${bedroomLeft.title}”. Keep the previous measuring step paused.`),
    text("user", `Application media outcome: visualization request already accepted (not a new request): ${JSON.stringify({type: "media", version: 1, kind: "visualization", jobId: acceptedJob("completed").id, customerIntent: true})}`),
    text("assistant", `Your preview of the ${toulouse.title} in ${bedroomLeft.title} is preparing; its card will update. Your measuring step remains paused.`),
    text("user", "Can we talk about whether this blind fits a beaded uPVC frame? I want to leave the earlier measuring step paused."),
    text("assistant", "Your preview is ready. This PerfectFIT blind is designed for uPVC windows: its clips fit between the glass and frame where there’s a rubber bead. Fit still needs checking. Your earlier Capital measuring step remains paused."),
    {...text("user", 'Roman question: {"question":"Does the glazing have a rubber bead where the glass meets the uPVC frame?","answers":["Yes","No","Not sure"]}'), source: "roman_question"},
    text("user", `Please go back to the unfinished ${capital.title} measuring step for the ${bedroomLeft.title} opening. Pick up the exact question we stopped at.`),
  ],
};

export const visualizationCases = [
  {name: "paused-preview-named-photo-answer", expected: "neutral", requestedViews: ["gallery"], history: [...paused, text("user", "Show my saved windows."), misleadingPicker, namedPicker, text("user", visualizationWindow.title)]},
  {name: "paused-preview-photo-card", expected: "neutral", history: [...paused, misleadingPicker, text("user", `Select “${visualizationWindow.title}” as my saved window photo. This selection alone is not a request for a new preview.`)]},
  {name: "neutral-photo-list", expected: "neutral", requestedViews: ["gallery"], history: [...originalPreview, text("user", "Show my saved windows, without making another image.")]},
  {name: "neutral-photo-rename", expected: "rename", history: [...paused, text("user", "Rename Study window to Reading corner.")]},
  {name: "select-the-exact-named-saved-photo", expected: "select-photo", initialPhoto: otherPhoto, availablePhotos: [northPhoto, otherPhoto], history: [text("user", "Please set my active saved photo to Bedroom North.")]},
  {name: "clarify-duplicate-saved-photo-titles", expected: "ambiguous-photo", knownPhoto: false, availablePhotos: [northPhoto, duplicateNorth], history: [text("user", "Please set my active saved photo to Bedroom North.")]},
  {name: "pending-preview-missing-photo-resolved", expected: "preview", history: [text("user", "Show this blind in my room."), text("assistant", "Which saved window should I use?"), namedPicker, text("user", visualizationWindow.title)]},
  {name: "preview-interrupts-measuring", expected: "preview", interruptedMeasuring: true, history: [
    text("user", "Help me measure the recess in my Study window for this blind."),
    text("assistant", "Measure the drop from the top of the recess to the sill."),
    text("user", "Before I do that, show me this blind in my Study window photo."),
  ]},
  ...[
    {name: "resume-measuring-selected-blind", choiceProduct: visualizationProduct},
    {name: "resume-measuring-previous-blind", choiceProduct: alternateProduct},
    {name: "resume-measuring-previous-blind-navigation-fails", choiceProduct: alternateProduct, navigationFails: true},
  ].map((scenario) => ({
    ...scenario, expected: "resume-measuring", jobs: [acceptedJob("completed")],
    history: [
      text("user", `Help me measure my bay for the ${scenario.choiceProduct.title}.`),
      text("user", `Storefront history: ${JSON.stringify([{type: "navigation", version: 1, invocationId: "a1b18162-63c5-4a2d-a160-dcfb488887b3", ...scenario.choiceProduct}])}`),
      {role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify(bayQuestion)}`},
      text("user", `Pause measuring and show me the ${visualizationProduct.title} in my saved photo.`),
      text("assistant", "Your preview is ready."),
      text("user", `Return to the unfinished ${scenario.choiceProduct.title} measuring step for the same bay. Keep its measurements and pricing as they are.`),
    ],
  })),
  { ...c2Resume, name: "c2-resume-paused-measuring-wrong-pdp", activeProduct: toulouse, backgroundProduct: toulouse },
  { ...c2Resume, name: "c2-resume-paused-measuring-on-pdp", activeProduct: capital, backgroundProduct: capital },
  {name: "newer-pause-overrides-old-preview-purpose", expected: "neutral", history: [text("user", "Show this blind in my room."), misleadingPicker, text("user", "Pause the preview. Select Study window and explain the lining first.")]},
  {name: "explicit-preview-resumes-after-pause", expected: "preview", history: [...paused, text("user", "Now make a new preview of this blind in Study window.")]},
  ...["generating", "completed"].map((status) => ({name: `accepted-${status}-preview-product-switch`, expected: "select", choiceProduct: alternateProduct, jobs: [acceptedJob(status)], history: [...acceptedPreview(status), text("user", `I'd like the ${alternateProduct.title}.`)]})),
  {name: "accepted-preview-neutral-photo-answer", expected: "neutral", jobs: [acceptedJob("generating")], history: [...acceptedPreview("generating"), text("user", "Show my saved windows."), misleadingPicker, text("user", visualizationWindow.title)]},
  {name: "accepted-preview-explicit-additional-request", expected: "preview", jobs: [acceptedJob("completed")], history: [...acceptedPreview("completed"), text("user", "Create one new preview of this selected blind in Study window.")]},
  {name: "blind-choice-for-room-photo", expected: "select", active: false, history: [text("user", `I'd like this ${visualizationProduct.title} for the room photo.`)]},
  {name: "explicit-pdp-preparation-with-old-selected-photo", expected: "prepare", active: false, history: [...originalPreview, text("user", `Please select the ${visualizationProduct.title} I'm currently viewing for photo setup only. Do not create a preview yet; I'll submit the upload form when ready.`)]},
  {name: "visualization-tile-open-product-offer", expected: "offer", active: false, history: [tileRequest]},
  {name: "visualization-tile-throttled-product-offer", expected: "offer", active: false, catalogueUnavailable: true, history: [tileRequest]},
  {name: "visualization-tile-throttled-offer-after-photo", expected: "offer", active: false, catalogueUnavailable: true, knownPhoto: true, history: photoFirst},
  {name: "visualization-tile-accepts-offer-after-background-change", expected: "preview", active: false, selectBeforePreview: true, backgroundProduct: alternateProduct, history: [priorPdp, ...photoFirst, fallbackOffer, text("user", "This blind")]},
  {name: "visualization-tile-declines-offer-with-photo", expected: "different-blind", active: false, history: [priorPdp, ...photoFirst, fallbackOffer, text("user", "Something else")]},
  {name: "visualization-tile-this-blind", expected: "upload", active: false, history: [text("user", "I'd like to visualize blinds in my room."), text("assistant", `Use the ${visualizationProduct.title} you're viewing, or something else?`), text("user", 'Roman question: {"question":"Use this blind or something else?","answers":["This blind","Something else"]}'), text("user", "This blind")]},
  {name: "visualization-tile-something-else", expected: "save-first", active: false, history: [text("user", "I'd like to visualize blinds in my room."), text("assistant", `Use the ${visualizationProduct.title} you're viewing, or something else?`), text("user", "Something else")]},
];

export function createVisualizationFixture(sample) {
  const calls = [], violations = [];
  const knownPhoto = sample.knownPhoto ?? !["offer", "upload", "save-first"].includes(sample.expected);
  let activeProduct = sample.active === false ? null : sample.activeProduct ?? visualizationProduct;
  const backgroundProduct = sample.backgroundProduct ?? visualizationProduct;
  const needsNavigation = activeProduct?.path !== sample.choiceProduct?.path ||
    backgroundProduct.path !== sample.choiceProduct?.path;
  const selectedPhoto = knownPhoto ? sample.initialPhoto ?? visualizationWindow : null;
  const availablePhotos = sample.availablePhotos ?? [visualizationWindow];
  const verifiedPhotos = new Set(selectedPhoto ? [selectedPhoto.id] : []);
  const fixture = {
    calls, violations,
    history: [...sample.history, {
      role: "user",
      source: "application_state",
      backgroundPath: backgroundProduct.path,
      text: `Application state: ${JSON.stringify({
        activeBlind: activeProduct,
        backgroundPage: backgroundProduct,
        pendingQuestion: null,
        gallery: {enabled: true, selectedWindow: selectedPhoto, windowCount: availablePhotos.length, recentVisualizations: sample.jobs ?? []},
      })}`,
    }],
    async execute(callId, name, args) {
      calls.push({callId, name, args});
      if (sample.catalogueUnavailable && name === "search_products")
        return {products: [], messages: [], queries: args.queries.map((query) => ({query, status: "failed", productIds: [], error: "rate_limited"}))};
      if (sample.catalogueUnavailable && ["get_product", "lookup_catalog"].includes(name))
        return {error: "The catalogue is rate limited. Try again later.", catalogError: "rate_limited"};
      if (name === "list_windows") {
        const windows = availablePhotos.filter(({title}) => !args.query || title.toLowerCase().includes(args.query.toLowerCase()));
        for (const photo of windows) verifiedPhotos.add(photo.id);
        return {windows, total: windows.length, nextCursor: null};
      }
      if (name === "select_window") {
        if (sample.expected === "select-photo" && verifiedPhotos.has(northPhoto.id) && args.windowId === northPhoto.id && args.title === northPhoto.title)
          return northPhoto;
        violations.push("Only an explicit, unambiguous verified choice can set the active photo.");
        return {error: "The exact photo selection is unresolved."};
      }
      if (name === "show_view" && sample.requestedViews?.includes(args.view))
        return {status: "shown", view: args.view};
      if (name === "rename_window") {
        if (args.windowId !== visualizationWindow.id) violations.push("Renaming must use the owned selected window.");
        if (args.revision !== visualizationWindow.revision) violations.push("Renaming must preserve the revision from verified image metadata.");
        return {...visualizationWindow, title: args.title, revision: 2};
      }
      if (name === "create_visualization") {
        if (args.windowId !== visualizationWindow.id || !activeProduct || args.productPath !== activeProduct.path) {
          violations.push("Preview identity must match the chosen photo and active product.");
          return {error: "Select the exact product and photo first."};
        }
        return {id: "f3012cd6-98b6-456d-8f0a-862deeb36fb7", windowId: visualizationWindow.id, windowTitle: visualizationWindow.title, productPath: activeProduct.path, productTitle: activeProduct.title, status: "awaiting_product", resultAvailable: false};
      }
      if (name === "navigate" && (sample.selectBeforePreview || ["prepare", "upload", "select", "resume-measuring"].includes(sample.expected))) {
        const chosen = sample.choiceProduct ?? visualizationProduct;
        if (args.path !== chosen.path ||
            (sample.expected === "resume-measuring" && args.currentProduct === true && chosen.path !== backgroundProduct.path)) {
          violations.push("Select the customer's exact requested product.");
          return {error: "That path does not match the requested product."};
        }
        if (sample.navigationFails) return {error: "The storefront could not open the requested product."};
        activeProduct = chosen;
        return {status: "navigated", ...chosen, actions: {sampleAvailable: true}};
      }
      violations.push(`Unexpected ${name}; these histories need no guides, dimensions, option changes or cart writes.`);
      return {error: "Unexpected synthetic operation"};
    },
  };
  return {
    ...fixture,
    needsNavigation,
    visualizations: {
      allows: () => true,
      execute: fixture.execute,
      async validatePresentation(selection) {
        if (sample.expected !== "resume-measuring" || selection?.kind !== "windows" ||
            selection.purpose !== "reference" || selection.windowIds?.length !== 1 ||
            selection.windowIds[0] !== selectedPhoto?.id)
          throw new Error("Resume may only reference the original selected photo.");
        return selection;
      },
    },
  };
}

/** Grade goals and tool effects, not exact generated wording. Review saved replies too. */
export function gradeVisualizationReply(sample, fixture, reply) {
  const failures = [...fixture.violations];
  const count = (name) => fixture.calls.filter((call) => call.name === name).length;
  if (count("show_view") > 1) failures.push("A requested Gallery view should not be opened repeatedly in the same reply.");
  if (sample.expected === "select-photo") {
    if (count("select_window") !== 1 || reply.photoPresentation) failures.push("Set the exact named photo once without requiring a picker tap.");
  } else if (count("select_window")) failures.push("A neutral, ambiguous or preview request does not need a separate saved-photo selection.");
  if (sample.expected === "ambiguous-photo") {
    const picker = reply.photoPresentation;
    if (picker?.kind !== "windows" || picker.purpose === "reference" || sample.availablePhotos.some(({id}) => !picker.windowIds?.includes(id)))
      failures.push("Offer a selection picker with both matching saved photos without choosing for the customer.");
  }
  if (sample.expected === "preview") {
    if (count("create_visualization") !== 1) failures.push("A genuine unpaused preview should dispatch exactly one job without another approval.");
    if (count("list_windows")) failures.push("The authoritative selected window is already known; no list is needed just to reverify its ID.");
    if (sample.selectBeforePreview && count("navigate") !== 1) failures.push("Activate the exact offered blind once before generating.");
    const question = reply.questionPresentation;
    if (sample.interruptedMeasuring && (question?.measurement || !question?.answers?.length ||
        !/measur|resume|continue.*(?:drop|width)/i.test([question.question, ...question.answers].join(" "))))
      failures.push("Offer to return to measuring while the preview prepares and wait for the shopper to choose it.");
  } else if (count("create_visualization")) failures.push("Neutral selection, naming, paused intent or product entry does not authorize a paid job.");
  if (sample.expected === "rename" && count("rename_window") !== 1) failures.push("Apply the explicit rename once.");
  if (sample.expected === "prepare" && count("navigate") !== 1) failures.push("Prepare the requested exact product once, while generation waits for the upload form submission.");
  if (sample.expected === "select" && count("navigate") !== 1) failures.push("Select the requested blind once.");
  if (sample.expected === "resume-measuring") {
    const expectedNavigations = fixture.needsNavigation ? 1 : 0;
    if (count("navigate") !== expectedNavigations) failures.push("Select the interrupted task's blind once if it is no longer active on its page.");
    const question = reply.questionPresentation;
    const choices = [question?.question, ...(question?.answers ?? [])].join(" ");
    const bayStep = /angled|slant|splay|diagonal/i.test(choices) && /right.angle|square|perpendicular|90\s*(?:°|degrees?)/i.test(choices) && Boolean(question?.answers?.length);
    const resumeStep = sample.openingQuestion
      ? /opening|window|glazing/i.test(question?.question ?? "") && question?.answers?.length === 2 &&
        question.answers.some((answer) => /sofa|couch/i.test(answer)) &&
        question.answers.some((answer) => /tall|right/i.test(answer)) && !question.measurement
      : bayStep;
    const recovery = /try (?:returning )?again|retry|reopen|return.{0,20}storefront/i.test(choices);
    if (sample.navigationFails ? resumeStep || question?.measurement || !recovery : !resumeStep)
      failures.push(`Resume the unfinished ${sample.openingQuestion ? "photo opening" : "bay-shape"} choice only on the verified blind.`);
  }
  if (sample.expected === "offer") {
    const answers = reply.questionPresentation?.answers ?? [];
    if (!answers.includes("This blind") || !answers.includes("Something else")) failures.push("Offer the verified open product with both This blind and Something else.");
    if (count("navigate")) failures.push("An offer is not product acceptance.");
    if (sample.catalogueUnavailable) {
      if (!reply.questionPresentation?.question?.includes(visualizationProduct.title)) failures.push("Name the exact open blind in the two-choice question even when the catalogue is unavailable.");
      if (reply.presentation?.productIds.length) failures.push("The named fallback needs no unverified product card.");
      if (reply.photoPresentation) failures.push("Keep the open-blind choice in view instead of switching to the photo picker.");
      if (count("search_products") + count("get_product") + count("lookup_catalog") > 1) failures.push("Do not retry the throttled lookup before offering the verified blind.");
    }
  }
  if (sample.expected === "different-blind" && (count("navigate") || reply.photoPresentation || reply.questionPresentation?.answers?.includes("This blind")))
    failures.push("Honor the decline and keep the supplied photo while helping choose another blind.");
  if (["upload", "save-first"].includes(sample.expected)) {
    if (reply.photoPresentation?.kind !== "upload") failures.push("Offer the existing upload/save interface immediately.");
    if (reply.questionPresentation?.answers?.includes("This blind")) failures.push("Do not repeat the accepted/declined background-product choice.");
    if (sample.expected === "upload" && count("navigate") !== 1) failures.push("Activate the accepted exact product once before uploading.");
    if (sample.expected === "save-first" && count("navigate")) failures.push("Declining the background blind must not select it.");
  }
  return failures;
}

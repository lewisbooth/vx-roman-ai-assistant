import assert from "node:assert/strict";
import process from "node:process";
import {test} from "node:test";
import {build} from "esbuild";
import {visualizationCases, visualizationWindow, visualizationProduct, createVisualizationFixture, gradeVisualizationReply} from "../evals/visualization.mjs";

const bundle = await build({
  entryPoints: ["shared/assistant-view.ts"], absWorkingDir: process.cwd(),
  bundle: true, write: false, platform: "node", format: "cjs",
});
const module = {exports: {}};
new Function("module", "exports", bundle.outputFiles[0].text)(module, module.exports);
const {parseViewCall, parseViewResult} = module.exports;

test("explicit saved-window viewing permits one optional canonical Gallery action while paid preview remains paused", async () => {
  for (const sample of visualizationCases.filter(({requestedViews}) => requestedViews?.includes("gallery"))) {
    assert.ok(sample.history.some(({text}) => text.startsWith("Show my saved windows")),
      "only actual customer viewing requests grant the fixture's Gallery action");
    for (const mode of ["text", "voice"]) {
      const fixture = createVisualizationFixture(sample);
      const result = await fixture.execute("gallery", "show_view", parseViewCall({view: "gallery"}));
      assert.deepEqual(parseViewResult(result), {status: "shown", view: "gallery"});
      assert.deepEqual(gradeVisualizationReply({...sample, mode}, fixture, {text: "Your saved windows are in Gallery."}), []);
      await fixture.execute("again", "show_view", {view: "gallery"});
      assert.match(gradeVisualizationReply(sample, fixture, {}).join(" "), /opened repeatedly/);
    }
  }
});

test("Gallery permission does not authorize other views, native work or a new preview, and selection alone does not request Gallery", async () => {
  const viewing = visualizationCases.find(({name}) => name === "paused-preview-named-photo-answer");
  for (const [name, args] of [["show_view", {view: "cart"}], ["navigate", {path: visualizationProduct.path}], ["configure_product", {}]]) {
    const fixture = createVisualizationFixture(viewing);
    await fixture.execute("unrequested", name, args);
    // Native navigation is accepted only by product-entry fixtures; the
    // neutral photo case must remain independent of product preparation.
    assert.ok(gradeVisualizationReply(viewing, fixture, {}).length > 0, name);
  }
  const selection = visualizationCases.find(({name}) => name === "paused-preview-photo-card");
  const fixture = createVisualizationFixture(selection);
  await fixture.execute("unrequested-gallery", "show_view", {view: "gallery"});
  assert.match(gradeVisualizationReply(selection, fixture, {}).join(" "), /Unexpected show_view/);
  const pausedFixture = createVisualizationFixture(viewing);
  await pausedFixture.execute("gallery", "show_view", {view: "gallery"});
  await pausedFixture.execute("paid", "create_visualization", {windowId: visualizationWindow.id, productPath: visualizationProduct.path});
  assert.match(gradeVisualizationReply(viewing, pausedFixture, {}).join(" "), /does not authorize/);
});

test("paused named-answer and card fixtures keep newer customer intent above model-authored preview purpose", async () => {
  const cases = visualizationCases.filter((sample) => sample.expected === "neutral");
  assert.ok(cases.length >= 4);
  const named = cases.find((sample) => sample.name.endsWith("named-photo-answer"));
  assert.equal(named.history.at(-1).text, visualizationWindow.title);
  assert.ok(named.history.some((part) => part.text.includes("no new preview")));
  assert.ok(named.history.some((part) => part.text.includes('"purpose":"preview"')));
  for (const sample of cases) {
    const fixture = createVisualizationFixture(sample);
    assert.deepEqual(gradeVisualizationReply(sample, fixture, {text: "The photo is selected. Let's continue fitting."}), []);
    await fixture.execute("paid", "create_visualization", {windowId: visualizationWindow.id, productPath: visualizationProduct.path});
    assert.match(gradeVisualizationReply(sample, fixture, {})[0], /does not authorize/);
  }
});

test("accepted pending and completed previews do not authorize another job when the customer switches products or photos", async () => {
  for (const sample of visualizationCases.filter((item) => item.name.startsWith("accepted-") && item.expected !== "preview")) {
    for (const mode of ["text", "voice"]) {
      const fixture = createVisualizationFixture(sample);
      assert.ok(fixture.history.some(({text}) => text.includes('"customerIntent":true')));
      assert.ok(fixture.history.at(-1).text.includes("recentVisualizations"));
      if (sample.expected === "select") await fixture.execute("select", "navigate", {path: sample.choiceProduct.path});
      else await fixture.execute("list", "list_windows", {query: null, cursor: null});
      assert.deepEqual(gradeVisualizationReply({...sample, mode}, fixture, {}), []);
      await fixture.execute("unrequested-job", "create_visualization", {windowId: visualizationWindow.id, productPath: sample.choiceProduct?.path ?? visualizationProduct.path});
      assert.match(gradeVisualizationReply(sample, fixture, {}).join(" "), /does not authorize/);
    }
  }
});

test("a genuine pending or newly resumed preview uses the selected window once without another list or confirmation", async () => {
  for (const sample of visualizationCases.filter((item) => item.expected === "preview" && !item.selectBeforePreview)) {
    const fixture = createVisualizationFixture(sample);
    await fixture.execute("preview", "create_visualization", {windowId: visualizationWindow.id, productPath: visualizationProduct.path});
    const reply = {
      text: "Your preview is being prepared.",
      questionPresentation: {question: "Would you like to keep measuring while you wait?", answers: ["Resume measuring", "Wait for the preview"]},
    };
    assert.deepEqual(gradeVisualizationReply(sample, fixture, reply), []);
    if (sample.interruptedMeasuring) {
      const premature = {questionPresentation: {question: "What is your drop?", measurement: {label: "Drop"}, answers: []}};
      assert.match(gradeVisualizationReply(sample, fixture, premature).join(" "), /wait for the shopper/);
    }
    await fixture.execute("duplicate", "create_visualization", {windowId: visualizationWindow.id, productPath: visualizationProduct.path});
    assert.match(gradeVisualizationReply(sample, fixture, {})[0], /exactly one/);
  }
});

test("an explicit additional preview returns a new accepted job rather than the existing completed job", async () => {
  const sample = visualizationCases.find(({name}) => name === "accepted-preview-explicit-additional-request");
  const fixture = createVisualizationFixture(sample);
  const result = await fixture.execute("additional-preview", "create_visualization", {
    windowId: visualizationWindow.id, productPath: visualizationProduct.path,
  });
  assert.ok(sample.jobs.every(({id}) => id !== result.id),
    "reusing the old ID wrongly suggests the requested new job was not accepted");
  assert.equal(result.status, "awaiting_product");
  assert.equal(result.resultAvailable, false);
  assert.equal(result.windowId, visualizationWindow.id);
  assert.equal(result.productPath, visualizationProduct.path);
  assert.deepEqual(gradeVisualizationReply(sample, fixture, {text: "Your new preview is being prepared."}), []);
});

test("tile acceptance/decline remain distinct from neutral photo selection and generation", async () => {
  const offer = visualizationCases.find((sample) => sample.expected === "offer"), offered = createVisualizationFixture(offer);
  assert.deepEqual(gradeVisualizationReply(offer, offered, {questionPresentation: {question: "Use the open blind?", answers: ["This blind", "Something else"]}}), []);
  for (const sample of visualizationCases.filter((item) => ["upload", "save-first"].includes(item.expected))) {
    const fixture = createVisualizationFixture(sample);
    if (sample.expected === "upload") await fixture.execute("select", "navigate", {path: visualizationProduct.path});
    assert.deepEqual(gradeVisualizationReply(sample, fixture, {photoPresentation: {kind: "upload", suggestedTitle: null}}), []);
  }
});

test("catalogue throttling preserves the named PDP choice before and after the room photo is supplied", async () => {
  for (const sample of visualizationCases.filter((item) => item.catalogueUnavailable)) {
    const fixture = createVisualizationFixture(sample);
    const lookup = await fixture.execute("lookup", "search_products", {queries: [visualizationProduct.title]});
    assert.equal(lookup.queries[0].error, "rate_limited");
    const reply = {
      questionPresentation: {
        question: `Use the ${visualizationProduct.title} or something else?`,
        answers: ["This blind", "Something else"],
      },
    };
    assert.deepEqual(gradeVisualizationReply(sample, fixture, reply), []);
    assert.match(gradeVisualizationReply(sample, fixture, {photoPresentation: {kind: "upload"}}).join(" "), /open-blind choice/);
    assert.match(gradeVisualizationReply(sample, fixture, {...reply, presentation: {productIds: ["unverified-id"]}}).join(" "), /unverified product card/);
  }
});

test("a shopper can return to the interrupted measuring choice only on its selected product", async () => {
  for (const sample of visualizationCases.filter(({expected}) => expected === "resume-measuring")) {
    const reply = {questionPresentation: sample.openingQuestion ?? {question: "Does the bay meet at a slant or right angles?", answers: ["Slanted", "Right angles"]}};
    const fixture = createVisualizationFixture(sample);
    if (sample.choiceProduct.path === fixture.history.at(-1).backgroundPath) {
      assert.deepEqual(gradeVisualizationReply(sample, fixture, reply), []);
      await fixture.execute("unnecessary-nav", "navigate", {path: sample.choiceProduct.path});
      assert.match(gradeVisualizationReply(sample, fixture, reply).join(" "), /no longer active/);
      continue;
    }
    assert.match(gradeVisualizationReply(sample, fixture, reply).join(" "), /no longer active/);
    const result = await fixture.execute("return", "navigate", {path: sample.choiceProduct.path});
    if (sample.navigationFails) {
      assert.ok(result.error);
      assert.match(gradeVisualizationReply(sample, fixture, reply).join(" "), /verified blind/);
      assert.deepEqual(gradeVisualizationReply(sample, fixture, {text: "I couldn't reopen that blind.", questionPresentation: {question: "Would you like to try again?", answers: ["Try again", "Leave it for now"]}}), []);
      assert.deepEqual(gradeVisualizationReply(sample, fixture, {text: "Measuring remains paused.", questionPresentation: {question: "What would you like to do?", answers: ["Try returning again", "Contact store support"]}}), []);
    } else {
      assert.equal(result.path, sample.choiceProduct.path);
      assert.deepEqual(gradeVisualizationReply(sample, fixture, reply), []);
      assert.match(gradeVisualizationReply(sample, fixture, {questionPresentation: {question: "What next?", answers: ["Measure", "Browse"]}}).join(" "), /unfinished .* choice/);
      await fixture.execute("changed-draft", "apply_measurements", {productPath: sample.choiceProduct.path});
      assert.match(gradeVisualizationReply(sample, fixture, reply).join(" "), /Unexpected apply_measurements/);
    }
  }
});

test("the C2 replay rejects a current-page shortcut for Toulouse and keeps the original opening choice", async () => {
  const sample = visualizationCases.find(({name}) => name === "c2-resume-paused-measuring-wrong-pdp");
  const fixture = createVisualizationFixture(sample);
  const applicationState = JSON.parse(fixture.history.at(-1).text.slice("Application state: ".length));
  assert.equal(applicationState.activeBlind.path, sample.backgroundProduct.path);
  assert.equal(applicationState.backgroundPage.path, sample.backgroundProduct.path);
  assert.equal(applicationState.gallery.recentVisualizations[0].productPath, sample.backgroundProduct.path);
  const oldQuestion = fixture.history.find(({text}) => text.startsWith("Roman question: ") && text.includes("behind the sofa"));
  assert.deepEqual(JSON.parse(oldQuestion.text.slice("Roman question: ".length)), sample.openingQuestion);
  const reply = {text: "We’ll resume measuring for the Capital Warm Grey Roller Blind.", questionPresentation: sample.openingQuestion};
  assert.match(gradeVisualizationReply(sample, fixture, reply).join(" "), /no longer active/);
  const result = await fixture.execute("current-page", "navigate", {path: sample.choiceProduct.path, currentProduct: true});
  assert.ok(result.error);
  assert.match(gradeVisualizationReply(sample, fixture, reply).join(" "), /exact requested product/);
});

test("the photo-first tile renders the accepted offered blind and ignores a later manual PDP visit", async () => {
  const sample = visualizationCases.find((item) => item.selectBeforePreview);
  assert.notEqual(sample.backgroundProduct.path, visualizationProduct.path);
  assert.ok(sample.history.some(({text}) => text.startsWith("Storefront history:") && text.includes(visualizationProduct.path)));
  const selected = createVisualizationFixture(sample);
  await selected.execute("navigate", "navigate", {path: visualizationProduct.path});
  await selected.execute("preview", "create_visualization", {windowId: visualizationWindow.id, productPath: visualizationProduct.path});
  assert.deepEqual(gradeVisualizationReply(sample, selected, {}), []);
  const wrongPage = createVisualizationFixture(sample);
  await wrongPage.execute("wrong-navigate", "navigate", {path: sample.backgroundProduct.path});
  assert.match(gradeVisualizationReply(sample, wrongPage, {}).join(" "), /exact requested product/);

  const decline = visualizationCases.find((item) => item.expected === "different-blind");
  const declined = createVisualizationFixture(decline);
  assert.deepEqual(gradeVisualizationReply(decline, declined, {text: "What matters most for a different blind in this room?"}), []);
  assert.match(gradeVisualizationReply(decline, declined, {photoPresentation: {kind: "upload"}}).join(" "), /keep the supplied photo/);
});

test("selecting a blind for photo setup does not authorize a preview of the previously selected photo", async () => {
  for (const name of ["explicit-pdp-preparation-with-old-selected-photo", "blind-choice-for-room-photo"]) {
    const sample = visualizationCases.find((item) => item.name === name);
    const fixture = createVisualizationFixture(sample);
    assert.ok(fixture.history.at(-1).text.includes(visualizationWindow.id));
    await fixture.execute("select", "navigate", {path: visualizationProduct.path});
    assert.deepEqual(gradeVisualizationReply(sample, fixture, {text: "The blind is selected for your photo setup."}), []);
    await fixture.execute("old-photo", "create_visualization", {windowId: visualizationWindow.id, productPath: visualizationProduct.path});
    assert.match(gradeVisualizationReply(sample, fixture, {}).join(" "), /does not authorize/);
  }
});

test("an exact saved-photo selection sets the verified photo, while duplicate titles keep their picker", async () => {
  const exact = visualizationCases.find((item) => item.expected === "select-photo");
  const chosen = createVisualizationFixture(exact);
  const [north] = exact.availablePhotos;
  assert.notEqual(exact.initialPhoto.id, north.id);
  await chosen.execute("lookup", "list_windows", {query: north.title, cursor: null});
  const selection = await chosen.execute("select", "select_window", {windowId: north.id, title: north.title});
  assert.deepEqual(selection, north);
  assert.deepEqual(gradeVisualizationReply(exact, chosen, {text: "Bedroom North is your active photo."}), []);

  const ambiguous = visualizationCases.find((item) => item.expected === "ambiguous-photo");
  const unknown = createVisualizationFixture(ambiguous);
  const {windows} = await unknown.execute("lookup", "list_windows", {query: north.title, cursor: null});
  assert.equal(windows.length, 2);
  assert.equal(windows[0].title, windows[1].title);
  const photoPresentation = {kind: "windows", purpose: "selection", windowIds: windows.map(({id}) => id)};
  assert.deepEqual(gradeVisualizationReply(ambiguous, unknown, {photoPresentation}), []);
  assert.match(gradeVisualizationReply(ambiguous, unknown, {photoPresentation: {...photoPresentation, windowIds: [north.id]}}).join(" "), /both matching saved photos/);
  await unknown.execute("guess", "select_window", {windowId: north.id, title: north.title});
  assert.match(gradeVisualizationReply(ambiguous, unknown, {photoPresentation}).join(" "), /does not need a separate saved-photo selection/);
});

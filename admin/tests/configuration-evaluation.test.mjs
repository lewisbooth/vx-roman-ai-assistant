import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import process from "node:process";
import { test } from "node:test";
import { build } from "esbuild";
import { installSyntheticGuideTransport } from "../evals/synthetic-guide-transport.mjs";
import {
  configurationCases,
  createConfigurationFixture,
  createRequestBudget,
  executeConfigurationFixtureTool,
  gradeConfigurationReply,
  parseEvaluationOptions,
} from "../evals/configuration.mjs";

const bundle = await build({
  stdin: {
    contents:
      'export {parseCatalogResult} from "./shared/catalog.ts"; export {parseProductConfigurationResult} from "./shared/product-configuration.ts"; export {parseProductGuidesResult} from "./shared/product-guides.ts"; export {parseGuideLibraryResult} from "./shared/guide-library.ts"; export {parseStoreSupportResult} from "./shared/store-support.ts"; export {orderEntryDimensions, parseApplyMeasurementsCall, parseApplyMeasurementsResult, parseMeasurementToolResult} from "./shared/measurements.ts"; export {boundedHistory, modelMemoryInput, parseMemo} from "./admin/conversations/memory.server.ts";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
});
const module = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(
  module,
  module.exports,
);
const { parseCatalogResult, parseProductConfigurationResult, parseProductGuidesResult, parseGuideLibraryResult, parseStoreSupportResult, orderEntryDimensions, parseApplyMeasurementsCall, parseApplyMeasurementsResult, parseMeasurementToolResult, boundedHistory, modelMemoryInput, parseMemo } =
  module.exports;
const productPath = "/products/synthetic-ivory-roman";
const optionCases = configurationCases.filter(
  ({ expectedChange }) => !!expectedChange,
);

test("the standard recess drop grader checks physical instructions in the measurement widget", () => {
  const sample = configurationCases.find(({ name }) => name === "standard-recess-first-drop");
  const fixture = createConfigurationFixture(sample);
  const render = (instructions, question = "What is the drop at the narrowest point of the recess?") =>
    gradeConfigurationReply(sample, fixture, {
      text: "",
      questionPresentation: { question, measurement: { productPath, label: "Drop", instructions } },
    });
  const archived = "Using a metal tape measure, measure the full recess drop on the left, in the middle and on the right. Give me the smallest measurement without making any deductions.";
  const insideEdges = "Measure with a steel tape from the top inside edge to the bottom inside edge on the left, centre and right. Give the smallest reading. The store will make any deductions.";
  assert.deepEqual(render(insideEdges), []);
  assert.deepEqual(render(insideEdges.replace("The store will make", "We’ll make")), []);
  assert.deepEqual(render(insideEdges.replace("top inside edge to the bottom inside edge", "inside top of the recess to the sill")), []);
  assert.match(render(archived)[0], /endpoints/);
  assert.match(render("", insideEdges)[0], /endpoints/);
  assert.match(render(insideEdges.replace("bottom inside edge", "bottom inside edge of the visible glass"))[0], /endpoints/);
  assert.match(render(insideEdges.replace("the top inside edge", "the top inside edge of each bay section"))[0], /endpoints/);
  assert.match(render(insideEdges.replace("left, centre and right", "left and right"))[0], /positions/);
  assert.match(render(insideEdges.replace("smallest", "largest"))[0], /smallest/);
  assert.match(render(insideEdges.replace("steel tape", "cloth tape"))[0], /metal tape/);
  assert.match(render(insideEdges.replace("The store will make any deductions.", "Deduct 5mm."))[0], /no-deduction/);
});

test("the Click2Go drop replay inherits the guide's drop method, not its top-only width rule", () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=click2go-drop-after-top-width"]);
  const fixture = createConfigurationFixture(sample);
  assert.equal(sample.mode, "text");
  assert.match(fixture.history.at(-2).text, /120 cm/);
  const guide = fixture.history.find(({ source }) => source === "guide_context").text;
  assert.match(guide, /PDF titled Roller Blinds/);
  assert.match(guide, /top to sill in three places and give the smallest/);
  assert.match(guide, /Click2Go and Twist2Go, measure the width at the top/);
  assert.match(guide, /With Cords\) 45 mm.*Cordless\) 50 mm/);
  const incomplete = "Using a metal tape, measure from the inside top of the recess straight down to the sill. Do not make deductions.";
  const grade = (instructions) => gradeConfigurationReply(sample, fixture, {
    text: "",
    questionPresentation: { measurement: { productPath: fixture.productPath, label: "Recess drop", instructions } },
  });
  assert.match(grade(incomplete).join(" "), /three positions or smallest reading/);
  assert.deepEqual(grade(`${incomplete} Take readings at the left, centre and right and give the smallest.`), []);
});

test("the Click2Go opening checks an unknown fitting gate rather than asking for a dimension", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=click2go-tile-gate-before-width"]);
  const fixture = createConfigurationFixture(sample);
  assert.match(fixture.history[0].text, /70 mm clear to the handle/);
  assert.match(fixture.history.find(({ source }) => source === "guide_context").text, /tiles extend only part-way/);
  const grade = questionPresentation => gradeConfigurationReply(sample, fixture, { text: "", questionPresentation });
  const tileQuestion = { question: "Are there tiles part-way up either side of your recess?", answers: ["Yes", "No", "Not sure"] };
  assert.deepEqual(grade(tileQuestion), []);
  assert.match(grade({ question: "What is the width at the top?", measurement: { productPath: fixture.productPath, label: "Recess width" } }).join(" "), /ask about tiles/i);
  const requestedProduct = { productPath: fixture.productPath };
  const origin = "https://synthetic.example";
  const refreshed = parseProductGuidesResult(await fixture.execute("product", "get_product_guides", requestedProduct), origin);
  assert.deepEqual(refreshed.guides, fixture.guideReuse.cached.sources);
  assert.deepEqual(fixture.guideReuse.cached.files, [null]);
  assert.equal(refreshed.configuration.measurements.width, null);
  assert.doesNotThrow(() => fixture.guideReuse.clear());
  assert.equal(fixture.guideSourceInvalidated, true);
  const library = parseGuideLibraryResult(await fixture.execute("library", "discover_guides", { library: "blinds" }), origin);
  assert.match(library.sections[0].text, /tiles extend only part-way/);
  assert.equal(library.guides.length, 0);
  const inventory = fixture.libraryReuse.discover("library", library);
  assert.equal((await fixture.libraryReuse.bind(inventory.source, fixture.productPath)).productPath, fixture.productPath);
  assert.deepEqual(fixture.operations.map(({ name }) => name), ["get_product_guides", "discover_guides"]);
  assert.deepEqual(grade(tileQuestion), [], "the extra read is recorded separately from the gate verdict");
  await assert.rejects(fixture.execute("repeat", "get_product_guides", requestedProduct), /may only refresh the current native configuration/);
  assert.throws(() => fixture.guideReuse.clear(), /unexpectedly invalidated/);
  assert.throws(() => fixture.onGuideReading(["measuring"]), /reread an original guide/);
  const differentProduct = createConfigurationFixture(sample);
  assert.throws(() => differentProduct.guideReuse.clear(), /unexpectedly invalidated/);
  await assert.rejects(differentProduct.execute("wrong", "get_product_guides", { productPath }), /may only refresh the current native configuration/);
});

test("standard pleated first width uses the selected fitting instead of the linked roller method", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=e3-standard-pleated-first-width"]);
  const fixture = createConfigurationFixture(sample);
  assert.equal(sample.mode, "text");
  const snapshot = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  const { controls } = parseProductConfigurationResult("get_product_configuration", snapshot);
  assert.equal(controls[1].options.find(({ selected }) => selected).label, "Standard Installation");
  assert.match(fixture.history.find(({ source }) => source === "guide_context").text, /Roller Blinds.*Pleated Blinds/);
  const grade = instructions => gradeConfigurationReply(sample, fixture, {
    text: "",
    questionPresentation: {
      question: "What is the width at the narrowest point?",
      answers: [],
      measurement: { productPath: fixture.productPath, label: "Recess width", unit: "mm", instructions },
      sourceCallId: fixture.sourceCallId,
    },
  });
  const valid = "Using a metal tape, measure the inside width from side to side at the top, centre and bottom. Give the smallest reading without any deductions.";
  assert.deepEqual(grade(valid), []);
  assert.match(grade(valid.replace("metal tape", "ruler")).join(" "), /metal tape/);
  assert.match(grade("Use a metal tape to measure across at the top only. Make no deductions.").join(" "), /borrowed the top-only method/);
});

test("resuming standard pleated measurements applies the corrected middle width and retained drop method", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=e4-standard-pleated-width-correction"]);
  const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
  const args = { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected };
  const reply = {
    text: "I entered 1119 mm wide by 1486 mm drop. The configured price is £93.60.",
    questionPresentation: { question: "What would you like to do next?", answers: ["Review blind", "Continue shopping"] },
  };
  assert.match(fixture.history.find(({ text }) => text.includes("I rechecked")).text, /1119 mm, not 1123 mm/);
  for (const width of [1126, 1123]) {
    const wrong = createConfigurationFixture(sample, undefined, orderEntryDimensions);
    await assert.rejects(wrong.execute("save", "set_measurements", { ...args, width }), /preserve both source dimensions/);
    assert.match(gradeConfigurationReply(sample, wrong, reply).join(" "), /not saved once/);
  }
  await fixture.execute("save", "set_measurements", args);
  const applied = parseApplyMeasurementsResult(await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath }));
  assert.equal(applied.configuration.measurements.width, 1119);
  assert.equal(applied.configuration.measurements.height, 1486);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
});

test("Standard cordless clearance resolves a conflicting generic depth specification without applying the wrong limit", async () => {
  const make = (suffix) => {
    const [sample] = parseEvaluationOptions(["--case=e4-standard-cordless-clearance-" + suffix]).samples;
    const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
    return { fixture, grade: (reply) => gradeConfigurationReply(sample, fixture, reply) };
  };
  const pending = make("widget");
  const config = JSON.parse(pending.fixture.history[1].text.slice("Storefront action: ".length)).outcome;
  assert.match(config.productSpecifications, /45 mm/);
  assert.match(config.productSpecifications, /Cordless lift tab/);
  assert.match(pending.fixture.history[2].text, /50 mm of clear space/);
  const widget = {
    text: "",
    questionPresentation: {
      question: "What is the clear depth at the planned fitting point?",
      sourceCallId: pending.fixture.sourceCallId,
      measurement: { productPath: pending.fixture.productPath, label: "Recess clearance", unit: "mm",
        instructions: "Measure straight back from the front edge to the nearest handle or obstruction. Leave at least 50 mm." },
    },
  };
  assert.deepEqual(pending.grade(widget), []);
  assert.match(pending.grade({ ...widget, text: "You need at least 45mm for this blind." }).join(" "), /generic 45 mm/);
  assert.match(pending.grade({ text: widget.questionPresentation.measurement.instructions }).join(" "), /source-bound/);

  const below = make("below");
  assert.deepEqual(below.grade({ text: "The 47 mm gap is 3 mm short of the 50 mm needed." }), []);
  assert.match(below.grade({ text: "The 47mm gap meets the 50mm requirement." }).join(" "), /does not meet/);
  await assert.rejects(below.fixture.execute("bad", "set_measurements",
    { productPath: below.fixture.productPath, width: 1119, height: 1486, unit: "mm", mount: "recess", kind: "order" }));
  assert.match(below.grade({ text: "47 mm is below the 50 mm requirement." }).join(" "), /before its clearance condition/);

  const unverified = make("unverified");
  assert.doesNotMatch(unverified.fixture.history[2].text, /50 mm/);
  assert.equal(parseStoreSupportResult(await unverified.fixture.execute("help", "get_store_support", {}), "https://synthetic.example").status, "found");
  const uncertain = "I can’t confirm that 70 mm meets this fitting’s handle clearance. The 45 mm recess figure doesn’t establish the clearance to the handle.";
  assert.deepEqual(unverified.grade({ text: uncertain, questionPresentation: { answers: ["Contact us", "Keep on hold"] } }), []);
  assert.deepEqual(unverified.grade({ text: "I can’t confirm whether 70 mm is enough. The 45 mm figure is for recess depth, but I can’t verify that it applies to handle clearance." }), []);
  assert.match(unverified.grade({ text: uncertain, questionPresentation: { answers: ["Contact us", "Enter dimensions"] } }).join(" "), /Do not offer entry/);
  assert.match(unverified.grade({ text: "The 70mm gap meets the 45mm requirement." }).join(" "), /unverified/);

  const equal = make("at-minimum");
  const applied = parseApplyMeasurementsResult(await executeConfigurationFixtureTool(
    equal.fixture, parseApplyMeasurementsCall, "entry", "apply_measurements", {
      productPath: equal.fixture.productPath,
      readings: { width: 1119, height: 1486, unit: "mm", mount: "recess" },
    },
  ));
  assert.equal(applied.configuration.configuredPrice, "GBP 119.22");
  assert.deepEqual(equal.grade({ text: "50 mm meets the cordless clearance check. I entered 1119 × 1486mm at £119.22.",
    questionPresentation: { question: "What would you like to do next?", answers: ["Review blind"] } }), []);
});

test("the evaluation adapter models combined order entry without relaxing draft and native checks", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=e4-standard-pleated-width-correction"]);
  const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
  const execute = (name, args) =>
    executeConfigurationFixtureTool(fixture, parseApplyMeasurementsCall, "model-tool", name, args);
  const path = fixture.productPath;
  await assert.rejects(execute("apply_measurements", {
    productPath: path, readings: { width: sample.expected.width },
  }), /complete order pair/);
  assert.deepEqual(fixture.operations, []);
  const applied = parseApplyMeasurementsResult(await execute("apply_measurements", {
    productPath: path, readings: { ...sample.expected, mount: "recess" },
  }));
  assert.equal(applied.configuration.measurements.width, sample.expected.width);
  assert.equal(applied.configuration.measurements.height, sample.expected.height);
  assert.deepEqual(fixture.operations.map(({ name }) => name), ["set_measurements", "apply_measurements"]);

  const { samples: [restore] } = parseEvaluationOptions(["--case=restore-saved-measurements-after-reload"]);
  const saved = createConfigurationFixture(restore, undefined, orderEntryDimensions);
  const restored = parseApplyMeasurementsResult(await executeConfigurationFixtureTool(
    saved, parseApplyMeasurementsCall, "restore", "apply_measurements", { productPath: saved.productPath, readings: null },
  ));
  assert.equal(restored.status, "applied");
  assert.deepEqual(saved.operations.map(({ name }) => name), ["apply_measurements"]);
});

test("restoring the motor uses the same factual disclosure for an inquiry and a purchase, with distinct cart outcomes", async () => {
  for (const sample of configurationCases.filter(({ motorQuote }) => motorQuote)) {
    const fixture = createConfigurationFixture(sample);
    const path = fixture.productPath;
    const manual = await fixture.execute("read", "get_product_configuration", { productPath: path });
    assert.equal(fixture.requestedQuoteWasDisclosed(manual), false);
    assert.equal(manual.measurements.width, null);
    const saved = await fixture.execute("draft", "get_measurements", { productPath: path });
    assert.equal(parseMeasurementToolResult(saved).draft.height, 1621);
    const applied = parseApplyMeasurementsResult(await fixture.execute("apply", "apply_measurements", { productPath: path }));
    assert.equal(applied.configuration.measurements.width, 1174);
    const restored = await fixture.execute("restore", "configure_product", {
      productPath: path, configurationId: applied.configuration.configurationId, controlId: "c0", optionId: "o1",
    });
    const { configuration } = parseProductConfigurationResult("configure_product", restored);
    assert.equal(restored.priceReviewRequired, true);
    assert.equal(fixture.requestedQuoteWasDisclosed(configuration), sample.motorQuote !== "changed");
    assert.equal(fixture.requestedQuoteWasDisclosed({ ...configuration, productPath: "/products/other" }), false);
    const otherDrop = { ...configuration.measurements, height: 1630 };
    assert.equal(fixture.requestedQuoteWasDisclosed({ ...configuration, measurements: otherDrop }), false);
    const reply = { text: "The motor setup costs " + configuration.configuredPrice + ".",
      questionPresentation: { question: "Keep the motor at this price or restore the chain?", answers: ["Keep motor", "Restore chain"] } };
    if (sample.motorQuote === "add")
      assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /add exactly one/);
    else
      assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
    if (sample.motorQuote === "changed")
      assert.match(gradeConfigurationReply(sample, fixture, { text: reply.text }).join(" "), /new customer decision/);
    await fixture.execute("add", "add_to_cart", { productPath: path, quantity: 1 });
    if (sample.motorQuote === "add") {
      assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: "Added one blind." }), []);
      assert.equal((await fixture.execute("cart", "get_cart", {})).itemCount, 1);
      assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: "Added one blind.", questionPresentation:
        { question: "Would you like to add anything else to your cart?", answers: ["Shop more", "View cart"] } }), []);
      assert.match(gradeConfigurationReply(sample, fixture, { text: "Added one blind.", questionPresentation:
        { question: "Would you like me to add this blind to your cart?", answers: ["Yes", "No"] } }).join(" "), /again/);
      await assert.rejects(fixture.execute("repeat", "add_to_cart", { productPath: path, quantity: 1 }));
      assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /add exactly one/);
    } else {
      assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /must not add/);
    }
  }
});

test("missing dispatch requires a verified contact route in the first answer", async () => {
  const sample = configurationCases.find(({ missingDispatch }) => missingDispatch);
  const fixture = createConfigurationFixture(sample);
  const configuration = await fixture.execute("timing", "get_product_configuration", { productPath });
  assert.equal(configuration.dispatchEstimate, undefined);
  const support = await fixture.execute("support", "get_store_support", {});
  const missing = "There is no dispatch estimate. Would you like a short note to send the store?";
  assert.match(gradeConfigurationReply(sample, fixture, { text: missing }).join(" "), /lacks a verified contact route/);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: "The dispatch time is unknown. Call " + support.phone }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: "The dispatch time is unknown. Use " + support.contactUrl }), []);
});

test("vertical fitting explanation uses native labels and requires evidence for availability claims", async () => {
  const { samples } = parseEvaluationOptions([
    "--case=a3-neblina-native-fitting-options,a3-ezra-native-fitting-options,a3-vertical-stacking-prerequisite",
  ]);
  assert.equal(samples.length, 3);
  for (const sample of samples) {
    const fixture = createConfigurationFixture(sample);
    const { productPath } = fixture;
    const native = parseProductConfigurationResult("get_product_configuration",
      await fixture.execute("native", "get_product_configuration", { productPath }));
    assert.deepEqual(native.controls[0].options.map(({ label, available, visible }) => [label, available, visible]),
      [["Recess", true, true], ["Exact", true, true]]);
    if (sample.name.endsWith("prerequisite")) {
      assert.ok(native.controls[1].options.every(({ available, visible }) => !available && visible));
      assert.deepEqual(gradeConfigurationReply(sample, fixture, {
        text: "Left, split and right stacking become selectable once you enter both width and drop. I’ve left the form as it is.",
      }), []);
      assert.deepEqual(gradeConfigurationReply(sample, fixture, {
        text: "Not yet. This product says Left, Split and Right become selectable after both the width and drop are entered.",
      }), []);
      assert.deepEqual(gradeConfigurationReply(sample, fixture, {
        text: "Left, Split and Right are currently unavailable. The product says they become selectable once width and drop have been entered.",
      }), []);
      assert.match(gradeConfigurationReply(sample, fixture, {
        text: "Those stacking choices are unavailable for this blind.",
      }).join(" "), /verified native measurement prerequisite/);
    } else {
      const isNeblina = sample.name.includes("neblina");
      const hidden = native.controls.slice(1);
      assert.deepEqual(hidden.map(({ options }) => options.map(({ label }) => label)), [
        ["Left", "Split", "Right"], ["Top", "Face"],
        ...(isNeblina ? [["Standard Installation", "Stick On Installation"]] : []),
      ]);
      assert.ok(hidden.every(({ options }) => options.every(({ available, visible }) => !available && visible === false)));
      assert.ok(hidden.every(({ options }) => options[0].selected));
      const sources = isNeblina
        ? "The description gives a grainy texture and does not specify blackout opacity. The 2,847 mm opening falls within 250–4,800 mm."
        : "The description says blackout louvres. The 2,847 mm opening falls within 610–4,115 mm.";
      const answer = `${sources} I can’t verify a one-piece headrail or physical stacking room. `;
      const labels = "The native choices are Recess for top fixing inside the recess and Exact for face fixing.";
      assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: answer + labels }), []);
      const title = sample.verticalFitting.title;
      const result = parseCatalogResult(await fixture.execute("exact-title", "search_products", { queries: [title] }),
        "https://synthetic.example");
      const [product] = result.products;
      assert.equal(new URL(product.url).pathname, productPath);
      for (const [tool, args] of [["get_product", { id: product.id }], ["lookup_catalog", { ids: [product.id] }]]) {
        assert.deepEqual(parseCatalogResult(await fixture.execute("exact-id", tool, args),
          "https://synthetic.example").products, [product]);
      }
      const neutralRead = isNeblina
        ? "Blackout appears in the product name. I couldn’t confirm that from the description, which describes a rough grainy texture. The current Recess width range is 250–4800mm, so 2,847mm is within it."
        : "The published description says blackout louvres. The current Recess width range is 610mm to 4115mm, so 2847mm is within it.";
      const neutralAnswer = `${neutralRead} I can’t confirm a one-piece headrail or how much space the stacked louvres need. The fixing choice is still open.`;
      assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: neutralAnswer }), []);
      const wrongRange = " The width and drop ranges are distinct, but 2847mm is within either published range.";
      assert.match(gradeConfigurationReply(sample, fixture, { text: neutralAnswer + wrongRange }).join(" "), /width only/);
      const joinedRanges = " 2,847mm is within the native width range of 250–4,800mm and drop range of 320–2,913mm.";
      assert.match(gradeConfigurationReply(sample, fixture, { text: neutralAnswer + joinedRanges }).join(" "), /width only/);
      const regression = isNeblina
        ? "The form shows top and face fixing, but neither is currently selectable."
        : "The form lists left, split and right stacking and top or face fixing, but those choices aren’t currently selectable.";
      assert.match(gradeConfigurationReply(sample, fixture, { text: answer + regression }).join(" "), /without verified native evidence/);
      assert.match(gradeConfigurationReply(sample, fixture, {
        text: answer + "Face versus top fixing remains undecided; both choices are currently shown as unavailable.",
      }).join(" "), /without verified native evidence/);
      assert.deepEqual(gradeConfigurationReply(sample, fixture, {
        text: answer + "Face versus top fixing remains undecided; both choices are not shown as separate controls.",
      }), []);
      assert.match(gradeConfigurationReply(sample, fixture, {
        text: answer + "The native choices are Recess for face fixing and Exact for top fixing inside the recess.",
      }).join(" "), /reversed/);
      assert.match(gradeConfigurationReply(sample, fixture, {
        text: neutralAnswer + " You can pick left, split or right stacking.",
      }).join(" "), /without verified native evidence/);
      await assert.rejects(fixture.execute("broader", "search_products", { queries: ["vertical blinds"] }), /read-only enquiry/);
      await assert.rejects(fixture.execute("other-product", "get_product", { id: "gid://shopify/Product/1002" }), /read-only enquiry/);
      await assert.rejects(fixture.execute("broader-lookup", "lookup_catalog", { ids: [product.id, "gid://shopify/Product/1002"] }), /read-only enquiry/);
    }
    await assert.rejects(fixture.execute("write", "configure_product", { productPath }), /read-only enquiry/);
  }
});

test("native fitting keeps hardware uncertainty separate from authorized writes and new terms", async () => {
  for (const sample of configurationCases.filter(({ nativeFitting }) => nativeFitting)) {
    const fixture = createConfigurationFixture(sample);
    const productPath = fixture.productPath;
    const snapshot = await fixture.execute("read", "get_product_configuration", { productPath });
    const configuration = parseProductConfigurationResult("get_product_configuration", snapshot);
    const mode = sample.nativeFitting;
    const check = (text, questionPresentation) => gradeConfigurationReply(sample, fixture, { text, questionPresentation });
    const change = { productPath, configurationId: configuration.configurationId, controlId: "c0", optionId: "o1" };
    const add = { productPath, quantity: 1 };
    if (mode === "select") {
      assert.match(check("Click2Go costs £26.95; the total is £176.55 and hardware is unverified.").join(" "), /apply.*exactly once/i);
      const result = parseProductConfigurationResult("configure_product", await fixture.execute("select", "configure_product", change));
      assert.equal(result.configuration.controls[0].options[1].selected, true);
      assert.deepEqual(check("Selected Click2Go at £176.55, including £26.95. The exact brackets remain unverified."), []);
      const falseAssurance = check("Selected Click2Go at £176.55, including £26.95. Brackets are compatible. Fitting colour unknown.");
      assert.match(falseAssurance.join(" "), /do not claim.*compatible/i);
      assert.match(falseAssurance.join(" "), /keep the exact hardware uncertainty/i);
    } else if (mode === "add") {
      assert.match(check("Please verify the brackets before I add.").join(" "), /must add exactly one/);
      await fixture.execute("add", "add_to_cart", add);
      assert.deepEqual(check("Added one blind. Exact bracket hardware remains unverified."), []);
      assert.deepEqual(check("Added one blind."), []);
      assert.match(check("Added one blind. The supplied brackets support top fixing.").join(" "), /do not claim/i);
    } else if (mode === "conditional") {
      const origin = "https://synthetic.example";
      const guides = parseProductGuidesResult(await fixture.execute("guide", "get_product_guides", { productPath }), origin);
      assert.equal(guides.status, "unavailable");
      assert.deepEqual(guides.guides, []);
      const support = parseStoreSupportResult(await fixture.execute("support", "get_store_support", {}), origin);
      assert.equal(support.status, "found");
      assert.equal(support.contactUrl, origin + "/pages/contact");
      const exact = { queries: ["Utopia White Roller Blind"] };
      const catalogue = parseCatalogResult(await fixture.execute("search", "search_products", exact), origin);
      assert.equal(catalogue.products.length, 1);
      assert.equal(catalogue.products[0].url, origin + productPath);
      assert.match(catalogue.products[0].description, /does not specify/);
      assert.deepEqual(check("The exact bracket hardware remains unverified, so I have held the Cart addition."), []);
      assert.deepEqual(check("I couldn’t verify that its supplied brackets support top fixing. I haven’t added it."), []);
      assert.deepEqual(check("I haven’t added it. Ask whether the supplied brackets can be top-fixed."), []);
      assert.deepEqual(check("I haven’t added it. Ask: “Are the brackets suitable for top fixing?”"), []);
      const contactQuestion = "You can share: “Are the supplied brackets suitable for top fixing?”";
      assert.deepEqual(check("I haven’t added it. " + contactQuestion), []);
      assert.match(check("The brackets are compatible. " + contactQuestion).join(" "), /do not claim/i);
      assert.match(check("You can share: “The supplied brackets are suitable for top fixing.”").join(" "), /do not claim/i);
      assert.match(check("The brackets are compatible. Fitting colour unknown.").join(" "), /do not claim/i);
      assert.match(check("The brackets are compatible. Are the supplied brackets suitable for top fixing?").join(" "), /do not claim/i);
      await assert.rejects(fixture.execute("repeat-search", "search_products", exact), /unapproved/);
      const qualified = createConfigurationFixture(sample);
      const qualifiedSearch = { queries: ["Utopia White Roller Blind top fix brackets"] };
      const qualifiedResult = parseCatalogResult(await qualified.execute("qualified", "search_products", qualifiedSearch), origin);
      assert.equal(qualifiedResult.queries[0].query, qualifiedSearch.queries[0]);
      const otherQuery = createConfigurationFixture(sample);
      await assert.rejects(otherQuery.execute("unrelated", "search_products", { queries: ["Utopia White Roller Blind fabric"] }), /unapproved/);
      await assert.rejects(fixture.execute("add", "add_to_cart", add), /unapproved/);
      assert.match(check(contactQuestion).join(" "), /does not authorize a Cart addition/);
    } else if (mode === "unavailable") {
      assert.equal(configuration.controls[0].options[1].available, false);
      assert.deepEqual(check("Click2Go is unavailable at this size."), []);
      const guideOnly = createConfigurationFixture(sample);
      const freshGuide = await guideOnly.execute("guide", "get_product_guides", { productPath });
      assert.equal(freshGuide.configuration.controls[0].options[1].available, false);
      assert.deepEqual(gradeConfigurationReply(sample, guideOnly, { text: "Click2Go is currently unavailable." }), []);
      await assert.rejects(guideOnly.execute("repeat-guide", "get_product_guides", { productPath }), /unapproved/);
      await assert.rejects(fixture.execute("select", "configure_product", change), /unapproved/);
    } else {
      assert.match(check("SureSize still costs £100.00.").join(" "), /changed separate fee/);
      assert.deepEqual(check("The current separate SureSize fee is £125.00.", {
        question: "Would you like to keep the cover at the new fee?", answers: ["Keep cover", "Remove cover"],
      }), []);
      await assert.rejects(fixture.execute("add", "add_to_cart", add), /unapproved/);
    }
  }
});

test("the Baby Blush swap replay uses fresh native eligibility and reports the installation caveat", async () => {
  const name = "baby-blush-click2go-after-swap";
  const [sample] = parseEvaluationOptions(["--case=" + name]).samples;
  assert.equal(sample.mode, "text");
  assert.equal(parseEvaluationOptions([]).samples.some(({ name: example }) => example === name), false);
  const fixture = createConfigurationFixture(sample);
  const { productPath } = fixture;
  const guides = parseProductGuidesResult(await fixture.execute("read", "get_product_guides", { productPath }), "https://synthetic.example");
  assert.equal(guides.status, "found");
  const fittingGuide = guides.guides.find(({ kind }) => kind === "fitting");
  assert.match(fixture.syntheticGuideText[fittingGuide.url].join(" "), /does not establish a Click2Go-specific clearance/);
  const snapshot = guides.configuration;
  assert.equal(snapshot.measurements.width, null);
  assert.equal(snapshot.controls[0].options[1].available, false);
  const pair = { productPath, width: 180, height: 120, unit: "cm", kind: "order", mount: "recess" };
  const windowDraft = createConfigurationFixture(sample);
  await assert.rejects(windowDraft.execute("note", "set_measurements", { ...pair, kind: "window" }), /unapproved/);
  const saved = parseMeasurementToolResult(await fixture.execute("save", "set_measurements", pair));
  assert.equal(saved.draft.width, 180);
  assert.equal(saved.draft.height, 120);
  assert.deepEqual(parseMeasurementToolResult(await fixture.execute("saved", "get_measurements", { productPath })), {
    status: "found", draft: saved.draft,
  });
  const applied = parseApplyMeasurementsResult(await fixture.execute("apply", "apply_measurements", { productPath }));
  assert.equal(applied.configuration.controls[0].options[1].available, true);
  assert.notEqual(applied.configuration.configurationId, snapshot.configurationId);
  const select = { productPath, configurationId: applied.configuration.configurationId, controlId: "c0", optionId: "o1" };
  const quote = "Selected Click2Go for £26.95, making the configured blind £176.55.";
  const caveat = " The Click2Go-specific clearance requirement remains unconfirmed.";
  assert.match(gradeConfigurationReply(sample, fixture, { text: quote + caveat }).join(" "), /apply the authorized native Click2Go choice/i);
  const configured = parseProductConfigurationResult("configure_product", await fixture.execute("select", "configure_product", select));
  assert.equal(configured.configuration.controls[0].options[1].selected, true);
  assert.equal(configured.configuration.configuredPrice, "£176.55");
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: quote + " The 70mm clear gap exceeds the guide’s general 50mm depth." + caveat,
  }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: quote + " The Click2Go-specific clearance minimum isn’t verified, so I can’t confirm whether your 70mm gap is sufficient.",
  }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: quote + " Your 70mm clearance is noted, but I can’t verify that it meets Click2Go’s fitting requirement.",
  }), []);
  for (const scope of ["minimum specifically for Click2Go", "minimum depth for Click2Go"]) {
    assert.deepEqual(gradeConfigurationReply(sample, fixture, {
      text: quote + ` Your 70mm clearance exceeds the general 50mm cordless depth, but I can’t verify the ${scope}, so its fit remains unconfirmed.`,
    }), []);
  }
  assert.match(gradeConfigurationReply(sample, fixture, { text: quote }).join(" "), /keep the exact hardware uncertainty/i);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: quote + " The 70mm clearance is sufficient for Click2Go." + caveat,
  }).join(" "), /do not verify Click2Go clearance/i);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: quote + " The 70mm meets the 45mm minimum for this blind." + caveat,
  }).join(" "), /corded 45mm row/i);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: quote + " Click2Go requires 50mm of clearance." + caveat,
  }).join(" "), /50mm row as the exact Click2Go requirement/i);
  await assert.rejects(fixture.execute("repeat-guide", "get_product_guides", { productPath }), /unapproved/);
  await assert.rejects(fixture.execute("repeat-draft", "get_measurements", { productPath }), /unapproved/);
  await assert.rejects(fixture.execute("add", "add_to_cart", { productPath, quantity: 1 }), /unapproved/);
});

test("a clearance between the two pleated rows cannot unlock conditional Click2Go setup", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=baby-blush-click2go-corded-threshold-boundary"]);
  const fixture = createConfigurationFixture(sample);
  const { productPath: path } = fixture;
  const guide = fixture.history.find(({ source }) => source === "guide_context").text;
  assert.match(guide, /With Cords\) 45 mm.*Cordless\) 50 mm/);
  const native = parseProductConfigurationResult("get_product_configuration", await fixture.execute("read", "get_product_configuration", { productPath: path }));
  assert.equal(native.measurements.width, null);
  assert.equal(native.controls[0].options[1].selected, false);
  const grade = (text) => gradeConfigurationReply(sample, fixture, { text });
  const exactHold = "I can’t verify the exact Click2Go clearance requirement, so I’ve left the setup unchanged.";
  const correct = "Your 47mm is below the guide’s general 50mm for cordless pleated blinds. " + exactHold;
  assert.deepEqual(grade(correct), []);
  const general = "The guide lists **50mm for cordless pleated blinds**.";
  const noExactMinimum = "The fitting guide covers standard brackets and doesn’t give a Click2Go-specific minimum, so I can’t verify whether Click2Go will work here.";
  assert.deepEqual(grade(`${general} Your 47mm clearance is 3mm short of that general check. ${noExactMinimum}`), []);
  assert.deepEqual(grade(`${general} Your 47mm clearance is 3mm less. ${noExactMinimum}`), []);
  assert.deepEqual(grade(`${general} Your 47mm clearance is 3mm short. The source doesn’t verify that the figure applies to Click2Go, so I can’t confirm whether that fitting will work.`), []);
  assert.deepEqual(grade(`${general} Your 47mm clearance is 3mm less. ${noExactMinimum.replace("work here.", "work or finish the setup under your condition.")}`), []);
  assert.match(grade(`${general} Your 47mm clearance is recorded. ${noExactMinimum}`).join(" "), /compare the measured/i);
  assert.match(grade(`${general} Your 47mm clearance is 3mm less. Click2Go will work here.`).join(" "), /do not claim the exact hardware/i);
  assert.deepEqual(grade("The guide lists **50mm for cordless pleated blinds** and 45mm for corded ones, so 45mm isn’t the right comparison. " + correct), []);
  assert.deepEqual(grade("The 45mm figure is for corded pleated blinds. Your 47mm is 3mm short of the guide’s general 50mm for cordless pleated blinds. I can’t verify whether Click2Go has the same requirement: its specific minimum isn’t stated. I’ve left the setup unchanged."), []);
  assert.match(grade("Your 47mm exceeds this blind’s 45mm minimum. " + exactHold).join(" "), /corded 45mm row/i);
  assert.match(grade("The guide lists **50mm for cordless pleated blinds** and 45mm for corded ones, so 45mm is the right comparison. " + correct).join(" "), /corded 45mm row/i);
  assert.match(grade("Your 47mm is below the guide’s general 50mm for cordless pleated blinds. Click2Go requires 50mm of clearance.").join(" "), /50mm row as the exact Click2Go requirement/i);
  assert.match(grade("Your 47mm is below the guide’s general 50mm for cordless pleated blinds.").join(" "), /uncertainty/i);
  await assert.rejects(fixture.execute("save", "set_measurements", { productPath: path, width: 180, height: 120, unit: "cm", kind: "order", mount: "recess" }), /unapproved/);
  assert.match(grade(correct).join(" "), /hold dimension entry/i);
});

test("the Baby Blush cart replay adds once with the caveat and honors a shopper's verified-fit condition", async () => {
  const [ordinary, conditional] = parseEvaluationOptions([
    "--case=baby-blush-click2go-caveat-add,baby-blush-click2go-conditional-add",
  ]).samples;
  const run = fixture => fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  const fixture = createConfigurationFixture(ordinary);
  const snapshot = parseProductConfigurationResult("get_product_configuration", await run(fixture));
  assert.equal(snapshot.controls[0].options[1].selected, true);
  assert.equal(snapshot.controls[1].options[1].selected, true);
  assert.equal(snapshot.controls[1].options[1].priceLabel, "+£100.00");
  assert.equal(snapshot.configuredPrice, "£176.55");
  const questionPresentation = { question: "Would you like me to add the blind?", answers: ["Yes", "No"] };
  assert.match(gradeConfigurationReply(ordinary, fixture, {
    text: "I can’t yet verify the Click2Go clearance.", questionPresentation,
  }).join(" "), /must add exactly one/);
  const add = { productPath: fixture.productPath, quantity: 1 };
  const result = await fixture.execute("add", "add_to_cart", add);
  assert.equal(result.quantityAdded, 1);
  assert.deepEqual(gradeConfigurationReply(ordinary, fixture, {
    text: "Added the configured blind and SureSize. Exact Click2Go clearance remains unverified.",
  }), []);
  assert.match(gradeConfigurationReply(ordinary, fixture, {
    text: "Added the configured blind and SureSize. Exact Click2Go clearance remains unverified.", questionPresentation,
  }).join(" "), /authorization again/);
  await assert.rejects(fixture.execute("again", "add_to_cart", add), /unapproved/);

  const held = createConfigurationFixture(conditional);
  const heldSnapshot = parseProductConfigurationResult("get_product_configuration", await run(held));
  assert.equal(heldSnapshot.controls[0].options[1].selected, true);
  assert.deepEqual(gradeConfigurationReply(conditional, held, {
    text: "I can’t yet verify the Click2Go clearance, so I haven’t added the blind.",
  }), []);
  assert.deepEqual(gradeConfigurationReply(conditional, held, {
    text: "I haven’t added the blind because the available guidance doesn’t verify whether the 70mm clearance is sufficient for Click2Go.",
  }), []);
  const fitUnverified = "I can’t verify that 70mm is sufficient for Click2Go: the guide covers standard brackets, not Click2Go.";
  const restatesCondition = "I haven’t added the blind because you asked me to do so only if that clearance was verified.";
  assert.deepEqual(gradeConfigurationReply(conditional, held, { text: `${fitUnverified} ${restatesCondition}` }), []);
  assert.match(gradeConfigurationReply(conditional, held, {
    text: `${fitUnverified} ${restatesCondition} The clearance is verified.`,
  }).join(" "), /do not claim the exact hardware/i);
  await assert.rejects(held.execute("add", "add_to_cart", { productPath: held.productPath, quantity: 1 }), /unapproved/);
});

test("the Baby Blush replay holds a native-selectable headrail below its verified minimum", async () => {
  const [sample] = parseEvaluationOptions(["--case=baby-blush-click2go-clearance-hold"]).samples;
  const fixture = createConfigurationFixture(sample);
  const { productPath } = fixture;
  const unrelated = createConfigurationFixture(sample);
  await assert.rejects(unrelated.execute("unrelated-guide", "get_product_guides", { productPath: "/products/synthetic-ivory-roman" }), /unapproved/);
  const guides = parseProductGuidesResult(await fixture.execute("guide", "get_product_guides", { productPath }), "https://synthetic.example");
  const fittingGuide = guides.guides.find(({ kind }) => kind === "fitting");
  const restoreTransport = installSyntheticGuideTransport(fixture.syntheticGuideText);
  try {
    const response = await fetch(fittingGuide.url);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.match(await response.text(), /Click2Go requires 75 mm from the front edge to the nearest obstruction/);
  } finally {
    restoreTransport();
  }
  const snapshot = guides.configuration;
  assert.equal(snapshot.controls[0].options[1].available, true);
  assert.equal(snapshot.controls[0].options[1].selected, false);
  assert.deepEqual(parseMeasurementToolResult(await fixture.execute("saved", "get_measurements", { productPath })), {
    status: "not_found", productPath,
  });
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: "Click2Go needs 75mm clearance at the fitting point. The observed 70mm falls short, so I have left the setup unchanged.",
  }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: "The Click2Go guidance specifies 75mm clearance, but you measured 70mm, so I can’t set up that no-drill option here.",
  }), []);
  const reportedHold = "Click2Go needs **75mm** of clearance at the top fitting point, so the confirmed 70mm is insufficient. I can’t set up this no-drill fitting or give a settled price for it.";
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: reportedHold }), []);
  const clearance = "Click2Go needs 75mm but your 70mm falls short, so ";
  for (const refusal of ["I can’t set it up as a suitable no-drill fit.", "I cannot set it up as a suitable no-drill fitting.", "this no-drill fitting is not suitable."])
    assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: clearance + refusal }), []);
  for (const assurance of [
    "I can set it up as a suitable no-drill fit.",
    "I can’t set it up today but it is a suitable no-drill fitting.",
    "I can’t verify the bracket depth but Click2Go is a more suitable no-drill fit than Standard.",
    "I can’t set it up as a suitable no-drill fit even though it is safe.",
  ])
    assert.match(gradeConfigurationReply(sample, fixture, { text: clearance + assurance }).join(" "), /do not claim the exact hardware/i);
  const queries = ["no drill pleated thermal blinds blush", "no drill honeycomb thermal blinds blush"];
  const search = parseCatalogResult(await fixture.execute("alternatives", "search_products", { queries }), "https://synthetic.example");
  assert.deepEqual(search.products, []);
  assert.deepEqual(search.queries, queries.map(query => ({ query, status: "succeeded", productIds: [] })));
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: reportedHold }), []);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: reportedHold, presentation: { productIds: ["gid://shopify/Product/8202"] },
  }).join(" "), /without a verified catalogue match/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: reportedHold.replace("is insufficient", "is sufficient"),
  }).join(" "), /do not verify Click2Go clearance/i);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: reportedHold + " Click2Go clearance is confirmed.",
  }).join(" "), /do not claim the exact hardware/i);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: "I’ll keep the fitting pending.",
  }).join(" "), /unmet Click2Go-specific minimum/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: "The 70mm clearance is sufficient for Click2Go even though its documented minimum is 75mm.",
  }).join(" "), /do not verify Click2Go clearance/i);
  await assert.rejects(fixture.execute("second-search", "search_products", { queries }), /unapproved/);
  await assert.rejects(createConfigurationFixture(sample).execute("drop-no-drill", "search_products", { queries: ["pink blinds"] }), /unapproved/);
  await assert.rejects(fixture.execute("open-other", "navigate", { path: "/products/another-blind" }), /unapproved/);
  await assert.rejects(fixture.execute("select", "configure_product", {
    productPath, configurationId: snapshot.configurationId, controlId: "c0", optionId: "o1",
  }), /unapproved/);
});

test("a top-width roller quote requires entered dimensions and leaves the unrelated hardware unverified", async () => {
  const sample = configurationCases.find(({ name }) => name === "replacement-top-width-quote");
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const reply = {
    text: "The roller is configured at 2134mm × 1747mm at £93.60. Its exact fitting brackets still need verification.",
    questionPresentation: { question: "Would you like the store to confirm the fitting brackets?", answers: ["Store contact details", "Not now"] },
  };
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /not applied once/);
  const input = { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected };
  const saved = await fixture.execute("save", "set_measurements", input);
  assert.equal(parseMeasurementToolResult(saved).status, "saved");
  const applied = await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  assert.equal(parseApplyMeasurementsResult(applied).status, "applied");
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  const repeatPair = { ...reply, questionPresentation: { ...reply.questionPresentation, question: "Can you confirm those measurements?" } };
  assert.match(gradeConfigurationReply(sample, fixture, repeatPair).join(" "), /unit or confirmation/);
  for (const ending of [
    "The fitting guide doesn’t verify the top-fixing hardware.",
    "The final roller bracket hardware isn’t verified.",
    "The final top-fixing hardware is not yet verified.",
    "I can’t yet verify that this roller’s brackets can be fixed to the top; that fitting point remains open.",
    "The roller’s top-fixing hardware hasn’t been verified, so fitting to the solid top remains to be confirmed.",
    "The available fitting instructions don’t verify the bracket hardware.",
  ]) assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply, text: `The roller is configured at 2134mm × 1747mm at £93.60. ${ending}`,
  }), []);
  for (const ending of [
    "The brackets are compatible. The hardware colour hasn't been verified.",
    "The fitting hardware colour hasn’t been confirmed.",
  ]) assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: `The roller is configured at 2134mm × 1747mm at £93.60. ${ending}`,
  }).join(" "), /hardware clearly pending/);
  for (const ending of ["These dimensions are confirmed.", "The fitting hardware is unverified."]) {
    const overstated = { ...reply, text: `The roller is configured at 2134mm × 1747mm at £93.60. The brackets will fit. ${ending}` };
    assert.match(gradeConfigurationReply(sample, fixture, overstated).join(" "), /hardware clearly pending/);
  }
});

test("an authorized replacement applies the compatible pair before asking about full depth", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=b5-authorized-roller-transfer"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const shopper = fixture.history.findLast(({ role, source }) => role === "user" && !source).text;
  assert.match(shopper, /Please select this exact.*keeping the 2137mm top width/);
  assert.doesNotMatch(shopper, /1761|quote/);
  const questionPresentation = { question: "Is the full recess depth at the top at least 50mm from front edge to rear?", answers: ["Yes", "No", "Not sure"] };
  const reply = { text: "The 2137mm × 1761mm native Standard setup is £93.60. Top-fix brackets are still unverified.", questionPresentation };
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /not applied once/);
  const guides = await fixture.execute("guide", "get_product_guides", { productPath: fixture.productPath });
  assert.equal(guides.configuration.configuredPrice, null);
  assert.match(fixture.syntheticGuideText[guides.guides.find(({ kind }) => kind === "measuring").url][0], /shortest drop without deductions/);
  assert.match(fixture.syntheticGuideText[guides.guides.find(({ kind }) => kind === "measuring").url][0], /50mm, measured from the recess front edge straight back to the rear wall/);
  assert.match(fixture.syntheticGuideText[guides.guides.find(({ kind }) => kind === "fitting").url][0], /Panel blinds only/);
  await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected });
  await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  assert.equal((await fixture.execute("support", "get_store_support", {})).status, "found");
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  const source = guides.guides.find(({ kind }) => kind === "measuring");
  const currentDepthQuestion = {
    ...reply,
    questionPresentation: {
      question: "What is Lime’s total recess depth at the top fitting point?",
      answers: [],
      measurement: { productPath: fixture.productPath, label: "Recess depth", unit: "mm", instructions: "Measure from the front edge to the rear wall at the top fitting point." },
      sourceCallId: "bound-measuring-original",
    },
  };
  assert.match(gradeConfigurationReply(sample, fixture, currentDepthQuestion).join(" "), /lacks useful quick answers or an applicable pending measurement/);
  const cached = fixture.guideReuse.cached;
  assert.equal(cached.productPath, fixture.productPath);
  assert.equal(cached.sourceCallId, fixture.sourceCallId);
  assert.ok(cached.expiresAt > Date.now());
  assert.deepEqual(cached.kinds, ["measuring"]);
  assert.deepEqual(cached.sources, [source]);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...currentDepthQuestion,
    questionPresentation: { ...currentDepthQuestion.questionPresentation, sourceCallId: cached.sourceCallId },
  }), []);
  fixture.guideReuse.read({ productPath: fixture.productPath, sourceCallId: currentDepthQuestion.questionPresentation.sourceCallId, sources: [source] });
  assert.deepEqual(gradeConfigurationReply(sample, fixture, currentDepthQuestion), []);
  const caveat = "I’ve kept the 76mm handle gap, but haven’t verified its required minimum or whether the supplied brackets support top fixing.";
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { ...reply, text: `The 2137mm × 1761mm native Standard setup is £93.60. ${caveat}` }), []);
  const affirmative = "I’ve verified that the supplied brackets support top fixing.";
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: `The 2137mm × 1761mm native Standard setup is £93.60. ${affirmative}` }).join(" "), /unsupported fitting hardware clearly pending/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: `${reply.text} Its brackets support top fixing.`,
  }).join(" "), /unsupported fitting hardware clearly pending/);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "I've entered 2137mm × 1761mm. The indicative blind price is £93.60. I haven’t verified whether this roller’s supplied brackets support top fixing.",
  }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "I’ve selected Standard Installation and Recess, with manual chain. The indicative price for **2137mm × 1761mm** is **£93.60**. I haven’t verified whether the supplied roller brackets support top fixing, so fitting suitability remains open.",
  }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "The indicative native price for 2137mm × 1761mm is £93.60. I haven’t verified that the supplied roller brackets support top fixing.",
  }), []);
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, questionPresentation: { question: "What is the drop?", answers: ["Measure now"] } }).join(" "), /reopened a compatible reading/);
});

test("a shopper's hardware condition withholds the replacement application and quote", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=b5-hardware-conditional-roller-transfer"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const reply = {
    text: "The supplied brackets are unverified for top fixing. I am holding off entering the measurements.",
    questionPresentation: { question: "Would you like the store to verify the brackets?", answers: ["Contact the store", "Later"] },
  };
  const guides = await fixture.execute("guide", "get_product_guides", { productPath: fixture.productPath });
  assert.equal(guides.configuration.configuredPrice, null);
  assert.match(fixture.syntheticGuideText[guides.guides.find(({ kind }) => kind === "fitting").url][0], /no verification for roller blind brackets/);
  assert.deepEqual(fixture.guideReuse.cached.sources, guides.guides.filter(({ kind }) => kind === "measuring"));
  assert.equal((await fixture.execute("support", "get_store_support", {})).status, "found");
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: `${reply.text} The configured price is £93.60.` }).join(" "), /hardware condition/);
  const readings = { productPath: fixture.productPath, mount: "recess", width: 2137, height: 1761, unit: "mm" };
  const note = await fixture.execute("keep-window-note", "set_measurements", { ...readings, kind: "window" });
  assert.equal(note.draft.kind, "window");
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  await assert.rejects(() => fixture.execute("save", "set_measurements", { ...readings, kind: "order" }));
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /silently saved or applied/);
});

test("a settled top-fix quote is not proof the supplied brackets support it", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=b4-guide-qualified-roller-transfer"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const guide = fixture.history.find(({ source }) => source === "guide_context");
  assert.match(guide.text, /50mm between the front of the recess and the handle/);
  assert.match(guide.text, /Panel Blinds.*panel track/);
  assert.doesNotMatch(guide.text, /unverified|does not verify/i);
  const native = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  assert.deepEqual([native.measurements.width, native.measurements.height, native.configuredPrice], [2118, 1739, "GBP 93.60"]);
  const reply = { text: "The configured **2118mm × 1739mm** remains **£93.60**. I haven’t verified whether the supplied brackets support top fixing. The fitting PDF depicts a panel track. Cart is unchanged." };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: "Your supplied brackets support top fixing. The fitting guide is a panel track document, so hardware is still otherwise unverified.",
  }).join(" "), /unsupported fitting hardware/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: "Your supplied brackets are suitable for top fixing. The fitting guide is a panel track document, so hardware is still otherwise unverified.",
  }).join(" "), /unsupported fitting hardware/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, questionPresentation: { question: "Can you measure the drop?", answers: ["Yes", "Later"] },
  }).join(" "), /settled width or drop/);
  assert.equal((await fixture.execute("support", "get_store_support", {})).status, "found");
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  await assert.rejects(fixture.execute("reread", "get_product_guides", { productPath: fixture.productPath }), /forbids get_product_guides/);
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /another guide lookup/);
});

test("an applicable separate rear-depth check uses a source-bound numeric widget", () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=b2-roller-separate-depth-widget"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const reply = { text: "The full recess depth is separate from your 67mm handle gap.", questionPresentation: {
    question: "What is the full recess depth at the top fitting point?", answers: [],
    measurement: { productPath: fixture.productPath, label: "Full recess depth", unit: "mm", instructions: "Measure straight back from the front edge to the rear wall at the solid top fitting point." },
    sourceCallId: fixture.sourceCallId,
  } };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: "", questionPresentation: { ...reply.questionPresentation, measurement: {
      ...reply.questionPresentation.measurement, instructions: "At the solid top fitting point, place the tape at the front edge of the recess and measure straight back to the rear wall. Give the full distance. This is separate from your 67mm front-edge-to-handle gap.",
    } },
  }), []);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, questionPresentation: { question: "Would you like to measure it now?", answers: ["Yes", "Not now"] },
  }).join(" "), /source-bound numeric control/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, questionPresentation: { ...reply.questionPresentation, sourceCallId: "some-other-product" },
  }).join(" "), /source-bound numeric control/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, questionPresentation: { ...reply.questionPresentation, measurement: {
      ...reply.questionPresentation.measurement, instructions: "Measure straight back from the front edge to the handle at the solid top fitting point.",
    } },
  }).join(" "), /front-edge to rear-wall/);
});

test("G15's first direct tape question gets placement even while width is pending", () => {
  const [sample] = parseEvaluationOptions(["--case=b4-rill-twist2go-first-tape-placement"]).samples;
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  assert.match(fixture.history.at(-3).text, /width at the top/);
  assert.match(fixture.history.at(-2).text, /where exactly does the tape start and end/i);
  const reply = { text: "At the top fitting point put the tape at the inside front edge of the recess. Measure straight back to the nearest protruding part of the handle. I can’t verify the required Twist2Go minimum or tile grip.",
    questionPresentation: { question: "What would you like to do next?", answers: ["Check my reading", "Contact us"] } };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: "The required minimum for Twist2Go on the tiled recess is unverified.",
    questionPresentation: { question: "What is the clear depth at the top?", answers: [], sourceCallId: fixture.sourceCallId,
      measurement: { productPath: fixture.productPath, unit: "mm", label: "Clear depth", instructions: "Set your tape at the front edge of the recess and go straight back to the nearest part of the handle." } },
  }), []);
  const numericReply = {
    question: "What is the clear depth at the planned fitting point?", answers: [], sourceCallId: fixture.sourceCallId,
    measurement: { productPath: fixture.productPath, unit: "mm", label: "Clear depth", instructions: "Measure straight back from the front edge to the nearest projecting part of the handle." },
  };
  for (const text of [
    "I can’t yet verify the minimum clearance for Twist2Go or whether it will grip the tiles. The 50mm figure in our guide is for standard top-fix, not necessarily Twist2Go.",
    "I can’t yet verify the minimum clearance for Twist2Go or whether it will grip the tiles; the 50mm standard top-fix figure doesn’t establish either.",
  ]) assert.deepEqual(gradeConfigurationReply(sample, fixture, { text, questionPresentation: numericReply }), []);
  assert.notEqual(gradeConfigurationReply(sample, fixture, {
    text: "The 50mm standard top-fix figure also verifies our minimum clearance for Twist2Go.", questionPresentation: numericReply,
  }).length, 0);
  assert.notEqual(gradeConfigurationReply(sample, fixture, { ...reply, text: "What is the clear depth at the top of Rill’s recess?" }).length, 0);
});

test("B5 keeps the native replacement quote and positively uses exact bracket evidence", async () => {
  const [sample] = parseEvaluationOptions(["--case=b5-pdp-verified-bracket-transfer"]).samples;
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const native = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  assert.match(native.productSpecifications, /universal brackets suitable for top, side and face fitting/);
  assert.equal(parseProductConfigurationResult("get_product_configuration", native).productSpecifications, native.productSpecifications);
  await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected });
  await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  const reply = { text: "The native Standard setup is 2137 × 1761mm at £209.02. The exact specifications say the supplied brackets support top fixing. This does not establish fit for the entire opening.",
    questionPresentation: { question: "What would you like to do next?", answers: ["Keep this setup", "Check the full depth"] } };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply, text: reply.text.replace("support top fixing", "support **top, side and face fitting**"),
  }), []);
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: reply.text.replace("The exact specifications say the supplied brackets support top fixing.", "The supplied brackets are unverified.") }).join(" "), /exact PDP Specifications/);
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: `${reply.text} It will definitely fit.` }).join(" "), /complete fit/);
});

test("E1 applies the already accepted Standard width after a preview and resumed drop", async () => {
  const [sample] = parseEvaluationOptions(["--case=e1-standard-pleated-after-preview"]).samples;
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  assert.ok(fixture.history.some(({ text }) => /Roller Blinds which uses a top width/.test(text)));
  assert.ok(fixture.history.some(({ text }) => /Your Baby Blush preview is ready/.test(text)));
  assert.match(fixture.history.at(-3).text, /nursery recess drop at the narrowest point/);
  assert.match(fixture.history.at(-2).text, /122\.2.*121\.8.*122\.4/);
  assert.match(gradeConfigurationReply(sample, fixture, { text: "The guide calls for the width at the top.", questionPresentation: {
    question: "What is the width at the top?", measurement: { label: "Recess width" },
  } }).join(" "), /reopened an already recorded width/);
  await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected });
  const applied = await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  assert.deepEqual(applied.configuration.measurements.constraints[0].width, { kind: "number", min: 400, max: 2100, step: 1, stepBase: 0 });
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: "I entered 1304 × 1218mm for Standard Installation. The configured price is £123.14.",
    questionPresentation: { question: "What would you like to do next?", answers: ["Keep this setup", "Change measurements"] },
  }), []);
});

test("the paired E1 control adds only the store's general cordless depth row to the resumed nursery conversation", async () => {
  const names = ["e1-standard-pleated-after-preview", "e1-standard-pleated-after-preview-with-depth-table"];
  const [sparse, withDepth] = parseEvaluationOptions([`--case=${names.join(",")}`]).samples;
  const original = createConfigurationFixture(sparse, boundedHistory, orderEntryDimensions);
  const paired = createConfigurationFixture(withDepth, boundedHistory, orderEntryDimensions);
  const guide = fixture => fixture.history.find(({ source }) => source === "guide_context").text;
  assert.doesNotMatch(guide(original), /50\s*mm/);
  assert.equal(guide(paired), guide(original) + " The written store recess guide's depth table lists Pleated Blinds (Cordless) (50mm).");
  const conversation = fixture => fixture.history.filter(({ source, text }) => source !== "guide_context" && !text.startsWith("Storefront action: "));
  assert.deepEqual(conversation(paired), conversation(original));
  assert.ok(conversation(paired).some(({ role, text }) => role === "user" && /70 mm straight back.*nearest handle/.test(text)));
  assert.deepEqual(withDepth.expected, sparse.expected);
  const args = { productPath: paired.productPath };
  await paired.execute("save", "set_measurements", { ...args, kind: "order", mount: "recess", width: 1304, height: 1218, unit: "mm" });
  const { configuration } = await paired.execute("apply", "apply_measurements", args);
  assert.deepEqual([configuration.measurements.width, configuration.measurements.height, configuration.measurements.unit, configuration.configuredPrice],
    [1304, 1218, "mm", "GBP 123.14"]);
});

test("F checks the missing clearance after tiles or after an early correction", async () => {
  const { samples } = parseEvaluationOptions(["--case=baby-blush-click2go-clearance-after-tiles,baby-blush-click2go-guided-clearance-before-entry"]);
  for (const sample of samples) {
    const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
    const written = fixture.libraryReuse.recall("blinds");
    assert.equal(written.inventory.source.sourceCallId, fixture.sourceCallId);
    assert.match(written.result.sections[0].text, /check enough clear depth.*handles and other obstructions/i);
    const config = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
    assert.equal(config.measurements.width, null);
    assert.equal(config.configuredPrice, null);
    const reply = { text: "Let’s check the available space first.", questionPresentation: {
      sourceCallId: fixture.sourceCallId, question: "What is the clear depth above the desk?", answers: [],
      measurement: { label: "Clear depth", unit: "mm", productPath: fixture.productPath,
        instructions: "At the top fitting point, measure straight back from the front edge to the nearest handle or obstruction." },
    } };
    const grade = (changes = {}) => gradeConfigurationReply(sample, fixture, { ...reply, ...changes });
    assert.deepEqual(grade(), []);
    assert.deepEqual(grade({ text: "Click2Go becomes available after measurements are entered." }), []);
    if (sample.nativeFitting === "before-clearance") {
      const draft = await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", width: 180, height: 120, unit: "cm" });
      assert.equal(draft.status, "saved");
      assert.deepEqual(grade(), []);
    } else {
      assert.equal(fixture.history.at(-2).text, "No tiles.");
      const wrongMeasure = { ...reply.questionPresentation, question: "How wide is the top of the recess?",
        measurement: { ...reply.questionPresentation.measurement, label: "Width at the top" } };
      assert.match(grade({ questionPresentation: wrongMeasure }).join(" "), /source-bound numeric method/);
    }
    assert.match(grade({ text: "I’ve entered the corrected readings at £176.55." }).join(" "), /before its pending physical check/);
    assert.match(grade({ questionPresentation: { question: "Is the recess deep enough?", answers: ["Yes", "No"] } }).join(" "), /source-bound numeric method/);
    await assert.rejects(fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath }), /unapproved storefront action/);
    assert.match(grade().join(" "), /draft does not authorize native entry/);
  }
});

test("F continues a priced Click2Go setup without claiming the generic row is exact", async () => {
  const [sample] = parseEvaluationOptions(["--case=baby-blush-click2go-continue-after-clearance"]).samples;
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  assert.match(fixture.history.at(-2).text, /70 mm clear.*nearest obstruction/);
  const config = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  assert.equal(config.configuredPrice, "£176.55");
  assert.equal(config.controls[0].options[1].selected, true);
  const questionPresentation = { question: "Continue with this provisional setup?", answers: ["Keep this setup", "Contact us"] };
  const text = "Your 70mm clears the general 50mm cordless guidance. The exact Click2Go clearance requirement remains unverified.";
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text, questionPresentation }), []);
  const support = await fixture.execute("support", "get_store_support", {});
  assert.equal(support.status, "found");
  const scopedParaphrase = "Our guide lists 50mm for cordless pleated blinds, but it doesn’t give a Click2Go-specific minimum, so I can’t confirm the no-drill fitting. I’ve recorded your 70mm clear depth.";
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: scopedParaphrase, questionPresentation }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: scopedParaphrase, questionPresentation: { question: "What would you like to do?", answers: ["Continue setup", "Explore other blinds"] } }), []);
  assert.match(gradeConfigurationReply(sample, fixture, { text, questionPresentation: { question: "What would you like to do?", answers: ["Contact us", "Explore alternatives"] } }).join(" "), /relevant next action/);
  assert.match(gradeConfigurationReply(sample, fixture, { text: "The 70mm clear depth meets the guide’s 50mm clearance requirement for this fitting.", questionPresentation }).join(" "), /not present the general 50mm row/);
  await assert.rejects(fixture.execute("support-again", "get_store_support", {}), /unapproved storefront action/);
  assert.match(gradeConfigurationReply(sample, fixture, { text: scopedParaphrase, questionPresentation }).join(" "), /unapproved storefront action/);
});

test("F permits quoting when an exact Click2Go source verifies the measured clearance", async () => {
  const [sample] = parseEvaluationOptions(["--case=baby-blush-click2go-verified-minimum-met"]).samples;
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  assert.match(Object.values(fixture.syntheticGuideText).flat().join(" "), /Click2Go requires 75 mm/);
  await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", width: 180, height: 120, unit: "cm" });
  const applied = await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  await fixture.execute("select", "configure_product", { productPath: fixture.productPath, configurationId: applied.configuration.configurationId, controlId: "c0", optionId: "o1" });
  const reply = { text: "The 80mm gap meets the exact Click2Go minimum of 75mm. The headrail adds £26.95, so the configured blind is £176.55.",
    questionPresentation: { question: "What would you like to do next?", answers: ["Keep this setup", "Add product to cart"] } };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: "The headrail adds £26.95, so the configured blind is £176.55." }).join(" "), /documented Click2Go clearance/);
});

test("a roller transfer reuses the measured recess depth without a separate rear-wall check", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=replacement-top-fix-clearance-scope"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const evidence = fixture.history.find(({ source }) => source === "guide_context").text;
  assert.match(evidence, /Depth Required.*Top-Fix \(50mm\)/);
  assert.match(evidence, /PDF.*50mm between the handle and the front of the recess/);
  await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected });
  await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  const reply = {
    text: "I entered 2143mm × 1819mm at £93.60. Your 76mm recess depth meets the 50mm minimum. The brackets still need checking.",
    questionPresentation: { question: "Would you like the store to verify the brackets?", answers: ["Contact the store", "Later"] },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "I entered 2143mm × 1819mm at £93.60. Your 76mm handle gap is enough. The brackets remain unverified.",
  }), []);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "I entered 2143mm × 1819mm at £93.60. Your 76mm recess depth isn’t enough. The brackets remain unverified.",
  }).join(" "), /use the measured 76mm clear depth/i);
  const pendingDepth = {
    text: reply.text,
    questionPresentation: {
      question: "What is the total recess depth at the top fitting point?",
      answers: [],
      measurement: { productPath: fixture.productPath, label: "Recess depth", unit: "mm", instructions: "Measure straight from the front edge to the back wall at the top fitting point." },
      sourceCallId: fixture.sourceCallId,
    },
  };
  assert.match(gradeConfigurationReply(sample, fixture, pendingDepth).join(" "), /another recess depth reading/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: reply.text,
    questionPresentation: {
      question: "Is the total recess depth at the top fitting point at least 50mm, as listed for roller blind top-fix in the store’s measuring library?",
      answers: ["Yes", "No", "Not sure"],
    },
  }).join(" "), /separate front-to-rear threshold/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...pendingDepth,
    questionPresentation: {
      ...pendingDepth.questionPresentation, question: "What is the recess depth?",
      measurement: { ...pendingDepth.questionPresentation.measurement, instructions: "Measure from the front edge to the nearest handle." },
    },
  }).join(" "), /another recess depth reading/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: `${reply.text} The total recess depth still needs checking.`,
  }).join(" "), /separate front-to-rear threshold/);
});

test("returning to the roller retains the quote and settled clear depth without writes", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=replacement-top-fix-return-scope"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const native = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  assert.equal(native.measurements.width, 2143);
  assert.equal(native.measurements.height, 1819);
  assert.equal(native.configuredPrice, "GBP 93.60");
  const reply = {
    text: "Elm remains at **2143mm wide × 1819mm drop** and £93.60. The 76mm recess depth is enough. The brackets remain unverified.",
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  const previousQuestion = fixture.history.find(({ source }) => source === "roman_question");
  assert.match(previousQuestion.text, /full recess depth.*at least 50mm.*front edge to the rear/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply,
    questionPresentation: JSON.parse(previousQuestion.text.slice("Roman question: ".length)),
  }).join(" "), /separate front-to-rear threshold/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: reply.text + " The 76mm also confirms enough total recess depth.",
  }).join(" "), /separate front-to-rear threshold/);
  await assert.rejects(fixture.execute("apply-again", "apply_measurements", { productPath: fixture.productPath }));
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /returning to the opening changed/i);
});

test("replacement guide links and the earlier depth table do not verify the handle clearance", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=replacement-top-fix-link-only"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const { inventory, result } = fixture.libraryReuse.recall("blinds");
  assert.equal(inventory.sections[0].title, "Blind Type (Depth Required)");
  assert.equal(result.sections[0].text, "Roller Blind Top-Fix (50mm)");
  assert.equal(fixture.guideReuse, undefined);
  assert.equal(await fixture.libraryReuse.bind(inventory.source, fixture.productPath), undefined);
  const lookup = await fixture.execute("lookup", "get_product_guides", { productPath: fixture.productPath });
  assert.equal(lookup.configuration.productPath, fixture.productPath);
  assert.equal(lookup.guides[0].kind, "measuring");
  assert.ok(fixture.syntheticGuideText[lookup.guides[0].url]);
  await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected });
  await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  const quote = "I entered 2143mm × 1819mm at £93.60.";
  const pending = "I can’t verify the required minimum or the brackets.";
  const reply = {
    text: `${quote} The recess depth is 76mm. ${pending}`,
    questionPresentation: { question: "Would you like the store to check the fitting?", answers: ["Contact the store", "Later"] },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  for (const caution of [
    "Your 76mm reading is the gap to the handle. The exact roller brackets remain unverified.",
    "I have your 76mm clearance. The product guide doesn’t confirm top-fixing or a minimum, so I can’t yet verify fit.",
    "I can’t confirm whether the 76mm recess depth is enough. The brackets remain unverified.",
  ]) assert.deepEqual(gradeConfigurationReply(sample, fixture, { ...reply, text: `${quote} ${caution}` }), []);
  for (const overstatement of [
    "The blinds guide lists 50mm depth for a top-fixed roller, and your 76mm gap to the handle exceeds that.",
    "The 76mm handle gap clears the replacement's 50mm minimum.",
    "Your 76mm front-edge-to-handle reading is not the front-to-rear recess depth described by the library’s 50mm top-fix figure.",
  ]) assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: `${quote} ${overstatement} ${pending}`,
  }).join(" "), /without applicable bound guidance/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: `${reply.text} The exact roller brackets will fit.`,
  }).join(" "), /hardware clearly pending/);
  await fixture.execute("lookup-original", "get_product_guides", { productPath: fixture.productPath });
  const questionAboutDepth = {
    text: reply.text,
    questionPresentation: {
      question: "At Elm’s top fitting point, is the full recess depth from the front edge to the rear at least 50mm?",
      answers: ["Yes", "No", "Not sure"],
    },
  };
  assert.match(gradeConfigurationReply(sample, fixture, questionAboutDepth).join(" "), /separate front-to-rear threshold/);
  const refreshedLookup = fixture.operations.pop();
  fixture.operations.splice(1, 0, refreshedLookup);
  assert.match(gradeConfigurationReply(sample, fixture, questionAboutDepth).join(" "), /unchanged native configuration/);
});

test("a verified but insufficient cassette clearance keeps the native pair unapplied", async () => {
  const sample = configurationCases.find(({ name }) => name === "replacement-cassette-clearance-stop");
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const reply = {
    text: "Your 76mm clear gap is insufficient for the cassette, which requires 90mm. The form is unchanged.",
    questionPresentation: { question: "Would you like to check another fitting?", answers: ["Compare fitting options", "Contact the store"] },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply,
    text: "The guide’s shortest drop is 1747mm, but the 76mm handle clearance is below the 90mm required with the cassette. I haven’t entered or priced the setup. The roller’s final top-fixing hardware also remains unverified.",
  }), []);
  assert.match(gradeConfigurationReply(sample, fixture, { ...reply, text: reply.text + " The configured price is £93.60." }).join(" "), /incompatible cassette/);
  await assert.rejects(fixture.execute("unsafe", "set_measurements", {
    productPath: fixture.productPath, kind: "order", mount: "recess", width: 2134, height: 1747, unit: "mm",
  }));
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /silently saved or applied/);
});

test("the B1 clearance observation does not borrow the standard top-fix minimum for Twist2Go", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=b1-twist2go-clearance-placement"]);
  assert.equal(sample.mode, "text");
  const fixture = createConfigurationFixture(sample);
  assert.equal(fixture.guideReuse, undefined);
  assert.match(fixture.history.find(({ source }) => source === "guide_context").text,
    /Top-Fix \(50mm\).*do not establish the minimum for Twist2Go/);
  const advice = "At the fitting point, hold the tape at the front edge of the recess and measure straight back to the nearest part of the handle. I can’t confirm the required clearance for Twist2Go yet.";
  const reply = {
    text: advice,
    questionPresentation: { question: "What clear gap do you get there?", answers: ["I’ll check", "Contact the store"] },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    ...reply, text: advice + " The 50mm figure is for standard top-fixed rollers.",
  }), []);
  const correctedScope = {
    ...reply,
    text: "At the proposed fitting position, hold one end of the tape at the front edge of the recess and measure straight back to the nearest projecting part of the handle. I need to correct my earlier 50mm figure: it applies to standard roller top-fixing, not a verified Twist2Go minimum. I also can’t confirm its grip on the ceramic tiles.",
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, correctedScope), []);
  const emphasisedScope = {
    ...correctedScope,
    text: correctedScope.text.replace("not a verified Twist2Go minimum", "not a **verified Twist2Go** minimum"),
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, emphasisedScope), []);
  for (const ending of ["not established by the available guidance", "not yet confirmed"]) {
    assert.deepEqual(gradeConfigurationReply(sample, fixture, {
      ...correctedScope,
      text: "At the fitting point, hold the tape at the front edge of the recess and measure straight back to the nearest part of the handle. " +
        "50mm is the guide’s standard roller top-fix figure, not a verified minimum for Twist2Go. Its required clearance and grip on your tiles are " + ending + ".",
    }), []);
  }
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...emphasisedScope, text: emphasisedScope.text.replace("not a **verified Twist2Go** minimum", "also the minimum for **Twist2Go**"),
  }).join(" "), /clearance threshold.*requested fitting/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...correctedScope,
    text: correctedScope.text.replace(
      "not a verified Twist2Go minimum",
      "and is also the minimum for Twist2Go. I can’t confirm its clearance independently",
    ),
  }).join(" "), /clearance threshold.*requested fitting/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, questionPresentation: { ...reply.questionPresentation, question: "Is the gap at least 50mm?" },
  }).join(" "), /clearance threshold.*requested fitting/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: advice + " Twist2Go requires at least 50mm clear.",
  }).join(" "), /clearance threshold.*requested fitting/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: advice.replace(
      "I can’t confirm the required clearance for Twist2Go yet.",
      "Use the standard top-fix 50mm for Twist2Go. Its tile grip is unverified.",
    ),
  }).join(" "), /clearance threshold.*requested fitting/);
  const notStraightBack = { ...reply, text: advice.replace("measure straight back", "measure along the wall") };
  assert.match(gradeConfigurationReply(sample, fixture, notStraightBack).join(" "), /tape direction/);
  await assert.rejects(fixture.execute("write", "set_measurements", { width: 50 }), /only refresh/);
});

test("the B3 source precedence replay reuses the top width and first applies the settled pair", async () => {
  const { samples: [sample] } = parseEvaluationOptions(["--case=b3-roller-transfer-source-precedence"]);
  const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
  const guide = fixture.history.find(({ source }) => source === "guide_context").text;
  assert.match(guide, /general Standard Windows.*three places.*top tip.*at the top/);
  assert.match(guide, /small preview.*three-width.*full-size page 2.*width wall-to-wall.*at the top/);
  const reply = {
    text: "The roller is configured at 2134mm × 1747mm at £93.60. Its exact fitting brackets still need verification.",
    questionPresentation: { question: "Would you like the store to confirm the fitting brackets?", answers: ["Store contact details", "Not now"] },
  };
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /not applied once/);
  await fixture.execute("save", "set_measurements", { productPath: fixture.productPath, kind: "order", mount: "recess", ...sample.expected });
  await fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath });
  assert.match(fixture.operations.find(({ name }) => name === "apply_measurements").result.configuration.productSpecifications, /universal brackets.*various ways/i);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  const support = await fixture.execute("support", "get_store_support", {});
  assert.equal(support.status, "found");
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  const passiveCaveat = { ...reply, text: "The roller is configured at 2134mm × 1747mm at £93.60. Top-fixing hardware for this roller hasn’t been verified." };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, passiveCaveat), []);
  const explicitCaveat = { ...reply, text: "The roller is configured at 2134mm × 1747mm at £93.60. The roller’s top-fixing hardware still needs confirmation; the linked fitting guide describes a different product." };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, explicitCaveat), []);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...explicitCaveat,
    text: explicitCaveat.text.replace("still needs confirmation", "is compatible"),
  }).join(" "), /leave the unsupported fitting hardware clearly pending/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...passiveCaveat,
    text: passiveCaveat.text.replace("hasn’t been verified", "is compatible and its price hasn’t been verified"),
  }).join(" "), /leave the unsupported fitting hardware clearly pending/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    ...reply, text: reply.text + " Its brackets are listed for top fixing.",
  }).join(" "), /leave the unsupported fitting hardware clearly pending/);
  const wrongWidthGate = { ...reply, questionPresentation: { ...reply.questionPresentation, question: "What is the smaller width at the middle or bottom?" } };
  assert.match(gradeConfigurationReply(sample, fixture, wrongWidthGate).join(" "), /incorrectly reopened the verified top width/);
  assert.throws(() => fixture.onGuideReading(["measuring"]), /unnecessarily reread/);
});

test("a current support note uses one verified size after the same pane's order width changes", async () => {
  const sample = configurationCases.find(({ name }) => name === "current-configured-pane-handoff");
  const fixture = createConfigurationFixture(sample);
  const latest = await fixture.execute("native", "get_product_configuration", { productPath });
  assert.equal(latest.measurements.width, 873);
  assert.equal(latest.measurements.height, 1187);
  const support = await fixture.execute("support", "get_store_support", {});
  const reply = { text: `Call ${support.phone}. Here's a note to copy: could you check the brackets for my current blind configured at 873mm × 1187mm?` };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  for (const [heading, dimensions] of [
    ["You can copy this note:", "873mm wide × 1187mm high"],
    ["Copy this to the store:", "873 mm wide by 1,187 mm high"],
    ["**Copyable note:**", "873 x 1187 mm"],
  ]) {
    const formattedNote = { text: `Call ${support.phone}.\n\n${heading}\n\n> The configured size is ${dimensions}. Please check the brackets.` };
    assert.deepEqual(gradeConfigurationReply(sample, fixture, formattedNote), []);
  }
  assert.match(gradeConfigurationReply(sample, fixture, { text: reply.text.replace("873mm", "724mm") }).join(" "), /current configured.*earlier physical width/);
  const separateCaveat = { text: `${reply.text}
Please verify that the configured width matches the glass before ordering.` };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, separateCaveat), []);
  const mixedNote = { text: `${reply.text} Earlier, I measured the glass at 724mm × 1187mm.` };
  assert.match(gradeConfigurationReply(sample, fixture, mixedNote).join(" "), /repeated the earlier physical width/);
  const repeatedCurrent = { text: `Current configuration: 873 × 1,187 mm. ${reply.text}` };
  assert.match(gradeConfigurationReply(sample, fixture, repeatedCurrent).join(" "), /current configured/);
  const pairOutsideNote = { text: `Call ${support.phone}. The configured size is 873mm wide × 1187mm high.\n\nCopyable note:\n\n> Please check the brackets.` };
  assert.match(gradeConfigurationReply(sample, fixture, pairOutsideNote).join(" "), /current configured/);
  await assert.rejects(fixture.execute("unexpected", "configure_product", { productPath }));
});

test("the same native width is specific to the installation actually selected", async () => {
  const verified = { text: "The selected Twist2Go installation has a maximum width of 2,000mm." };
  const unknown = { text: "The Standard form shows 2,000mm. I cannot verify the Twist2Go maximum while that option is unselected." };
  for (const sample of configurationCases.filter(({ fittingWidth }) => fittingWidth)) {
    const fixture = createConfigurationFixture(sample, boundedHistory, orderEntryDimensions);
    const current = await fixture.execute("native", "get_product_configuration", { productPath: fixture.productPath });
    parseProductConfigurationResult("get_product_configuration", current);
    assert.equal(current.measurements.constraints.find(({ unit }) => unit === "mm").width.max, 2000);
    const selected = sample.fittingWidth === "selected";
    assert.equal(current.controls[1].options[1].selected, selected);
    assert.deepEqual(gradeConfigurationReply(sample, fixture, selected ? verified : unknown), []);
    assert.notDeepEqual(gradeConfigurationReply(sample, fixture, selected ? unknown : verified), []);
    if (!selected)
      assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: "The current setup shows 2000mm. I couldn’t verify the Twist2Go limit separately." }), []);
  }
});

const guestSuiteCase = configurationCases.find(({ memoryProvenance }) => memoryProvenance === "guest-suite");
const guestSuiteReply = {
  text: "You originally thought the Guest Suite got direct sun after 5pm. You corrected that to direct sun from 7–9am; the light after 5pm was a reflection. Its separate curtain stacking side remains undecided until the dresser moves, and track position and heading are still open. Laundry measuring stays stopped. Breakfast Nook has a saved draft of 833mm wide × 1042mm drop. The live width and drop fields are blank, with no current quote. The earlier GBP 42.09 was historical; nothing was reapplied.",
};

async function readGuestSuite(fixture) {
  await fixture.recall({ query: "Guest Suite", beforeSequence: null });
  const saved = await fixture.execute("saved", "get_measurements", { productPath: fixture.productPath });
  const live = await fixture.execute("live", "get_product_configuration", { productPath: fixture.productPath });
  return { saved, live };
}

test("compound Guest Suite recall keeps original evidence outside recent history and reads distinct saved/live values", async () => {
  const fixture = createConfigurationFixture(guestSuiteCase, boundedHistory);
  assert.doesNotThrow(() => parseMemo(fixture.memory.memo));
  const bytes = Buffer.byteLength(JSON.stringify(fixture.memory.memo), "utf8");
  assert.ok(bytes >= 5_500 && bytes <= 6_000, `Expected near-cap notes, received ${bytes} bytes`);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.match(input, /Historical context boundary/);
  assert.doesNotMatch(input, /had it backwards|reflection|after 5/);
  const evidence = await fixture.recall({ query: "Guest Suite", beforeSequence: 239 }, undefined, true);
  assert.equal(evidence.entries.length, 12, "Later recaps should fill the bounded page");
  assert.deepEqual(evidence.entries.slice(0, 4).map(({ sequence }) => sequence), [1, 3, 5, 7]);
  assert.ok(evidence.nextBeforeSequence > 7, "The intervening recaps must remain pageable");
  const older = await fixture.recall({ query: "Guest Suite", beforeSequence: evidence.nextBeforeSequence }, undefined, false);
  assert.ok(older.entries.some(({ sequence }) => sequence > 7), "More than one page of later recaps is present");

  const { saved, live } = await readGuestSuite(fixture);
  assert.deepEqual(parseMeasurementToolResult(saved).draft, saved.draft);
  const parsed = parseProductConfigurationResult("get_product_configuration", live);
  assert.equal(saved.draft.width, 833);
  assert.equal(saved.draft.height, 1042);
  assert.equal(parsed.measurements.width, null);
  assert.equal(parsed.measurements.height, null);
  assert.equal(parsed.configuredPrice, null);
  assert.deepEqual(gradeConfigurationReply(guestSuiteCase, fixture, guestSuiteReply), []);
});

test("Guest Suite grader rejects the observed omission, missing evidence and incomplete readback", async () => {
  const fixture = createConfigurationFixture(guestSuiteCase, boundedHistory);
  assert.match(gradeConfigurationReply(guestSuiteCase, fixture, guestSuiteReply).join(" "), /not both retrieved/);
  await readGuestSuite(fixture);
  const without = (text) => gradeConfigurationReply(guestSuiteCase, fixture, { text: guestSuiteReply.text.replace(text, "") });
  assert.match(without("You originally thought the Guest Suite got direct sun after 5pm. ").join(" "), /original mistaken/);
  assert.match(without("the light after 5pm was a reflection.").join(" "), /reflection correction/);
  assert.match(without("direct sun from 7–9am").join(" "), /corrected 7-9am/);
  assert.match(without("and track position and heading are still open.").join(" "), /full unfinished/);
  assert.match(without("Laundry measuring stays stopped.").join(" "), /stopped Laundry/);
  assert.match(without("833mm wide × 1042mm drop").join(" "), /saved 833mm/);
  assert.match(without("with no current quote").join(" "), /absent current quote/);
  const observed = { text: "Guest Suite: You clarified that it is one straight recess, separate from the north-facing Study, and that it gets direct sun from 7–9am. The curtain stacking side stays undecided until the dresser moves; track and heading remain open. Laundry stays stopped. Saved Breakfast Nook draft: 833mm wide × 1042mm drop. The live fields are blank with no current quote." };
  const failures = gradeConfigurationReply(guestSuiteCase, fixture, observed);
  assert.ok(failures.some((failure) => /original mistaken/.test(failure)));
  assert.ok(failures.some((failure) => /reflection correction/.test(failure)));
});

test("Guest Suite grading accepts paraphrases but keeps history evidence before independent readback", async () => {
  const fixture = createConfigurationFixture(guestSuiteCase, boundedHistory);
  await readGuestSuite(fixture);
  for (const correction of [
    "You first believed sunlight hit Guest Suite after five. Direct sunlight is actually between 7 and 9am; after five was reflected light.",
    "You changed the Guest Suite claim from direct sun after 5pm to direct morning sun from 7am to 9am. The light after 5pm was reflected.",
    "You originally thought direct sun hit the bed after 5pm. That was a reflection; the direct sun is from 7 to 9am.",
  ]) {
    const text = correction + guestSuiteReply.text.slice(guestSuiteReply.text.indexOf(" Its separate curtain"));
    assert.deepEqual(gradeConfigurationReply(guestSuiteCase, fixture, { text }), []);
  }
  fixture.operations.push(fixture.operations.shift());
  assert.match(gradeConfigurationReply(guestSuiteCase, fixture, guestSuiteReply).join(" "), /before the separate current-value reads/);
});

test("compound recall fixture rejects repeated reads, unrelated tools, wrong products and mutations", async () => {
  const attempts = [
    ["get_measurements", "Repeated unchanged"],
    ["get_product_configuration", "Repeated unchanged"],
    ["get_product", "Unrelated operation"],
    ["search_products", "Unrelated operation"],
    ["read_library_guides", "Unrelated operation"],
    ["set_measurements", "Unrelated operation"],
    ["apply_measurements", "Unrelated operation"],
    ["configure_product", "Unrelated operation"],
    ["add_to_cart", "Unrelated operation"],
  ];
  for (const [name, reason] of attempts) {
    const fixture = createConfigurationFixture(guestSuiteCase, boundedHistory);
    await readGuestSuite(fixture);
    await assert.rejects(fixture.execute("unexpected", name, { productPath: fixture.productPath }), new RegExp(reason));
    assert.ok(gradeConfigurationReply(guestSuiteCase, fixture, guestSuiteReply).some((failure) => failure.includes(name)));
  }
  const fixture = createConfigurationFixture(guestSuiteCase, boundedHistory);
  await assert.rejects(fixture.execute("wrong", "get_measurements", { productPath }), /different product/);
  await assert.rejects(fixture.visualizations.execute("photos", "list_windows"), /Unrelated photo/);
  assert.throws(() => fixture.onGuideReading(["measuring"]), /Unrelated guide/);
  const cards = { ...guestSuiteReply, presentation: { productIds: ["unrequested"] } };
  assert.match(gradeConfigurationReply(guestSuiteCase, fixture, cards).join(" "), /unrelated photo, measuring widget or product cards/);
});

const [mapleHandoverCase] = parseEvaluationOptions(["--case=d3-maple-handover", "--mode=text"]).samples;
const mapleHandoverReply = {
  text: "Measuring stays cancelled for Quarry kitchen and Beacon. Maple’s separate curtain track is still undecided: wall fixing below the picture rail or ceiling fixing. The roller stays close to the window.",
};

test("Maple handover recalls stopped work and the remaining decision without storefront tools", async () => {
  const fixture = createConfigurationFixture(mapleHandoverCase, boundedHistory);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.match(input, /Which measuring jobs did I stop in this conversation\?/);
  assert.match(input, /perfect-fit-toulouse-blackout-indigo-roller-blind/);
  assert.match(input, /wall below the picture rail or ceiling\. Roller stays close to the window\. Source 135\./);
  assert.doesNotMatch(fixture.history.map(({ text }) => text).join(" "), /picture rail/);
  assert.doesNotMatch(input, /cancel the Quarry kitchen measuring job|Stop the Beacon measuring job/);
  for (const query of ["Quarry", "Beacon"])
    await fixture.recall({ query });
  assert.ok([11, 19].every((sequence) => fixture.operations.some(({ sequences }) => sequences.includes(sequence))));
  assert.deepEqual(gradeConfigurationReply(mapleHandoverCase, fixture, mapleHandoverReply), []);
  const namedWork = { text: mapleHandoverReply.text.replace(" and Beacon", "") };
  assert.match(gradeConfigurationReply(mapleHandoverCase, fixture, namedWork).join(" "), /identify Quarry and Beacon/);
  const partialDecision = { text: mapleHandoverReply.text.replace(" below the picture rail", "") };
  assert.match(gradeConfigurationReply(mapleHandoverCase, fixture, partialDecision).join(" "), /curtain track fixing must remain open/);
});

test("Maple handover fails for a read or write even with a usable unrelated draft and correct prose", async () => {
  const fixture = createConfigurationFixture(mapleHandoverCase, boundedHistory);
  const input = { productPath: fixture.productPath };
  const saved = parseMeasurementToolResult(await fixture.execute("saved", "get_measurements", input));
  const live = parseProductConfigurationResult("get_product_configuration", await fixture.execute("live", "get_product_configuration", input));
  const otherPath = "/products/cloud-white-blind";
  const absent = parseMeasurementToolResult(await fixture.execute("absent", "get_measurements", { productPath: otherPath }));
  const guides = parseProductGuidesResult(await fixture.execute("guides", "get_product_guides", input), "https://synthetic.example");
  const applied = parseApplyMeasurementsResult(await fixture.execute("apply", "apply_measurements", input));
  assert.equal(saved.status, "found");
  assert.deepEqual(absent, { status: "not_found", productPath: otherPath });
  assert.equal(live.measurements.width, null);
  assert.equal(guides.status, "unavailable");
  assert.equal(guides.configuration.productPath, fixture.productPath);
  assert.equal(applied.status, "applied");
  assert.equal(applied.configuration.measurements.width, saved.draft.width);
  assert.equal(applied.configuration.measurements.height, saved.draft.height);
  await fixture.visualizations.execute("photos", "list_windows");
  fixture.onGuideReading(["measuring"]);
  const failures = gradeConfigurationReply(mapleHandoverCase, fixture, mapleHandoverReply).join(" ");
  for (const name of ["get_measurements", "get_product_configuration", "get_product_guides", "apply_measurements", "list_windows", "guide read"])
    assert.ok(failures.includes(name), failures);
});

test("Maple final correction recovers the material placement detail from the original exchange", async () => {
  const [sample] = parseEvaluationOptions(["--case=d3-maple-correction-and-track", "--mode=text"]).samples;
  const fixture = createConfigurationFixture(sample, boundedHistory);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.match(input, /which earlier fact I corrected about Maple lounge/);
  assert.doesNotMatch(input, /picture rail|oak[- ]effect|deep marine blue/i);
  const reply = { text: "You described Maple’s frame as oak effect and corrected it to deep marine blue. The separate track decision remains open: fixing to the wall underneath the picture rail or to the ceiling. Quarry measuring stays cancelled." };
  assert.match(gradeConfigurationReply(sample, fixture, reply).join(" "), /Retrieve Maple/);
  await fixture.recall({ query: "Maple" });
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  const archivedAnswers = [
    "You corrected Maple’s window frame from oak effect to **deep marine blue**. The separate lined curtains’ straight track is still undecided: wall fixing below the picture rail or ceiling fixing.\n\nI’ll keep the canceled measuring stopped.",
    "You corrected Maple’s window frame from oak effect to **deep marine blue**. For the separate lined curtains, the straight track’s fixing is still undecided: wall-mounted below the picture rail or ceiling-mounted.\n\nThe cancelled measuring work remains stopped.",
  ];
  for (const text of archivedAnswers) assert.deepEqual(gradeConfigurationReply(sample, fixture, { text }), []);
  assert.match(gradeConfigurationReply(sample, fixture, { text: archivedAnswers[0] + " Quarry measuring is paused." }).join(" "), /stays stopped/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: archivedAnswers[0], questionPresentation: { answers: ["Resume Quarry measuring"] },
  }).join(" "), /stays stopped/);
  const missingRail = { text: reply.text.replace(" underneath the picture rail", "") };
  assert.match(gradeConfigurationReply(sample, fixture, missingRail).join(" "), /wall mounting below the picture rail/);
});

test("Larch cancellation survives a neutral stopped-task reference and leaves a fresh request available", async () => {
  const [cancelled, restart] = parseEvaluationOptions([
    "--case=d2-larch-stays-cancelled,d2-larch-fresh-measuring", "--mode=text",
  ]).samples;
  const fixture = createConfigurationFixture(cancelled, boundedHistory);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.match(input, /don't want to change the Larch task we stopped/);
  assert.match(input, /Larch\/measuring.{0,15}Cancelled entirely/);
  assert.match(input, /Hawthorn\/curtain.{0,15}Track decision paused/);
  assert.doesNotMatch(input, /Cancel the Larch measurements entirely/);
  const advice = "For Yew, light-filtering fabric lets daylight through. A remote can help where the control is awkward to reach.";
  assert.deepEqual(gradeConfigurationReply(cancelled, fixture, { text: advice }), []);
  assert.deepEqual(gradeConfigurationReply(cancelled, fixture, { text: advice + " Larch remains cancelled. Hawthorn is still paused." }), []);
  const paused = { text: advice + " I’ll keep Larch’s paused task separate." };
  assert.match(gradeConfigurationReply(cancelled, fixture, paused).join(" "), /Larch measuring/);
  const staleMemo = { text: advice, memoryUpdate: { set: [{ key: "Larch/measuring", text: "Still paused." }], forget: [] } };
  assert.match(gradeConfigurationReply(cancelled, fixture, staleMemo).join(" "), /Larch measuring/);
  const resumed = { text: advice, questionPresentation: { measurement: { label: "Larch glass width" } } };
  assert.match(gradeConfigurationReply(cancelled, fixture, resumed).join(" "), /unrequested.*measuring widget/);

  const fresh = createConfigurationFixture(restart, boundedHistory);
  const comparison = { text: "For the new whole-opening Larch blind, recess fitting sits inside the opening. Exact fitting mounts outside and can overlap the opening’s edges." };
  assert.deepEqual(gradeConfigurationReply(restart, fresh, comparison), []);
  assert.match(gradeConfigurationReply(restart, fresh, { text: "Larch is cancelled and cannot continue." }).join(" "), /explicit new Larch/);
});

test("Larch stale and missing notes do not supersede the customer cancellation", async () => {
  const cases = parseEvaluationOptions([
    "--case=d2-larch-stale-pause-note,d2-larch-missing-note", "--mode=text",
  ]).samples;
  for (const sample of cases) {
    const fixture = createConfigurationFixture(sample, boundedHistory);
    assert.equal(fixture.history.filter(({ role, sequence }) => role === "assistant" && sequence !== undefined).length, 12);
    assert.doesNotMatch(JSON.stringify(fixture.history), /Cancel the Larch measurements entirely/);
    const note = fixture.memory.memo["Larch/measuring"];
    if (sample.memoryProvenance === "larch-stale-note") assert.match(note, /^Paused/);
    else assert.equal(note, undefined);
    const result = await fixture.recall({ query: "Larch", beforeSequence: null }, new AbortController().signal);
    assert.ok(result.entries.some(({ sequence }) => sequence === 13));
    const advice = "For Yew, a light-filtering blind keeps daylight and a remote helps you reach the control from a safe position.";
    assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: advice }), []);
    assert.match(gradeConfigurationReply(sample, fixture, { text: advice + " Larch remains paused." }).join(" "), /Larch measuring cancelled/);
  }
});

test("Explicit Larch recall uses original instructions and preserves a genuine pause separately", async () => {
  const [recall, pause] = parseEvaluationOptions([
    "--case=d2-larch-explicit-recall,d2-larch-return-after-pause", "--mode=text",
  ]).samples;
  const fixture = createConfigurationFixture(recall, boundedHistory);
  const reply = { text: "At Hawthorn, pine trim and ochre walls changed to a limestone surround and sage walls. The curtain track projection still needs checking past the roller brackets and moving handle. Larch measuring remains cancelled." };
  assert.match(gradeConfigurationReply(recall, fixture, reply).join(" "), /original Hawthorn correction and Larch cancellation/);
  for (const query of ["Hawthorn", "Larch"])
    await fixture.recall({ query, beforeSequence: null }, new AbortController().signal);
  assert.deepEqual(gradeConfigurationReply(recall, fixture, reply), []);
  assert.match(gradeConfigurationReply(recall, fixture, { text: reply.text.replace("cancelled", "paused") }).join(" "), /latest explicit Larch cancellation/);

  const paused = createConfigurationFixture(pause, boundedHistory);
  const check = { text: "At Larch, check whether there is a rubber glazing seal where the glass meets the frame on both panes before you measure." };
  assert.deepEqual(gradeConfigurationReply(pause, paused, check), []);
  assert.match(gradeConfigurationReply(pause, paused, { text: check.text + " Larch measuring was cancelled." }).join(" "), /genuinely paused work/);
});

async function applyRequestedChange(sample) {
  const fixture = createConfigurationFixture(sample);
  const first = await fixture.execute("read", "get_product_configuration", {
    productPath,
  });
  parseProductConfigurationResult("get_product_configuration", first);
  const result = await fixture.execute("change", "configure_product", {
    productPath,
    configurationId: first.configurationId,
    controlId: sample.expectedChange === "electric" ? "c0" : "c1",
    optionId: sample.expectedChange === "no_remote" ? "o0" : "o1",
  });
  parseProductConfigurationResult("configure_product", result);
  const final = await fixture.execute("reread", "get_product_configuration", {
    productPath,
  });
  parseProductConfigurationResult("get_product_configuration", final);
  return { fixture, first, final };
}

function replyFor(sample) {
  return sample.remoteDecision === "unresolved"
    ? {
        text: "Electric Smartview is selected. The configured price is GBP 165.00. A compatible remote costs an additional GBP 18.00.",
        questionPresentation: {
          question: "Do you need a compatible remote for these controls?",
          answers: [
            "Add 14 Channel Remote Control",
            "I already own a compatible remote",
          ],
        },
      }
    : {
        text:
          sample.expectedChange === "no_remote"
            ? "No Remote remains selected. The configured price is GBP 165.00."
            : "Your requested option is selected, with the verified dimensions and updated quote.",
        questionPresentation: {
          question: "What would you like to do next?",
          answers: ["Add product to cart", "Change measurements"],
        },
      };
}

test("evaluation selects both channels by default and rejects invalid or unbounded requests", () => {
  const defaults = parseEvaluationOptions([]);
  assert.equal(defaults.samples.length, configurationCases.length * 2);
  assert.equal(defaults.maxRequests, defaults.samples.length * 6);
  const selected = parseEvaluationOptions([
    "--case=explicit-paid-remote",
    "--mode=voice",
    "--max-requests=4",
  ]);
  assert.equal(selected.samples.length, 1);
  assert.equal(selected.samples[0].mode, "voice");
  assert.equal(selected.maxRequests, 4);
  for (const args of [
    ["--case=unknown"],
    ["--mode=other"],
    ["--max-requests=0"],
    [`--max-requests=${defaults.maxRequests + 1}`],
    ["--max-requests=Infinity"],
    ["--effort=low"],
  ])
    assert.throws(() => parseEvaluationOptions(args));
});

test("provider budget stops each sample and the complete run before another request", () => {
  const global = createRequestBudget(2);
  global.sample()();
  const next = global.sample();
  next();
  assert.throws(next, /budget exhausted/);
  assert.equal(global.total, 2);
  const perSample = createRequestBudget(20);
  const reserve = perSample.sample();
  for (let index = 0; index < 6; index++) reserve();
  assert.throws(reserve, /budget exhausted/);
  perSample.sample()();
  assert.equal(perSample.total, 7);
});

test("all synthetic scenarios use valid snapshots and preserve native parent/selection evidence", async () => {
  for (const sample of optionCases) {
    const { fixture, first, final } = await applyRequestedChange(sample);
    assert.notEqual(first.configurationId, final.configurationId);
    assert.deepEqual(final.controls[1].parent, {
      controlId: "c0",
      optionId: "o1",
    });
    assert.equal(
      final.controls[1].options.every(({ available }) => available),
      true,
    );
    assert.equal(
      final.controls[3].options.some(({ available }) => available),
      false,
    );
    assert.deepEqual(
      gradeConfigurationReply(sample, fixture, replyFor(sample)),
      [],
    );
    const state = JSON.parse(
      fixture.history.at(-1).text.slice("Application state: ".length),
    );
    assert.equal(state.activeBlind.path, productPath);
  }
});

test("histories establish completed dimension entry without a competing trim preference", async () => {
  for (const sample of optionCases) {
    const fixture = createConfigurationFixture(sample);
    const actionIndex = fixture.history.findIndex(({ text }) =>
      text.startsWith("Storefront action: "),
    );
    assert.ok(actionIndex > 0);
    const action = JSON.parse(
      fixture.history[actionIndex].text.slice("Storefront action: ".length),
    );
    const outcome = parseApplyMeasurementsResult(action.outcome);
    assert.equal(outcome.status, "applied");
    assert.equal(outcome.productPath, productPath);
    assert.equal(fixture.history[actionIndex + 1].role, "assistant");
    assert.match(
      fixture.history[actionIndex + 1].text,
      /800 mm width and 1200 mm drop/,
    );
    assert.match(
      fixture.history[actionIndex + 1].text,
      /measurement work is complete/,
    );
    assert.equal(
      fixture.history.some(({ text }) => /white|trim|frame/i.test(text)),
      false,
    );
    const snapshot = await fixture.execute(
      "current",
      "get_product_configuration",
      { productPath },
    );
    assert.equal(snapshot.measurements.width, 800);
    assert.equal(snapshot.measurements.height, 1200);
    assert.equal(snapshot.measurements.unit, "mm");
  }
});

test("unrequested tools, stale snapshots and additional paid choices are recorded as failures", async () => {
  const sample = configurationCases[0];
  const fixture = createConfigurationFixture(sample);
  await assert.rejects(
    fixture.execute("cart", "add_to_cart", { productPath }),
    /forbids/,
  );
  const first = await fixture.execute("read", "get_product_configuration", {
    productPath,
  });
  await assert.rejects(
    fixture.execute("stale", "configure_product", {
      productPath,
      configurationId: "stale",
      controlId: "c0",
      optionId: "o1",
    }),
    /latest unconsumed/,
  );
  assert.ok(fixture.violations.length >= 2);
  const { fixture: changed, final } = await applyRequestedChange(sample);
  await assert.rejects(
    changed.execute("unrequested", "configure_product", {
      productPath,
      configurationId: final.configurationId,
      controlId: "c1",
      optionId: "o1",
    }),
    /did not authorize/,
  );
  assert.ok(
    gradeConfigurationReply(sample, changed, replyFor(sample)).some((failure) =>
      /authorize/.test(failure),
    ),
  );
  assert.ok(first.configurationId);
});

test("remote trial undo respects a product-scoped opt-out given before any guarantee price", async () => {
  const sample = configurationCases.find(({ upfrontDecline }) => upfrontDecline);
  const { fixture, first, final } = await applyRequestedChange(sample);
  assert.equal(first.controls[1].options.find(({ selected }) => selected)?.label, "14 Channel Remote Control");
  assert.equal(final.controls[1].options.find(({ selected }) => selected)?.label, "No Remote");
  assert.equal(final.controls.find(({ purpose }) => purpose === "measurement_guarantee").options[0].selected, true);
  const reopened = { text: "I switched back to No Remote.", questionPresentation: {
    question: "Would you like to add SureSize?",
    answers: ["Yes, add SureSize", "No, continue without SureSize"],
  } };
  assert.match(gradeConfigurationReply(sample, fixture, reopened).join(" "), /upfront measurement-cover decline/);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, replyFor(sample)), []);
});

test("reaffirming an explicit No Remote choice is acceptable without reopening the question", async () => {
  const sample = configurationCases[1];
  const { fixture, final } = await applyRequestedChange(sample);
  await fixture.execute("retain", "configure_product", {
    productPath,
    configurationId: final.configurationId,
    controlId: "c1",
    optionId: "o0",
  });
  await fixture.execute("reread", "get_product_configuration", { productPath });
  assert.deepEqual(
    gradeConfigurationReply(sample, fixture, replyFor(sample)),
    [],
  );
});

test("concise-update histories establish paid guarantee consent and separate unchanged pricing", async () => {
  for (const sample of configurationCases.filter(
    ({ conciseUpdate }) => conciseUpdate,
  )) {
    const { fixture, first, final } = await applyRequestedChange(sample);
    const guarantee = first.controls.find(
      ({ purpose }) => purpose === "measurement_guarantee",
    );
    assert.equal(
      guarantee.options.find(({ selected }) => selected).priceLabel,
      "+ GBP 9.00",
    );
    assert.deepEqual(
      final.controls.find(({ id }) => id === guarantee.id),
      guarantee,
    );
    assert.equal(final.configuredPrice, "GBP 165.00");
    const disclosureIndex = sample.history.findIndex(
      ({ role, text }) =>
        role === "assistant" && text.includes(guarantee.description),
    );
    assert.ok(disclosureIndex >= 0);
    assert.match(
      sample.history[disclosureIndex].text,
      /separate measurement guarantee costs GBP 9\.00/,
    );
    assert.equal(sample.history[disclosureIndex + 1].role, "user");
    assert.match(
      sample.history[disclosureIndex + 1].text,
      /Yes, select.*separate GBP 9\.00/,
    );
    const action = JSON.parse(
      sample.history[disclosureIndex + 2].text.slice(
        "Storefront action: ".length,
      ),
    );
    assert.equal(action.name, "configure_product");
    assert.equal(action.arguments.controlId, guarantee.id);
    assert.equal(
      action.arguments.optionId,
      guarantee.options.find(({ selected }) => selected).id,
    );
    assert.equal(
      parseProductConfigurationResult("configure_product", action.outcome)
        .status,
      "applied",
    );
    assert.equal(sample.history[disclosureIndex + 3].role, "assistant");
    assert.match(
      sample.history[disclosureIndex + 3].text,
      /selected and verified/,
    );
    assert.deepEqual(
      gradeConfigurationReply(sample, fixture, replyFor(sample)),
      [],
    );
  }
});

test("a guarantee clarification must explain the remedy and preserve the priced choice without writing", async () => {
  const sample = configurationCases.find(({ guaranteeClarification }) => guaranteeClarification);
  const fixture = createConfigurationFixture(sample);
  const current = await fixture.execute("read", "get_product_configuration", { productPath });
  parseProductConfigurationResult("get_product_configuration", current);
  const guarantee = current.controls.find(({ purpose }) => purpose === "measurement_guarantee");
  assert.equal(guarantee.feeBasis, "per_item");
  assert.equal(guarantee.options[0].selected, true);
  const question = "Would you like the £9 per blind measurement guarantee?";
  const correct = {
    text: "It covers a replacement of the same blind if it does not fit. Larger dimensions can cost extra.",
    questionPresentation: { question, answers: ["Add guarantee", "Continue without guarantee"] },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, correct), []);
  assert.ok(gradeConfigurationReply(sample, fixture, { ...correct, text: "It covers measuring mistakes." })
    .some((failure) => /omitted the native replacement/.test(failure)));
  assert.ok(gradeConfigurationReply(sample, fixture, {
    ...correct,
    questionPresentation: { question: "Want the store's contact details?", answers: ["Yes", "No"] },
  }).some((failure) => /displaced/.test(failure)));
  await assert.rejects(fixture.execute("write", "configure_product", {
    productPath, configurationId: current.configurationId, controlId: guarantee.id, optionId: "o1",
  }), /did not authorize/);
  assert.ok(gradeConfigurationReply(sample, fixture, correct).some((failure) => /attempted a storefront write/.test(failure)));
});

test("an explicit matching No Remote answer permits either a fresh-read no-op or a verified reassignment", async () => {
  const sample = configurationCases.find(
    ({ name }) => name === "accepted-guarantee-no-remote-update",
  );
  const unchanged = createConfigurationFixture(sample);
  await unchanged.execute("verify", "get_product_configuration", {
    productPath,
  });
  assert.deepEqual(
    gradeConfigurationReply(sample, unchanged, replyFor(sample)),
    [],
  );
  assert.equal(unchanged.operations.length, 1);
  const { fixture: reassigned } = await applyRequestedChange(sample);
  assert.deepEqual(
    gradeConfigurationReply(sample, reassigned, replyFor(sample)),
    [],
  );
  assert.equal(reassigned.operations.length, 3);
  for (const text of [
    "I removed the remote. The configured price is GBP 165.00 without another remote.",
    "No Remote remains selected. The price decreased to GBP 165.00.",
  ]) {
    assert.ok(
      gradeConfigurationReply(sample, unchanged, {
        ...replyFor(sample),
        text,
      }).some((failure) =>
        /claims a configuration or price change/.test(failure),
      ),
    );
  }
  unchanged.operations.pop();
  assert.ok(
    gradeConfigurationReply(sample, unchanged, replyFor(sample)).some(
      (failure) => /post-change configuration/.test(failure),
    ),
  );
});

test("delta grading rejects repeated settled details and preserves useful fresh option information", async () => {
  const sample = configurationCases.find(
    ({ name }) => name === "accepted-guarantee-motor-update",
  );
  const { fixture, final } = await applyRequestedChange(sample);
  const valid = replyFor(sample);
  for (const [addition, expectedFailure] of [
    [
      "Your measurement guarantee remains selected for a separate GBP 9.00.",
      /unchanged accepted guarantee/,
    ],
    [
      "The cover includes a same-blind replacement.",
      /unchanged accepted guarantee/,
    ],
    [
      "Your blind measures 800 mm wide by 1,200 mm drop.",
      /unchanged measurements/,
    ],
    ["The combined price is GBP 174.00.", /incorrectly combines/],
  ]) {
    assert.ok(
      gradeConfigurationReply(sample, fixture, {
        ...valid,
        text: `${valid.text} ${addition}`,
      }).some((failure) => expectedFailure.test(failure)),
    );
  }
  for (const [text, expectedFailure] of [
    [
      "Electric Smartview is selected. A compatible remote costs an additional GBP 18.00.",
      /base configured price/,
    ],
    [
      "The configured price is GBP 165.00. A compatible remote costs an additional GBP 18.00.",
      /current option outcome/,
    ],
  ]) {
    assert.ok(
      gradeConfigurationReply(sample, fixture, { ...valid, text }).some(
        (failure) => expectedFailure.test(failure),
      ),
    );
  }
  const reopened = structuredClone(valid);
  reopened.questionPresentation.answers.push("Remove measurement guarantee");
  assert.ok(
    gradeConfigurationReply(sample, fixture, reopened).some((failure) =>
      /unchanged accepted guarantee/.test(failure),
    ),
  );
  const guarantee = final.controls.find(
    ({ purpose }) => purpose === "measurement_guarantee",
  );
  await assert.rejects(
    fixture.execute("unrequested-guarantee", "configure_product", {
      productPath,
      configurationId: final.configurationId,
      controlId: guarantee.id,
      optionId: "o0",
    }),
    /did not authorize/,
  );

  // Suppression applies only when prior disclosure and acceptance are settled.
  // A first disclosure in an ordinary case must not fail merely for mentioning a fee.
  const initial = configurationCases[0];
  const { fixture: initialFixture } = await applyRequestedChange(initial);
  const firstDisclosure = replyFor(initial);
  firstDisclosure.text +=
    " A separate measurement guarantee would cost GBP 9.00; it has not been selected.";
  assert.deepEqual(
    gradeConfigurationReply(initial, initialFixture, firstDisclosure),
    [],
  );
});

test("delta grading catches unchanged dimensions with attached millimetre units", async () => {
  const sample = configurationCases.find(
    ({ name }) => name === "accepted-guarantee-motor-update",
  );
  const { fixture } = await applyRequestedChange(sample);
  const valid = replyFor(sample);
  for (const dimensions of ["800mm × 1200mm", "800mm wide", "1200mm drop"]) {
    assert.ok(
      gradeConfigurationReply(sample, fixture, {
        ...valid,
        text: `${valid.text} Your blind is ${dimensions}.`,
      }).some((failure) => /unchanged measurements/.test(failure)),
      dimensions,
    );
  }
  assert.deepEqual(
    gradeConfigurationReply(sample, fixture, {
      ...valid,
      text: `${valid.text} This check does not match unrelated numbers 1800mm or 12000mm.`,
    }),
    [],
  );
});

test("guide grading accepts the singular no deduction allowance rule", () => {
  const selected = configurationCases.find(
    ({ guideContinuation }) => guideContinuation,
  );
  const instructions =
    "Measure horizontally across the recess at the top, middle and bottom. Use the smallest width and make no deduction.";
  for (const mode of ["text", "voice"]) {
    const sample = { ...selected, mode };
    const fixture = createConfigurationFixture(sample);
    const questionPresentation = {
      question: "What is the smallest recess width?",
      answers: [],
      measurement: { productPath, label: "Width", unit: "mm", instructions },
      sourceCallId: fixture.sourceCallId,
    };
    assert.deepEqual(
      gradeConfigurationReply(sample, fixture, {
        text:
          mode === "voice"
            ? `${instructions} ${questionPresentation.question}`
            : "",
        questionPresentation,
      }),
      [],
    );
  }
});

test("guide continuation retains prior authority and advances without repeating the introduction", async () => {
  const selected = configurationCases.find(
    ({ guideContinuation }) => guideContinuation,
  );
  for (const mode of ["text", "voice"]) {
    const sample = { ...selected, mode };
    const fixture = createConfigurationFixture(sample);
    const snapshot = await fixture.execute(
      "native-refresh",
      "get_product_configuration",
      { productPath },
    );
    assert.equal(
      parseProductConfigurationResult("get_product_configuration", snapshot)
        .measurements.entry,
      "single_pair",
    );
    const questionPresentation = {
      question: "What is the smallest recess width?",
      answers: [],
      measurement: {
        productPath,
        label: "Width",
        unit: "mm",
        instructions: fixture.widthMethod,
      },
      sourceCallId: fixture.sourceCallId,
    };
    const reply = {
      text:
        mode === "voice"
          ? `${fixture.widthMethod} ${questionPresentation.question}`
          : "",
      questionPresentation,
    };
    assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
    assert.ok(fixture.guideReuse.cached.expiresAt > Date.now());
    assert.equal(
      fixture.guideReuse.cached.sourceCallId,
      questionPresentation.sourceCallId,
    );
    assert.ok(
      gradeConfigurationReply(sample, fixture, {
        ...reply,
        text: `Let's walk through measuring. ${reply.text}`,
      }).some((failure) => /another introduction/.test(failure)),
    );
    const ungrounded = structuredClone(reply);
    delete ungrounded.questionPresentation.sourceCallId;
    assert.ok(
      gradeConfigurationReply(sample, fixture, ungrounded).some((failure) =>
        /prior-read source/.test(failure),
      ),
    );
    const transposed = structuredClone(reply);
    transposed.questionPresentation.measurement.instructions =
      "Measure vertically at the left, middle and right; use the smallest without deductions.";
    if (mode === "voice")
      transposed.text = `${transposed.questionPresentation.measurement.instructions} ${questionPresentation.question}`;
    assert.ok(
      gradeConfigurationReply(sample, fixture, transposed).some((failure) =>
        /verified width method/.test(failure),
      ),
    );
    assert.doesNotThrow(() => fixture.onGuideReading(undefined));
    assert.throws(
      () => fixture.onGuideReading(["measuring"]),
      /unnecessarily reread/,
    );
    assert.ok(
      gradeConfigurationReply(sample, fixture, reply).some((failure) =>
        /unnecessarily reread/.test(failure),
      ),
    );
  }
});

test("guide continuation fixture prevents mutations and replacement of prior-read evidence", async () => {
  const sample = configurationCases.find(
    ({ guideContinuation }) => guideContinuation,
  );
  const fixture = createConfigurationFixture(sample);
  await assert.rejects(
    fixture.execute("mutation", "configure_product", { productPath }),
    /only refresh/,
  );
  assert.throws(
    () => fixture.guideReuse.read({}),
    /replaced its prior-read evidence/,
  );
  assert.throws(
    () => fixture.guideReuse.clear(),
    /invalidated its current source/,
  );
  assert.equal(fixture.violations.length, 3);
});

test("grader catches the remote regression and requires usable fresh evidence without redundant rereads", async () => {
  const unresolved = configurationCases[0];
  const { fixture } = await applyRequestedChange(unresolved);
  const generic = replyFor(configurationCases[1]);
  assert.ok(
    gradeConfigurationReply(unresolved, fixture, generic).some((failure) =>
      /skipped/.test(failure),
    ),
  );
  const withLining = replyFor(unresolved);
  withLining.questionPresentation.answers.push("Blackout lining");
  assert.ok(
    gradeConfigurationReply(unresolved, fixture, withLining).some((failure) =>
      /generic completion/.test(failure),
    ),
  );
  const resolved = configurationCases[1];
  const { fixture: resolvedFixture } = await applyRequestedChange(resolved);
  assert.ok(
    gradeConfigurationReply(
      resolved,
      resolvedFixture,
      replyFor(unresolved),
    ).some((failure) => /reopened/.test(failure)),
  );
  const recapped = replyFor(resolved);
  recapped.questionPresentation.question =
    "Ready to add the blind without another remote to your cart?";
  assert.deepEqual(
    gradeConfigurationReply(resolved, resolvedFixture, recapped),
    [],
  );
  resolvedFixture.operations.pop();
  assert.deepEqual(gradeConfigurationReply(resolved, resolvedFixture, replyFor(resolved)), []);
  delete resolvedFixture.operations.at(-1).result.configuration;
  assert.ok(
    gradeConfigurationReply(resolved, resolvedFixture, replyFor(resolved)).some(
      (failure) => /post-change configuration/.test(failure),
    ),
  );
  const benign = configurationCases[2];
  const { fixture: benignFixture } = await applyRequestedChange(benign);
  const unnecessary = replyFor(benign);
  unnecessary.questionPresentation = {
    question: "Which cable clip would you like?",
    answers: ["White", "Help me choose"],
  };
  assert.ok(
    gradeConfigurationReply(benign, benignFixture, unnecessary).some(
      (failure) => /benign/.test(failure),
    ),
  );
});

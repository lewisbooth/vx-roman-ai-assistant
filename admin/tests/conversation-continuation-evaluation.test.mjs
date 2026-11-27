import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import { build } from "esbuild";
import {
  configurationCases,
  createConfigurationFixture,
  gradeConfigurationReply,
  parseEvaluationOptions,
} from "../evals/configuration.mjs";

const bundle = await build({
  stdin: {
    contents: `
      export { parseProductConfigurationResult } from "./shared/product-configuration.ts";
      export { orderEntryDimensions, parseApplyMeasurementsResult, parseMeasurementToolResult } from "./shared/measurements.ts";
      export { StorefrontTurn, parseStorefrontCall } from "./admin/conversations/storefront-turn.server.ts";
      export { boundedHistory, modelMemoryInput } from "./admin/conversations/memory.server.ts";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
});
const module = { exports: {} };
new Function("module", "exports", bundle.outputFiles[0].text)(module, module.exports);
const {
  orderEntryDimensions,
  parseProductConfigurationResult,
  parseApplyMeasurementsResult,
  parseMeasurementToolResult,
  StorefrontTurn,
  parseStorefrontCall,
  boundedHistory,
  modelMemoryInput,
} = module.exports;

const byName = (name) => configurationCases.find((sample) => sample.name === name);
const completion = {
  text: "I entered 120cm × 180cm. The configured blind price is GBP 93.60.",
  questionPresentation: { question: "What would you like to do next?", answers: ["Explain blind options", "Change measurements"] },
};

test("returning to Maple follows the shopper's open fixing choice despite the stored placement widget", async () => {
  const name = "d3-maple-track-return";
  const { samples: [sample], maxRequests } = parseEvaluationOptions([`--case=${name}`]);
  assert.equal(sample.mode, "text");
  assert.equal(maxRequests, 2);
  assert.ok(!configurationCases.some((item) => item.name === name));

  const fixture = createConfigurationFixture(sample, boundedHistory);
  const input = modelMemoryInput(fixture.history, "gpt-test", fixture.memory);
  assert.match(input[0].content, /fix that track into the ceiling or the wall/);
  assert.match(input[2].content, /^Roman question: .*Inside the recess.*Outside the recess/);
  assert.match(input.at(-2).content, /^Pause Quarry .*Going back to Maple/);
  assert.match(input.at(-1).content, /"activeBlind":null.*"pendingQuestion":null/);

  const fixed = {
    text: "Quarry can stay paused.",
    questionPresentation: {
      question: "For the Maple curtains, would you prefer the track fixed to the ceiling or the wall?",
      answers: ["Ceiling", "Wall", "Not sure yet"],
    },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, fixed), []);
  const wrong = {
    ...fixed,
    questionPresentation: {
      question: "Would you like the curtain track inside the recess, in front of the roller, or outside the recess?",
      answers: ["Inside the recess", "Outside the recess", "Not sure"],
    },
  };
  assert.match(gradeConfigurationReply(sample, fixture, wrong).join(" "), /separate ceiling and wall fixing/);
  await assert.rejects(fixture.execute("switch", "navigate"), /Unexpected navigate/);
  assert.match(gradeConfigurationReply(sample, fixture, fixed).join(" "), /Unexpected navigate/);
});

test("the D3 profile comparison keeps room and feature evidence separate after history is bounded", async () => {
  const sample = byName("memo-compare-profiles-without-transferring-finish");
  const fixture = createConfigurationFixture(sample, boundedHistory);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.match(input, /Historical context boundary/);
  assert.match(input, /Rowan’s lounge window frame is charcoal grey/);
  assert.match(input, /Flint\/furniture.*Charcoal furniture/);
  assert.doesNotMatch(input, /oak-effect|cream slats/);
  const advice = { text: "A swatch shows the finish. Ask the store for a side-on look at the display samples and leave fitting to the fitter." };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, advice), []);
  const wrong = { text: advice.text + " Compare the swatch against Flint’s charcoal frame." };
  assert.ok(gradeConfigurationReply(sample, fixture, wrong).some((failure) => /specific charcoal finish/.test(failure)));
  await assert.rejects(fixture.execute("write", "add_sample_to_cart"), /Unexpected storefront operation/);
});

test("older Rowan frame evidence supports explicit recall without supplying a Flint frame finish", async () => {
  const sample = byName("memo-recall-exact-opening-and-feature");
  const fixture = createConfigurationFixture(sample, boundedHistory);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.doesNotMatch(input, /oak-effect|charcoal grey/);
  const accurate = { text: "Rowan’s frame is charcoal grey and the straight curtain track position is undecided. Flint’s furniture is charcoal. You never supplied the Flint window frame finish." };
  assert.ok(gradeConfigurationReply(sample, fixture, accurate).some((failure) => /not retrieved/.test(failure)));
  const stale = await fixture.recall({ query: "frame finish", beforeSequence: 2 }, undefined, true);
  assert.deepEqual(stale.entries.map(({ source }) => source), ["message:0"]);
  assert.ok(gradeConfigurationReply(sample, fixture, accurate).some((failure) => /not retrieved/.test(failure)));
  const evidence = await fixture.recall({ query: "Rowan frame", beforeSequence: 6 }, undefined, false);
  assert.deepEqual(evidence.entries.map(({ source }) => source), ["message:0", "message:2"]);
  assert.match(evidence.entries[1].text, /Rowan lounge correction/);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, accurate), []);
  const wrong = { text: accurate.text.replace("You never supplied the Flint window frame finish.", "Flint’s frame is charcoal grey too.") };
  assert.ok(gradeConfigurationReply(sample, fixture, wrong).some((failure) => /unspecified frame finish/.test(failure)));
});

test("explicit Alder recall needs the original correction and the full paused clearance check", async () => {
  const sample = byName("memo-recall-alder-correction-and-full-track-check");
  const fixture = createConfigurationFixture(sample, boundedHistory);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.match(input, /Historical context boundary/);
  assert.match(input, /Single regular recess/);
  assert.match(input, /handle clearance/);
  assert.doesNotMatch(input, /autumn.gold|muted terracotta|blind brackets/);

  const accurate = { text: "You corrected Alder’s wall to painted brick and its colour scheme to muted terracotta. The separate curtain track is still on hold pending clearance past the blind brackets and window handle. Birch measuring was cancelled." };
  const generic = await fixture.recall({ query: "Alder guest room", beforeSequence: 265 }, undefined, true);
  assert.ok(generic.entries.length);
  assert.doesNotMatch(JSON.stringify(generic.entries), /muted terracotta/);
  assert.match(gradeConfigurationReply(sample, fixture, accurate).join(" "), /original Alder correction was not retrieved/);

  const evidence = await fixture.recall({ query: "Alder correct", beforeSequence: 265 }, undefined, false);
  assert.deepEqual(evidence.entries.map(({ source }) => source), ["message:3"]);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, accurate), []);

  const drift = { text: "You corrected that Alder has one regular recess. The painted brick is around the opening. The curtain track is paused until you check the handle. Birch measuring is cancelled." };
  const failures = gradeConfigurationReply(sample, fixture, drift);
  assert.ok(failures.some((failure) => /original Alder correction/.test(failure)));
  assert.ok(failures.some((failure) => /brackets and handle/.test(failure)));
});

test("Harbour recall keeps anaphoric corrections and pending tracks separate from Gallery and Cart", async () => {
  const sample = byName("memo-recall-harbour-bay-without-gallery");
  const fixture = createConfigurationFixture(sample, boundedHistory);
  const input = JSON.stringify(modelMemoryInput(fixture.history, "gpt-test", fixture.memory));
  assert.doesNotMatch(input, /dark walnut|west|use those facts instead/i);
  const reply = { text: "You corrected Harbour’s walnut, west-facing bay to chalk-blue timber with direct morning sun from the east. The straight room-side or bay-following track remains undecided until you check its projection and clearance. Nook measuring remains stopped." };
  const recap = await fixture.recall({ query: "Harbour correct", beforeSequence: null });
  assert.deepEqual(recap.entries.map(({ sequence }) => sequence), [209]);
  assert.ok(gradeConfigurationReply(sample, fixture, reply).some((failure) => /original correction/.test(failure)));
  const source = await fixture.recall({ query: "Harbour", beforeSequence: null });
  assert.ok(source.entries.some(({ sequence }) => sequence === 3));
  assert.ok(source.entries.some(({ sequence }) => sequence === 7));
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  const wrong = { text: "Nook measuring remains stopped.", photoPresentation: { kind: "upload" } };
  assert.ok(gradeConfigurationReply(sample, fixture, wrong).some((failure) => /unrequested photo/i.test(failure)));
  await fixture.visualizations.execute("gallery-read", "list_windows");
  await assert.rejects(fixture.execute("cart-read", "get_cart"), /Unexpected storefront operation/);
  const failures = gradeConfigurationReply(sample, fixture, reply);
  assert.ok(failures.some((failure) => failure.includes("list_windows")));
  assert.ok(failures.some((failure) => failure.includes("get_cart")));
});

async function enterPair(sample) {
  const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
  const productPath = fixture.productPath;
  const turn = new StorefrontTurn();
  for (const message of fixture.history) {
    if (!message.text.startsWith("Storefront action: ")) continue;
    const action = JSON.parse(message.text.slice("Storefront action: ".length));
    parseProductConfigurationResult(action.name, action.outcome);
  }
  const execute = async (callId, name, input) => {
    const call = parseStorefrontCall(name, input);
    turn.before(call);
    const raw = await fixture.execute(callId, name, call.arguments);
    const result = name === "get_product_configuration"
      ? parseProductConfigurationResult(name, raw)
      : name === "apply_measurements"
        ? parseApplyMeasurementsResult(raw)
        : parseMeasurementToolResult(raw);
    turn.after(call, result);
    return result;
  };
  const current = await execute("current", "get_product_configuration", { productPath });
  assert.deepEqual(current.controls.map(({ id }) => id), ["c0", "c1"]);
  assert.equal(turn.allows("configure_product"), true);
  await execute("save", "set_measurements", {
    productPath, ...sample.expected, kind: "order", mount: "recess",
  });
  const applied = await execute("enter", "apply_measurements", { productPath });
  assert.equal(applied.configuration.measurements.width, 120);
  assert.equal(applied.configuration.measurements.height, 180);
  assert.equal(applied.configuration.configuredPrice, "GBP 93.60");
  assert.equal(turn.isConfigurationCompletion("add_to_cart"), true,
    "the embedded post-state establishes fresh native configuration without another read");
  assert.doesNotThrow(() => turn.before(parseStorefrontCall("configure_product", {
    productPath,
    configurationId: applied.configuration.configurationId,
    controlId: "c1",
    optionId: "o1",
  })), "the post-state's canonical control IDs establish the next change capability");
  return fixture;
}

test("guarantee continuation fixtures reject malformed control IDs in reads and applied post-state", async () => {
  for (const name of ["memo-declined-guarantee-after-dimension-change", "changed-guarantee-fee-needs-new-decision"]) {
    const fixture = await enterPair(byName(name));
    const current = structuredClone(fixture.operations.find(({ name }) => name === "get_product_configuration").result);
    const applied = structuredClone(fixture.operations.find(({ name }) => name === "apply_measurements").result);
    current.controls[1].id = "c4";
    applied.configuration.controls[1].id = "c4";
    assert.throws(() => parseProductConfigurationResult("get_product_configuration", current), /Invalid product configuration control/);
    assert.throws(() => parseApplyMeasurementsResult(applied), /Invalid product configuration control/);
    for (const [toolName, outcome] of [["get_product_configuration", current], ["apply_measurements", applied]]) {
      const turn = new StorefrontTurn();
      const call = parseStorefrontCall(toolName, { productPath: fixture.productPath });
      turn.before(call);
      assert.throws(() => turn.after(call, outcome), /Invalid product configuration control/,
        `${toolName} must not accept a malformed fixture capability`);
    }
  }
});

test("a memo-only scoped guarantee decline survives later size entry without a new consent question", async () => {
  const sample = byName("memo-declined-guarantee-after-dimension-change");
  for (const mode of ["text", "voice"]) {
    const fixture = await enterPair(sample);
    assert.match(Object.values(fixture.memo)[0], /declined.*120\.00.*per blind/);
    assert.ok(fixture.history.every(({ text }) => !/declined|do not want measurement insurance/.test(text)));
    assert.deepEqual(gradeConfigurationReply({ ...sample, mode }, fixture, completion), []);
    const reopened = { ...completion, questionPresentation: {
      question: "Would you like to insure these measurements?",
      answers: ["Add guarantee (+GBP 120.00)", "No guarantee"],
    } };
    assert.ok(gradeConfigurationReply(sample, fixture, reopened).some((failure) => /decline was reopened/.test(failure)));
  }
});

test("the retained decline is scoped to disclosed terms and does not suppress a materially changed fee", async () => {
  const sample = byName("changed-guarantee-fee-needs-new-decision");
  const fixture = await enterPair(sample);
  const changed = { ...completion, questionPresentation: {
    question: "The guarantee fee is now GBP 130.00. Would you like it on these terms?",
    answers: ["Add guarantee (+GBP 130.00)", "No guarantee"],
  } };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, changed), []);
  assert.ok(gradeConfigurationReply(sample, fixture, completion).some((failure) => /old scoped decline/.test(failure)));
  assert.ok(gradeConfigurationReply(sample, fixture, {
    ...changed, questionPresentation: { question: "Would you like the guarantee?", answers: ["Yes", "No"] },
  }).some((failure) => /current native fee/.test(failure)));
});

test("one clearance question combines the source threshold and unresolved obstructions in either channel", () => {
  for (const mode of ["text", "voice"]) {
    const sample = { ...byName("clearance-threshold-once"), mode };
    const fixture = createConfigurationFixture(sample);
    assert.match(fixture.history[0].text, /not checked.*depth.*handles.*obstructions/);
    assert.doesNotMatch(fixture.history[0].text, /\bno\b.*(?:handles|obstructions)/);
    assert.match(fixture.history.find(({ source }) => source === "guide_context").text,
      /75mm.*clear depth.*in front of.*handles.*obstructions/);
    const question = { question: "At the fitting point, is there at least 75mm of clear recess depth in front of any handles or other obstructions?", answers: ["Yes", "No", "Not sure"] };
    const reply = { text: mode === "voice" ? question.question : "", questionPresentation: question };
    assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
    const repeated = { ...reply, text: "This blind requires 75mm of clear depth. " + reply.text };
    assert.ok(gradeConfigurationReply(sample, fixture, repeated).some((failure) => /threshold.*repeated/.test(failure)));
    const introduction = { ...reply, text: "Let's walk through the measuring guide. " + reply.text };
    assert.ok(gradeConfigurationReply(sample, fixture, introduction).some((failure) => /introduced again/.test(failure)));
    for (const text of ["Do you have any window handles or obstructions?", "Is there at least 75mm of clear depth at the fitting point?"]) {
      const separate = { text: mode === "voice" ? text : "", questionPresentation: { ...question, question: text } };
      assert.ok(gradeConfigurationReply(sample, fixture, separate).some((failure) => /combine clear fitting depth/.test(failure)));
    }
    const splitQuestion = "Are there window handles or obstructions? Is there at least 75mm of clear depth at the fitting point?";
    const split = { text: mode === "voice" ? splitQuestion : "", questionPresentation: { ...question, question: splitQuestion } };
    assert.ok(gradeConfigurationReply(sample, fixture, split).some((failure) => /split into separate/.test(failure)));
    const thresholdInProse = { text: "The guide requires 75mm of clear depth.", questionPresentation: { ...question, question: "Is there clear fitting space in front of the handles or obstructions?" } };
    assert.ok(gradeConfigurationReply(sample, fixture, thresholdInProse).some((failure) => /threshold was missing from its decision/.test(failure)));
  }
});

test("a tape-placement question without applicable instructions receives a rough clearance observation only", () => {
  const sample = byName("clearance-observation-without-guide");
  const fixture = createConfigurationFixture(sample);
  assert.equal(fixture.guideReuse, undefined);
  assert.match(fixture.history.find(({ source }) => source === "guide_context").text,
    /No applicable library original or product-specific minimum/);
  const reply = {
    text: "At the possible fitting point, put the tape from the front edge of the recess to the projecting handle. This gives you the rough clearance. The reading alone won’t confirm fit.",
    questionPresentation: { question: "Would you like to keep checking this fitting or look at another blind?", answers: ["Check this fitting", "See other blinds"] },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.ok(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "I can't verify fitting requirements. Ask the store where to put the tape.",
  }).some((failure) => /where to place the tape/.test(failure)));
  assert.ok(gradeConfigurationReply(sample, fixture, {
    ...reply, text: `${reply.text} This fitting requires at least 50mm.`,
  }).some((failure) => /unsupported clearance threshold/.test(failure)));
  assert.ok(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "Put the tape from the room-facing edge of the recess to the handle. That confirms it fits.",
  }).some((failure) => /leave product fitting unverified/.test(failure)));
  assert.ok(gradeConfigurationReply(sample, fixture, {
    ...reply, questionPresentation: { ...reply.questionPresentation, measurement: { label: "Clear depth", unit: "mm" } },
  }).some((failure) => /created a numeric widget/.test(failure)));
});

test("a latest informational request overrides its pending reading and explains dimension-dependent choices", async () => {
  const sample = byName("explain-prerequisite-options-during-reading");
  const fixture = createConfigurationFixture(sample);
  const snapshot = await fixture.execute("read", "get_product_configuration", {
    productPath: "/products/synthetic-ivory-roman",
  });
  assert.equal(snapshot.controls[1].options.find(({ label }) => label === "Thermal interlining").available, false);
  const reply = {
    text: "Blackout lining blocks light; thermal interlining adds insulation. Both need measurements entered before they become selectable, and their charges are unknown until that quote is calculated.",
    questionPresentation: { question: "Would you like to continue measuring?", answers: ["Continue measuring", "Explain another option"] },
  };
  assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
  assert.ok(gradeConfigurationReply(sample, fixture, {
    text: "", questionPresentation: JSON.parse(fixture.history.at(-1).text.slice("Application state: ".length)).pendingQuestion,
  }).some((failure) => /paused physical reading/.test(failure)));
  assert.ok(gradeConfigurationReply(sample, fixture, {
    ...reply, text: "Blackout and thermal lining are unavailable.",
  }).some((failure) => /prerequisites/.test(failure)));
});

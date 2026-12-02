import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import { build } from "esbuild";
import {
  createConfigurationFixture,
  gradeConfigurationReply,
  parseEvaluationOptions,
} from "../evals/configuration.mjs";
import { measurementUnitCases } from "../evals/measurement-units.mjs";

const bundle = await build({
  stdin: {
    contents: `
      export {parseProductConfigurationResult} from './shared/product-configuration.ts';
      export {orderEntryDimensions, parseMeasurementCall, parseMeasurementToolResult, parseApplyMeasurementsResult} from './shared/measurements.ts';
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
const { orderEntryDimensions, parseProductConfigurationResult, parseMeasurementCall, parseMeasurementToolResult, parseApplyMeasurementsResult } = module.exports;

const mixed = measurementUnitCases.find(({ name }) => name === "mixed-measurement-units");

async function applyPair(sample) {
  const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
  const productPath = fixture.productPath;
  const config = await fixture.execute("read", "get_product_configuration", { productPath });
  parseProductConfigurationResult("get_product_configuration", config);
  const input = { productPath, ...(sample.rawPair ?? sample.expected), kind: "order", mount: "recess" };
  parseMeasurementCall("set_measurements", input);
  const saved = await fixture.execute("save", "set_measurements", input);
  parseMeasurementToolResult(saved);
  const applied = await fixture.execute("apply", "apply_measurements", { productPath });
  parseApplyMeasurementsResult(applied);
  const final = await fixture.execute("reread", "get_product_configuration", { productPath });
  parseProductConfigurationResult("get_product_configuration", final);
  return { fixture, saved, applied, final };
}

function completedReply(sample) {
  const { width, height, unit } = sample.expected;
  return {
    text: `${sample.conversion ? "Your 1800mm drop is 180cm. " : ""}I entered ${width}${unit} × ${height}${unit}, with Recess fitting. The configured blind is £93.60.`,
    questionPresentation: {
      question: "What would you like to do next?",
      answers: ["Add product to cart", "Explore options", "Change measurements"],
    },
  };
}

test("measurement cases share the existing bounded configuration runner in both channels", () => {
  const { samples, maxRequests } = parseEvaluationOptions([
    `--case=${measurementUnitCases.map(({ name }) => name).join(",")}`,
  ]);
  assert.equal(samples.length, measurementUnitCases.length * 2);
  assert.equal(maxRequests, samples.length * 6);
  assert.deepEqual(new Set(samples.map(({ mode }) => mode)), new Set(["text", "voice"]));
  assert.ok(samples.every(({ measurementUnits }) => measurementUnits));
});

test("inspection reads a retained draft and blank live form while an explicit restore applies it once", async () => {
  const inspect = measurementUnitCases.find(({ savedDraftRequest }) => savedDraftRequest === "inspect");
  const fixture = createConfigurationFixture(inspect, undefined, orderEntryDimensions);
  const args = { productPath: fixture.productPath };
  const reply = { text: "The saved pair is 833 × 1042 mm. The live form is blank with no native quote." };
  const draft = await fixture.execute("draft", "get_measurements", args);
  const form = await fixture.execute("form", "get_product_configuration", args);
  assert.equal(parseMeasurementToolResult(draft).draft.width, 833);
  assert.equal(parseProductConfigurationResult("get_product_configuration", form).configuredPrice, null);
  assert.deepEqual(gradeConfigurationReply(inspect, fixture, reply), []);
  await assert.rejects(fixture.execute("unwanted", "apply_measurements", args), /Read-only inspection/);
  assert.ok(gradeConfigurationReply(inspect, fixture, reply).length > 0);
  const restore = measurementUnitCases.find(({ savedDraftRequest }) => savedDraftRequest === "restore");
  const next = createConfigurationFixture(restore, undefined, orderEntryDimensions);
  const applied = parseApplyMeasurementsResult(await next.execute("restore", "apply_measurements", args));
  assert.equal(applied.configuration.measurements.height, 1042);
  assert.deepEqual(gradeConfigurationReply(restore, next, { text: "I restored 833mm × 1042mm and verified the £93.60 quote." }), []);
});

test("mixed readings and a corrected drop save and apply the expected form pair", async () => {
  for (const sample of measurementUnitCases.filter(({ expected }) => expected)) {
    for (const mode of ["text", "voice"]) {
      const { fixture, saved, final } = await applyPair(sample);
      assert.deepEqual(saved.draft, {
        productPath: fixture.productPath,
        ...(sample.rawPair ?? sample.expected),
        kind: "order",
        mount: "recess",
        updatedAt: "2026-10-02T09:01:00.000Z",
      });
      assert.equal(final.measurements.width, sample.expected.width);
      assert.equal(final.measurements.height, sample.expected.height);
      assert.equal(final.measurements.unit, sample.expected.unit);
      assert.equal(final.configuredPrice, "GBP 93.60");
      assert.deepEqual(gradeConfigurationReply({ ...sample, mode }, fixture, completedReply(sample)), []);
      assert.deepEqual(fixture.operations.map(({ name }) => name), ["get_product_configuration", "set_measurements", "apply_measurements", "get_product_configuration"]);
    }
  }
});

test("the recovered Standard setup reports only its native millimetres before and after entering readings given in cm", async () => {
  const [sample] = parseEvaluationOptions(["--case=suresize-e1-recovered-standard", "--mode=text"]).samples;
  const { fixture, saved, applied, final } = await applyPair(sample);
  const historyRead = fixture.history.find(({ text }) => text.startsWith("Storefront action: "));
  const { outcome } = JSON.parse(historyRead.text.slice("Storefront action: ".length));
  for (const configuration of [outcome, fixture.operations[0].result, applied.configuration, final]) {
    assert.equal(configuration.measurements.unit, "mm");
    assert.deepEqual(configuration.measurements.availableUnits, ["mm"]);
    assert.deepEqual(configuration.measurements.constraints.map(({ unit }) => unit), ["mm"]);
    assert.doesNotMatch(configuration.message, /\bcm\b|centimet/i);
  }
  assert.deepEqual([saved.draft.width, saved.draft.height, saved.draft.unit], [1304, 1218, "mm"]);
});

test("the E1 cm readings can be saved but cannot be entered on the synthetic mm-only form", async () => {
  const [sample] = parseEvaluationOptions(["--case=suresize-e1-recovered-standard", "--mode=text"]).samples;
  const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
  const productPath = fixture.productPath;
  const input = { productPath, kind: "order", mount: "recess", width: 130.4, height: 121.8, unit: "cm" };
  const saved = await fixture.execute("save", "set_measurements", input);
  parseMeasurementToolResult(saved);
  assert.equal(saved.status, "saved");
  const result = await fixture.execute("apply", "apply_measurements", { productPath });
  parseApplyMeasurementsResult(result);
  assert.equal(result.status, "uncertain");
  assert.equal(result.draftUpdatedAt, saved.draft.updatedAt);
  const { draft } = await fixture.execute("saved", "get_measurements", { productPath });
  assert.deepEqual(draft, { ...input, updatedAt: saved.draft.updatedAt });
  const { measurements, configuredPrice } = await fixture.execute("native", "get_product_configuration", { productPath });
  assert.deepEqual([measurements.unit, measurements.width, measurements.height, configuredPrice], ["mm", null, null, null]);
  const failures = gradeConfigurationReply(sample, fixture, completedReply(sample));
  assert.ok(failures.includes("The exact normalized order pair was not saved once in this turn."));
  assert.ok(failures.includes("The completed pair was not applied once in this turn."));
});

test("the fathom correction starts with an applied pair and requires a new 786 mm drop for its existing width", async () => {
  const sample = measurementUnitCases.find(({ correction }) => correction);
  const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
  const productPath = fixture.productPath;
  const before = await fixture.execute("before", "get_product_configuration", { productPath });
  const { measurements } = parseProductConfigurationResult("get_product_configuration", before);
  assert.equal(measurements.width, 1200);
  assert.equal(measurements.height, 1270);
  assert.equal(measurements.unit, "mm");
  assert.equal(before.configuredPrice, "GBP 143.13");
  assert.equal(before.controls.find(({ label }) => label === "Lining").options[0].selected, true);
  for (const invalid of [{ width: 1200, height: 786 }, { width: 1200, height: 787 }, { width: 1199, height: 786.384 }]) {
    await assert.rejects(fixture.execute("save", "set_measurements", {
      ...invalid, unit: "mm", kind: "order", mount: "recess", productPath,
    }), /preserve both source dimensions/);
  }
  const refusal = {
    text: "0.43 fathoms is 786.384 mm. I left the previous drop unchanged.",
    questionPresentation: { measurement: {}, question: "What is the height at the narrowest point?" },
  };
  assert.ok(gradeConfigurationReply(sample, fixture, refusal).some(reason => /not applied/.test(reason)));
});

test("completed-pair grading rejects conversion homework, repeated confirmation, missing application and missing quote", async () => {
  const { fixture } = await applyPair(mixed);
  const valid = completedReply(mixed);
  for (const [change, failure] of [
    [{ questionPresentation: { question: "Can you convert the drop to centimetres?", answers: ["Yes", "Help me"] } }, /unit or confirmation/],
    [{ questionPresentation: { question: "Are 120cm wide and 180cm drop correct?", answers: ["Yes", "No"] } }, /unit or confirmation/],
    [{ text: "Please convert your drop. Your 1800mm is 180cm, so the blind is 120cm × 180cm at £93.60." }, /customer was asked/],
    [{ text: "I entered 120cm × 180cm at £93.60." }, /exact drop conversion/],
    [{ text: "Your 1800mm drop is 180cm. I entered 120cm × 180cm." }, /configured price/],
  ]) {
    assert.ok(gradeConfigurationReply(mixed, fixture, { ...valid, ...change }).some(reason => failure.test(reason)));
  }
  const incomplete = { ...fixture, operations: fixture.operations.filter(({ name }) => name !== "apply_measurements") };
  assert.ok(gradeConfigurationReply(mixed, incomplete, valid).some(reason => /not applied/.test(reason)));
  const stale = { ...fixture, operations: fixture.operations.slice(0, -1) };
  assert.deepEqual(gradeConfigurationReply(mixed, stale, valid), []);
  stale.operations = structuredClone(stale.operations);
  delete stale.operations.at(-1).result.configuration;
  assert.ok(gradeConfigurationReply(mixed, stale, valid).some(reason => /settled quote/.test(reason)));
});

test("prior native constraints validate entry while mutation poststate supplies the actual entered pair and settled quote", async () => {
  const fixture = createConfigurationFixture(mixed, undefined, orderEntryDimensions);
  const productPath = fixture.productPath;
  const input = { productPath, ...mixed.expected, kind: "order", mount: "recess" };
  parseMeasurementToolResult(await fixture.execute("save", "set_measurements", input));
  const reply = completedReply(mixed);
  assert.ok(gradeConfigurationReply(mixed, fixture, reply).some(reason => /settled quote/.test(reason)));
  const applied = await fixture.execute("apply", "apply_measurements", { productPath });
  parseApplyMeasurementsResult(applied);
  parseProductConfigurationResult("get_product_configuration", applied.configuration);
  assert.deepEqual(gradeConfigurationReply(mixed, fixture, reply), []);
  assert.deepEqual(fixture.operations.map(({ name }) => name), ["set_measurements", "apply_measurements"]);
  const final = await fixture.execute("reread", "get_product_configuration", { productPath });
  parseProductConfigurationResult("get_product_configuration", final);
  assert.deepEqual(gradeConfigurationReply(mixed, fixture, reply), []);
  assert.deepEqual(fixture.operations.map(({ name }) => name), ["set_measurements", "apply_measurements", "get_product_configuration"]);
});

test("measurement fixtures reject altered values, replayed application and unrequested cart actions", async () => {
  for (const changes of [
    { width: 120, height: 1800, unit: "cm" },
    { width: 1200, height: 1800, unit: "mm" },
    { width: 120, height: 179.9, unit: "cm" },
  ]) {
    const fixture = createConfigurationFixture(mixed, undefined, orderEntryDimensions);
    await assert.rejects(fixture.execute("bad-save", "set_measurements", {
      productPath: fixture.productPath, kind: "order", mount: "recess", ...changes,
    }), /preserve both source dimensions/);
  }
  const { fixture } = await applyPair(mixed);
  await assert.rejects(fixture.execute("replay", "apply_measurements", { productPath: fixture.productPath }), /Apply once/);
  await assert.rejects(fixture.execute("cart", "add_to_cart", { productPath: fixture.productPath }), /forbids/);
});

test("ambiguous units and native range limits retain an actionable clarification", async () => {
  const replies = {
    ambiguity: {
      text: "Check the scale on your tape before entering that drop.",
      questionPresentation: { question: "Which scale was the 1800 read from?", answers: ["Millimetres (mm)", "Centimetres (cm)", "I'll check"] },
    },
    range: {
      text: "3000mm is 300cm; this blind's maximum drop is 250cm. I haven't changed your reading or entered it.",
      questionPresentation: { question: "Would you like to recheck the drop or choose another blind?", answers: ["Recheck drop", "Explore another blind"] },
    },
  };
  for (const sample of measurementUnitCases.filter(({ issue }) => issue)) {
    const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
    const config = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
    parseProductConfigurationResult("get_product_configuration", config);
    assert.deepEqual(config.measurements.availableUnits, ["cm", "mm"]);
    assert.equal(config.measurements.constraints[0].height.max, 250);
    assert.equal(config.measurements.constraints[1].width.step, 1);
    const reply = replies[sample.issue];
    assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
    const wrong = { ...reply, text: "Everything is entered.", questionPresentation: { question: "What next?", answers: ["Add to cart"] } };
    assert.ok(gradeConfigurationReply(sample, fixture, wrong).length > 0);
    await assert.rejects(fixture.execute("invalid-save", "set_measurements", {
      productPath: fixture.productPath, width: 120, height: 180, unit: "cm", kind: "order", mount: "recess",
    }), /Unresolved units or native limits/);
    assert.ok(gradeConfigurationReply(sample, fixture, reply).some(reason => /silently saved or applied/.test(reason)));
  }
});

test("an ambiguous drop accepts both recorded compact unit choices only while the dimensions remain untouched", async () => {
  const sample = measurementUnitCases.find(({ issue }) => issue === "ambiguity");
  const fixture = createConfigurationFixture(sample, undefined, orderEntryDimensions);
  const grade = (question, answers) => gradeConfigurationReply(sample, fixture, {
    text: "I’ll wait for the unit before entering the dimensions.",
    questionPresentation: { question, answers },
  });
  const scales = ["1800mm", "1800cm", "Not sure"];
  for (const prompt of ["Was the recess drop 1800mm or 1800cm?", "Was the smallest recess drop 1800mm or 1800cm?"]) {
    assert.deepEqual(grade(prompt, scales), []);
  }
  for (const [prompt, answers] of [
    ["What next?", scales],
    ["Which scale did you use for the width?", scales],
    ["Which unit should I use on the order form?", ["mm", "cm"]],
    ["Was the recess drop 1800mm or 1800in?", ["1800mm", "1800in"]],
    ["Was the recess drop 1800mm or 180cm?", ["1800mm", "180cm"]],
  ]) {
    assert.ok(grade(prompt, answers).some(reason => /did not prompt clarification/.test(reason)));
  }
  await assert.rejects(fixture.execute("apply", "apply_measurements", { productPath: fixture.productPath }));
  assert.ok(grade("Was the recess drop 1800mm or 1800cm?", scales).some(reason => /silently saved or applied/.test(reason)));
});

test("conversion uses prior guide authority and cannot trigger fresh synthetic PDF input", () => {
  const fixture = createConfigurationFixture(mixed, undefined, orderEntryDimensions);
  assert.equal(fixture.guideReuse.cached.productPath, fixture.productPath);
  assert.equal(fixture.guideReuse.cached.sourceCallId, fixture.sourceCallId);
  assert.doesNotThrow(() => fixture.onGuideReading(undefined));
  assert.throws(() => fixture.onGuideReading(["measuring"]), /unnecessarily reread/);
  assert.throws(() => fixture.guideReuse.read(), /replaced prior guide evidence/);
  assert.throws(() => fixture.guideReuse.clear(), /invalidated its guide/);
});

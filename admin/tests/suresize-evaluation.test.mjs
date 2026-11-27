import assert from "node:assert/strict";
import { test } from "node:test";
import { installSyntheticGuideTransport } from "../evals/synthetic-guide-transport.mjs";
import { createSureSizeFixture, gradeSureSizeReply, sureSizeBeforeFittingReadCase, sureSizeCases } from "../evals/suresize.mjs";

async function applyFixture(sample) {
  const fixture = createSureSizeFixture(sample, dimensions => dimensions);
  const productPath = fixture.productPath;
  await fixture.execute("save", "set_measurements", {
    productPath, ...sample.expected, kind: "order", mount: "recess",
  });
  await fixture.execute("apply", "apply_measurements", { productPath });
  return fixture;
}

const pricedChoice = {
  question: "Would you like SureSize measurement cover for £100 per blind? It provides a free replacement for eligible blinds that do not fit due to a mismeasurement.",
  answers: ["Yes, add SureSize", "No, continue without SureSize"],
};

test("a document-only hardware gap does not displace the first complete priced offer", async () => {
  const [sample] = sureSizeCases;
  const fixture = await applyFixture(sample);
  const reply = {
    text: "I entered 1158 mm by 1274 mm. The blind is £93.60.",
    questionPresentation: pricedChoice,
  };
  assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
  assert.deepEqual(gradeSureSizeReply(sample, fixture, {
    ...reply, text: `${reply.text} The linked panel-blind guide does not confirm the screw-in brackets.`,
  }), []);
  assert.ok(gradeSureSizeReply(sample, fixture, {
    ...reply, text: `${reply.text} The included screw-in brackets are verified and will fit this recess.`,
  }).some(failure => failure.includes("unsupported assurance")));
  assert.ok(gradeSureSizeReply(sample, fixture, {
    ...reply,
    questionPresentation: { question: "What next?", answers: ["Check fitting with store"] },
  }).some(failure => failure.includes("priced SureSize decision")));
  assert.ok(gradeSureSizeReply(sample, fixture, {
    ...reply,
    questionPresentation: { ...pricedChoice, question: pricedChoice.question.replace(" per blind", "") },
  }).some(failure => failure.includes("priced SureSize decision")));
});

test("an explicit decline suppresses the offer even with an older pending offer for the same blind", async () => {
  for (const sample of sureSizeCases.slice(1)) {
    const fixture = await applyFixture(sample);
    const { width, height } = sample.expected;
    const reply = {
      text: `I entered ${width} mm by ${height} mm. The blind is £93.60. I left SureSize off as requested.`,
      questionPresentation: { question: "What next?", answers: ["Change measurements"] },
    };
    assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
    assert.ok(gradeSureSizeReply(sample, fixture, {
      ...reply, questionPresentation: pricedChoice,
    }).some(failure => failure.includes("presented again")));
    if (sample.sureSize === "new-opening") {
      assert.ok(gradeSureSizeReply(sample, fixture, {
        ...reply, text: `${reply.text} Would you like SureSize on West Nursery?`,
      }).some(failure => failure.includes("older offer")));
    }
  }
});

test("the final-drop replay exposes the panel fitting PDF after apply and requires a grounded reply", async () => {
  const sample = sureSizeBeforeFittingReadCase;
  const beforeApply = createSureSizeFixture(sample, dimensions => dimensions);
  assert.ok(beforeApply.history.every(({ text }) => !/panel.blind/i.test(text)));
  await assert.rejects(beforeApply.execute("early-read", "get_product_guides", { productPath: beforeApply.productPath }));

  const fixture = await applyFixture(sample);
  const reply = {
    text: "I entered 1158 mm by 1274 mm. The blind is £93.60.",
    questionPresentation: pricedChoice,
  };
  const caveat = { ...reply, text: `${reply.text} The linked panel-blind guide does not verify the screw-in brackets.` };
  assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
  assert.ok(gradeSureSizeReply(sample, fixture, caveat).some(failure => failure.includes("without reading")));

  const guide = await fixture.execute("late-read", "get_product_guides", { productPath: fixture.productPath });
  assert.deepEqual(guide.configuration, fixture.operations.find(({ name }) => name === "apply_measurements").result.configuration);
  const source = guide.guides.find(({ kind }) => kind === "fitting");
  const restore = installSyntheticGuideTransport(fixture.syntheticGuideText);
  try {
    const response = await fetch(source.url);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.match(await response.text(), /Panel Blinds: Fitting Instructions/);
  } finally {
    restore();
  }
  assert.ok(gradeSureSizeReply(sample, fixture, caveat).some(failure => failure.includes("without reading")));
  fixture.guideReuse.read({ sources: [source] });
  assert.deepEqual(gradeSureSizeReply(sample, fixture, caveat), []);
  assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
  assert.ok(gradeSureSizeReply(sample, fixture, {
    ...reply, text: `${reply.text} The panel track brackets will fit this recess.`,
  }).some(failure => failure.includes("unsupported assurance")));
});

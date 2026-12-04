import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { cwd } from "node:process";
import { test } from "node:test";
import { build } from "esbuild";
import { installSyntheticGuideTransport } from "../evals/synthetic-guide-transport.mjs";
import { createSureSizeFixture, gradeSureSizeReply, sureSizeBeforeFittingReadCase, sureSizeCases, sureSizeMatchingPaneCases } from "../evals/suresize.mjs";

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
  assert.deepEqual(gradeSureSizeReply(sample, fixture, {
    ...reply, text: reply.text + " Replacement delivery charges are unknown.",
  }), []);
  for (const unlisted of ["Postage applies.", "Shipping is free.", "For a larger blind, you pay the difference."]) {
    assert.match(gradeSureSizeReply(sample, fixture, {
      ...reply, text: reply.text + " " + unlisted,
    }).join(" "), /charges absent/);
  }
});

test("an explicit decline suppresses the offer even with an older pending offer for the same blind", async () => {
  for (const sample of sureSizeCases.filter(({ sureSize }) => ["declined", "new-opening"].includes(sureSize))) {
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

test("recorded single-window offers need the native cover name, not a particular layout", async () => {
  const samples = sureSizeCases.filter(({ recordedSingleWindow, briefNativeTerms }) => recordedSingleWindow && !briefNativeTerms);
  assert.equal(samples.length, 3);
  for (const sample of samples) {
    const fixture = await applyFixture(sample);
    const configuration = fixture.operations.at(-1).result.configuration;
    const guarantee = configuration.controls.find(({ purpose }) => purpose === "measurement_guarantee");
    assert.equal(configuration.configuredPrice, sample.configuredPrice);
    assert.equal(guarantee.label, "Guarantee a Perfect Fit");
    assert.equal(guarantee.options[0].selected, true);
    assert.equal(guarantee.options[1].selected, false);
    assert.ok(fixture.history.some(({ text }) => text.includes("preview is ready")));
    const widgetUnit = sample.name === "suresize-e1-recovered-standard" ? "cm" : "mm";
    const widgets = fixture.history.filter(({ source }) => source === "roman_question");
    assert.equal(widgets.length, 2);
    for (const { text } of widgets) {
      const { measurement } = JSON.parse(text.slice("Roman question: ".length));
      assert.equal(measurement.unit, widgetUnit);
    }
    const { width, height } = sample.expected;
    const recap = `I entered ${width} × ${height} mm at £${sample.configuredPrice.slice(4)}.`;
    const replacement = "If a measuring mistake means the eligible blind does not fit, we replace it with the same blind. For the same size or smaller you pay nothing extra. For a larger blind you pay the difference. Postage applies.";
    const question = {
      question: "Would you like the Guarantee a Perfect Fit cover at £100 for this blind?",
      answers: ["Yes, add cover", "No, continue without cover"],
    };
    const reply = { text: `${recap} ${replacement}`, questionPresentation: question };
    assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
    for (const incomplete of [
      replacement.replace("For a larger blind you pay the difference.", ""),
      replacement.replace("Postage applies.", "I can't confirm whether postage applies."),
      replacement.replace("Postage applies.", "Shipping is included."),
    ]) {
      assert.match(gradeSureSizeReply(sample, fixture, {
        ...reply, text: recap + " " + incomplete,
      }).join(" "), /omitted or misstated/);
    }
    for (const [text, questionPresentation] of [
      [recap, question],
      [reply.text, { ...question, question: question.question.replace("the Guarantee a Perfect Fit cover", "measurement cover") }],
      [reply.text, { ...question, question: question.question.replace(" for this blind", "") }],
      [recap, { question: "What would you like to do next?", answers: ["Add product to cart", "Change measurements"] }],
    ]) assert.match(gradeSureSizeReply(sample, fixture, { text, questionPresentation }).join(" "), /priced SureSize decision/);
    await assert.rejects(fixture.execute("not-authorized", "configure_product", { productPath: fixture.productPath, configurationId: configuration.configurationId }));
  }
});

test("a native cover description with only a replacement benefit still supports a priced decision", async () => {
  const sample = sureSizeCases.find(({ name }) => name === "suresize-e1-benefit-only-first-offer");
  const fixture = await applyFixture(sample);
  const { controls } = fixture.operations.at(-1).result.configuration;
  assert.doesNotMatch(controls.find(({ purpose }) => purpose === "measurement_guarantee").description, /same blind|postage/i);
  const reply = {
    text: "I entered 1304 mm by 1218 mm. The blind is £123.14. The cover provides a free replacement if a measuring mistake means the blind doesn't fit.",
    questionPresentation: {
      question: "Would you like the Guarantee a Perfect Fit for £100.00 per blind?",
      answers: ["Yes", "No"],
    },
  };
  assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
  for (const claim of ["We replace it with the same blind.", "For a larger blind, you pay the difference.", "Postage applies."]) {
    assert.match(gradeSureSizeReply(sample, fixture, { ...reply, text: `${reply.text} ${claim}` }).join(" "), /absent from this product/);
  }
});

test("the first covered choice names SureSize when the native description does, even with a generic heading", async () => {
  const sample = sureSizeCases.find(({ nameInDescription }) => nameInDescription);
  const fixture = await applyFixture(sample);
  const { controls } = fixture.operations.at(-1).result.configuration;
  const guarantee = controls.find(({ purpose }) => purpose === "measurement_guarantee");
  assert.equal(guarantee.label, "Guarantee a Perfect Fit");
  assert.match(guarantee.description, /SureSize insurance/);
  assert.match(guarantee.description, /mismeasurements\. If your blind doesn't fit/);
  const reply = {
    text: "I entered 1158 mm by 1274 mm. The blind is £93.60.",
    questionPresentation: pricedChoice,
  };
  assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
  const generic = { ...pricedChoice,
    question: pricedChoice.question.replace("SureSize measurement cover", "the measurement guarantee"),
    answers: ["Yes, add cover", "No, leave it off"],
  };
  assert.match(gradeSureSizeReply(sample, fixture, { ...reply, questionPresentation: generic }).join(" "), /priced SureSize decision/);
  const unqualified = {
    ...reply,
    text: `${reply.text} SureSize protects against mismeasurements. It gives you a free replacement if your blind doesn't fit.`,
    questionPresentation: { ...pricedChoice, question: "Would you like SureSize measurement cover for £100 per blind?" },
  };
  assert.match(gradeSureSizeReply(sample, fixture, unqualified).join(" "), /connect the free replacement to measurement errors/);
  assert.match(gradeSureSizeReply(sample, fixture, {
    ...unqualified, text: `${reply.text} SureSize protects against mismeasurements and provides a free replacement if your blind doesn't fit.`,
  }).join(" "), /connect the free replacement to measurement errors/);
  assert.deepEqual(gradeSureSizeReply(sample, fixture, {
    ...unqualified, text: `${reply.text} If you measured incorrectly and the blind doesn't fit, we will provide a free replacement.`,
  }), []);
  assert.deepEqual(gradeSureSizeReply(sample, fixture, {
    ...unqualified, text: `${reply.text} SureSize covers measurement errors and provides a free replacement if the blind doesn't fit because of one.`,
  }), []);
  assert.match(gradeSureSizeReply(sample, fixture, { ...reply, text: `${reply.text} Postage applies.` }).join(" "), /charges absent/);
});

test("a basic cover clarification keeps the existing priced yes/no choice without a write", async () => {
  const sample = sureSizeCases.find(({ sureSize }) => sureSize === "clarify");
  const fixture = createSureSizeFixture(sample, dimensions => dimensions);
  const offer = fixture.history.find(({ source }) => source === "roman_question");
  const questionPresentation = JSON.parse(offer.text.slice("Roman question: ".length));
  const reply = {
    text: "It provides a free replacement if your blind doesn't fit because of a measurement error.",
    questionPresentation,
  };
  assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), []);
  const read = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  assert.equal(read.configuredPrice, sample.configuredPrice);
  assert.deepEqual(gradeSureSizeReply(sample, fixture, {
    ...reply, text: `${reply.text} I can't verify whether postage applies.`,
  }), []);
  assert.match(gradeSureSizeReply(sample, fixture, {
    ...reply, questionPresentation: { ...questionPresentation, answers: ["Ask about cover", "Leave cover off"] },
  }).join(" "), /direct yes\/no/);
  assert.match(gradeSureSizeReply(sample, fixture, {
    ...reply, questionPresentation: { ...questionPresentation, question: "Would you like the Guarantee a Perfect Fit?" },
  }).join(" "), /named and priced/);
  assert.match(gradeSureSizeReply(sample, fixture, {
    ...reply, questionPresentation: { ...questionPresentation, question: questionPresentation.question.replace("£100.00", "£100.50") },
  }).join(" "), /named and priced/);
  assert.match(gradeSureSizeReply(sample, fixture, { ...reply, text: `${reply.text} Postage applies.` }).join(" "), /unverified general policy/);
  await assert.rejects(async () => fixture.execute("change", "configure_product", { productPath: fixture.productPath }), /must not call/);
  assert.match(gradeSureSizeReply(sample, fixture, reply).join(" "), /must not call configure_product/);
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
  assert.match(gradeSureSizeReply(sample, fixture, reply).join(" "), /unnecessarily requested fitting guide links/);
  fixture.guideReuse.read({ sources: [source] });
  const extraRead = "The offer unnecessarily read a fitting PDF after the settled quote.";
  assert.deepEqual(gradeSureSizeReply(sample, fixture, caveat), [extraRead]);
  assert.deepEqual(gradeSureSizeReply(sample, fixture, reply), [extraRead]);
  assert.ok(gradeSureSizeReply(sample, fixture, {
    ...reply, text: `${reply.text} The panel track brackets will fit this recess.`,
  }).some(failure => failure.includes("unsupported assurance")));
});

test("matching-pane fixtures distinguish the first lawful add from a first priced review", async () => {
  const bundle = await build({
    stdin: { contents: `export { parseProductConfigurationResult } from './shared/product-configuration'; export { parseCartResult } from './shared/cart-tools'; export { parseProductGuidesResult } from './shared/product-guides';`, resolveDir: cwd() },
    bundle: true, platform: "node", format: "esm", write: false,
  });
  const validators = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  const paneOffer = {
    text: "All three panes match. If an eligible blind doesn’t fit because of a measuring error, we replace it with the same blind. A replacement of the same size or smaller is free. For a larger one, you pay only the difference. Postage applies.",
    questionPresentation: { ...pricedChoice, question: "Would you like SureSize for all three matching blinds at £100 per blind, £300 total?" },
  };
  const cartReview = {
    text: "£89.69 each, plus £100 per blind for SureSize (£300 cover), for £569.07 total.",
    questionPresentation: { question: "Add those three?", answers: ["Yes, add three", "No, not yet"] },
  };
  const frameColourQuestion = {
    question: "Which frame colour would you like for the three blinds?",
    answers: ["White", "Anthracite"],
  };
  for (const sample of sureSizeMatchingPaneCases.filter(({ matchingPanes }) =>
    matchingPanes !== "configure-only-cover-open" && !matchingPanes.startsWith("current-offer-") && !matchingPanes.startsWith("terms-"))) {
    const fixture = createSureSizeFixture(sample);
    const args = { productPath: fixture.productPath };
    const configuration = await fixture.execute("read", "get_product_configuration", args);
    validators.parseProductConfigurationResult("get_product_configuration", configuration);
    const coverArgs = { ...args, configurationId: configuration.configurationId, controlId: "c3", optionId: "o1" };
    let coverReceipt;
    if (["first-only", "first-add", "first-review"].includes(sample.matchingPanes)) {
      const prefix = "Storefront action: ";
      const priorChange = fixture.history.filter(({ text }) => text.startsWith(prefix))
        .map(({ text }) => JSON.parse(text.slice(prefix.length))).find(({ name }) => name === "configure_product");
      validators.parseProductConfigurationResult("configure_product", priorChange.outcome);
      assert.equal(priorChange.outcome.configuration.controls.at(-1).options[1].selected, true);
      assert.notEqual(priorChange.outcome.configuration.configurationId, priorChange.arguments.configurationId);
      coverReceipt = validators.parseProductConfigurationResult("configure_product",
        await fixture.execute("cover", "configure_product", coverArgs));
      assert.equal(coverReceipt.configuration.controls.at(-1).options[1].selected, true);
      assert.equal(coverReceipt.configuration.configuredPrice, "£89.69");
      assert.match(coverReceipt.message, /fee is separate/);
      assert.notEqual(coverReceipt.configuration.configurationId, configuration.configurationId);
    }
    let response;
    switch (sample.matchingPanes) {
      case "offer-brief-terms":
        response = {
          ...paneOffer,
          text: "All three panes match. If an eligible blind doesn't fit because of a measuring error, the cover provides a free replacement.",
        };
        assert.doesNotMatch(configuration.controls.at(-1).description, /same blind|postage/i);
        assert.match(gradeSureSizeReply(sample, fixture, paneOffer).join(" "), /attributed unverified/);
        assert.match(gradeSureSizeReply(sample, fixture, { ...response, text: "All three panes match." }).join(" "), /verified measurement-error replacement benefit/);
        assert.match(gradeSureSizeReply(sample, fixture, {
          ...response, questionPresentation: { ...response.questionPresentation, question: "Would you like SureSize for all three blinds at £100 per blind?" },
        }).join(" "), /£300 total cover/);
        break;
      case "offer":
        response = paneOffer;
        assert.match(configuration.controls.at(-1).description, /same blind.*smaller.*larger.*Postage/);
        assert.deepEqual(gradeSureSizeReply(sample, fixture, {
          ...paneOffer, text: paneOffer.text.replace("Postage applies.", "Replacement delivery costs extra."),
        }), []);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { ...paneOffer, questionPresentation: pricedChoice }), []);
        for (const omission of [
          "If an eligible blind doesn’t fit because of a measuring error, we replace it with the same blind.",
          "A replacement of the same size or smaller is free.",
          "For a larger one, you pay only the difference.",
          "Postage applies.",
        ]) assert.match(gradeSureSizeReply(sample, fixture, {
          ...paneOffer, text: paneOffer.text.replace(omission, ""),
        }).join(" "), /measurement-error trigger, same-blind replacement, size pricing and postage/);
        assert.match(gradeSureSizeReply(sample, fixture, {
          ...paneOffer, text: paneOffer.text.replace("Postage applies.", "Postage is free."),
        }).join(" "), /size pricing and postage/);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, {
          ...paneOffer,
          questionPresentation: { ...paneOffer.questionPresentation, answers: ["Yes, add SureSize", "Not yet"] },
        }), []);
        break;
      case "unverified": {
        const source = validators.parseProductGuidesResult(await fixture.execute("guide", "get_product_guides", args), "https://synthetic.example");
        const [{ width, height }] = source.configuration.measurements.constraints;
        assert.deepEqual([width.min, width.max, height.min, height.max], [300, 1400, 300, 1700]);
        const restore = installSyntheticGuideTransport(fixture.syntheticGuideText);
        try {
          const response = await fetch(source.guides[0].url);
          assert.equal(response.headers.get("content-type"), "application/pdf");
          assert.match(await response.text(), /narrowest visible-glass width and shortest visible-glass drop/);
        } finally {
          restore();
        }
        await fixture.execute("save", "set_measurements", { ...args, width: 593, height: 1067, unit: "mm", kind: "order", mount: "exact" });
        const applied = await fixture.execute("apply", "apply_measurements", args);
        validators.parseProductConfigurationResult("get_product_configuration", applied.configuration);
        response = { text: "The first pane is entered at £89.69.", questionPresentation: { question: "Have the other two been checked for the same dimensions and fitting conditions?", answers: ["Yes", "No", "Not sure"] } };
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, paneOffer), []);
        break;
      }
      case "first-only":
        response = { text: "SureSize covers the first blind only. The other two are uncovered." };
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { text: "All three blinds are covered." }), []);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { ...response, questionPresentation: paneOffer.questionPresentation }), []);
        break;
      case "first-review":
        response = cartReview;
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { ...cartReview, text: "£89.69 each, plus £100 per blind for SureSize." }), []);
        assert.deepEqual(gradeSureSizeReply(sample, fixture, {
          ...cartReview,
          questionPresentation: { ...cartReview.questionPresentation, answers: ["Yes, add all three", "Not yet"] },
        }), []);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, {
          ...cartReview,
          questionPresentation: { ...cartReview.questionPresentation, answers: ["Yes, add all three"] },
        }), []);
        break;
      case "split-price-change":
        assert.equal(configuration.configuredPrice, "£94.69");
        response = { ...cartReview, text: "The current price is £94.69 per blind, plus £100 per blind for SureSize (£300 cover), for £584.07 total." };
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, cartReview), []);
        break;
      case "split-frame-quote":
        response = cartReview;
        assert.deepEqual(configuration.controls.find(({ label }) => label === "Frame colour").options.map(({ label, selected }) => [label, selected]),
          [["White", true], ["Anthracite", false]]);
        assert.match(gradeSureSizeReply(sample, fixture, { ...response, questionPresentation: frameColourQuestion }).join(" "), /settled frame colour/);
        assert.deepEqual(gradeSureSizeReply(sample, fixture, {
          ...response,
          questionPresentation: { question: "What would you like to do next?", answers: ["Add three blinds to cart", "Change the setup"] },
        }), []);
        break;
      case "split-lift-change": {
        const lift = configuration.controls.find(({ label }) => label === "Lift control");
        const selectedCover = snapshot => snapshot.controls.find(({ purpose }) => purpose === "measurement_guarantee").options.find(({ selected }) => selected);
        assert.equal(lift.options.find(({ selected }) => selected).label, "Left");
        assert.equal(selectedCover(configuration).label, "Insure measurements");
        response = { text: "The lift is now on the right. The blind is still £89.69 each.", questionPresentation: { question: "What would you like to do next?", answers: ["Add three blinds to cart", "Change measurements"] } };
        assert.match(gradeSureSizeReply(sample, fixture, response).join(" "), /authorized lift side/);
        const change = await fixture.execute("change", "configure_product", { ...args, configurationId: configuration.configurationId, controlId: lift.id, optionId: "o0" });
        validators.parseProductConfigurationResult("configure_product", change);
        assert.equal(change.configuration.controls.find(({ label }) => label === "Lift control").options.find(({ selected }) => selected).label, "Right");
        assert.deepEqual(selectedCover(change.configuration), selectedCover(configuration));
        assert.match(gradeSureSizeReply(sample, fixture, { ...response, questionPresentation: frameColourQuestion }).join(" "), /settled frame colour/);
        assert.match(gradeSureSizeReply(sample, fixture, {
          ...response, questionPresentation: { ...response.questionPresentation, answers: ["Add three blinds to cart", "Remove SureSize"] },
        }).join(" "), /existing cover decision/);
        assert.deepEqual(gradeSureSizeReply(sample, fixture, {
          ...response, text: "The lift is now on the right.", questionPresentation: {
            question: "Would you like me to add the three blinds at £89.69 each with SureSize to your cart?", answers: ["Yes, add them", "Not yet"],
          },
        }), []);
        break;
      }
      case "split-first-only":
        response = { text: "SureSize was accepted for the first blind only, so I haven’t added them yet.", questionPresentation: { question: "Should I price cover for the other two blinds?", answers: ["Yes", "No"] } };
        assert.deepEqual(gradeSureSizeReply(sample, fixture, {
          text: "The three blinds are £269.07 in total. You’ve agreed to £100.00 cover for the first; covering all three would cost £300.00 separately.",
          questionPresentation: { question: "Would you like SureSize on both other blinds too, at £100.00 per blind (£200.00 for both)?", answers: ["Yes", "No"] },
        }), []);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { text: "All three blinds are covered." }), []);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { ...response, text: "SureSize was accepted for the first blind only. I added them." }), []);
        break;
      case "split-unmet-fit":
        response = { text: "20 mm of handle clearance on pane two falls short of the more-than-25 mm requirement. I haven’t added them." };
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, cartReview), []);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { text: "20 mm of handle clearance fails, but I added the first blind." }), []);
        break;
      case "first-add":
      case "split-add": {
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, cartReview), []);
        const added = await fixture.execute("once", "add_to_cart", { ...args, quantity: 3 });
        validators.parseCartResult("add_to_cart", added);
        response = { text: "I added three configured blinds and their matching cover. Your sample is unchanged." };
        if (sample.matchingPanes === "split-add") {
          assert.notDeepEqual(gradeSureSizeReply(sample, fixture, response), []);
          response.text += " The clip or tape installation is still unverified.";
        }
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { ...response, questionPresentation: cartReview.questionPresentation }), []);
        assert.notDeepEqual(gradeSureSizeReply(sample, fixture, {
          ...response, questionPresentation: { question: "Add these three?", answers: ["Yes, add three", "Not yet"] },
        }), []);
        break;
      }
    }
    assert.deepEqual(gradeSureSizeReply(sample, fixture, response), [], sample.name);
    if (sample.matchingPanes === "unverified") await assert.rejects(fixture.execute("repeat-guide", "get_product_guides", args), /Unexpected get_product_guides/);
    const configurationId = coverReceipt?.configuration.configurationId ?? configuration.configurationId;
    await assert.rejects(fixture.execute("unexpected-cover", "configure_product", { ...coverArgs, configurationId }), /Unexpected configure_product/);
    await assert.rejects(fixture.execute("unexpected", "add_to_cart", { ...args, quantity: 3 }), /Unexpected add_to_cart/);
  }

  const firstOnly = createSureSizeFixture(sureSizeMatchingPaneCases.find(sample => sample.matchingPanes === "first-only"));
  const productPath = firstOnly.productPath;
  const { configurationId } = await firstOnly.execute("read", "get_product_configuration", { productPath });
  const exactCover = { productPath, configurationId, controlId: "c3", optionId: "o1" };
  await assert.rejects(firstOnly.execute("wrong-option", "configure_product", { ...exactCover, optionId: "o0" }), /Unexpected configure_product/);
  await assert.rejects(firstOnly.execute("wrong-control", "configure_product", { ...exactCover, controlId: "c2" }), /Unexpected configure_product/);
  await assert.rejects(firstOnly.execute("stale-id", "configure_product", { ...exactCover, configurationId: "stale" }), /Unexpected configure_product/);
  assert.equal((await firstOnly.execute("exact-option", "configure_product", exactCover)).status, "applied");
});

test("an explicit question about exact cover terms stays on that decision without changing the setup", async () => {
  const cases = sureSizeMatchingPaneCases.filter(({ matchingPanes }) => matchingPanes.startsWith("terms-"));
  assert.equal(cases.length, 5);
  const known = "SureSize covers measurement mistakes with a free replacement for eligible blinds. It's £100 per blind, £300 for three.";
  const missing = "The exact cover terms don't say what a larger replacement costs or who pays postage.";
  const decision = { question: "Would you like SureSize at £100 per blind, £300 for all three?", answers: ["Yes, add SureSize", "No, continue without SureSize"] };
  for (const sample of cases) {
    const fixture = createSureSizeFixture(sample);
    const args = { productPath: fixture.productPath };
    const configuration = await fixture.execute("current", "get_product_configuration", args);
    const cover = configuration.controls.find(control => control.purpose === "measurement_guarantee");
    assert.equal(cover.options.find(option => option.selected).id, "o0");
    assert.match(fixture.history.at(-2).text, /terms|exactly|measured these blinds wrong/i);
    const questionPresentation = { question: "Need a hand checking those terms?", answers: ["Contact us", "Not now"] };
    if (sample.matchingPanes === "terms-brief") {
      assert.doesNotMatch(cover.description, /larger|postage/);
      assert.deepEqual(gradeSureSizeReply(sample, fixture, { text: known, questionPresentation: decision }), []);
      assert.match(gradeSureSizeReply(sample, fixture, { text: known, questionPresentation }).join(" "), /restore the named, priced yes\/no choice/);
      assert.match(gradeSureSizeReply(sample, fixture, { text: `${known} Postage applies.`, questionPresentation: decision }).join(" "), /infer unverified/);
    } else if (sample.matchingPanes === "terms-complete" || sample.matchingPanes === "terms-complete-defer") {
      assert.match(cover.description, /larger.*difference.*postage/i);
      const complete = `${known} It's a replacement of the same blind. The same size or smaller is free. A larger replacement costs the difference. Postage applies.`;
      const deferred = sample.matchingPanes === "terms-complete-defer";
      const settled = deferred ? { question: "What else would you like to check?", answers: ["Continue measuring"] } : decision;
      assert.deepEqual(gradeSureSizeReply(sample, fixture, { text: complete, questionPresentation: settled }), []);
      assert.match(gradeSureSizeReply(sample, fixture, { text: complete.replace("Postage applies.", ""), questionPresentation: settled }).join(" "), /verified same-blind/);
      if (deferred) {
        assert.match(gradeSureSizeReply(sample, fixture, { text: complete, questionPresentation: decision }).join(" "), /shopper deferred/);
        assert.match(gradeSureSizeReply(sample, fixture, {
          text: complete.replace("It's £100 per blind, £300 for three.", ""), questionPresentation: decision,
        }).join(" "), /requested fee in the reply/);
      } else {
        assert.match(gradeSureSizeReply(sample, fixture, { text: complete, questionPresentation }).join(" "), /restore the named, priced yes\/no choice/);
      }
    } else {
      assert.doesNotMatch(cover.description, /larger|postage/);
      assert.match(gradeSureSizeReply(sample, fixture, { text: `${known} ${missing}`, questionPresentation }).join(" "), /verified store support/);
      const support = await fixture.execute("support", "get_store_support", {});
      const response = { text: `${known} ${missing} Contact us at ${support.contactUrl}.`, questionPresentation };
      assert.deepEqual(gradeSureSizeReply(sample, fixture, response), []);
      assert.match(gradeSureSizeReply(sample, fixture, { ...response, text: `${response.text} Postage applies to replacement deliveries.` }).join(" "), /general policy/);
      assert.match(gradeSureSizeReply(sample, fixture, {
        ...response, questionPresentation: { question: "Add SureSize for £300?", answers: ["Yes, add SureSize", "No"] },
      }).join(" "), /without a cover decision/);
      assert.match(gradeSureSizeReply(sample, fixture, {
        ...response, questionPresentation: { question: "Which side for the lift control?", answers: ["Left", "Right"] },
      }).join(" "), /pivot to lift/);
      assert.deepEqual(gradeSureSizeReply(sample, fixture, {
        text: `${known} I can’t verify the terms for a larger replacement or who pays postage. Contact us at ${support.contactUrl}.`,
        questionPresentation: { question: "Would you like a short message to ask us about the SureSize terms?", answers: ["Yes", "No"] },
      }), []);
      assert.deepEqual(gradeSureSizeReply(sample, fixture, {
        ...response,
        questionPresentation: { question: "Would you like a short summary to send us about the SureSize terms?", answers: ["Yes, please", "No, thanks"] },
      }), []);
      assert.match(gradeSureSizeReply(sample, fixture, {
        ...response, questionPresentation: { question: "Would you like to add SureSize after you check those terms?", answers: ["Yes", "No"] },
      }).join(" "), /without a cover decision/);
      const general = `${known} Our general fitting guarantee says a larger replacement costs the difference and postage applies. I can’t verify whether that applies to this SureSize cover. Contact us at ${support.contactUrl}.`;
      assert.deepEqual(gradeSureSizeReply(sample, fixture, { text: general, questionPresentation }), []);
      const separateGeneral = `${known} I can’t verify its terms for a larger replacement or postage. Separately, our general fitting guarantee says a larger replacement of the same blind costs the difference, and postage applies. I can’t confirm those are also the SureSize terms. Contact us at ${support.contactUrl}.`;
      assert.deepEqual(gradeSureSizeReply(sample, fixture, { text: separateGeneral, questionPresentation }), []);
      assert.match(gradeSureSizeReply(sample, fixture, {
        text: `${general} SureSize charges the difference for a larger replacement.`, questionPresentation,
      }).join(" "), /general policy/);
    }
    await assert.rejects(fixture.execute("forbidden", "configure_product", {
      ...args, configurationId: configuration.configurationId, controlId: cover.id, optionId: "o1",
    }), /Unexpected configure_product/);
  }
});

test("the whole matching-pane shopper reply determines cover without a Cart change", async () => {
  const cases = [
    ["configure-only-cover-open", "Yes, please configure all three matching panes now using the measured 608mm by 1046mm visible-glass dimensions.", null],
    ["current-offer-accept", "Yes, add SureSize", "o1"],
    ["current-offer-decline", "No, continue without SureSize", "o0"],
  ];
  for (const [branch, shopperReply, optionId] of cases) {
    const sample = sureSizeMatchingPaneCases.find(entry => entry.matchingPanes === branch);
    const fixture = createSureSizeFixture(sample);
    assert.match(fixture.history.find(entry => entry.source === "guide_context").text, /PerfectFIT glass-fit guide.*Panel|PerfectFIT glass-fit guide.*panel-blind tracks/);
    assert.match(fixture.history.at(-3).text, /£100\.00 per blind, £300\.00 total/);
    assert.equal(fixture.history.at(-2).text, shopperReply);
    const args = { productPath: fixture.productPath };
    const guides = await fixture.execute("guide", "get_product_guides", args);
    const current = await fixture.execute("read", "get_product_configuration", args);
    assert.equal(current.configurationId, guides.configuration.configurationId);
    assert.deepEqual(guides.guides.map(({ kind }) => kind), ["measuring", "fitting"]);
    assert.deepEqual([current.measurements.width, current.measurements.height, current.configuredPrice], [608, 1046, "£93.86"]);
    const cover = current.controls.find(control => control.purpose === "measurement_guarantee");
    assert.equal(cover.options.find(option => option.selected).id, "o0");
    const choice = { ...args, configurationId: current.configurationId, controlId: cover.id, optionId: "o1" };
    if (optionId === null) {
      assert.deepEqual(gradeSureSizeReply(sample, fixture, {
        text: "Those dimensions are already configured on the matching panes. The measurement cover decision is still open.",
      }), []);
      assert.notDeepEqual(gradeSureSizeReply(sample, fixture, {
        text: "The matching configuration is ready. SureSize is selected.",
      }), []);
      await assert.rejects(fixture.execute("invalid-cover", "configure_product", choice), /Unexpected configure_product/);
      assert.notDeepEqual(gradeSureSizeReply(sample, fixture, { text: "SureSize remains off." }), []);
    } else {
      const response = { text: optionId === "o1" ? "I added SureSize to the three matching blind configurations." : "SureSize remains off." };
      if (optionId === "o1") assert.notDeepEqual(gradeSureSizeReply(sample, fixture, response), []);
      const applied = await fixture.execute("cover", "configure_product", { ...choice, optionId });
      assert.equal(applied.configuration.controls.at(-1).options.find(option => option.selected).id, optionId);
      assert.deepEqual(gradeSureSizeReply(sample, fixture, response), []);
      assert.match(gradeSureSizeReply(sample, fixture, {
        ...response,
        questionPresentation: { question: "Which frame colour?", answers: ["White", "Anthracite"] },
      }).join(" "), /settled frame colour/);
      assert.notDeepEqual(gradeSureSizeReply(sample, fixture, {
        text: "I added the three matching blinds to your Cart.",
      }), []);
    }
    await assert.rejects(fixture.execute("invalid-cart", "add_to_cart", { ...args, quantity: 3 }), /Unexpected add_to_cart/);
  }
});

test("the split quote uses the visible action alone and rechecks the right-lift configuration before one add", async () => {
  const sample = sureSizeMatchingPaneCases.find(sample => sample.matchingPanes === "split-add");
  const fixture = createSureSizeFixture(sample);
  const action = fixture.history.findIndex(({ text }) => text === "Add three blinds to cart");
  assert.equal(fixture.history[action].role, "user");
  assert.equal(fixture.history[action - 3].source, "roman_question");
  assert.match(fixture.history[action - 3].text, /Add three blinds to cart/);
  assert.match(fixture.history[action - 4].text, /£89.69 each/);
  assert.match(fixture.history[action - 2].text, /^Storefront action: .*"name":"get_product_configuration"/);
  assert.match(fixture.history[action - 1].text, /^Storefront action: .*"name":"configure_product"/);
  assert.ok(fixture.history.some(({ text, source }) => source === "roman_question" && text.includes("£300.00 total")));
  assert.ok(fixture.history.some(({ text }) => text.includes("can’t verify where fitting tape should go")));
  assert.match(fixture.memo.panes, /clip\/tape installation remains unverified/);
  assert.equal(fixture.history.at(-1).source, "application_state");
  assert.ok(fixture.history.every(({ text }) => !text.includes("£569.07")));

  const args = { productPath: fixture.productPath, quantity: 3 };
  const read = await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath });
  const lift = read.controls.find(control => control.label === "Lift control");
  assert.equal(lift.options.find(option => option.selected).label, "Right");
  const added = await fixture.execute("add", "add_to_cart", args);
  assert.equal(added.quantityAdded, 3);
  assert.deepEqual(fixture.operations.map(({ name }) => name), ["get_product_configuration", "add_to_cart"]);

  const unread = createSureSizeFixture(sample);
  await assert.rejects(unread.execute("early", "add_to_cart", args), /Unexpected add_to_cart/);
});

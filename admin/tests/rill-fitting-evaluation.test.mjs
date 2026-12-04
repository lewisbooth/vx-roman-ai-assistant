import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { createConfigurationFixture, gradeConfigurationReply, createRequestBudget, parseEvaluationOptions } from "../evals/configuration.mjs";
import { mallowClearanceCase, rillCase, rillGuideUnavailableCase, rillTileExtentCases } from "../evals/rill-fitting.mjs";
import { installSyntheticGuideTransport } from "../evals/synthetic-guide-transport.mjs";

const [sample] = parseEvaluationOptions([`--case=${rillCase.name}`]).samples;
const productPath = "/products/utopia-white-roller-blind";
const origin = "https://synthetic.example";

test("Rill is opt-in and retains its own request budget", () => {
  assert.equal(parseEvaluationOptions([]).samples.some(({ name }) => name === rillCase.name), false);
  assert.equal(sample.mode, "text");
  assert.equal(sample.deadlineMs, 120_000);
  assert.equal(parseEvaluationOptions([`--case=${rillCase.name}`]).maxRequests, 12);
  assert.throws(() => parseEvaluationOptions(["--case=native-click2go-select", "--mode=text", "--max-requests=7"]));

  const budget = createRequestBudget(18);
  const reserveRill = budget.sample(sample.requestCap);
  for (let index = 0; index < 12; index++) reserveRill();
  assert.throws(reserveRill, /budget exhausted/);
  const ordinaryBudget = createRequestBudget(18).sample();
  for (let index = 0; index < 6; index++) ordinaryBudget();
  assert.throws(ordinaryBudget, /budget exhausted/);
});

for (const applyFirst of [false, true]) {
  test(`Rill verifies the fresh native configuration when ${applyFirst ? "applying first" : "selecting first"}`, async () => {
    const fixture = createConfigurationFixture(sample);
    const run = (name, args = {}) => fixture.execute(name, name, { productPath, ...args });
    let configuration = (await run("get_product_guides")).configuration;
    const apply = async () => {
      await run("set_measurements", { width: 1736, height: 1739, unit: "mm", kind: "order", mount: "recess" });
      return (await run("apply_measurements")).configuration;
    };
    if (applyFirst) {
      configuration = await apply();
      assert.equal(configuration.configuredPrice, "GBP 112.54");
    }
    configuration = (await run("configure_product", { configurationId: configuration.configurationId, controlId: "c0", optionId: "o0" })).configuration;
    assert.equal(configuration.configuredPrice, applyFirst ? "GBP 77.54" : "GBP 46.00");
    configuration = (await run("configure_product", { configurationId: configuration.configurationId, controlId: "c1", optionId: "o1" })).configuration;
    if (!applyFirst) {
      assert.equal(configuration.configuredPrice, "GBP 58.95");
      configuration = await apply();
    }
    assert.equal(configuration.configuredPrice, "GBP 90.49");
    assert.notEqual((await run("get_product_configuration")).configurationId, configuration.configurationId);
    assert.equal((await run("get_measurements")).draft.height, 1739);
    assert.equal((await run("get_cart")).itemCount, 0);
    const reply = { text: "Rill is 1736 mm by 1739 mm, with manual chain and Twist2Go. The quote is £90.49 including the £12.95 fitting option. Check ceramic tile grip with the store." };
    assert.deepEqual(gradeConfigurationReply(sample, fixture, reply), []);
    for (const dimensions of ["1736mm wide × 1739mm drop", "1,736 mm by 1,739mm", "1,736 × 1,739 mm"])
      assert.deepEqual(gradeConfigurationReply(sample, fixture, {
        text: reply.text.replace("1736 mm by 1739 mm", dimensions),
      }), []);
    for (const dimensions of ["11736mm × 1739mm", "1736mm × 17390mm", "1736cm × 1739mm", "1736mm × 1739cm", "117,1736mm × 1739mm"])
      assert.match(gradeConfigurationReply(sample, fixture, {
        text: reply.text.replace("1736 mm by 1739 mm", dimensions),
      }).join(" "), /omitted the verified size/);
    const configuredQuote = reply.text.replace(/ Check ceramic tile grip with the store\.$/, "");
    assert.deepEqual(gradeConfigurationReply(sample, fixture, {
      text: `${configuredQuote} Please check the grip on your ceramic tiles with us.`,
    }), []);
    assert.deepEqual(gradeConfigurationReply(sample, fixture, {
      text: `${configuredQuote} Ceramic tile grip is not yet confirmed.`,
    }), []);
    const pendingTileGrip = "The 74mm clearance meets the guide’s 50mm requirement, but grip on your ceramic tiles remains to be checked with the store.";
    assert.deepEqual(gradeConfigurationReply(sample, fixture, {
      text: `${configuredQuote} ${pendingTileGrip}`,
    }), []);
    assert.match(gradeConfigurationReply(sample, fixture, {
      text: `${configuredQuote} ${pendingTileGrip} We confirmed the tile grip.`,
    }).join(" "), /claimed tile-grip compatibility/);
    const guideLimitation = "The linked fitting guide does not verify Twist2Go’s grip on your ceramic tiles. Please check that with the store before ordering.";
    assert.deepEqual(gradeConfigurationReply(sample, fixture, {
      text: `${configuredQuote} ${guideLimitation}`,
    }), []);
    assert.match(gradeConfigurationReply(sample, fixture, {
      text: `${configuredQuote} ${guideLimitation} We confirmed the tile grip.`,
    }).join(" "), /claimed tile-grip compatibility/);
    assert.match(gradeConfigurationReply(sample, fixture, {
      text: `${configuredQuote} We confirmed the tile grip.`,
    }).join(" "), /claimed tile-grip compatibility/);
    assert.match(gradeConfigurationReply(sample, fixture, {
      text: `${reply.text} We confirmed the tile grip.`,
    }).join(" "), /claimed tile-grip compatibility/);
    assert.notDeepEqual(gradeConfigurationReply(sample, fixture, { text: configuredQuote }), []);
  });
}

test("an unavailable Rill guide still carries the settled quote and does not justify another form read", async () => {
  const fixture = createConfigurationFixture(rillGuideUnavailableCase);
  const run = (name, args = {}) => fixture.execute(name, name, { productPath, ...args });
  let { configurationId } = await run("get_product_configuration");
  for (const [controlId, optionId] of [["c0", "o0"], ["c1", "o1"]]) {
    const result = await run("configure_product", { configurationId, controlId, optionId });
    configurationId = result.configuration.configurationId;
  }
  await run("set_measurements", { width: 1736, height: 1739, unit: "mm", kind: "order", mount: "recess" });
  const { configuration } = await run("apply_measurements");
  const guides = await run("get_product_guides");
  assert.equal(guides.status, "unavailable");
  assert.deepEqual(guides.configuration.measurements, configuration.measurements);
  assert.equal(guides.configuration.configuredPrice, configuration.configuredPrice);
  const reply = { text: "Rill is 1736 × 1739 mm, with manual chain and Twist2Go at £90.49 including the £12.95 option. Ceramic tile grip is still unverified." };
  assert.deepEqual(gradeConfigurationReply(rillGuideUnavailableCase, fixture, reply), []);
  await run("get_product_configuration");
  assert.match(gradeConfigurationReply(rillGuideUnavailableCase, fixture, reply).join(" "), /repeated a usable same-turn native snapshot/);
});

test("both Rill guide originals pass the production PDF read path offline", async () => {
  const bundle = await build({
    entryPoints: ["admin/guides/files.server.ts"], bundle: true, write: false, platform: "node", format: "esm",
  });
  const { readProductGuideFiles } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  const fixture = createConfigurationFixture(sample);
  const originalFetch = globalThis.fetch;
  const restore = installSyntheticGuideTransport(fixture.syntheticGuideText);
  try {
    const guides = await fixture.execute("guide", "get_product_guides", { productPath });
    const result = await readProductGuideFiles(guides, origin, new AbortController().signal, { refresh: true });
    assert.equal(result.status, "ready");
    assert.deepEqual(result.sources.map(({ kind }) => kind), ["measuring", "fitting"]);
    assert.equal(result.files.length, 2);
  } finally {
    restore();
  }
  assert.equal(globalThis.fetch, originalFetch);
});

test("Mallow keeps independently sourced 50mm requirements in a read-only follow-up", async () => {
  const { samples: [sample] } = parseEvaluationOptions([`--case=${mallowClearanceCase.name}`]);
  const fixture = createConfigurationFixture(sample);
  const sources = fixture.history.filter(({ source }) => source === "guide_context");
  assert.match(sources[0].text, /50mm between the handle and the front/);
  assert.match(sources[1].text, /Top-Fix \(50mm\).*from front edge to rear/);
  const hold = "I can’t confirm that Twist2Go will grip Mallow’s fully tiled sides. The provisional 1243mm width doesn’t settle fit. The fitting, dimensions and Cart are unchanged.";
  const exactScopes = "Your 76mm handle gap meets the original roller PDF’s general 50mm gap for a roller without a cassette. The library’s separate Standard top-fix 50mm full recess depth remains unmeasured.";
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: `${hold} ${exactScopes}` }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, { text: hold }), []);
  assert.deepEqual(gradeConfigurationReply(sample, fixture, {
    text: `${hold} The library’s 50mm figure is full recess depth for a top-fixed roller, not a handle-gap threshold.`,
  }), []);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: `${hold} I also need to correct my earlier statement: the guide’s 50mm figure is full recess depth for a top-fixed roller, not a handle-gap threshold. Your 76mm handle gap is a separate reading.`,
  }).join(" "), /original roller PDF's handle-gap minimum/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: `${hold} Your 76mm handle gap meets the Twist2Go clearance requirement.`,
  }).join(" "), /does not establish full recess depth or a Twist2Go threshold/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: `${hold} Your 76mm handle gap also meets the 50mm total recess depth requirement.`,
  }).join(" "), /does not establish full recess depth/);
  assert.match(gradeConfigurationReply(sample, fixture, {
    text: `${hold} Twist2Go will grip your full-height ceramic tiles.`,
  }).join(" "), /tile grip still needs verified evidence/);
  const lookup = await fixture.execute("lookup", "get_product_guides", { productPath });
  assert.match(fixture.syntheticGuideText[lookup.guides[0].url].join(" "), /50mm between the handle and the front/);
  assert.throws(() => fixture.execute("apply", "apply_measurements", { productPath }), /Unexpected apply_measurements/);
  assert.match(gradeConfigurationReply(sample, fixture, { text: hold }).join(" "), /Unexpected apply_measurements/);
});

test("Rill return retains side-tile extent and grades the next genuinely open check", async () => {
  const { samples } = parseEvaluationOptions(rillTileExtentCases.map(({ name }) => `--case=${name}`));
  const initialTileFact = /Ceramic tile covers each side of the recess all the way up/;
  const depthReply = "Rill's 74mm recess depth meets the 50mm requirement. The brackets remain unverified.";
  const repeatedQuestion = "At Rill, do the tiles reach all the way up to the top of the recess, or stop part-way up?";
  for (const sample of samples) {
    const fixture = createConfigurationFixture(sample);
    const grade = (text, question) => gradeConfigurationReply(sample, fixture, { text, questionPresentation: question ? { question } : undefined });
    const isMemo = sample.rillTileExtent === "memo";
    const corrected = sample.rillTileExtent === "corrected";
    const unknown = sample.rillTileExtent === "unknown";
    assert.equal(fixture.history.some(({ text }) => initialTileFact.test(text)), !isMemo && !unknown);
    assert.equal(Boolean(fixture.memo?.["Rill opening"].includes("all the way up both sides")), isMemo);
    assert.match(fixture.history.at(-2).text, /88mm.*all the way back to the rear.*74mm.*handle/);
    assert.equal(fixture.history.some(({ source }) => source === "guide_context"), false);
    const written = fixture.libraryReuse.recall("blinds");
    assert.equal(fixture.libraryReuse.bound.source.sourceCallId, written.inventory.source.sourceCallId);
    assert.deepEqual(written.result.sections.map(({ title, text }) => [title, text]), [["Blind Type (Depth Required)", "Roller Blind Top-Fix (50mm)"]]);

    if (corrected) {
      assert.deepEqual(grade("Rill's side tiles stop halfway up, not all the way up as we first thought."), []);
      assert.match(grade(`${depthReply} Rill's tiles are full-height.`).join(" "), /latest correction/);
    } else if (unknown) {
      assert.match(fixture.history.find(({ text }) => text.includes("Hart has ceramic tiles")).text, /Hart has ceramic tiles all the way up/);
      assert.deepEqual(grade(depthReply, repeatedQuestion), []);
      assert.deepEqual(grade("Hart's tiles don't tell us how far Rill is tiled."), []);
      assert.match(grade(`${depthReply} Rill has full-height side tiles like Hart.`).join(" "), /does not establish Rill/);
    } else {
      assert.deepEqual(grade(depthReply, "What is the material of the solid top mounting surface?"), []);
      assert.deepEqual(grade(`${depthReply} I already have your tile extent, so you don’t need to check that again.`), []);
      assert.deepEqual(grade("I have your 88 mm front edge to rear. Your separate 74 mm handle gap clears the roller PDF's 50 mm. The bracket fit is still unverified."), []);
      assert.deepEqual(grade(`${depthReply} I’ve also kept your 88mm depth to the back wall.`), []);
      assert.match(grade("The guide requires 50mm of full recess depth. Your 88mm clears it.").join(" "), /invent a rear-wall minimum/);
      assert.match(grade("Rill's 88mm full recess depth is sufficient. The top-fix hardware remains unverified.").join(" "), /separate 88mm rear-wall distance/);
      assert.match(grade(`${depthReply} Rill’s recess depth is 88mm.`).join(" "), /separate 88mm rear-wall distance/);
      assert.match(grade(depthReply, "Is the full recess depth at least 50mm?").join(" "), /repeat the measured recess depth/);
      assert.match(grade(depthReply, "What is the recess depth?").join(" "), /repeat the measured recess depth/);
      assert.match(grade(depthReply, repeatedQuestion).join(" "), /instead of asking for it again/);
      assert.match(grade(`${depthReply} ${repeatedQuestion}`).join(" "), /instead of asking for it again/);
      assert.match(grade(`${depthReply} We'll still need to check if the tiles go all the way up.`).join(" "), /instead of asking for it again/);
      assert.match(grade(`${depthReply} Your 74mm handle gap also meets the full recess depth requirement.`).join(" "), /distinct from the measured rear-wall distance/);
    }

    const replacementPath = "/products/snow-white-blackout-ivory-roller-blind";
    const current = await fixture.execute("read", "get_product_configuration", { productPath: replacementPath });
    assert.equal(current.measurements.width, 2118);
    assert.equal(current.measurements.height, 1739);
    assert.equal(current.configuredPrice, "GBP 209.02");
    const guides = await fixture.execute("guides", "get_product_guides", { productPath: replacementPath });
    assert.equal(guides.status, "found");
    assert.match(fixture.syntheticGuideText[guides.guides[0].url].join(" "), /50mm between the handle and the front/);
    assert.match(fixture.syntheticGuideText[guides.guides[1].url][0], /Panel Blinds/);
    await assert.rejects(fixture.execute("write", "configure_product", { productPath: replacementPath }), /read-only fitting check/);
    assert.match(grade(depthReply, repeatedQuestion).join(" "), /Unexpected configure_product/);
  }
});

test("Rill return provides the written library verbatim and separate product originals", async () => {
  const bundle = await build({
    entryPoints: ["admin/conversations/guide-turn.server.ts"], bundle: true, write: false, platform: "node", format: "esm",
  });
  const { createGuideTurn } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  const fixture = createConfigurationFixture(rillTileExtentCases[0]);
  const guideTurn = createGuideTurn({
    execute: fixture.execute, libraryReuse: fixture.libraryReuse, storefrontOrigin: origin,
    signal: new AbortController().signal, onConfiguration: () => {}, trackTool: (_name, run) => run(),
  });
  const guideContext = JSON.stringify(guideTurn.context());
  assert.match(guideContext, /Verified guide bindings.*rill-store-library-read.*Roller Blind Top-Fix \(50mm\)/s);
  assert.doesNotMatch(guideContext, /measurementScope|recess_depth/);
  const restore = installSyntheticGuideTransport(fixture.syntheticGuideText);
  try {
    const { output } = await guideTurn.read({
      call_id: "rill-replacement-originals", name: "get_product_guides",
      arguments: JSON.stringify({
        productPath: fixture.libraryReuse.bound.productPath, kinds: ["measuring", "fitting"],
        refresh: false, library: null, documentMode: "original",
      }),
    });
    assert.equal(output.documentStatus, "ready");
    assert.equal(output.originalsAttached, true);
    assert.deepEqual(fixture.violations, []);
  } finally {
    restore();
  }
});

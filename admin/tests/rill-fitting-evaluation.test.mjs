import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { createConfigurationFixture, gradeConfigurationReply, createRequestBudget, parseEvaluationOptions } from "../evals/configuration.mjs";
import { mallowClearanceCase, rillCase } from "../evals/rill-fitting.mjs";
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

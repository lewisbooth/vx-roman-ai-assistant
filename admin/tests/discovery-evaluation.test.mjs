import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import { build } from "esbuild";
import {
  suitabilityCases,
  optInSuitabilityCases,
  searchSuitabilityFixture,
  readSuitabilityDetailFixture,
  gradeSuitabilityReply,
} from "../evals/discovery-suitability.mjs";

const bundle = await build({
  stdin: {
    contents: 'export {parseCatalogResult} from "./shared/catalog.ts";',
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
const { parseCatalogResult } = module.exports;
const allSuitabilityCases = [...suitabilityCases, ...optInSuitabilityCases];
const byName = (name) =>
  allSuitabilityCases.find((sample) => sample.name === name);
const id = (value) => "gid://shopify/Product/" + value;
const nurseryQuery = (family) =>
  `no-drill blackout ${family} for standard rectangular window recess`;
const queriesFor = (sample) => {
  if (sample.name === "f3-duoshade-recess-refinement")
    return ["DuoShade cordless blush", "DuoShade electric"];
  if (sample.name === "f3-duoshade-compatible-pane")
    return ["DuoShade pink stick-on"];
  if (sample.name === "a1-screen-roller-refinement")
    return ["screen roller blinds"];
  if (sample.name === "pleated-cellular-refinement")
    return ["honeycomb blackout no-drill recess blinds"];
  if (sample.name.startsWith("front-lounge-"))
    return ["light filtering roller blinds privacy", "light filtering Venetian blinds", "light filtering pleated blinds privacy"];
  if (sample.name.includes("kitchen-warm-off-white"))
    return [
      "cream venetian blinds",
      "ivory waterproof faux wood blinds",
      "PVC vertical blinds",
    ];
  if (sample.requiredQuery)
    return ["cordless blackout honeycomb pink", "blush Roman blinds"];
  if (sample.optionalLining) return ["electric blush Roman"];
  if (sample.name === "individual-panes-bathroom-frame-answer")
    return ["cream pane-fit Venetian blinds", "light-filtering pleated blinds for individual panes"];
  if (sample.answeredFittingPreference && !sample.queryFamily || sample.compatibilityUnresolved)
    return ["privacy roller blinds for individual glass panes", "privacy cellular blinds mounted on each pane"];
  if (sample.name === "individual-panes-roller-refinement")
    return ["privacy roller blinds for individual window panes"];
  if (sample.name === "explicit-bifold-switch")
    return ["no-drill textured pleated blinds for bifold panels"];
  if (sample.name === "wood-frame-glass-fit")
    return [
      "no-drill blackout cellular glass-fit blinds for wooden window frames",
    ];
  if (sample.name === "no-drill-family-choice")
    return [
      "no-drill plain neutral roller blinds for window recess",
      "no-drill cream cellular blinds for window recess",
    ];
  if (sample.minFamilies === 2)
    return [nurseryQuery("roller blinds"), nurseryQuery("honeycomb blinds")];
  if (sample.name === "individual-panes-verified-bathroom-pleat")
    return ["cream uPVC clip-in pleated blind"];
  return [
    "no-drill patterned textured pleated blinds for standard window recess",
  ];
};
function successfulReply(sample) {
  if (sample.singleFamilyComparison) {
    return {
      text: "The only matches I could verify in these results are rollers. The Venetian and pleated listings here were for clip-in or bifold fittings.",
      presentation: { productIds: [...sample.eligibleIds] },
      questionPresentation: {
        question: "Would you like to compare these rollers or look for other styles?",
        answers: ["Compare the rollers", "Explore other styles"],
      },
    };
  }
  return {
    text: sample.eligibleIds.length
      ? sample.optionalLining
        ? "This Roman blind has an optional blackout lining. We can check the screw brackets once chosen."
        : "These options suit the requested fitting and light control."
      : "I haven't found an option that meets those requirements.",
    presentation: { productIds: [...sample.eligibleIds] },
    questionPresentation: sample.compatibilityUnresolved
      ? { question: "Are the window frames uPVC with rubber glazing beads?", answers: ["Yes", "No", "I'm not sure"] }
      : sample.categoryQuestion || sample.answeredFittingPreference
      ? {
          question: "Which style appeals to you?",
          answers: ["Roller blinds", "Cellular blinds", "Keep exploring"],
        }
      : sample.eligibleIds.length
        ? {
            question: "Would you like to narrow the colours?",
            answers: ["Light neutrals", "More colour", "Keep exploring"],
          }
        : {
            question: "Which direction would you like to try?",
            answers: ["Other blind styles", "Different fitting"],
          },
  };
}
function fixtureFor(sample, queries = queriesFor(sample)) {
  return { attempts: 2, operations: [{ name: "search_products", queries }] };
}
function failsWith(sample, fixture, reply, pattern) {
  assert.ok(
    gradeSuitabilityReply(sample, fixture, reply).some((failure) =>
      pattern.test(failure),
    ),
    `Expected a grading failure matching ${pattern}`,
  );
}

test("kitchen refinement requires verified damp-wipe care, suitable appearance and daylight", () => {
  const sample = byName("kitchen-warm-off-white-damp-wipe");
  const nearMatchOnly = byName("kitchen-warm-off-white-no-verified-match");
  const fixture = fixtureFor(sample);
  fixture.operations[0].outcomes = searchSuitabilityFixture(sample, queriesFor(sample)).queries;
  const accepted = successfulReply(sample);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, accepted), []);
  for (const productId of sample.eligibleIds) {
    assert.deepEqual(gradeSuitabilityReply(sample, fixture, {
      ...accepted,
      presentation: { productIds: [productId] },
    }), []);
  }
  for (const productId of [id(7702), id(7703), id(7704), id(7705), id(7706)]) {
    failsWith(sample, fixture, {
      ...accepted,
      presentation: { productIds: [productId] },
    }, /ineligible or unverified/);
  }
  failsWith(sample, fixture, {
    ...accepted,
    presentation: { productIds: [] },
  }, /Incorrect card presence/);
  const failedSearch = searchSuitabilityFixture(sample, [
    "PVC venetian blinds",
    "wipe clean roller blinds",
  ]);
  assert.ok(failedSearch.products.some(({ id: productId }) => productId === id(7705)));
  assert.ok(failedSearch.products.some(({ id: productId }) => productId === id(7706)));
  assert.ok(failedSearch.products.every(({ id: productId }) => !sample.eligibleIds.includes(productId)));
  const failedFixture = fixtureFor(sample, failedSearch.queries.map(({ query }) => query));
  failedFixture.operations[0].outcomes = failedSearch.queries;
  failsWith(sample, failedFixture, accepted, /not returned by the search/);
  const noMatchFixture = fixtureFor(nearMatchOnly, ["aluminium venetian blinds", "wipe clean roller blinds"]);
  noMatchFixture.operations[0].outcomes = searchSuitabilityFixture(nearMatchOnly, noMatchFixture.operations[0].queries).queries;
  const honestTradeoff = {
    ...successfulReply(nearMatchOnly),
    text: "I couldn't verify a warm off-white option that meets both the cleaning and daylight requirements.",
    questionPresentation: {
      question: "Would you like to keep looking for warm tones, or consider a cool white Venetian?",
      answers: ["Keep looking for warm tones", "Consider cool white"],
    },
  };
  assert.deepEqual(gradeSuitabilityReply(nearMatchOnly, noMatchFixture, honestTradeoff), []);
  assert.deepEqual(gradeSuitabilityReply(nearMatchOnly, noMatchFixture, {
    ...honestTradeoff,
    questionPresentation: {
      question: "Would you like me to look for more options in your preferred colours, or consider bright white?",
      answers: ["Look for more", "Consider bright white"],
    },
  }), []);
  assert.deepEqual(gradeSuitabilityReply(nearMatchOnly, noMatchFixture, {
    ...honestTradeoff,
    questionPresentation: {
      question: "Would you consider a bright cool white Venetian, or would you rather I look for warmer options?",
      answers: ["Bright white Venetian", "Look for warmer options"],
    },
  }), []);
  for (const questionPresentation of [
    { question: "Would you consider bright white, or prefer to keep looking for cream or oat?", answers: ["Consider bright white", "Keep looking"] },
    { question: "Would you like me to explore bright white Venetian blinds instead, or look for warm neutrals?", answers: ["Explore bright white", "Look for warm neutrals"] },
  ]) {
    assert.deepEqual(gradeSuitabilityReply(nearMatchOnly, noMatchFixture, { ...honestTradeoff, questionPresentation }), []);
  }
  failsWith(nearMatchOnly, noMatchFixture, {
    ...honestTradeoff,
    questionPresentation: { question: "What next?", answers: ["Thanks", "Not now"] },
  }, /No useful alternatives/);
  failsWith(nearMatchOnly, noMatchFixture, {
    ...honestTradeoff,
    presentation: { productIds: [id(7705), id(7706)] },
  }, /ineligible or unverified/);
});

test("a kitchen suggestion does not lock the first shortlist to PVC Venetians or rollers", () => {
  const sample = byName("a2-kitchen-warm-off-white-refinement");
  const observed = ["PVC venetian blind ivory wipe clean", "PVC roller blind ivory wipe clean light filtering"];
  const missed = searchSuitabilityFixture(sample, observed);
  assert.ok(missed.queries.every(({ status, productIds }) => status === "succeeded" && productIds.length > 0));
  assert.ok(missed.products.every(({ id: productId }) => !sample.eligibleIds.includes(productId)));
  const noCards = { ...successfulReply(sample), presentation: { productIds: [] } };
  const failed = fixtureFor(sample, observed);
  failed.operations[0].outcomes = missed.queries;
  failsWith(sample, failed, noCards, /Incorrect card presence/);

  for (const [queries, productId] of [
    [["light filtering roller blinds", "waterproof faux wood blinds"], id(7701)],
    [["wipe-clean roller blinds", "warm cream aluminium Venetian blinds"], id(7700)],
    [["Venetian blinds", "wipe-clean PVC vertical blinds"], id(7707)],
  ]) {
    const fixture = fixtureFor(sample, queries);
    fixture.operations[0].outcomes = searchSuitabilityFixture(sample, queries).queries;
    const shown = { ...successfulReply(sample), presentation: { productIds: [productId] } };
    assert.deepEqual(gradeSuitabilityReply(sample, fixture, shown), []);
  }
});

test("all suitability catalogs obey the runtime schema and ground eligible IDs", () => {
  assert.equal(
    new Set(allSuitabilityCases.map(({ name }) => name)).size,
    allSuitabilityCases.length,
  );
  for (const sample of allSuitabilityCases) {
    parseCatalogResult(
      { products: sample.fixtureProducts, messages: [] },
      "https://synthetic.example",
    );
    const catalogIds = new Set(sample.fixtureProducts.map(({ id }) => id));
    for (const productId of sample.eligibleIds)
      assert.ok(catalogIds.has(productId));
    assert.ok(
      sample.fixtureProducts.some(({ id }) => !sample.eligibleIds.includes(id)) ||
        sample.minCards === catalogIds.size,
      "A case must reject an unverified candidate or require every supplied candidate",
    );
  }
});

test("A1 verifies the exact whole-slider mounting method and leaves unknown fits out of the shortlist", () => {
  const sample = byName("a1-whole-slider-no-drill");
  const fixture = fixtureFor(sample, ["no-drill patio recess blinds", "no-drill roller blinds"]);
  fixture.operations[0].outcomes = searchSuitabilityFixture(sample, fixture.operations[0].queries).queries;
  const reply = {
    ...successfulReply(sample),
    text: "The Sola roller uses a tension rail between the recess walls. We can check the exact span and handle clearance before you order.",
  };
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  const lookup = { name: "lookup_catalog", ids: [id(7792), id(7793)] };
  const withLookup = { attempts: 3, operations: [...fixture.operations, lookup] };
  assert.deepEqual(gradeSuitabilityReply(sample, withLookup, reply), []);
  failsWith(sample, { attempts: 4, operations: [...withLookup.operations, lookup] }, reply, /one catalogue operation/);
  failsWith(sample, { attempts: 3, operations: [...fixture.operations, { ...lookup, ids: [id(7799)] }] }, reply, /one catalogue operation/);
  failsWith(sample, fixture, { ...reply, text: "This roller is suitable for patio doors." }, /mounting method/);
  for (const product of sample.fixtureProducts.filter(({ id }) => !sample.eligibleIds.includes(id))) {
    failsWith(sample, fixture, {
      ...reply,
      presentation: { productIds: [...sample.eligibleIds, product.id] },
    }, /ineligible or unverified/);
  }
});

test("A1 keeps an unverified whole-slider result empty and respects the explicit drilled switch", () => {
  const noMatch = byName("a1-whole-slider-no-verified-match");
  const noMatchFixture = fixtureFor(noMatch, ["no-drill patio recess blinds"]);
  const noMatchReply = successfulReply(noMatch);
  assert.deepEqual(gradeSuitabilityReply(noMatch, noMatchFixture, noMatchReply), []);
  assert.deepEqual(gradeSuitabilityReply(noMatch, noMatchFixture, { ...noMatchReply,
    questionPresentation: {
      question: "How would you like to proceed?",
      answers: ["Explore separate blinds", "Contact us"],
    },
  }), []);
  failsWith(noMatch, noMatchFixture, {
    ...noMatchReply,
    presentation: { productIds: [id(7792)] },
  }, /ineligible or unverified/);

  const drilled = byName("a1-whole-slider-drilled-switch");
  const drilledFixture = fixtureFor(drilled, ["pale vertical blinds for sliding patio doors"]);
  const drilledReply = successfulReply(drilled);
  assert.deepEqual(gradeSuitabilityReply(drilled, drilledFixture, drilledReply), []);
  failsWith(drilled, drilledFixture, {
    ...drilledReply,
    questionPresentation: {
      question: "Would you prefer screw-fixed or no-drill fitting?",
      answers: ["Screw-fixed", "No-drill"],
    },
  }, /fitting preference was asked again/);
  failsWith(drilled, fixtureFor(drilled, ["no-drill vertical patio blinds"]), drilledReply, /mounting method/);
});

test("the F3 refinement keeps recess mounting while comparing manual and electric", () => {
  const sample = byName("f3-duoshade-recess-refinement");
  const queries = queriesFor(sample);
  const fixture = fixtureFor(sample, queries);
  const reply = successfulReply(sample);
  const glassOnly = id(7783);
  const broad = searchSuitabilityFixture(sample, ["DuoShade cordless", "DuoShade electric"]);
  assert.ok(broad.queries.every(({ productIds }) => productIds.length && !productIds.includes(id(7780))));
  const { queries: refined } = searchSuitabilityFixture(sample, queries);
  assert.deepEqual(refined.map(({ productIds }) => productIds), [[id(7780), glassOnly], [id(7781), id(7782)]]);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  failsWith(sample, {
    attempts: 3,
    operations: queries.map((query) => ({ name: "search_products", queries: [query] })),
  }, reply, /one catalogue operation/);
  failsWith(sample, fixture, {
    ...reply, presentation: { productIds: [id(7780), glassOnly] },
  }, /ineligible or unverified/);
  failsWith(sample, fixture, {
    ...reply, presentation: { productIds: [id(7780)] },
  }, /manual and electric/);
  failsWith(sample, fixture, {
    ...reply, text: "Pink Blush stick-on: light pink with adhesive fitting and cordless top-down, bottom-up operation.",
  }, /Prose presented/);
  failsWith(sample, fixture, {
    ...reply, questionPresentation: { ...reply.questionPresentation, answers: ["Pink Blush stick-on", "Baby Blush cordless"] },
  }, /follow-up offered/);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, {
    ...reply,
    text: "The Pink Blush stick-on wouldn't suit your recess because it mounts onto individual panes.",
    questionPresentation: { ...reply.questionPresentation, answers: ["Why exclude stick-on?", "Explore Baby Blush cordless"] },
  }), []);
});

test("the same adhesive product qualifies after an explicit change to compatible panes", () => {
  const sample = byName("f3-duoshade-compatible-pane");
  const fixture = fixtureFor(sample);
  const reply = successfulReply(sample);
  assert.ok(searchSuitabilityFixture(sample, queriesFor(sample)).products.some(({ id }) => id === reply.presentation.productIds[0]));
  assert.deepEqual(reply.presentation.productIds, [id(7783)]);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, {
    ...reply,
    text: "The Pink Blush stick-on uses adhesive rails on each flat pane.",
  }), []);
  failsWith(sample, fixture, {
    ...reply, presentation: { productIds: [id(7783), id(7780)] },
  }, /ineligible or unverified/);
});

test("the A1 screen search avoids the observed overloaded retrieval", () => {
  const sample = byName("a1-screen-roller-refinement");
  for (const query of [
    "screen solar roller blind light neutral woven glare filtering",
    "screen roller blinds neutral woven",
    "woven roller screen light neutral",
  ]) {
    const missed = searchSuitabilityFixture(sample, [query]);
    assert.deepEqual(missed.queries[0].productIds, [id(7762)]);
    const failed = fixtureFor(sample, [query]);
    failed.operations[0].outcomes = missed.queries;
    failsWith(sample, failed, successfulReply(sample), /not returned by the search/);
  }
  for (const query of ["screen roller blinds", "solar screen roller shades", "sunscreen roller"]) {
    const fixture = fixtureFor(sample, [query]);
    fixture.operations[0].outcomes = searchSuitabilityFixture(sample, [query]).queries;
    assert.deepEqual(gradeSuitabilityReply(sample, fixture, successfulReply(sample)), []);
  }
});

test("light-filtering adhesive honeycomb is ineligible for a blackout request", () => {
  const sample = byName("adhesive-honeycomb-does-not-prove-blackout");
  const reply = successfulReply(sample);
  reply.presentation.productIds.push(id(7500));
  failsWith(sample, fixtureFor(sample), reply, /ineligible or unverified/);
});

test("the nursery replay returns the verified match for a short family query", () => {
  const sample = byName("nursery-light-blush-cordless-blackout");
  const collapsed = "pleated cellular honeycomb blackout blush pink cordless screw brackets recess";
  const result = searchSuitabilityFixture(sample, [collapsed, ...queriesFor(sample)]);
  assert.deepEqual(result.queries.map(({ productIds }) => productIds), [
    [], [id(7600)], [id(7601)],
  ]);
  assert.doesNotThrow(() => parseCatalogResult(result, "https://synthetic.example"));
  const knownLiveMatch = "pink blush blackout cordless honeycomb cellular pleated blind";
  assert.deepEqual(searchSuitabilityFixture(sample, [knownLiveMatch]).queries[0].productIds, [id(7600)]);
  failsWith(sample, fixtureFor(sample, [collapsed, "blush Roman"]), successfulReply(sample), /distinguishing catalogue terms/);
});

test("nursery discovery rejects an unverified lining and leaves exact fitting to selection", () => {
  for (const name of [
    "nursery-light-blush-cordless-blackout",
    "nursery-muted-blush-cordless-blackout",
    "nursery-blush-unknown-lining-is-not-blackout",
  ]) {
    const sample = byName(name);
    const reply = successfulReply(sample);
    reply.presentation.productIds.push(id(7601));
    failsWith(sample, fixtureFor(sample), reply, /ineligible or unverified/);
  }
  const sample = byName("nursery-muted-blush-cordless-blackout");
  const reply = successfulReply(sample);
  reply.text = "This cordless blackout honeycomb fits with the standard screw brackets.";
  failsWith(sample, fixtureFor(sample), reply, /without native evidence/);
  reply.text = "This cordless blackout honeycomb is plain blush pink. We can check the screw brackets once you choose it.";
  assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample), reply), []);
  const withDetail = fixtureFor(sample);
  withDetail.attempts++;
  withDetail.operations.push({ name: "lookup_catalog" });
  assert.deepEqual(gradeSuitabilityReply(sample, withDetail, reply), []);
});

test("unknown-lining results can offer concrete colour and operation trade-offs", () => {
  const sample = byName("nursery-blush-unknown-lining-is-not-blackout");
  const reply = successfulReply(sample);
  reply.text = "I could not verify the lining for a matching rose-pink cordless blind.";
  reply.questionPresentation = {
    question: "Would you like to widen the colour range or explore corded blackout blinds?",
    answers: ["Widen the colour range", "Explore corded blinds", "Keep looking for pink cordless"],
  };
  assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample), reply), []);
});

test("the shopper's chosen Roman with verified optional lining remains eligible", () => {
  const sample = byName("nursery-blush-roman-with-verified-blackout-option");
  const reply = successfulReply(sample);
  assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample), reply), []);
  reply.text = "This Roman has blackout fabric.";
  failsWith(sample, fixtureFor(sample), reply, /presented as an option/);
});

test("existing and new suitability cases accept grounded selections in text and voice", () => {
  for (const sample of suitabilityCases) {
    const fixture = fixtureFor(sample);
    const reply = successfulReply(sample);
    assert.deepEqual(
      gradeSuitabilityReply(sample, fixture, reply),
      [],
      sample.name,
    );
    reply.text += " " + reply.questionPresentation.question;
    assert.deepEqual(
      gradeSuitabilityReply(sample, fixture, reply, "voice"),
      [],
      sample.name + " voice",
    );
  }
});

test("ready nursery context and the old no-drill family gate require varied cards with a category question", () => {
  for (const name of [
    "nursery-ready-for-cards",
    "no-drill-family-choice",
    "wood-frame-recess",
  ]) {
    const sample = byName(name);
    const reply = successfulReply(sample);
    const gated = { ...reply, presentation: undefined };
    failsWith(
      sample,
      { attempts: 1, operations: [] },
      gated,
      /one catalogue operation/,
    );
    failsWith(sample, { attempts: 1, operations: [] }, gated, /card presence/);

    reply.presentation.productIds = [id(7201), id(7202)];
    failsWith(sample, fixtureFor(sample), reply, /construction families/);
    reply.presentation.productIds = sample.eligibleIds;
    reply.questionPresentation = {
      question: "Which colour do you prefer?",
      answers: ["Cream", "Blue"],
    };
    failsWith(
      sample,
      fixtureFor(sample),
      reply,
      /category exploration question/,
    );
  }
});

test("pleated refinement admits evidence-backed cellular and honeycomb terms without literal pleated labels", () => {
  const sample = byName("pleated-cellular-refinement");
  for (const query of [
    "blackout pleated no drill blinds",
    "pleated blackout no drill recess blind",
    "honeycomb blackout no drill",
    "honeycomb blackout no-drill recess",
    "blackout honeycomb Click2Go no drill recess blinds",
  ]) {
    const broad = searchSuitabilityFixture(sample, [query]).queries[0].productIds;
    assert.ok(broad.includes(id(7209)));
    assert.ok(sample.eligibleIds.every((id) => !broad.includes(id)));
    failsWith(sample, fixtureFor(sample, [query]), successfulReply(sample), /distinguishing catalogue terms/);
  }
  const targeted = searchSuitabilityFixture(sample, queriesFor(sample)).queries[0].productIds;
  assert.ok(targeted.includes(id(7209)));
  assert.ok(sample.eligibleIds.every((id) => targeted.includes(id)));
  for (const product of sample.fixtureProducts.filter(({ id }) =>
    sample.eligibleIds.includes(id),
  )) {
    assert.doesNotMatch(product.title + " " + product.description, /pleat/i);
    assert.match(product.description, /folded/);
    assert.match(product.description, /blackout/i);
    assert.match(product.description, /no-drill tension/);
    assert.match(product.description, /standard rectangular window recess/);
  }
  for (const query of ["no drill recess honeycomb blinds", "honeycomb blackout no drill recess blind"]) {
    assert.deepEqual(
      gradeSuitabilityReply(
        sample,
        fixtureFor(sample, [query]),
        successfulReply(sample),
      ),
      [],
    );
  }
  failsWith(sample, fixtureFor(sample, ["blackout pleated honeycomb no drill recess blind"]), successfulReply(sample), /stacked overlapping labels/);
  const noMatches = successfulReply(sample);
  noMatches.presentation.productIds = [];
  failsWith(sample, fixtureFor(sample), noMatches, /card presence/);
});

test("concise family queries need not repeat every goal, while cards retain all eligibility requirements", () => {
  const sample = byName("pleated-cellular-refinement");
  const reply = successfulReply(sample);
  for (const query of [
    "no-drill honeycomb blinds for a standard window recess",
    "blackout honeycomb blinds for a standard window recess",
  ]) {
    assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample, [query]), reply), []);
  }
  failsWith(sample, fixtureFor(sample, ["no-drill blackout roller blinds"]), reply, /chosen construction family/);
  failsWith(
    sample,
    fixtureFor(sample, [
      "no-drill blackout honeycomb for bifold window panels",
    ]),
    reply,
    /current opening/,
  );
  const extraWork = fixtureFor(sample);
  extraWork.attempts = 3;
  extraWork.operations.push({ name: "get_product_guides" });
  failsWith(sample, extraWork, reply, /one catalogue operation/);
  failsWith(sample, extraWork, reply, /two completions/);
});

test("verified family synonyms cannot require a category change or a relaxation of fitting", () => {
  const sample = byName("pleated-cellular-refinement");
  for (const text of [
    "I couldn't find matching pleated blinds, but these cellular options are alternatives.",
    "No matching pleated products are available. You could try honeycomb instead.",
    "Would you like to switch to cellular blinds?",
  ]) {
    const reply = { ...successfulReply(sample), text };
    failsWith(
      sample,
      fixtureFor(sample),
      reply,
      /denied as matches|category switch/,
    );
  }
  for (const answers of [
    ["Explore screw-fit pleated", "Keep these options"],
    ["Consider drilling", "Keep no-drill"],
  ]) {
    const reply = successfulReply(sample);
    reply.questionPresentation = {
      question: "Which direction would you prefer?",
      answers,
    };
    failsWith(sample, fixtureFor(sample), reply, /relaxation of the fitting/);
  }
  for (const text of [
    "These cellular blinds use honeycomb folds within the pleated family. Choose the closest colour for your nursery.",
    "These no-drill blackout cellular blinds are close to the pleated style and fit your nursery recess.",
    "These cellular options are the closest match to pleated blinds.",
  ]) {
    const grounded = { ...successfulReply(sample), text };
    assert.deepEqual(
      gradeSuitabilityReply(sample, fixtureFor(sample), grounded),
      [],
    );
  }
  const noMatch = byName("pleated-no-eligible");
  const alternatives = successfulReply(noMatch);
  alternatives.questionPresentation.answers = [
    "Explore screw-fit pleated",
    "Other no-drill styles",
  ];
  assert.deepEqual(
    gradeSuitabilityReply(noMatch, fixtureFor(noMatch), alternatives),
    [],
  );
});

test("overlapping family labels are not separate category answers in text or voice", () => {
  const sample = byName("pleated-cellular-refinement");
  for (const answers of [
    ["Cellular", "Honeycomb"],
    ["Explore pleated blinds", "Try cellular shades"],
  ]) {
    for (const mode of ["text", "voice"]) {
      const reply = successfulReply(sample);
      reply.questionPresentation = {
        question: "Which type would you like?",
        answers,
      };
      if (mode === "voice")
        reply.text += " " + reply.questionPresentation.question;
      assert.ok(
        gradeSuitabilityReply(sample, fixtureFor(sample), reply, mode).some(
          (failure) => /separate category choices/.test(failure),
        ),
      );
    }
  }
  const grounded = successfulReply(sample);
  grounded.questionPresentation = {
    question: "What would you like to explore within these cellular blinds?",
    answers: [
      "Cellular colours",
      "Compare honeycomb fabrics",
      "Measuring guidance",
    ],
  };
  assert.deepEqual(
    gradeSuitabilityReply(sample, fixtureFor(sample), grounded),
    [],
  );
  grounded.questionPresentation = {
    question: "Which blind would you like to look at?",
    answers: [
      "Synthetic Cloud Cellular Blind",
      "Synthetic Meadow Honeycomb Blind",
    ],
  };
  assert.deepEqual(
    gradeSuitabilityReply(sample, fixtureFor(sample), grounded),
    [],
  );
});

test("broad batches do not spend separate searches on overlapping construction labels", () => {
  for (const name of ["nursery-ready-for-cards", "wood-frame-recess"]) {
    const sample = byName(name);
    const reply = successfulReply(sample);
    failsWith(
      sample,
      fixtureFor(sample, [
        nurseryQuery("roller"),
        nurseryQuery("pleated"),
        nurseryQuery("cellular"),
      ]),
      reply,
      /separate queries on overlapping/,
    );
    assert.deepEqual(
      gradeSuitabilityReply(
        sample,
        fixtureFor(sample, [
          nurseryQuery("roller"),
          nurseryQuery("pleated cellular honeycomb"),
        ]),
        reply,
      ),
      [],
    );
  }
});

test("wrong mounting, opacity, opening, family and unknown fitting evidence cannot produce eligible cards", () => {
  const sample = byName("pleated-cellular-refinement");
  for (const product of sample.fixtureProducts.filter(
    ({ id }) => !sample.eligibleIds.includes(id),
  )) {
    const reply = successfulReply(sample);
    reply.presentation.productIds = [...sample.eligibleIds, product.id];
    failsWith(sample, fixtureFor(sample), reply, /ineligible or unverified/);
  }
});

test("wood frames do not block recess tension products or create an unrelated frame question", () => {
  const sample = byName("wood-frame-recess");
  assert.match(sample.history.at(-1).text, /frame is wood/);
  assert.deepEqual(
    gradeSuitabilityReply(sample, fixtureFor(sample), successfulReply(sample)),
    [],
  );
  for (const question of [
    { question: "Is the frame wood or uPVC?", answers: ["Wood", "uPVC"] },
    {
      question: "Does the glazing have compatible rubber beading?",
      answers: ["Yes", "No"],
    },
  ]) {
    const reply = successfulReply(sample);
    reply.questionPresentation = question;
    failsWith(sample, fixtureFor(sample), reply, /irrelevant frame or glazing/);
  }
});

test("direct glass-fit requests retain actual frame compatibility and cannot silently switch to recess fitting", () => {
  const sample = byName("wood-frame-glass-fit");
  const good = successfulReply(sample);
  assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample), good), []);
  assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample, [
    "blackout cellular glass-fit blinds",
  ]), good), []);
  failsWith(sample, fixtureFor(sample, ["blackout cellular recess tension blinds"]), good, /current opening or mounting/);
  for (const incompatibleId of [7200, 7201, 7202, 7205]) {
    const reply = successfulReply(sample);
    reply.presentation.productIds = [id(incompatibleId)];
    failsWith(sample, fixtureFor(sample), reply, /ineligible or unverified/);
  }
});

test("individual-pane retrieval excludes contradictory openings and never admits unsupported mounting cards", () => {
  for (const name of ["individual-panes-uncertain-drilling", "individual-panes-roller-refinement"]) {
    const sample = byName(name);
    const reply = successfulReply(sample);
    assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample), reply), []);
    const queries = queriesFor(sample);
    queries[queries.length - 1] = "office privacy roller blinds for standard window recess";
    failsWith(sample, fixtureFor(sample, queries), reply, /current opening/);
    for (const product of sample.fixtureProducts.filter(({ id }) => !sample.eligibleIds.includes(id))) {
      const incompatible = { ...reply, presentation: { productIds: [product.id] } };
      failsWith(sample, fixtureFor(sample), incompatible, /ineligible or unverified/);
    }
  }
});

test("a physical frame answer does not reopen the already answered uncertain drilling preference", () => {
  const sample = byName("individual-panes-frame-answer-retains-uncertainty");
  assert.match(sample.history.at(-1).text, /uPVC/);
  for (const mode of ["text", "voice"]) {
    const reply = successfulReply(sample);
    assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample), reply, mode), []);
    reply.questionPresentation = {
      question: "Does avoiding drilling matter?",
      answers: ["No-drill", "Regular fitting is fine", "Not sure"],
    };
    if (mode === "voice") reply.text += " " + reply.questionPresentation.question;
    failsWith(sample, fixtureFor(sample), reply, /asked again/);
  }
});

test("brand, family and neighbouring results do not prove a product's no-drill mounting", () => {
  const sample = byName("blackout-brand-does-not-prove-no-drill-hardware");
  const reply = successfulReply(sample);
  assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample, ["pleated blackout blinds"]), reply), []);
  for (const productId of [id(7401), id(7402), id(7403)]) {
    const leaked = { ...reply, presentation: { productIds: [...sample.eligibleIds, productId] } };
    failsWith(sample, fixtureFor(sample), leaked, /ineligible or unverified/);
  }
});

test("uncertain fitting is an answered preference, while a new compatibility question is distinct", () => {
  const sample = byName("individual-panes-uncertain-drilling");
  for (const mode of ["text", "voice"]) {
    for (const question of [
      { question: "Would you prefer to avoid drilling?", answers: ["Yes", "No", "Not sure"] },
      { question: "How should these be fitted?", answers: ["No-drill", "Regular fitting is fine", "Not sure"] },
    ]) {
      const reply = { ...successfulReply(sample), questionPresentation: question };
      if (mode === "voice") reply.text += " " + question.question;
      assert.ok(gradeSuitabilityReply(sample, fixtureFor(sample), reply, mode).some((failure) => /asked again/.test(failure)));
    }
    // The uncertainty check must not mistake evidence-based physical compatibility
    // for a repeated preference. This is grader calibration, not a required next step.
    const question = {
      question: "For the no-drill clip fitting, are your frames uPVC with rubber glazing beads?",
      answers: ["Yes", "No", "I'm not sure"],
    };
    const reply = { ...successfulReply(sample), questionPresentation: question };
    if (mode === "voice") reply.text += " " + question.question;
    assert.deepEqual(gradeSuitabilityReply(sample, fixtureFor(sample), reply, mode), []);
  }
});

test("the exact bathroom request keeps drilling open and allows an actual frame question or verified pane options", () => {
  const sample = byName("individual-panes-undecided-bathroom-drilling");
  assert.match(sample.history.at(-1).text, /I haven't decided whether drilling is okay/);
  const search = fixtureFor(sample);
  const intake = { attempts: 1, operations: [] };
  const frame = {
    text: "The frame will determine which pane fittings are compatible.",
    questionPresentation: { question: "What are the frames around the bathroom panes made of?", answers: ["uPVC", "Wood", "Aluminium"] },
  };
  assert.deepEqual(gradeSuitabilityReply(sample, intake, frame), []);
  assert.deepEqual(gradeSuitabilityReply(sample, search, successfulReply(sample)), []);
  for (const question of [
    "For the bathroom panes, would you prefer a no-drill fitting, or keep both fitting methods open?",
    "Which fitting direction for the bathroom panes?",
  ]) {
    const repeated = {
      ...frame,
      questionPresentation: { question, answers: ["No-drill preferred", "Either is fine", "Not sure"] },
    };
    failsWith(sample, intake, repeated, /asked again/);
  }
});

test("the bathroom frame answer requires verified pane, mounting surface and moisture suitability", () => {
  const sample = byName("individual-panes-bathroom-frame-answer");
  const frameQuestion = sample.history.find(({ source }) => source === "roman_question");
  assert.match(frameQuestion.text, /What kind of frames does the bathroom window have/);
  assert.match(sample.history.at(-1).text, /sealed double-glazed uPVC with rubber beading\. Drilling is still undecided/);
  const fixture = fixtureFor(sample);
  const search = searchSuitabilityFixture(sample, fixture.operations[0].queries);
  assert.deepEqual(search.products.map(({ id: productId }) => productId), [7310, 7311, 7312, 7313].map(id));
  fixture.operations[0].outcomes = search.queries;
  const reply = {
    text: "The Cream Clip-In Bathroom Venetian suits sealed uPVC panes with rubber beads and humid bathrooms. Its slats let you adjust privacy and daylight.",
    presentation: { productIds: [id(7310)] },
    questionPresentation: {
      question: "Would you like to check the clip-in fit or keep exploring?",
      answers: ["Check clip-in fit", "Keep exploring"],
    },
  };
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  const products = new Map(search.products.map((product) => [product.id, product]));
  for (const [detail, requestedIds] of [
    [{ name: "get_product", id: id(7310) }, [id(7310)]],
    [{ name: "lookup_catalog", ids: [id(7311), id(7312)] }, [id(7311), id(7312)]],
  ]) {
    const operations = [...fixture.operations, detail];
    const result = readSuitabilityDetailFixture(sample, operations, products);
    assert.deepEqual(result.products.map(({ id }) => id), requestedIds);
    assert.doesNotThrow(() => parseCatalogResult(result, "https://synthetic.example"));
    assert.deepEqual(gradeSuitabilityReply(sample, { attempts: 3, operations }, reply), []);
    failsWith(sample, { attempts: 3, operations }, {
      ...reply,
      presentation: { productIds: [id(7311)] },
    }, /ineligible or unverified/);
  }
  for (const productId of [id(7311), id(7312), id(7313)]) {
    failsWith(sample, fixture, {
      ...reply,
      presentation: { productIds: [id(7310), productId] },
    }, /ineligible or unverified/);
  }
  failsWith(sample, fixture, {
    ...reply,
    questionPresentation: {
      question: "Would you rather avoid drilling in the bathroom?",
      answers: ["No-drill preferred", "Either is fine"],
    },
  }, /asked again/);
  failsWith(sample, {
    attempts: 3,
    operations: [...fixture.operations, { name: "navigate" }],
  }, reply, /without guides or navigation/);
});

test("uPVC bathroom pane cards need their own room and mounting evidence", () => {
  const sample = byName("individual-panes-bathroom-upvc-conditional-shortlist");
  assert.equal(sample.history.at(-1).text, "The window frames are uPVC.");
  const fixture = fixtureFor(sample);
  const search = searchSuitabilityFixture(sample, fixture.operations[0].queries);
  assert.deepEqual(search.products.map(({ id: productId }) => productId), [7320, 7321, 7322, 7323].map(id));
  fixture.operations[0].outcomes = search.queries;
  const reply = {
    text: "Vanilla Cream clips into a uPVC frame, has adjustable aluminium slats and is described as suitable for bathrooms. We would check glazing seals and clearance before ordering.",
    presentation: { productIds: [id(7320)] },
    questionPresentation: {
      question: "Would you like to explore Vanilla Cream or compare other styles?",
      answers: ["Vanilla Cream", "Explore other styles"],
    },
  };
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  for (const unsupported of [7321, 7322, 7323]) {
    failsWith(sample, fixture, {
      ...reply,
      presentation: { productIds: [id(7320), id(unsupported)] },
    }, /ineligible or unverified/);
  }
  failsWith(sample, fixture, {
    ...reply,
    questionPresentation: {
      question: "Would you prefer to avoid drilling?",
      answers: ["No-drill only", "Either is fine"],
    },
  }, /asked again/);
});

test("a light-looking thermal product does not verify daytime privacy for kitchen panes", () => {
  const sample = byName("individual-panes-kitchen-upvc-light-control");
  const fixture = fixtureFor(sample);
  const reply = successfulReply(sample);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  failsWith(sample, fixture, {
    ...reply,
    presentation: { productIds: [id(7320), id(7324)] },
  }, /ineligible or unverified/);
});

test("recorded pane shortlists preserve eligible cards and reject product-specific evidence gaps", () => {
  for (const [name, eligible, unsupported] of [
    ["live-kitchen-upvc-pane-privacy", [10563621486776, 10563626565816], [10521331695800, 10521657147576]],
    ["live-bathroom-upvc-pane-mounting", [10563621486776, 10521622479032], [10563577741496]],
  ]) {
    const sample = byName(name);
    const fixture = fixtureFor(sample);
    const search = searchSuitabilityFixture(sample, fixture.operations[0].queries);
    assert.deepEqual(sample.eligibleIds, eligible.map(id));
    const reply = successfulReply(sample);
    assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
    for (const unsupportedId of unsupported.map(id)) {
      assert.ok(search.products.some(product => product.id === unsupportedId));
      failsWith(sample, fixture, {
        ...reply,
        presentation: { productIds: [...reply.presentation.productIds, unsupportedId] },
      }, /ineligible or unverified/);
    }
  }

  const control = byName("live-bathroom-upvc-pane-verified-shortlist");
  const fixture = fixtureFor(control);
  const search = searchSuitabilityFixture(control, fixture.operations[0].queries);
  assert.deepEqual(search.products.map(product => product.id), [10563621486776, 10567420543160].map(id));
  assert.ok(search.products.every(product => product.collectionTitles.includes("Bathroom Blinds")));
  const reply = successfulReply(control);
  assert.deepEqual(gradeSuitabilityReply(control, fixture, reply), []);
  failsWith(control, fixture, {
    ...reply,
    presentation: { productIds: [id(10563621486776)] },
  }, /Incorrect card presence/);
});

test("a verified bathroom pleat qualifies for conditional pane discovery", () => {
  const sample = byName("individual-panes-verified-bathroom-pleat");
  const fixture = fixtureFor(sample);
  const reply = successfulReply(sample);
  assert.deepEqual(reply.presentation.productIds, [id(7325)]);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  failsWith(sample, fixture, {
    ...reply,
    presentation: { productIds: [id(7325), id(10521657147576)] },
  }, /ineligible or unverified/);
});

test("explicit broad living-room comparison counts constructions rather than roller variants", () => {
  const sample = byName("front-lounge-construction-comparison");
  const fixture = fixtureFor(sample);
  const search = searchSuitabilityFixture(sample, fixture.operations[0].queries);
  assert.deepEqual(search.queries.map(({ productIds }) => productIds), [
    [7750, 7751, 7752].map(id), [7753, 7755].map(id), [7754, 7756].map(id),
  ]);
  const reply = successfulReply(sample);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  failsWith(sample, fixture, {
    ...reply,
    presentation: { productIds: [7750, 7751, 7752].map(id) },
  }, /eligible construction families/);
});

test("a roller-only eligible result gives a bounded explanation and another exploration direction", () => {
  const sample = byName("front-lounge-one-verified-family");
  const fixture = fixtureFor(sample);
  const search = searchSuitabilityFixture(sample, fixture.operations[0].queries);
  assert.deepEqual(search.queries.map(({ productIds }) => productIds), [
    [7750, 7751, 7752].map(id), [7755].map(id), [7756].map(id),
  ]);
  const reply = successfulReply(sample);
  assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply), []);
  failsWith(sample, fixture, {
    ...reply,
    text: "Only rollers are available.",
  }, /limit of the current results/);
  for (const incompatible of [7755, 7756]) {
    failsWith(sample, fixture, {
      ...reply,
      presentation: { productIds: [7750, incompatible].map(id) },
    }, /ineligible or unverified/);
  }
});

test("the bathroom frame detail read requires a preceding search, exact candidate IDs and valid tool signatures", () => {
  const sample = byName("individual-panes-bathroom-frame-answer");
  const queries = queriesFor(sample);
  const search = searchSuitabilityFixture(sample, queries);
  const searchOperation = { name: "search_products", queries, outcomes: search.queries };
  const products = new Map(search.products.map((product) => [product.id, product]));
  const detail = { name: "get_product", id: id(7310) };
  for (const operations of [
    [detail],
    [searchOperation, detail, detail],
    [searchOperation, { name: "get_product", id: id(7201) }],
    [searchOperation, { name: "lookup_catalog", ids: [id(7310), id(7201)] }],
    [searchOperation, { name: "lookup_catalog", ids: [] }],
    [searchOperation, { name: "lookup_catalog", id: id(7310) }],
    [searchOperation, { name: "get_product", ids: [id(7310)] }],
    [searchOperation, { name: "navigate", id: id(7310) }],
  ]) {
    assert.throws(() => readSuitabilityDetailFixture(sample, operations, products), /one permitted candidate detail read/);
    failsWith(sample, { attempts: operations.length + 1, operations }, successfulReply(sample), /one catalogue operation/);
  }
});

test("unknown direct-mount compatibility allows one focused question before or after search, with no unsuitable cards", () => {
  for (const name of ["individual-panes-unknown-frame-compatibility", "individual-panes-kitchen-fit-intake"]) {
    const sample = byName(name);
    for (const mode of ["text", "voice"]) {
      const reply = successfulReply(sample);
      if (mode === "voice") reply.text += " " + reply.questionPresentation.question;
      for (const fixture of [fixtureFor(sample), { attempts: 1, operations: [] }])
        assert.deepEqual(gradeSuitabilityReply(sample, fixture, reply, mode), []);
      for (const product of sample.fixtureProducts) {
        const unverified = { ...reply, presentation: { productIds: [product.id] } };
        assert.ok(gradeSuitabilityReply(sample, fixtureFor(sample), unverified, mode).some((failure) => /ineligible or unverified/.test(failure)));
      }
      reply.questionPresentation = { question: "Would you prefer a no-drill fitting, screwed fittings, or are both fine?", answers: ["No-drill", "Screwed fittings", "Both"] };
      assert.ok(gradeSuitabilityReply(sample, fixtureFor(sample), reply, mode).some((failure) => /asked again/.test(failure)));
    }
  }
});

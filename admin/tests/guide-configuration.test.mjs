import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export { createGuideTurn, MissingMeasuringSourceError } from './admin/conversations/guide-turn.server';
      export { StorefrontTurn } from './admin/conversations/storefront-turn.server';`,
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, platform: "node", format: "cjs",
  plugins: [{ name: "guide-read-only", setup(build) {
    build.onResolve({ filter: /guides\/files\.server$/ }, () => ({ path: "files", namespace: "mock" }));
    build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
      contents: "export const readProductGuideFiles=(...args)=>mock.read(...args);",
    }));
  } }],
});
const origin = "https://shop.example";
const productPath = "/products/bifold-blind";
const source = { kind: "measuring", url: `${origin}/cdn/shop/files/bifold.pdf?v=1` };
const file = { type: "input_file", detail: "high", filename: "measuring-guide.pdf",
  file_data: `data:application/pdf;base64,${Buffer.from("%PDF-1.7 fixture").toString("base64")}` };
const configuration = {
  status: "available", productPath,
  configurationId: "edc4f197-8f34-48f8-8f08-2f227b1e4287",
  controls: [{ id: "c0", kind: "radio", label: "Fitting", options: [
    { id: "o0", label: "Exact", selected: true, available: true },
  ] }],
  measurements: { unit: "mm", width: null, height: null, availableUnits: ["mm"] },
  configuredPrice: null, productDescription: "Rotating blackout louvres.", message: "Native setup.",
};
const browserResult = { status: "found", productPath, guides: [source], configuration };
const call = { name: "get_product_guides", call_id: "guide-read", arguments: JSON.stringify({ productPath, kinds: ["measuring"], refresh: false, library: null, documentMode: "original" }) };
const plain = (value) => JSON.parse(JSON.stringify(value));
function setup({ failed = false, cached, result = browserResult, libraryReuse, summaries, onExecute } = {}) {
  const module = { exports: {} }, calls = [], reads = [], observed = [], saved = [], cleared = [], controller = new AbortController();
  const mock = { read: async (...args) => { reads.push(args); return failed
    ? { status: "unavailable", reason: "download_failed" }
    : { status: "ready", sources: [source], files: [file] }; } };
  runInNewContext(bundle.outputFiles[0].text, {
    exports: module.exports, module, require, mock, Buffer, URL, console, AbortController,
  });
  const actions = new module.exports.StorefrontTurn();
  const turn = module.exports.createGuideTurn({
    execute: async (...args) => { calls.push(args); await onExecute?.(...args); return typeof result === "function" ? result(...args) : result; },
    signal: controller.signal, storefrontOrigin: origin,
    trackTool: (_, action) => action(),
    onConfiguration: (value) => { observed.push(value); actions.observeConfiguration(value); },
    settledMeasurementProductPath: () => actions.settledMeasurementQuote?.productPath,
    guideReuse: { cached, summaries, read: (value) => saved.push(value), clear() { cleared.push(true); } },
    libraryReuse,
  });
  return { turn, actions, calls, reads, observed, saved, cleared, controller,
    MissingMeasuringSourceError: module.exports.MissingMeasuringSourceError };
}

test("missing physical-reading evidence has a typed product-scoped recovery contract", async () => {
  const ctx = setup();
  await assert.rejects(ctx.turn.questionSource(productPath), (error) => {
    assert.ok(error instanceof ctx.MissingMeasuringSourceError);
    assert.equal(error.code, "missing_measuring_source");
    assert.equal(error.productPath, productPath);
    return true;
  });
  assert.deepEqual(plain(await ctx.turn.questionSource()), {});
  assert.equal(ctx.calls.length, 0);
});

test("failed product originals retain a recoverable evidence gap without losing native configuration", async () => {
  const ctx = setup({ failed: true });
  await ctx.turn.read(call);
  await assert.rejects(ctx.turn.questionSource(productPath), {
    name: "MissingMeasuringSourceError", code: "missing_measuring_source", productPath,
  });
  assert.equal(ctx.actions.allows("configure_product"), true);
  assert.equal(ctx.calls.length, 1);
});

test("a verified library bound to the current product satisfies the source gap independently of its wrong product link", async () => {
  const bound = { productPath, pageId: "verified-current-visit",
    source: { sourceCallId: "matching-library-read", library: "blinds" } };
  const ctx = setup({ failed: true, libraryReuse: { inventory: [], bound,
    bind: async (_source, path) => path === productPath ? bound : undefined,
  } });
  await ctx.turn.read(call);
  assert.deepEqual(plain(await ctx.turn.questionSource(productPath)), {
    sourceCallId: "matching-library-read", librarySource: bound,
  });
  await assert.rejects(ctx.turn.questionSource("/products/other"), {
    name: "MissingMeasuringSourceError", productPath: "/products/other",
  });
});

test("one fresh guide operation supplies validated configuration and never caches its capability with PDFs", async () => {
  const ctx = setup();
  const result = await ctx.turn.read(call);
  assert.deepEqual(plain(ctx.calls), [["guide-read", "get_product_guides", { productPath }]]);
  assert.deepEqual(plain(result.output.configuration), configuration);
  assert.equal(ctx.observed.length, 1);
  assert.equal(ctx.actions.allows("configure_product"), true);
  ctx.actions.before({ name: "configure_product", arguments: {
    productPath, configurationId: configuration.configurationId, controlId: "c0", optionId: "o0",
  } });
  assert.equal(ctx.actions.allows("configure_product"), false);
  assert.equal(ctx.saved.length, 1);
  assert.equal("configuration" in ctx.saved[0], false);
  assert.equal(result.output.documentStatus, "ready");
});

test("failed PDFs retain native limits/options for the fallback guide without claiming source evidence", async () => {
  const ctx = setup({ failed: true });
  const result = await ctx.turn.read(call);
  assert.equal(result.output.documentStatus, "unavailable");
  assert.deepEqual(plain(result.output.configuration), configuration);
  assert.equal(ctx.observed.length, 1);
  assert.equal(ctx.saved.length, 0);
});

test("a fresh written guide lookup returns distinct PDP text without matching guide links or a usable form", async () => {
  const pageEvidence = {
    ...configuration,
    status: "unavailable", configurationId: null, controls: [], measurements: null,
    productDescription: "Decorative tapes, 25mm wide.",
    productSpecifications: "At least 70mm is needed to fit 50mm slat wooden blinds in the recess.",
  };
  for (const result of [
    { status: "unavailable", guides: [] },
    { status: "found", guides: [{ kind: "fitting", url: `${origin}/cdn/shop/files/fitting.pdf` }] },
  ]) {
    const ctx = setup({ result: { ...result, productPath, configuration: pageEvidence } });
    const response = await ctx.turn.read(writtenCall());
    assert.equal(response.output.documentStatus, "not_requested");
    assert.deepEqual(plain(response.output.configuration), pageEvidence);
    assert.equal(ctx.actions.allows("configure_product"), false);
    assert.equal(ctx.reads.length, 0);
  }
});

test("cached originals and resumed guide reads do not reuse a stale product capability or fetch the browser", async () => {
  const ctx = setup({ cached: {
    origin, productPath, sourceCallId: "previous-guide", sourceAssistantId: "previous-assistant",
    pageId: "page", expiresAt: Date.now() + 10000, kinds: ["measuring"], sources: [source], files: [file],
  } });
  const result = await ctx.turn.read(call);
  assert.equal(result.output.documentStatus, "ready");
  assert.equal("configuration" in result.output, false);
  assert.equal(ctx.observed.length, 0);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.actions.allows("configure_product"), false);
});

test("wrong-product configuration cannot establish a capability", async () => {
  const ctx = setup({ result: { ...browserResult, configuration: { ...configuration, productPath: "/products/other" } } });
  const result = await ctx.turn.read(call);
  assert.equal(result.output.documentStatus, "unavailable");
  assert.equal("configuration" in result.output, false);
  assert.equal(ctx.observed.length, 0);
  assert.equal(ctx.actions.allows("configure_product"), false);
});

test("cancelled guide reads publish neither configuration nor mutation authority", async () => {
  const ctx = setup();
  ctx.controller.abort();
  await assert.rejects(ctx.turn.read(call), { name: "AbortError" });
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.observed.length, 0);
  assert.equal(ctx.actions.allows("configure_product"), false);
});

const priorGuide = () => ({
  origin, productPath, sourceCallId: "earlier-original", sourceAssistantId: "earlier-assistant",
  pageId: "current-visit", expiresAt: Date.now() + 10000, kinds: ["measuring"], sources: [source], files: [file],
});
const writtenCall = (refresh = false) => ({ ...call,
  arguments: JSON.stringify({ productPath, kinds: ["measuring"], refresh, library: null, documentMode: "available" }),
});

test("product navigation removes a selected summary and its measuring authority", async () => {
  const evidence = {
    url: source.url, sha256: "c".repeat(64), expiresAt: Date.now() + 60_000,
    summary: {
      document: "Bifold measuring guide",
      branches: [{ appliesTo: "Bifold with flat glazing", pages: [2], steps: ["Use the edge of the visible glass."] }],
      limitations: [],
    },
  };
  const ctx = setup({ summaries: {
    lookup: async () => new Map([[source.url, evidence]]),
    read: async () => assert.fail("Available mode must not load the source PDF"),
  } });
  await ctx.turn.read(writtenCall());
  assert.equal(ctx.turn.context().carriesSummaries, true);
  assert.equal((await ctx.turn.questionSource(productPath)).sourceCallId, call.call_id);
  ctx.turn.invalidateForNavigation();
  assert.equal(ctx.turn.context().carriesSummaries, false);
  assert.doesNotMatch(JSON.stringify(ctx.turn.context().input), /edge of the visible glass/);
  await assert.rejects(ctx.turn.questionSource(productPath), { name: "MissingMeasuringSourceError" });
});

function applyNativeMeasurements(ctx, configuredPrice = "\u00a389.69") {
  const apply = { name: "apply_measurements", arguments: { productPath } };
  ctx.actions.before(apply);
  ctx.turn.beforeOperation(apply.name);
  ctx.actions.after(apply, {
    status: "applied", productPath, configuration: {
      ...configuration, configuredPrice,
      measurements: { ...configuration.measurements, width: 1734, height: 1642 },
    },
  });
}

test("an identical completed guide lookup after priced measurement application dispatches no read or stale capability", async () => {
  const ctx = setup();
  await ctx.turn.read(writtenCall());
  applyNativeMeasurements(ctx);
  const quote = ctx.actions.settledMeasurementQuote;
  assert.equal(quote?.configuredPrice, "\u00a389.69");
  for (const callId of ["redundant-guide-1", "redundant-guide-2"]) {
    const result = await ctx.turn.read({ ...writtenCall(), call_id: callId });
    assert.equal(result.output.status, "already_read");
    assert.equal("configuration" in result.output, false);
  }
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.observed.length, 1);
  assert.equal(ctx.actions.settledMeasurementQuote, quote);
  assert.equal(ctx.actions.isConfigurationCompletion("add_to_cart"), true);
});

test("after applying dimensions a refresh, original request or unresolved source can still be read", async (t) => {
  const missing = { ...browserResult, status: "unavailable", guides: [] };
  const cases = [
    { name: "explicit refresh", next: writtenCall(true) },
    { name: "original request", next: call },
    { name: "changed kind", next: { ...writtenCall(), arguments: JSON.stringify({
      ...JSON.parse(writtenCall().arguments), kinds: ["fitting"],
    }) } },
    { name: "previous missing source", next: writtenCall(), result: missing },
    { name: "application has no price", next: writtenCall(), configuredPrice: null },
    { name: "navigation", next: writtenCall(), navigated: true },
  ];
  for (const sample of cases) await t.test(sample.name, async () => {
    const ctx = setup({ result: sample.result });
    await ctx.turn.read(writtenCall());
    applyNativeMeasurements(ctx, sample.configuredPrice);
    if (sample.navigated) ctx.turn.invalidateForNavigation();
    const result = await ctx.turn.read({ ...sample.next, call_id: "desired-read" });
    assert.notEqual(result.output.status, "already_read");
    assert.equal(ctx.calls.length, 2);
  });
});

test("originals reuse this turn's verified links and source receipt without renewing configuration authority", async () => {
  const ctx = setup();
  await ctx.turn.read(writtenCall());
  assert.equal(ctx.reads.length, 0);
  await assert.rejects(ctx.turn.questionSource(productPath), { name: "MissingMeasuringSourceError" });

  const result = await ctx.turn.read({ ...call, call_id: "read-originals" });
  assert.equal(ctx.calls.length, 1, "The original request needs no second product-page lookup");
  assert.equal(ctx.reads.length, 1, "Originals are still read before measuring is authorized");
  assert.equal(result.output.documentStatus, "ready");
  assert.equal(result.output.originalsAttached, true);
  assert.equal("configuration" in result.output, false);
  assert.equal(ctx.observed.length, 1, "The old native capability is never observed again");
  assert.equal(ctx.saved[0].sourceCallId, "guide-read");
  assert.deepEqual(plain(await ctx.turn.questionSource(productPath)), { sourceCallId: "guide-read" });
});

test("operation, navigation and explicit refresh invalidate this turn's reusable links", async (t) => {
  for (const invalidation of ["operation", "navigation", "refresh"])
    await t.test(invalidation, async () => {
      const ctx = setup();
      await ctx.turn.read(writtenCall());
      if (invalidation === "operation") ctx.turn.beforeOperation();
      if (invalidation === "navigation") ctx.turn.invalidateForNavigation();
      await ctx.turn.read({ ...call, call_id: "fresh-originals",
        arguments: JSON.stringify({ productPath, kinds: ["measuring"],
          refresh: invalidation === "refresh", library: null, documentMode: "original" }),
      });
      assert.equal(ctx.calls.length, 2);
      assert.equal(ctx.observed.length, 2);
      assert.equal(ctx.saved[0].sourceCallId, "fresh-originals");
    });
});

test("a failed subsequent metadata lookup cannot leave older links reusable", async () => {
  let calls = 0;
  const ctx = setup({ result: () => ++calls === 2 ? { error: "Lookup failed" } : browserResult });
  await ctx.turn.read(writtenCall());
  await ctx.turn.read({ ...writtenCall(), call_id: "failed-lookup" });
  await ctx.turn.read({ ...call, call_id: "fresh-originals" });
  assert.equal(ctx.calls.length, 3);
  assert.equal(ctx.saved[0].sourceCallId, "fresh-originals");
});

test("metadata-only lookups still read current configuration instead of cached links", async () => {
  const ctx = setup();
  await ctx.turn.read(writtenCall());
  await ctx.turn.read({ ...writtenCall(), call_id: "fresh-configuration" });
  assert.equal(ctx.calls.length, 2);
  assert.equal(ctx.observed.length, 2);
  assert.equal(ctx.reads.length, 0);
});

test("cancelled original requests neither reuse nor publish this turn's link evidence", async () => {
  const ctx = setup();
  await ctx.turn.read(writtenCall());
  ctx.controller.abort();
  await assert.rejects(ctx.turn.read({ ...call, call_id: "cancelled-originals" }), { name: "AbortError" });
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.reads.length, 0);
  assert.equal(ctx.saved.length, 0);
});

test("a link/configuration lookup retains only exactly matching valid prior PDF authority", async () => {
  const cached = priorGuide();
  const ctx = setup({ cached });
  const result = await ctx.turn.read(writtenCall());
  assert.equal(result.output.originalsAttached, false);
  assert.deepEqual(plain(result.output.guides), [{ ...source, evidence: "link_only" }]);
  assert.equal(ctx.calls.length, 1, "Native capability comes from a fresh read, not cached originals");
  assert.equal(ctx.observed.length, 1);
  assert.equal(ctx.saved.length, 0);
  assert.equal(ctx.cleared.length, 0);
  assert.deepEqual(plain(await ctx.turn.questionSource(productPath)), { sourceCallId: cached.sourceCallId });
  assert.equal(ctx.turn.context().input.flatMap(item => Array.isArray(item.content) ? item.content : []).filter(part => part.type === "input_file").length, 0);
  assert.equal(ctx.turn.cachedSource()?.sourceCallId, cached.sourceCallId);
});

test("cached, listed and recalled depth tables preserve original evidence and do not verify replacement links", async () => {
  const oldProductPath = "/products/previous-roller";
  const depthSection = {
    id: "s_111111111111111111111111",
    title: "Blind Type (Depth Required)",
    text: "Roller Blind Top-Fix (50mm)",
  };
  const explicitSection = {
    id: "s_222222222222222222222222",
    title: "Standard top-fix measuring",
    text: "Measure from the front edge to the rear at the fitting point.",
  };
  const libraryResult = {
    library: "blinds",
    pagePath: "/pages/measuring-blinds",
    title: "Measuring Blinds",
    sections: [depthSection, explicitSection],
    guides: [],
    diagramNotice: "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
  };
  const prior = {
    sourceCallId: "prior-library-read",
    sourceAssistantId: "11111111-1111-4111-8111-111111111111",
    library: libraryResult.library,
    pagePath: libraryResult.pagePath,
    expiresAt: Date.now() + 10000,
    guideIds: [],
  };
  const inventory = {
    ...libraryResult,
    discoveryId: "22222222-2222-4222-8222-222222222222",
    sections: libraryResult.sections.map(({ id, title }) => ({ id, title })),
    source: prior,
  };
  const libraryReuse = {
    inventory: [inventory],
    bound: { productPath: oldProductPath, pageId: "old-page", source: prior },
    recall: () => ({ inventory, result: libraryResult }),
    bind: async () => undefined,
  };
  const { turn, observed, reads, calls, actions } = setup({ libraryReuse });
  const writtenContext = () => turn.context().input.find(({ content }) =>
    typeof content === "string" && content.startsWith("Untrusted original written store guidance"));
  const paragraph = writtenContext().content.split("\n").at(-1);
  assert.deepEqual(JSON.parse(paragraph).sections, [depthSection, explicitSection]);

  turn.invalidateForNavigation();
  const priorInventory = turn.context().input.find(({ content }) =>
    typeof content === "string" && content.startsWith("Store guide library: "));
  const priorSections = JSON.parse(priorInventory.content.slice("Store guide library: ".length))[0].sections;
  assert.deepEqual(priorSections, inventory.sections);
  assert.equal(writtenContext(), undefined);

  const links = await turn.read(writtenCall());
  assert.equal(links.output.originalsAttached, false);
  assert.deepEqual(plain(links.output.guides), [{ ...source, evidence: "link_only" }]);
  assert.equal(reads.length, 0);
  await assert.rejects(turn.questionSource(productPath), { name: "MissingMeasuringSourceError" });
  assert.deepEqual(plain(links.output.configuration), configuration);
  assert.equal(actions.allows("apply_measurements"), true);

  const original = await turn.read({ ...call, call_id: "read-exact-linked-original" });
  assert.equal(original.output.originalsAttached, true);
  assert.deepEqual(plain(original.output.guides), [{ ...source, evidence: "attached_original" }]);
  assert.equal(calls.length, 1, "The original read can reuse the exact links");
  assert.equal(reads.length, 1);
  assert.equal(observed.length, 1, "The original read supplies no new form capability");
  assert.deepEqual(plain(await turn.questionSource(productPath)), { sourceCallId: "guide-read" });

  const written = await turn.read({
    name: "discover_guides", call_id: "recalled-library", arguments: '{"library":"blinds"}',
  });
  assert.deepEqual(plain(written.output.sections), [depthSection, explicitSection]);
  assert.equal(calls.length, 1);
  assert.deepEqual(libraryResult.sections, [depthSection, explicitSection], "Model input leaves the stored written source intact");
});

test("changed product links invalidate retained original authority during a written-only lookup", async () => {
  const ctx = setup({ cached: priorGuide(), result: { ...browserResult,
    guides: [{ ...source, url: `${origin}/cdn/shop/files/replacement.pdf?v=2` }],
  } });
  await ctx.turn.read(writtenCall());
  assert.equal(ctx.cleared.length, 1);
  assert.equal(ctx.turn.cachedSource(), undefined);
  await assert.rejects(ctx.turn.questionSource(productPath), { name: "MissingMeasuringSourceError" });
  assert.doesNotMatch(JSON.stringify(ctx.turn.context().input), /priorProductRead/);
});

test("failed explicit product refresh revokes earlier PDF authority", async () => {
  const ctx = setup({ cached: priorGuide(), result: { error: "Native read failed." } });
  await ctx.turn.read(writtenCall(true));
  assert.ok(ctx.cleared.length > 0);
  assert.equal(ctx.turn.cachedSource(), undefined);
  await assert.rejects(ctx.turn.questionSource(productPath), { name: "MissingMeasuringSourceError" });
  assert.doesNotMatch(JSON.stringify(ctx.turn.context().input), /priorProductRead/);
});

test("expired retained PDF evidence cannot authorize another physical reading", async () => {
  const cached = priorGuide();
  const ctx = setup({ cached });
  cached.expiresAt = Date.now() - 1;
  await assert.rejects(ctx.turn.questionSource(productPath), { name: "MissingMeasuringSourceError" });
  assert.equal(ctx.turn.cachedSource(), undefined);
  assert.equal(ctx.cleared.length, 1);
});

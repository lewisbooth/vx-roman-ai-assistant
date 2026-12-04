import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export * from "./admin/conversations/model.server.ts"; export * from "./admin/guides/library.server.ts";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [
    {
      name: "mock-provider-only",
      setup(build) {
        build.onResolve({ filter: /availability\.server$/ }, (args) => ({
          path: args.path,
          namespace: "availability-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "availability-stub" }, () => ({
          contents: `export const PRIMARY_TEXT_MODEL="gpt-5.6-terra";
            export const TEXT_SERVICE_TIER="fast";
            export const FALLBACK_TEXT_MODEL="gpt-5.6-luna";
            export const textModelForRequest=async()=>"gpt-5.6-terra";
            export const assertServiceAvailable=async()=>{};
            export const isServiceSuspended=()=>false;
            export const reportPrimaryUnavailable=async()=>{};
            export const reportFallbackUnavailable=async()=>{};`,
        }));
        build.onResolve({ filter: /^openai$/ }, () => ({
          path: "openai",
          namespace: "stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export default class OpenAI {
            static APIError = class extends Error {};
            constructor() { this.responses = { create: (...args) => mock.response(...args) }; }
          }`,
        }));
      },
    },
  ],
});
const runnerBundle = await build({
  stdin: {
    contents: `export * from "./admin/conversations/runner.server.ts"; export * from "./admin/guides/library.server.ts";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [
    {
      name: "runner-lifecycle-boundaries",
      setup(build) {
        build.onResolve(
          { filter: /visualizations\/tools\.server$|upload-analysis\.server$/ },
          (args) => ({ path: args.path, namespace: "gallery-disabled" }),
        );
        build.onLoad({ filter: /.*/, namespace: "gallery-disabled" }, () => ({
          contents: "export const createVisualizationTurn=async()=>undefined; export const prepareUploadAnalysis=async()=>undefined; export const withUploadAnalysis=h=>h;",
        }));
        build.onResolve(
          {
            filter:
              /(?:availability|model|repository|browser-tools|service|summary-reader|quota\/text-spend)\.server$/,
          },
          (args) => ({
            path: args.importer.endsWith("text-allowance.server.ts") && args.path === "./repository.server"
              ? "../usage/repository.server"
              : args.path,
            namespace: "stub",
          }),
        );
        build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
          contents: path.endsWith("text-spend.server")
            ? "export const createTextSpendGuard=()=>({check(){},committed(){},unconfirmed(){}});"
            : path.endsWith("model.server")
            ? `export const TEXT_MODEL="gpt-5.6-terra"; export const generateReply=(options)=>mock.generate(options); export class ModelResponseError extends Error {}; export const providerFailureDiagnostics=()=>({})`
            : path.endsWith("availability.server")
              ? `export const assertServiceAvailable=async()=>{};
                 export const isServiceSuspended=()=>false;
                 export const UNAVAILABLE_MESSAGE="Roman is currently unavailable";`
              : path.endsWith("browser-tools.server")
                ? `export const requestBrowserTool=()=>{throw new Error("Unexpected browser call")};`
                : path.endsWith("summary-reader.server")
                  ? "export const createGuideSummaryReader=()=>undefined;"
                : path.endsWith("service.server")
                  ? `export const executeMeasurementTool=()=>{throw new Error("Unexpected measurement call")};`
                  : path.includes("usage")
                    ? `export const recordModelUsage=()=>{}; export const recordReplyModelUsage=()=>{};`
                    : `export const beginTurn=(...args)=>mock.begin(...args);
         export const getSnapshot=(...args)=>mock.snapshot(...args);
         export const getGuideProductPage=(...args)=>mock.guidePage(...args);
         export const finishTurn=(...args)=>mock.finish(...args);
         export const failPending=()=>{};
         export const TURN_LEASE_SECONDS=30;
         export const renewTurnLease=async()=>true;
         const readRevision=()=>0;
           export const getConversationReadHead=async(...args)=>({revision:await readRevision(...args),pendingRequestId:null});
           export const replayTextTurn=async()=>null; export const claimReplyStream=async()=>undefined;
           export const pollReplyStream=async()=>undefined;
           export const releaseReplyStream=async()=>{};
           export const saveReplyProgress=async()=>{};
           export const readReplyProgress=async()=>undefined;
         export const getFinishedTurn=()=>undefined;
         export const endConversation=(...args)=>mock.end(...args);`,
        }));
      },
    },
  ],
});
const origin = "https://hd-dev-single.myshopify.com";
const productPath = "/products/synthetic-roller";
const sectionId = `s_${"a".repeat(24)}`;
const guideId = (number) => `g_${number.toString(16).padStart(24, "0")}`;
const library = () => ({
  library: "blinds",
  pagePath: "/pages/measuring-blinds",
  title: "Measuring blinds",
  sections: [
    {
      id: sectionId,
      title: "Angled bay windows",
      text: "Synthetic native method with product-specific conditions.",
    },
  ],
  guides: [1, 2].map((id) => ({
    id: guideId(id),
    title: id === 1 ? "Roller guide" : "Angled bay guide",
    section: sectionId,
    url: `${origin}/cdn/shop/files/guide-${id}.pdf?v=1`,
  })),
  diagramNotice:
    "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
});
const measurement = () => ({
  message: "",
  question: "What is the width?",
  instructions: "Follow the verified synthetic guide's width method.",
  productPath,
  label: "Width",
  unit: "mm",
});
const plain = (value) => JSON.parse(JSON.stringify(value));
const call = (name, args, callId = `call_${randomUUID()}`) => ({
  type: "function_call",
  name,
  arguments: JSON.stringify(["ask_question", "ask_measurement"].includes(name) ? { productIds: [], ...args }
    : name === "get_product_guides" ? { refresh: false, library: null, documentMode: "original", ...args }
    : name === "read_library_guides" ? { documentMode: "original", ...args } : args),
  call_id: callId,
});
const narration = (text) => ({
  type: "message",
  content: [{ type: "output_text", text }],
});
const message = (text) =>
  call("ask_question", {
    message: text,
    question: "What would you like to do next?",
    answers: ["Help me measure", "Explore products", "Find my style"],
  });
const files = (request) =>
  request.input
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .filter((part) => part.type === "input_file");
const outputs = (request) =>
  request.input
    .filter((item) => item.type === "function_call_output")
    .map((item) => JSON.parse(item.output));
const guideSummaries = (request) => request.input.find(({ content }) =>
  typeof content === "string" && content.startsWith("Document summaries from verified guide PDFs"),
);
const summaryEvidence = (url) => ({
  url,
  sha256: "c".repeat(64),
  expiresAt: Date.now() + 60_000,
  summary: {
    document: "Guide to measuring recess blinds",
    branches: [{
      appliesTo: "Standard roller in a rectangular recess",
      pages: [2],
      steps: ["Measure the vertical drop at the left, centre and right and use the smallest reading."],
    }],
    limitations: ["Angled bays require the applicable diagram."],
  },
});

function setup({ onExecute, summaryReader } = {}) {
  const module = { exports: {} };
  const requests = [],
    browser = [],
    downloads = [],
    usage = [],
    activity = [];
  let plans = [];
  let productGuides = { status: "unavailable", productPath, guides: [] };
  let libraryResult = library();
  let appliedMeasurements;
  let currentPage = { productPath, pageId: randomUUID() };
  let assistantId = randomUUID();
  const id = randomUUID();
  const mock = {
    download: async (url) =>
      new Response(Buffer.from(`%PDF-1.7\nSynthetic ${url}\n%%EOF`), {
        headers: { "content-type": "application/pdf" },
      }),
    response: async (request, options) => {
      options.signal.throwIfAborted();
      requests.push(plain(request));
      assert.ok(plans.length, "Unexpected extra provider request");
      const plan = plans.shift();
      const output = typeof plan === "function" ? await plan(request) : plan;
      return (async function* () {
        yield {
          type: "response.completed",
          response: {
            model: "gpt-5.6-luna",
            service_tier: "priority",
            output,
            usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
          },
        };
      })();
    },
  };
  const execute = async (callId, name, args) => {
    browser.push({ callId, name, args: plain(args) });
    await onExecute?.(callId, name, args);
    if (name === "discover_guides") return libraryResult;
    if (name === "get_product_guides") return productGuides;
    if (name === "apply_measurements" && appliedMeasurements) return appliedMeasurements;
    if (name === "get_store_support")
      return {
        status: "found",
        phone: "01234 567890",
        hours: "Monday to Friday, 9am to 5pm",
        contactUrl: `${origin}/pages/contact`,
      };
    if (name === "navigate") {
      currentPage = {
        productPath: "/products/another-roller",
        pageId: randomUUID(),
      };
      return {
        status: "navigated",
        url: `${origin}/products/another-roller`,
        title: "Another roller",
      };
    }
    throw new Error(`Unexpected browser tool ${name}`);
  };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require,
    mock,
    Buffer,
    URL,
    AbortController,
    AbortSignal,
    structuredClone,
    setTimeout,
    clearTimeout,
    console: { warn() {}, error() {}, info() {} },
    fetch: async (url, options) => {
      options.signal.throwIfAborted();
      downloads.push(url);
      return mock.download(url, options);
    },
  });
  const api = module.exports;
  const inventory = () => api.readLibraryInventory(id, origin);
  const reuse = () => ({
    inventory: inventory(),
    bound: api.readBoundLibrarySource(id, origin, currentPage),
    summaries: (bound) => api.readBoundLibrarySummaries(id, origin, bound),
    recall: (library, refresh) => api.readCachedLibraryDiscovery(id, origin, library, refresh),
    discover: (sourceCallId, result) =>
      api.saveLibraryDiscovery(id, origin, result, {
        sourceCallId,
        sourceAssistantId: assistantId,
      }),
    read: (input, signal, attachedUrls) =>
      api.readLibraryGuides(id, origin, input, signal, attachedUrls, summaryReader),
    bind: async (source, requestedPath) => {
      if (
        !currentPage ||
        (requestedPath && requestedPath !== currentPage.productPath)
      )
        return undefined;
      return api.bindLibrarySource(id, origin, source, currentPage);
    },
  });
  return {
    api,
    id,
    requests,
    browser,
    downloads,
    usage,
    activity,
    inventory,
    library(value) {
      libraryResult = value;
    },
    productGuides(value) {
      productGuides = value;
    },
    appliedMeasurements(value) {
      appliedMeasurements = value;
    },
    download(fetcher) {
      mock.download = fetcher;
    },
    page(value) {
      currentPage = value;
    },
    async seed({ read = true } = {}) {
      const saved = api.saveLibraryDiscovery(id, origin, library(), {
        sourceCallId: "earlier_library",
        sourceAssistantId: randomUUID(),
      });
      const source = read
        ? (
            await api.readLibraryGuides(
              id,
              origin,
              {
                discoveryId: saved.discoveryId,
                guideIds: [guideId(1)],
                refresh: false,
                documentMode: "original",
              },
              new AbortController().signal,
            )
          ).source
        : saved.source;
      if (currentPage) api.bindLibrarySource(id, origin, source, currentPage);
      return saved;
    },
    async run(responses, options = {}) {
      plans = [...responses];
      assistantId = randomUUID();
      const result = await api.generateReply({
        history: options.history ?? [
          { role: "user", text: "Help me measure this angled bay." },
        ],
        onText: () => {},
        signal: options.signal ?? new AbortController().signal,
        execute,
        mode: options.mode ?? "text",
        onUsage: (value) => usage.push(value),
        storefrontOrigin: origin,
        resumeQuestion: options.resume,
        onGuideReading: (value) => activity.push(plain(value ?? null)),
        guideReuse: options.guideReuse,
        libraryReuse: reuse(),
      });
      assert.equal(plans.length, 0, "Planned responses were unused");
      return result;
    },
  };
}

test("one model lookup returns written guidance and native configuration without PDFs; follow-ups reuse original text", async () => {
  const state = setup();
  const configuration = {
    status: "available", productPath,
    configurationId: randomUUID(), controls: [],
    measurements: { unit: "mm", width: null, height: null, availableUnits: ["mm"], entry: "single_pair",
      constraints: [{ unit: "mm",
        width: { kind: "number", min: 300, max: 2035, step: 1, stepBase: 0 },
        height: { kind: "number", min: 350, max: 2400, step: 1, stepBase: 0 },
      }] },
    configuredPrice: null, message: "Native setup.",
  };
  state.productGuides({ status: "found", productPath, guides: [{
    kind: "measuring", url: `${origin}/cdn/shop/files/wrong-family.pdf?v=1`,
  }], configuration });
  const result = await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available" }, "combined_lookup")],
    [call("ask_measurement", { ...measurement(), unit: null, orderAxis: "width" })],
  ]);
  assert.equal(state.requests.length, 2);
  assert.deepEqual(state.browser.map(({ name }) => name), ["get_product_guides", "discover_guides"]);
  assert.deepEqual(state.browser[0].args, { productPath });
  assert.notEqual(state.browser[1].callId, "combined_lookup");
  assert.equal(result.questionPresentation.sourceCallId, state.browser[1].callId);
  assert.equal(result.questionPresentation.measurement.unit, "mm");
  assert.deepEqual(plain(result.questionPresentation.measurement.range), { min: 300, max: 2035, unit: "mm" });
  assert.equal(result.questionPresentation.orderAxis, undefined);
  assert.equal(state.downloads.length, 0, "An irrelevant linked PDF must not be eagerly downloaded");
  assert.deepEqual(files(state.requests[1]), []);
  const combined = outputs(state.requests[1])[0];
  assert.deepEqual(combined.configuration, configuration);
  assert.equal(combined.originalsAttached, false);
  assert.equal(combined.librarySource.source.sourceCallId, state.browser[1].callId);
  assert.deepEqual(combined.libraryGuidance.sections, library().sections);
  assert.equal(JSON.stringify(state.requests[1].input).split("Synthetic native method").length - 1, 1,
    "First lookup must not duplicate the written sections in extra context");
  const previousExpiry = state.inventory()[0].source.expiresAt;
  const beforeBrowser = state.browser.length;
  const beforeRequests = state.requests.length;
  const drop = await state.run([[call("ask_measurement", { ...measurement(), label: "Drop", unit: "cm", orderAxis: "drop" })]],
    { history: [{ role: "user", text: "Next reading.", source: "application_state", measurementObservation: configuration }] });
  assert.equal(drop.questionPresentation.measurement.unit, "cm");
  assert.deepEqual(plain(drop.questionPresentation.measurement.range), { min: 350, max: 2400, unit: "mm" });
  const beforeDepth = state.browser.length;
  const depth = await state.run([[call("ask_measurement", { ...measurement(), question: "How much clear depth is there?",
    label: "Clear depth", instructions: "Measure to the nearest obstruction.", orderAxis: null,
  })]], { history: [{ role: "user", text: "Next check.", source: "application_state", measurementObservation: configuration }] });
  assert.equal(depth.questionPresentation.measurement.range, undefined);
  assert.equal(state.browser.length, beforeDepth);
  assert.equal(state.requests.length, beforeRequests + 2);
  assert.equal(state.browser.length, beforeBrowser);
  assert.equal(state.downloads.length, 0);
  assert.match(JSON.stringify(state.requests.at(-1).input), /Synthetic native method/);
  assert.equal(state.inventory()[0].source.expiresAt, previousExpiry);
});

test("a completed product and library request is reused after a verified priced application", async () => {
  const state = setup();
  const configuration = {
    status: "available", productPath, configurationId: randomUUID(),
    controls: [{ id: "c0", kind: "radio", label: "Mount",
      options: [{ id: "o0", label: "Exact", available: true, selected: true }] }],
    measurements: { unit: "mm", width: 1734, height: 1642, availableUnits: ["mm"] },
    configuredPrice: "£89.69", message: "Verified native dimensions and quote.",
  };
  state.productGuides({ status: "found", productPath, guides: [
    { kind: "measuring", url: library().guides[0].url },
    { kind: "fitting", url: library().guides[1].url },
  ] });
  state.appliedMeasurements({ status: "applied", productPath, configuration });
  const lookup = { productPath, kinds: ["measuring", "fitting"], library: "blinds", documentMode: "available" };
  const result = await state.run([
    [call("get_product_guides", lookup)],
    [call("apply_measurements", { productPath })],
    [call("get_product_guides", { ...lookup, kinds: [...lookup.kinds].reverse() })],
    request => {
      const receipt = outputs(request).at(-1);
      assert.equal(receipt.status, "already_read");
      assert.equal("configuration" in receipt, false);
      return [message("The measurements are entered at the verified price.")];
    },
  ]);
  assert.match(result.text, /measurements are entered/);
  assert.deepEqual(state.browser.map(({ name }) => name),
    ["get_product_guides", "discover_guides", "apply_measurements"]);
  assert.equal(state.downloads.length, 0);
});

test("combined written lookup uses cached library, while explicit refresh obtains a new source and navigation removes bound text", async () => {
  const state = setup();
  await state.seed({ read: false });
  const old = state.inventory()[0].source;
  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available" })],
    [call("ask_measurement", measurement())],
  ]);
  assert.deepEqual(state.browser.map(({ name }) => name), ["get_product_guides"]);
  assert.equal(state.inventory()[0].source.sourceCallId, old.sourceCallId);
  assert.equal(state.inventory()[0].source.expiresAt, old.expiresAt);
  const before = state.browser.length;
  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available", refresh: true })],
    [call("ask_measurement", measurement())],
  ]);
  assert.deepEqual(state.browser.slice(before).map(({ name }) => name), ["get_product_guides", "discover_guides"]);
  assert.notEqual(state.inventory()[0].source.sourceCallId, old.sourceCallId);
  state.page({ productPath: "/products/another-blind", pageId: randomUUID() });
  await state.run([[message("Choose the next product before continuing measuring.")]]);
  assert.doesNotMatch(JSON.stringify(state.requests.at(-1).input), /Synthetic native method/);
});

test("an explicit original request still reads the selected PDF and preserves diagram demand", async () => {
  const state = setup();
  state.productGuides({ status: "found", productPath, guides: [{
    kind: "measuring", url: `${origin}/cdn/shop/files/actual-measuring.pdf?v=1`,
  }] });
  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available" })],
    [message("The written guide is available; no diagram has been read yet.")],
  ]);
  assert.equal(state.downloads.length, 0);
  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: null, documentMode: "original" })],
    [message("The original illustrated guide supports this requested detail.")],
  ]);
  assert.equal(state.downloads.length, 1);
  assert.equal(files(state.requests.at(-1)).length, 1);
  assert.equal(outputs(state.requests.at(-1))[0].originalsAttached, true);
});

test("a same-turn original request reuses links from the combined written lookup", async () => {
  const state = setup(), saved = [];
  const url = `${origin}/cdn/shop/files/actual-measuring.pdf?v=1`;
  state.productGuides({ status: "found", productPath, guides: [{ kind: "measuring", url }],
    configuration: { status: "available", productPath, configurationId: randomUUID(), controls: [],
      measurements: { unit: "mm", width: null, height: null, availableUnits: ["mm"] },
      configuredPrice: null, message: "Native setup." },
  });
  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available" }, "written-source")],
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: null, documentMode: "original" }, "original-request")],
    [call("ask_measurement", measurement())],
  ], { guideReuse: { read: (value) => saved.push(value), clear() {} } });

  assert.deepEqual(state.browser.map(({ name }) => name), ["get_product_guides", "discover_guides"]);
  assert.deepEqual(state.downloads, [url]);
  assert.equal(saved[0].sourceCallId, "written-source", "Use the persisted discovery receipt, not an undispatched call");
  assert.equal(files(state.requests[1]).length, 0);
  assert.equal(files(state.requests[2]).length, 1);
  const original = outputs(state.requests[2]).at(-1);
  assert.equal(original.originalsAttached, true);
  assert.equal("configuration" in original, false);
});

test("failed explicit written refresh removes earlier text and receipt instead of appearing refreshed", async () => {
  const state = setup();
  await state.seed({ read: false });
  state.library({ error: "Library read unavailable." });
  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available", refresh: true })],
    [message("The refreshed source could not be verified.")],
  ]);
  assert.equal(state.inventory().length, 0);
  const input = JSON.stringify(state.requests.at(-1).input);
  assert.doesNotMatch(input, /Synthetic native method|earlier_library/);
  assert.equal(outputs(state.requests.at(-1))[0].librarySource, undefined);
  await state.run([[message("Choose an independently supported next action.")]]);
  assert.doesNotMatch(JSON.stringify(state.requests.at(-1).input), /Synthetic native method|earlier_library/);
});

test("aborting the combined lookup after its PDP read prevents discovery, source caching and PDF work", async () => {
  const controller = new AbortController();
  const state = setup({ onExecute: (_id, name) => {
    if (name === "get_product_guides") controller.abort();
  } });
  await assert.rejects(state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available" })],
  ], { signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(state.browser.map(({ name }) => name), ["get_product_guides"]);
  assert.equal(state.inventory().length, 0);
  assert.equal(state.downloads.length, 0);
});

test("navigation during a combined lookup cannot bind written guidance to its departed product", async () => {
  let state;
  state = setup({ onExecute: (_id, name) => {
    if (name === "get_product_guides") state.page({ productPath: "/products/other-blind", pageId: randomUUID() });
  } });
  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available" })],
    [message("The product changed; choose the current product before measuring.")],
  ]);
  assert.equal(outputs(state.requests.at(-1))[0].librarySource, undefined);
  await state.run([[message("Continue with the actual current product.")]]);
  assert.doesNotMatch(JSON.stringify(state.requests.at(-1).input), /Synthetic native method/);
});

test("paired lookup consumes two physical allowances and cached library recall consumes only the fresh PDP allowance", async () => {
  const state = setup();
  const combined = () => call("get_product_guides", {
    productPath, kinds: ["measuring"], library: "blinds", documentMode: "available",
  });
  await state.run([
    [combined()],
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: null, documentMode: "available" })],
    [combined()],
    request => {
      assert.equal(request.tool_choice.tools.some(tool => tool.name === "get_product_guides"), false,
        "The pair, fresh PDP and cached-library PDP use all four physical read allowances");
      return [message("Use the verified written guidance for the next question.")];
    },
  ]);
  assert.deepEqual(state.browser.map(({ name }) => name), [
    "get_product_guides", "discover_guides", "get_product_guides", "get_product_guides",
  ]);
  assert.equal(outputs(state.requests.at(-1)).at(-1).libraryGuidance.library, "blinds");
  assert.equal(state.downloads.length, 0);
});

test("exhausted physical allowance retains the completed PDP result without dispatching or fabricating library evidence", async () => {
  const state = setup();
  await state.run([
    ...Array.from({ length: 3 }, () => [call("get_product_guides", {
      productPath, kinds: ["measuring"], library: null, documentMode: "available",
    })]),
    [call("get_product_guides", { productPath, kinds: ["measuring"], library: "blinds", documentMode: "available" })],
    [message("The product was read, but the library could not be read within this reply.")],
  ]);
  assert.equal(state.browser.length, 4);
  assert.ok(state.browser.every(({ name }) => name === "get_product_guides"));
  const last = outputs(state.requests.at(-1)).at(-1);
  assert.equal(last.productPath, productPath);
  assert.equal(last.originalsAttached, false);
  assert.match(last.libraryGuidance.error, /read budget.*No library read was performed/);
  assert.equal(last.librarySource, undefined);
  assert.equal(state.inventory().length, 0);
});

test("failed PDP read falls back to a discovered library, selected same-kind originals and one sourced numeric input", async () => {
  const state = setup();
  const result = await state.run([
    [
      call("get_product_guides", {
        productPath,
        kinds: ["measuring"],
        refresh: false,
      }),
    ],
    [call("discover_guides", { library: "blinds" }, "library_discovery")],
    () => [
      call("read_library_guides", {
        discoveryId: state.inventory()[0].discoveryId,
        guideIds: [guideId(1), guideId(2)],
        refresh: false,
      }),
    ],
    [call("ask_measurement", measurement())],
  ]);
  assert.equal(state.requests.length, 4);
  assert.deepEqual(
    state.browser.map(({ name }) => name),
    ["get_product_guides", "discover_guides"],
  );
  assert.equal(state.downloads.length, 2);
  assert.deepEqual(
    state.requests.map((request) => files(request).length),
    [0, 0, 0, 2],
  );
  assert.deepEqual(
    plain(result.questionPresentation.librarySource.source.guideIds),
    [guideId(1), guideId(2)],
  );
  assert.equal(result.questionPresentation.sourceCallId, "library_discovery");
  assert.equal(
    result.questionPresentation.measurement.productPath,
    productPath,
  );
  assert.equal(state.activity.at(-1), null);
  const serializedOutputs = JSON.stringify(outputs(state.requests.at(-1)));
  assert.doesNotMatch(serializedOutputs, /file_data|base64/);
  assert.match(serializedOutputs, /Diagrams and videos were not interpreted/);
  assert.match(serializedOutputs, /Angled bay guide/);
  for (const request of state.requests) {
    assert.equal(request.model, "gpt-5.6-terra");
    assert.equal(request.reasoning.effort, "medium");
    assert.equal(request.service_tier, "fast");
    assert.equal(request.store, false);
  }
  assert.equal(
    state.usage.filter(({ status }) => status === "completed").length,
    4,
  );
});

test("cached grounded numeric follow-up reuses original written text in one request without automatic PDFs", async () => {
  const state = setup();
  await state.seed();
  const downloads = state.downloads.length;
  const result = await state.run(
    [
      [
        call("ask_measurement", {
          ...measurement(),
          label: "Drop",
          question: "What is the drop?",
        }),
      ],
    ],
    {
      history: [
        { role: "assistant", text: "Previously verified synthetic method." },
        { role: "user", text: "Width: 500 mm" },
      ],
    },
  );
  assert.equal(state.requests.length, 1);
  assert.equal(files(state.requests[0]).length, 0);
  assert.equal(state.downloads.length, downloads);
  assert.equal(state.browser.length, 0);
  assert.deepEqual(state.activity, []);
  assert.equal(result.questionPresentation.measurement.label, "Drop");
  assert.match(
    JSON.stringify(state.requests[0].input),
    /Synthetic native method/,
  );
});

test("available product guidance uses an exact saved PDF summary without loading the original", async () => {
  const url = `${origin}/cdn/shop/files/available-measuring.pdf?v=1`;
  const bytes = Buffer.from("%PDF-1.7\nExact source\n%%EOF");
  const evidence = { ...summaryEvidence(url), sha256: createHash("sha256").update(bytes).digest("hex") };
  const sources = [{ kind: "measuring", url }];
  const state = setup();
  const saved = [];
  const originalReads = [];
  const original = {
    type: "input_file", detail: "high", filename: "measuring-guide.pdf",
    file_data: `data:application/pdf;base64,${bytes.toString("base64")}`,
  };
  const summaryReader = {
    lookup: async (urls) => {
      assert.deepEqual(plain(urls), [url]);
      return new Map([[url, evidence]]);
    },
    read: async (sourceUrl, _signal, options) => {
      originalReads.push(sourceUrl);
      assert.equal(options.original, true);
      return {
        status: "ready", file: original,
        revision: { url: sourceUrl, sha256: evidence.sha256, verifiedAt: new Date(), lastModified: null, etag: null },
      };
    },
  };
  const guideReuse = { summaries: summaryReader, read: (source) => saved.push(source), clear() {} };
  state.productGuides({ status: "found", productPath, guides: sources });
  const first = await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], documentMode: "available" }, "available-source")],
    [call("ask_measurement", measurement())],
  ], { guideReuse });
  assert.equal(first.questionPresentation.sourceCallId, "available-source");
  assert.equal(state.requests.length, 2);
  assert.equal(outputs(state.requests.at(-1)).at(-1).guides[0].evidence, "condensed_pdf");
  assert.deepEqual(plain(saved), [{
    productPath, sourceCallId: "available-source", sources, files: [null], summaries: [evidence],
  }]);
  assert.deepEqual(state.downloads, []);
  assert.deepEqual(originalReads, []);
  assert.ok(state.requests.every((request) => files(request).length === 0));

  const before = state.requests.length;
  const cached = { ...saved[0], origin, pageId: randomUUID(),
    sourceAssistantId: randomUUID(), kinds: ["measuring"], expiresAt: evidence.expiresAt };
  const next = await state.run([[call("ask_measurement", { ...measurement(), label: "Drop" })]], {
    guideReuse: { ...guideReuse, cached },
    history: [{ role: "user", text: "The width is 500 mm." }],
  });
  assert.equal(state.requests.length, before + 1);
  const context = guideSummaries(state.requests.at(-1));
  assert.equal(context?.role, "user");
  assert.ok(context.content.includes(JSON.stringify({ productPath, summaries: [{ url, ...evidence.summary }] })));
  assert.equal(next.questionPresentation.sourceCallId, "available-source");
  assert.equal(next.questionPresentation.measurement.label, "Drop");
  assert.deepEqual(files(state.requests.at(-1)), []);

  await state.run([
    [call("get_product_guides", { productPath, kinds: ["measuring"], documentMode: "original" })],
    [message("The original shows the missing fitting diagram.")],
  ], { guideReuse: { ...guideReuse, cached } });
  assert.deepEqual(originalReads, [url]);
  assert.equal(files(state.requests.at(-1))[0].file_data, original.file_data);
  assert.equal(guideSummaries(state.requests.at(-1)), undefined);
  assert.deepEqual(state.browser.map(({ name }) => name), ["get_product_guides"]);
});

test("selected library summaries survive a follow-up only in the same product visit", async () => {
  const [selected, unselected] = library().guides;
  const evidence = summaryEvidence(selected.url);
  const readUrls = [];
  const state = setup({ summaryReader: {
    lookup: async () => new Map(),
    read: async (url, _signal, options) => {
      assert.equal(options.original, false);
      readUrls.push(url);
      return { status: "summary", evidence };
    },
  } });
  const saved = await state.seed({ read: false });
  const input = { discoveryId: saved.discoveryId, guideIds: [selected.id], refresh: false, documentMode: "summary" };
  const first = await state.run([
    [call("read_library_guides", input)],
    [call("ask_measurement", measurement())],
  ]);
  assert.deepEqual(plain(first.questionPresentation.librarySource.source.guideIds), [selected.id]);
  assert.deepEqual(readUrls, [selected.url]);
  const before = state.requests.length;
  await state.run([[call("ask_measurement", { ...measurement(), label: "Drop" })]]);
  assert.equal(state.requests.length, before + 1);
  const context = guideSummaries(state.requests.at(-1));
  assert.ok(context.content.includes(evidence.summary.branches[0].steps[0]));
  assert.ok(!context.content.includes(unselected.url));
  assert.ok(state.requests.every((request) => files(request).length === 0));
  assert.deepEqual(state.downloads, []);
  assert.deepEqual(state.browser, []);

  state.page({ productPath, pageId: randomUUID() });
  await state.run([[message("Choose the fitting method for this visit.")]]);
  assert.equal(guideSummaries(state.requests.at(-1)), undefined);
});

test("a matching written library method survives a wrong product PDF and later measuring decisions without new storefront or PDF reads", async () => {
  const state = setup();
  const source = library();
  source.sections = [
    {
      id: sectionId,
      title: "Roman blinds — standard windows",
      text: "Synthetic verified Roman method: use recess fitting for a rectangular opening, check 50 mm recess depth, then take the instructed width and drop without deductions.",
    },
  ];
  state.library(source);
  state.productGuides({
    status: "found",
    productPath,
    guides: [
      {
        kind: "measuring",
        url: `${origin}/cdn/shop/files/wrong-roller.pdf?v=1`,
      },
    ],
  });
  const shape = await state.run([
    [
      call("get_product_guides", {
        productPath,
        kinds: ["measuring"],
        refresh: false,
      }),
    ],
    [
      call(
        "discover_guides",
        { library: "blinds" },
        "matching_written_library",
      ),
    ],
    [
      call("ask_question", {
        message: "Let's walk through the measuring guide.",
        question: "What shape is the window?",
        answers: ["Standard rectangular window", "Bay window"],
      }),
    ],
  ]);
  const receipt = plain(state.inventory()[0].source);
  const before = state.requests.length;
  const cached = {
    sourceCallId: "wrong_product_pdf",
    sourceAssistantId: randomUUID(),
    productPath,
    kinds: ["measuring"],
    expiresAt: Date.now() + 30 * 60_000,
    origin,
    pageId: randomUUID(),
    sources: [
      {
        kind: "measuring",
        url: `${origin}/cdn/shop/files/wrong-roller.pdf?v=1`,
      },
    ],
    files: [
      {
        type: "input_file",
        filename: "wrong-roller.pdf",
        file_data: `data:application/pdf;base64,${Buffer.from("%PDF-1.7 wrong roller").toString("base64")}`,
      },
    ],
  };
  await state.run(
    [
      [call("discover_guides", { library: "blinds" }, "recall_method")],
      (request) => {
        const recalled = outputs(request).at(-1);
        assert.deepEqual(recalled.sections, source.sections);
        assert.equal(recalled.discoveryId, state.inventory()[0].discoveryId);
        return [
          call("ask_question", {
            message: "",
            question: "Will it sit inside the recess?",
            answers: ["Inside the recess", "Outside the recess"],
          }),
        ];
      },
    ],
    {
      history: [
        { role: "assistant", text: shape.text },
        { role: "user", text: "Standard rectangular window" },
      ],
      guideReuse: { cached, read() {}, clear() {} },
    },
  );
  const firstFollowup = JSON.stringify(state.requests[before].input);
  const binding = state.requests[before].input.find((item) => typeof item.content === "string" && item.content.startsWith("Verified guide bindings: "));
  assert.ok(binding);
  const sources = JSON.parse(binding.content.slice("Verified guide bindings: ".length));
  assert.equal(sources.library.sourceCallId, "matching_written_library");
  assert.deepEqual(sources.library.guideIds, []);
  assert.equal(sources.priorProductRead.productPath, productPath);
  assert.match(firstFollowup, /Synthetic verified Roman method/);
  await state.run(
    [
      [
        call("ask_question", {
          message: "",
          question: "Which units would you like to use?",
          answers: ["cm", "mm", "in"],
        }),
      ],
    ],
    { history: [{ role: "user", text: "Inside the recess; depth checked" }] },
  );
  const numeric = await state.run([[call("ask_measurement", measurement())]], {
    history: [{ role: "user", text: "mm" }],
  });
  assert.deepEqual(
    plain(numeric.questionPresentation.librarySource.source),
    receipt,
  );
  assert.deepEqual(
    state.browser.map(({ name }) => name),
    ["get_product_guides", "discover_guides"],
  );
  assert.equal(
    state.downloads.length,
    1,
    "Only the initial wrong product PDF was downloaded; library HTML never invokes a PDF",
  );
  assert.ok(
    state.requests
      .slice(before)
      .every((request) => files(request).length === 0),
  );
});

test("recalling cached written sections preserves an already selected library PDF binding", async () => {
  const state = setup();
  await state.seed();
  const result = await state.run([
    [call("discover_guides", { library: "blinds" })],
    [call("ask_measurement", measurement())],
  ]);
  assert.deepEqual(
    plain(result.questionPresentation.librarySource.source.guideIds),
    [guideId(1)],
  );
  assert.equal(state.browser.length, 0);
  assert.equal(state.downloads.length, 1);
  assert.ok(state.requests.every((request) => files(request).length === 0));
});

test("explicit cached PDF selection attaches only its original with no browser read or download", async () => {
  const state = setup();
  const saved = await state.seed();
  const result = await state.run([
    [
      call("read_library_guides", {
        discoveryId: saved.discoveryId,
        guideIds: [guideId(1)],
        refresh: false,
      }),
    ],
    [call("ask_measurement", measurement())],
  ]);
  assert.equal(state.requests.length, 2);
  assert.deepEqual(
    state.requests.map((request) => files(request).length),
    [0, 1],
  );
  assert.equal(state.downloads.length, 1);
  assert.equal(state.browser.length, 0);
  assert.equal(
    result.questionPresentation.librarySource.source.guideIds.length,
    1,
  );
});

test("a library read grounds the same reply's terminal numeric question without display work", async () => {
  const state = setup();
  const saved = await state.seed({ read: false });
  const result = await state.run([
    [
      call("read_library_guides", {
        discoveryId: saved.discoveryId,
        guideIds: [guideId(1)],
        refresh: false,
      }),
    ],
    [call("ask_measurement", measurement(), "numeric_step")],
  ]);
  assert.deepEqual(
    plain(result.questionPresentation.librarySource.source.guideIds),
    [guideId(1)],
  );
  assert.equal(result.questionPresentation.measurement.label, "Width");
  assert.equal(state.requests.length, 2);
  assert.equal(state.downloads.length, 1);
  assert.equal(state.browser.length, 0);
});

test("a terminal library measurement carries its authored guide introduction without copying earlier narration", async (t) => {
  for (const apostrophe of ["'", "’"])
    await t.test(
      apostrophe === "'" ? "straight apostrophe" : "curly apostrophe",
      async () => {
        const state = setup();
        const saved = await state.seed();
        const intro = `Let${apostrophe}s walk through the measuring guide.`;
        const selection = {
          discoveryId: saved.discoveryId,
          guideIds: [guideId(1)],
          refresh: false,
        };
        const result = await state.run(
          [
            [
              narration(`I am checking the selected original. ${intro}`),
              call("read_library_guides", selection),
            ],
            [call("ask_measurement", { ...measurement(), message: intro })],
          ],
          { mode: "voice" },
        );
        assert.equal(
          result.text,
          `${intro} ${measurement().instructions} ${measurement().question}`,
        );
        assert.doesNotMatch(result.text, /checking/);
        assert.equal(state.requests.length, 2);
      },
    );
});

test("a later library numeric question does not reuse a historical voice introduction", async () => {
  const state = setup();
  await state.seed();
  const result = await state.run([[call("ask_measurement", measurement())]], {
    mode: "voice",
    history: [
      { role: "assistant", text: "Let's walk through the measuring guide." },
      { role: "user", text: "Show that guide again, then continue." },
    ],
  });
  assert.equal(
    result.text,
    `${measurement().instructions} ${measurement().question}`,
  );
  assert.equal(
    result.questionPresentation.measurement.instructions,
    measurement().instructions,
  );
  assert.equal(state.requests.length, 1);
});

test("library PDF prefixes stay identical across reversed selections and remain demand-driven", async () => {
  const state = setup();
  const saved = await state.seed({ read: false });
  for (const ids of [
    [guideId(2), guideId(1)],
    [guideId(1), guideId(2)],
  ])
    await state.run([
      [
        call("read_library_guides", {
          discoveryId: saved.discoveryId,
          guideIds: ids,
          refresh: false,
        }),
      ],
      [message("The requested originals support this synthetic method.")],
    ]);
  const [initial, first, followup, second] = state.requests;
  assert.deepEqual([files(initial).length, files(followup).length], [0, 0]);
  const prefix = (request) =>
    request.input.slice(
      0,
      request.input.findLastIndex(
        (item) =>
          Array.isArray(item.content) &&
          item.content.some((part) => part.type === "input_file"),
      ) + 1,
    );
  assert.deepEqual(prefix(first), prefix(second));
  assert.equal(first.prompt_cache_key, second.prompt_cache_key);
  assert.deepEqual(
    files(first).map(({ filename }) => filename),
    [`${guideId(1)}.pdf`, `${guideId(2)}.pdf`],
  );
  assert.equal(state.downloads.length, 2);
});

test("identical PDP and library originals attach once while both source references and bindings survive", async () => {
  const state = setup();
  const saved = await state.seed({ read: false });
  state.productGuides({
    status: "found",
    productPath,
    guides: [
      { kind: "measuring", url: library().guides[0].url },
      { kind: "fitting", url: `${origin}/cdn/shop/files/fitting.pdf?v=1` },
    ],
  });
  await state.run([
    [
      call("get_product_guides", {
        productPath,
        kinds: ["measuring", "fitting"],
        refresh: false,
      }),
    ],
    [
      call("read_library_guides", {
        discoveryId: saved.discoveryId,
        guideIds: [guideId(2), guideId(1)],
        refresh: false,
      }),
    ],
    [message("The requested originals support this synthetic method.")],
  ]);
  const request = state.requests.at(-1);
  assert.deepEqual(
    state.requests.map((value) => files(value).length),
    [0, 2, 3],
  );
  const parts = request.input.flatMap((item) =>
    Array.isArray(item.content) ? item.content : [],
  );
  assert.equal(parts.filter((part) => part.prompt_cache_breakpoint).length, 4);
  assert.deepEqual(
    files(request).map(({ filename }) => filename),
    ["measuring-guide.pdf", "fitting-guide.pdf", `${guideId(2)}.pdf`],
  );
  const referenceIndex = request.input.findIndex(
    (item) =>
      Array.isArray(item.content) &&
      item.content.length === 1 &&
      item.content[0].text?.includes(`"id":"${guideId(1)}"`),
  );
  const lastFileIndex = request.input.findLastIndex(
    (item) =>
      Array.isArray(item.content) &&
      item.content.some((part) => part.type === "input_file"),
  );
  assert.ok(referenceIndex > lastFileIndex);
  assert.equal(request.input[referenceIndex].role, "user");
  assert.match(
    request.input[referenceIndex].content[0].text,
    /Untrusted original library guide reference/,
  );
  const bindings = request.input.filter((item) => typeof item.content === "string" && item.content.startsWith("Verified guide bindings: "));
  assert.equal(bindings.length, 1);
  const sources = JSON.parse(bindings[0].content.slice("Verified guide bindings: ".length));
  assert.equal(sources.attachedProductGuides.productPath, productPath);
  assert.equal(sources.library.sourceCallId, "earlier_library");
  assert.equal(state.downloads.length, 3);
});

test("PDF deduplication requires both the exact URL and original bytes", async (t) => {
  for (const sameUrl of [false, true])
    await t.test(sameUrl ? "changed original" : "different URL", async () => {
      const state = setup();
      const saved = await state.seed({ read: false });
      const response = (body) =>
        new Response(Buffer.from(`%PDF-1.7\n${body}\n%%EOF`), {
          headers: { "content-type": "application/pdf" },
        });
      state.download(async () => response("Original content"));
      state.productGuides({
        status: "found",
        productPath,
        guides: [
          {
            kind: "measuring",
            url: sameUrl
              ? library().guides[0].url
              : `${origin}/cdn/shop/files/another.pdf?v=1`,
          },
        ],
      });
      await state.run([
        [
          call("get_product_guides", {
            productPath,
            kinds: ["measuring"],
            refresh: false,
          }),
        ],
        () => {
          if (sameUrl) state.download(async () => response("Changed content"));
          return [
            call("read_library_guides", {
              discoveryId: saved.discoveryId,
              guideIds: [guideId(1)],
              refresh: sameUrl,
            }),
          ];
        },
        [message("Use only the original relevant to this step.")],
      ]);
      const originals = files(state.requests.at(-1));
      assert.equal(originals.length, 2);
      assert.equal(originals[0].file_data === originals[1].file_data, !sameUrl);
    });
});

test("a failed explicit refresh removes an earlier original from subsequent model context", async () => {
  const state = setup();
  const saved = await state.seed();
  const result = await state.run([
    [
      call("read_library_guides", {
        discoveryId: saved.discoveryId,
        guideIds: [guideId(1)],
        refresh: false,
      }),
    ],
    () => {
      state.download(async () => new Response(null, { status: 404 }));
      return [
        call("read_library_guides", {
          discoveryId: saved.discoveryId,
          guideIds: [guideId(1)],
          refresh: true,
        }),
      ];
    },
    [
      message(
        "That refreshed PDF is unavailable; I cannot rely on its old content.",
      ),
    ],
  ]);
  assert.deepEqual(
    state.requests.map((request) => files(request).length),
    [0, 1, 0],
  );
  assert.equal(result.questionPresentation.measurement, undefined);
  assert.equal(state.downloads.length, 2);
  assert.equal(outputs(state.requests.at(-1)).at(-1).status, "unavailable");
});

test("model-authored PDF URLs and unknown IDs never reach the downloader", async () => {
  const state = setup();
  const saved = await state.seed({ read: false });
  const result = await state.run([
    [
      call("read_library_guides", {
        discoveryId: saved.discoveryId,
        guideIds: [guideId(1)],
        refresh: false,
        url: "https://attacker.invalid/private.pdf",
      }),
    ],
    [
      call("read_library_guides", {
        discoveryId: saved.discoveryId,
        guideIds: [guideId(99)],
        refresh: false,
      }),
    ],
    [message("I cannot read those selected documents.")],
  ]);
  assert.equal(state.downloads.length, 0);
  assert.equal(state.browser.length, 0);
  assert.equal(files(state.requests.at(-1)).length, 0);
  assert.equal(
    outputs(state.requests.at(-1)).filter((value) => value.error).length,
    2,
  );
  assert.ok(result.questionPresentation.answers.length);
});

test("general library guidance works without a selected product but cannot create a product measurement binding", async () => {
  const state = setup();
  state.page(undefined);
  const result = await state.run([
    [call("discover_guides", { library: "blinds" })],
    [call("ask_measurement", measurement())],
    [
      message(
        "Choose the blind type so I can match the right measuring method.",
      ),
    ],
  ]);
  assert.equal(result.questionPresentation.measurement, undefined);
  assert.equal(
    state.api.readBoundLibrarySource(state.id, origin, undefined),
    undefined,
  );
  assert.equal(state.downloads.length, 0);
  assert.equal(files(state.requests.at(-1)).length, 0);
  assert.match(
    outputs(state.requests.at(-1)).at(-1).error,
    /no verified applicable measuring source/,
  );
});

test("saved numeric voice resume may reuse its bound library evidence without repeating PDFs", async () => {
  const state = setup();
  await state.seed();
  const args = measurement();
  const resume = {
    type: "question",
    version: 1,
    invocationId: randomUUID(),
    question: args.question,
    answers: [],
    measurement: {
      productPath,
      label: args.label,
      unit: args.unit,
      instructions: args.instructions,
    },
  };
  const result = await state.run([[call("ask_measurement", args)]], {
    mode: "voice",
    resume,
  });
  assert.equal(
    result.text,
    `${measurement().instructions} ${measurement().question}`,
  );
  assert.equal(result.questionPresentation.measurement.label, "Width");
  assert.equal(state.requests.length, 1);
  assert.equal(files(state.requests[0]).length, 0);
  const tools = state.requests[0].tools.map(({ name }) => name);
  assert.deepEqual(
    tools.sort(),
    [
      "ask_measurement",
      "get_product_guides",
      "discover_guides",
      "read_library_guides",
    ].sort(),
  );
});

test("support details come from the footer tool, without fabricating missing fields or reading PDFs", async () => {
  const state = setup();
  const result = await state.run([
    [call("get_store_support", {})],
    [message("Contact the store using its verified phone or contact page.")],
  ]);
  assert.deepEqual(
    state.browser.map(({ name }) => name),
    ["get_store_support"],
  );
  assert.deepEqual(outputs(state.requests[1])[0], {
    status: "found",
    phone: "01234 567890",
    hours: "Monday to Friday, 9am to 5pm",
    contactUrl: `${origin}/pages/contact`,
  });
  assert.equal(files(state.requests[1]).length, 0);
  assert.equal(state.downloads.length, 0);
  assert.ok(result.questionPresentation.answers.length);
});

function runnerSetup() {
  const id = randomUUID(),
    voiceId = randomUUID(),
    assistantId = randomUUID();
  let pageId = randomUUID();
  let status = "active";
  const finishes = [];
  const snapshot = () => ({
    id,
    status,
    revision: 0,
    tools: [],
    busy: true,
    messages: [
      {
        id: pageId,
        role: "context",
        status: "complete",
        createdAt: "2026-09-17T10:00:00Z",
        parts: [
          {
            type: "page_view",
            path: productPath,
            title: "Synthetic roller",
            occurredAt: "2026-09-17T10:00:00Z",
          },
        ],
      },
    ],
  });
  const mock = {
    guidePage: () => status === "active" ? { productPath, pageId } : undefined,
    begin: async () => ({
      assistantId,
      spend: { sessionId: "fixture-visit", sessionUsd: 0, sessionSpendReadAt: 0 },
      origin,
      history: [],
      snapshot: snapshot(),
      guidePage: { productPath, pageId },
    }),
    snapshot: async () => snapshot(),
    finish: async (...args) => {
      finishes.push(args);
      return true;
    },
    end: async () => {
      status = "ended";
      return snapshot();
    },
  };
  const module = { exports: {} };
  runInNewContext(runnerBundle.outputFiles[0].text, {
    setTimeout,
    clearTimeout,
    process: { env: {} },
    module,
    exports: module.exports,
    require,
    mock,
    URL,
    AbortController,
    AbortSignal,
    structuredClone,
    console: { warn() {}, error() {}, info() {} },
  });
  const api = module.exports;
  return {
    id,
    api,
    mock,
    finishes,
    snapshot,
    newEpisode() {
      pageId = randomUUID();
    },
    cancel() {
      return api.cancelVoiceDelegation(id, voiceId);
    },
    run(generate) {
      mock.generate = generate;
      return api.runVoiceDelegation(
        id,
        voiceId,
        randomUUID(),
        new AbortController().signal,
      );
    },
  };
}

const successfulReply = {
  text: "Verified guidance.",
  model: "gpt-5.6-luna",
  serviceTier: "priority",
};

test("runner discards discovery authority when the producing reply fails or its atomic finish is stale", async () => {
  for (const outcome of ["failed", "stale"]) {
    const state = runnerSetup();
    if (outcome === "stale")
      state.mock.finish = async (...args) => {
        state.finishes.push(args);
        return false;
      };
    const result = await state.run(async ({ libraryReuse: reuse }) => {
      const inventory = reuse.discover("call_current_library", library());
      assert.ok(await reuse.bind(inventory.source, productPath));
      if (outcome === "failed") throw new Error("Synthetic provider failure");
      return successfulReply;
    });
    assert.equal(result, undefined);
    assert.deepEqual(
      plain(state.api.readLibraryInventory(state.id, origin)),
      [],
    );
    assert.equal(
      state.finishes[0][2].status,
      outcome === "failed" ? "failed" : "complete",
    );
  }
});

test("runner End during the product visit read cannot restore cleared authority", async () => {
  const state = runnerSetup();
  let release;
  const guidePage = state.mock.guidePage;
  state.mock.guidePage = () =>
    new Promise((resolve) => {
      release = () => resolve(guidePage());
    });
  const pending = state.run(async ({ libraryReuse: reuse }) => {
    const inventory = reuse.discover("call_current_library", library());
    await reuse.bind(inventory.source, productPath);
    assert.fail("An aborted bind cannot proceed to generation completion");
  });
  for (let index = 0; index < 20 && !release; index++) await setImmediate();
  assert.ok(release);
  await state.api.endTurn(state.id);
  release();
  assert.equal(await pending, undefined);
  assert.deepEqual(plain(state.api.readLibraryInventory(state.id, origin)), []);
});

test("runner cannot transplant one source binding across a leave-return page episode during its turn", async () => {
  const state = runnerSetup();
  await state.run(async ({ libraryReuse: reuse }) => {
    const inventory = reuse.discover("call_current_library", library());
    const bound = await reuse.bind(inventory.source, productPath);
    assert.ok(bound);
    state.newEpisode();
    assert.equal(await reuse.bind(inventory.source, productPath), undefined);
    return successfulReply;
  });
  assert.equal(
    state.api.readBoundLibrarySource(state.id, origin, {
      productPath,
      pageId: state.snapshot().messages[0].id,
    }),
    undefined,
  );
});

test("runner retains successful source authority only after a successful reply completion", async () => {
  const state = runnerSetup();
  const result = await state.run(async ({ libraryReuse: reuse }) => {
    const inventory = reuse.discover("call_current_library", library());
    await reuse.bind(inventory.source, productPath);
    return successfulReply;
  });
  assert.deepEqual(plain(result), successfulReply);
  assert.equal(state.api.readLibraryInventory(state.id, origin).length, 1);
  assert.ok(
    state.api.readBoundLibrarySource(state.id, origin, {
      productPath,
      pageId: state.snapshot().messages[0].id,
    }),
  );
});

test("later failed or cancelled voice work cannot discard an earlier completed library source", async () => {
  for (const outcome of ["failed", "cancelled"]) {
    const state = runnerSetup();
    const saved = state.api.saveLibraryDiscovery(state.id, origin, library(), {
      sourceCallId: "completed_discovery",
      sourceAssistantId: randomUUID(),
    });
    const page = { productPath, pageId: state.snapshot().messages[0].id };
    const bound = state.api.bindLibrarySource(
      state.id,
      origin,
      saved.source,
      page,
    );
    let release;
    const pending = state.run(async ({ libraryReuse }) => {
      assert.deepEqual(plain(libraryReuse.bound), plain(bound));
      if (outcome === "failed") throw Error("Unrelated later provider failure");
      await new Promise((resolve) => {
        release = resolve;
      });
      return successfulReply;
    });
    if (outcome === "cancelled") {
      for (let index = 0; index < 20 && !release; index++) await setImmediate();
      assert.ok(release);
      await state.cancel();
      release();
    }
    assert.equal(await pending, undefined);
    assert.deepEqual(
      plain(state.api.readBoundLibrarySource(state.id, origin, page)),
      plain(bound),
    );
    state.newEpisode();
    assert.equal(
      state.api.readBoundLibrarySource(state.id, origin, {
        productPath,
        pageId: state.snapshot().messages[0].id,
      }),
      undefined,
    );
  }
});

test("a model read over the combined original budget cannot authorize unread evidence", async () => {
  const state = setup();
  const saved = await state.seed({ read: false });
  state.productGuides({
    status: "found",
    productPath,
    guides: ["measuring", "fitting"].map((kind) => ({
      kind,
      url: `${origin}/cdn/shop/files/pdp-${kind}.pdf?v=1`,
    })),
  });
  await state.run([
    [
      call("get_product_guides", {
        productPath,
        kinds: ["measuring", "fitting"],
        refresh: false,
      }),
    ],
    [
      call("read_library_guides", {
        discoveryId: saved.discoveryId,
        guideIds: [guideId(1), guideId(2)],
        refresh: false,
      }),
    ],
    [message("The requested additional evidence was unavailable.")],
  ]);
  const toolOutputs = outputs(state.requests.at(-1));
  assert.equal(toolOutputs[1].reason, "document_limit");
  assert.equal(
    state.downloads.length,
    2,
    "Only the accepted PDP originals are downloaded",
  );
  assert.deepEqual(
    state.requests.map((request) => files(request).length),
    [0, 2, 2],
  );
});

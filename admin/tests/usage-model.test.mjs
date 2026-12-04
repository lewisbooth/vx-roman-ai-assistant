import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { test } from "node:test";
import { setImmediate } from "node:timers";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
class StubAPIError extends Error {
  constructor(status, code) {
    super("Provider error body must not be logged.");
    this.status = status;
    this.code = code;
  }
}
class StubAPIConnectionError extends StubAPIError {
  constructor() {
    super(undefined, undefined);
    this.name = "Error"; // The installed SDK uses this generic name.
  }
}
const buildModelBundle = (fallbackOverride) => build({
  stdin: {
    contents: `export * from "./admin/conversations/model.server.ts";
      export * from "./admin/conversations/availability.server.ts";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [
    {
      name: "model-api",
      setup(build) {
        if (fallbackOverride !== undefined) {
          // Explicit fixtures retain both retired-fallback and no-fallback
          // scenarios independently of the current production configuration.
          build.onResolve({ filter: /availability\.server(?:\.ts)?$/ }, () => ({
            path: path.resolve("admin/conversations/availability.server.ts"),
            namespace: "fallback-fixture",
          }));
          build.onLoad({ filter: /.*/, namespace: "fallback-fixture" }, async (args) => {
            const source = await readFile(args.path, "utf8");
            const declaration = /export const FALLBACK_TEXT_MODEL: string \| null = (?:"[^"\r\n]+"|null);/;
            assert.match(source, declaration, "Fallback fixture must replace the real declaration");
            return {
              contents: source.replace(declaration,
                `export const FALLBACK_TEXT_MODEL: string | null = ${JSON.stringify(fallbackOverride)};`),
              loader: "ts",
              resolveDir: path.dirname(args.path),
            };
          });
        }
        build.onResolve({ filter: /api-errors\/repository\.server$/ }, (args) => ({
          path: args.path,
          namespace: "incidents",
        }));
        build.onLoad({ filter: /.*/, namespace: "incidents" }, () => ({
          contents: `export const getApiAvailability=async()=>mock.store.state;
            export const setApiAvailability=(state, expected)=>mock.transition(state, expected);
            export const claimApiProbe=async()=>{
              const store = mock.store;
              if (store.state === "healthy" || store.claim) return null;
              return store.claim = {kind:store.state};
            };
            export const finishApiProbe=async(claim, recovery)=>{
              const store = mock.store;
              if (claim !== store.claim) return { state:store.state, delayMs:1000 };
              store.claim = null;
              if (recovery) mock.transition(recovery, claim.kind);
              else store.failures++;
              return { state:store.state, delayMs:Math.min(30000, 1000 * 2 ** store.failures) };
            };`,
        }));
        build.onResolve({ filter: /quota\/reservation\.server$/ }, (args) => ({
          path: args.path,
          namespace: "probe-spend",
        }));
        build.onLoad({ filter: /.*/, namespace: "probe-spend" }, () => ({
          contents: `export const reserveProviderSpend=(...args)=>mock.reserveProbe?.(...args);
            export const settleProbeSpend=(...args)=>mock.settleProbe?.(...args);
            export const releaseUnsentProviderSpend=async()=>{};`,
        }));
        build.onResolve({ filter: /^openai$/ }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `export default class OpenAI { static APIError = mock.APIError; static APIConnectionError = mock.APIConnectionError; constructor(options) { mock.clients.push(options); this.responses={create:(...args)=>mock.create(...args)}; } }`,
        }));
      },
    },
  ],
});
const bundles = new Map([
  [undefined, await buildModelBundle()],
  [null, await buildModelBundle(null)],
  ["gpt-5.6-luna", await buildModelBundle("gpt-5.6-luna")],
]);
const plain = (value) => JSON.parse(JSON.stringify(value));
const tokens = (input, output, cached = 0, reasoning = 0) => ({
  input_tokens: input,
  output_tokens: output,
  total_tokens: input + output,
  input_tokens_details: { cached_tokens: cached },
  output_tokens_details: { reasoning_tokens: reasoning },
});
const terminal = (
  status = "completed",
  usage = tokens(10, 5),
  output = [
    {
      type: "function_call",
      name: "ask_question",
      call_id: "synthetic-question",
      arguments: JSON.stringify({
        productIds: [],
        message: "Synthetic reply.",
        question: "Which room are you shopping for?",
        answers: ["Bedroom", "Kitchen"],
      }),
    },
  ],
) => ({
  type: `response.${status}`,
  response: {
    model: "gpt-5.6-terra-observed",
    service_tier: "priority",
    usage,
    output,
  },
});
const toolRound = () =>
  terminal("completed", tokens(20, 5, 10, 2), [
    {
      type: "function_call",
      name: "search_products",
      call_id: "tool_call_1",
      arguments: '{"queries":["synthetic blackout"]}',
    },
  ]);
const outputLimit = (usage = tokens(30, 8192, 10, 8000), output = []) => {
  const event = terminal("incomplete", usage, output);
  event.response.incomplete_details = { reason: "max_output_tokens" };
  return event;
};
const messageLimit = () => {
  const event = terminal("incomplete", tokens(30, 1302, 10, 1000));
  event.response.incomplete_details = { reason: "max_messages" };
  return event;
};
function setup(scripts, initialAvailability = "healthy", { fallback, store, clock = Date } = {}) {
  const records = [];
  const requests = [];
  const incidents = [];
  const timers = [];
  const probeDeadlines = [];
  const probeReservations = [];
  const clients = [];
  const controller = new AbortController();
  const mock = {
    APIError: StubAPIError,
    APIConnectionError: StubAPIConnectionError,
    store: store ?? { state: initialAvailability, failures: 0, claim: null },
    transition(state, expected) {
      if (this.store.state === expected && this.store.state !== state) {
        this.store.state = state;
        this.store.failures = 0;
        this.store.claim = null;
        incidents.push(state);
      }
      return this.store.state;
    },
    incidents,
    clients,
    reserveProbe: (reservation) => { probeReservations.push(plain(reservation)); },
    create: async (...args) => {
      requests.push(args);
      const script = scripts.shift();
      assert.ok(script, "Unexpected provider request");
      return script();
    },
  };
  const module = { exports: {} };
  const bundle = bundles.get(fallback);
  assert.ok(bundle, "Use a supported explicit fallback fixture");
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require,
    mock,
    Buffer,
    URL,
    Date: clock,
    AbortSignal: { timeout: (ms) => {
      const deadline = new AbortController();
      probeDeadlines.push({ ms, controller: deadline });
      return deadline.signal;
    } },
    setTimeout: (callback, ms) => {
      const timer = { callback, ms, unref() {}, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      timer.cancelled = true;
    },
  });
  const record = async (value) => records.push(plain(value));
  return {
    records,
    requests,
    incidents,
    timers,
    probeDeadlines,
    probeReservations,
    clients,
    primaryModel: module.exports.PRIMARY_TEXT_MODEL,
    fallbackModel: module.exports.FALLBACK_TEXT_MODEL,
    status: () => module.exports.getAvailabilityStatus(),
    tick: async () => {
      const timer = timers.find((item) => !item.cancelled && !item.ran);
      assert.ok(timer, "Expected a pending recovery probe");
      timer.ran = true;
      timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      return timer.ms;
    },
    controller,
    diagnostics: module.exports.providerFailureDiagnostics,
    run: (onUsage = record, options = {}) =>
      module.exports.generateReply({
        history: [{ role: "user", text: "Private synthetic test request." }],
        onText: options.onText ?? (() => {}),
        signal: controller.signal,
        execute: options.execute ?? (async () => ({ products: [], messages: [] })),
        mode: options.mode ?? "text",
        onUsage,
        storefrontOrigin: options.origin,
        resumeQuestion: options.resumeQuestion,
        visualizations: options.visualizations,
        onDiagnostic: options.onDiagnostic,
        deadlineAtMonotonicMs: options.deadlineAtMonotonicMs,
        onDraft: options.onDraft,
      }),
  };
}
const events = (...values) =>
  async function* () {
    yield* values;
  };

const questionHeader = {
  productIds: [], question: "Which room?", answers: ["Bedroom", "Kitchen"], navigationActions: [],
};
function streamingQuestion(callId, args, chunks = [JSON.stringify(args)]) {
  const item = { type: "function_call", id: "item-" + callId, call_id: callId, name: "ask_question", arguments: "" };
  return {
    added: { type: "response.output_item.added", output_index: 1, item },
    deltas: chunks.map((delta) => ({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 1, delta })),
    completed: terminal("completed", undefined, [{ ...item, arguments: JSON.stringify(args) }]),
  };
}

test("denied advisor reservation stops before provider dispatch and a terminal usage record", async () => {
  const app = setup([]);
  const denial = new Error("Synthetic quota denial");
  const attempted = [];
  await assert.rejects(app.run(async (usage, budget) => {
    attempted.push(usage.status);
    assert.ok(budget.maxInputTokens > 0 && budget.maxInputTokens < 1_050_000);
    assert.equal(budget.maxOutputTokens, 8_192);
    throw denial;
  }), (error) => error === denial);
  assert.deepEqual(attempted, ["pending"]);
  assert.deepEqual(app.requests, []);
});

test("question streaming publishes a validated header and decoded prose before provider completion", async () => {
  const message = 'These "linen" options work.\nRoom 🌞';
  const args = { ...questionHeader, message, memoryUpdate: null };
  const encoded = JSON.stringify(args).replace("🌞", "\\ud83c\\udf1e");
  const question = streamingQuestion("early", args, [...encoded]);
  const drafts = [];
  const milestones = [];
  const app = setup([async function* () {
    yield question.added;
    yield { ...question.deltas[0], item_id: "other", delta: "private arguments on another item" };
    yield { type: "response.output_text.delta", delta: "private provider output" };
    yield* question.deltas;
    assert.equal(drafts[0].text, "");
    assert.equal(drafts.at(-1).text, message);
    assert.ok(drafts.some((draft) => draft.text === "These"));
    assert.ok(drafts.every((draft) => !/[\uD800-\uDFFF]/u.test(draft.text)));
    assert.deepEqual(Object.keys(drafts[0]).sort(), ["answers", "productIds", "question", "text"]);
    yield question.completed;
  }]);
  const reply = await app.run(undefined, {
    onDraft: (draft) => drafts.push(plain(draft)),
    onDiagnostic: (event) => { if (event.type === "first_output_delta") milestones.push(plain(event)); },
  });
  assert.deepEqual(milestones, [{ type: "first_output_delta", ordinal: 1 }]);
  assert.equal(reply.text, message);
  const definition = app.requests[0][0].tools.find(({ name }) => name === "ask_question");
  assert.deepEqual(Object.keys(definition.parameters.properties), ["productIds", "question", "answers", "navigationActions", "message"]);
});

test("discarded question streams retract before a replacement and never publish the private suffix", async () => {
  const discarded = { ...questionHeader, message: "First attempt.", memoryUpdate: { private: "never display this" } };
  const initial = streamingQuestion("discarded", discarded);
  const final = streamingQuestion("replacement", { ...questionHeader, message: "Confirmed." });
  const drafts = [];
  const app = setup([events(initial.added, ...initial.deltas, outputLimit()), events(final.added, ...final.deltas, final.completed)]);
  assert.equal((await app.run(undefined, { onDraft: (draft) => drafts.push(plain(draft)) })).text, "Confirmed.");
  assert.deepEqual(drafts.map((draft) => draft?.text ?? null), ["First attempt.", null, "Confirmed."]);
  assert.doesNotMatch(JSON.stringify(drafts), /never display|private/);
});

test("completed-call validation retracts a rejected or superseded provisional question", async (t) => {
  const initial = streamingQuestion("initial", { ...questionHeader, message: "Initial.", memoryUpdate: { private: "discard" } });
  const replacement = streamingQuestion("replacement", { ...questionHeader, message: "Replacement." });
  await t.test("terminal repair", async () => {
    const app = setup([events(initial.added, ...initial.deltas, initial.completed), events(replacement.added, ...replacement.deltas, replacement.completed)]);
    const drafts = [];
    const reply = await app.run(undefined, { onDraft: (draft) => drafts.push(plain(draft)) });
    assert.equal(reply.text, "Replacement.");
    assert.deepEqual(drafts.map((draft) => draft?.text ?? null), ["Initial.", null, "Replacement."]);
  });
  await t.test("superseded call", async () => {
    const app = setup([events(initial.added, ...initial.deltas, replacement.completed)]);
    const drafts = [];
    const reply = await app.run(undefined, { onDraft: (draft) => drafts.push(plain(draft)) });
    assert.equal(reply.text, "Replacement.");
    assert.deepEqual(drafts.map((draft) => draft?.text ?? null), ["Initial.", null]);
  });
});

test("question streaming falls back to the completed reply for unsupported headers, provenance and voice", async (t) => {
  for (const [name, args, mode] of [
    ["unsupported order", { message: "Old layout.", ...questionHeader }],
    ["unverified product", { ...questionHeader, productIds: ["gid://shopify/Product/123"], message: "Unavailable." }],
    ["invalid navigation", { ...questionHeader, navigationActions: [{ label: "Other", view: "cart" }], message: "Unavailable." }],
    ["nested private field", { private: { x: 1, message: "Secret" }, ...questionHeader, message: "Unavailable." }],
    ["voice", { ...questionHeader, message: "Spoken." }, "voice"],
  ]) await t.test(name, async () => {
    const rejected = streamingQuestion("unsupported", args);
    const valid = streamingQuestion("unsupported", { ...questionHeader, message: "Verified." });
    const app = setup([events(rejected.added, ...rejected.deltas, valid.completed)]);
    const drafts = [];
    const reply = await app.run(undefined, { mode, onDraft: (draft) => drafts.push(draft) });
    assert.equal(drafts.length, 0);
    assert.equal(reply.text, mode === "voice" ? "Verified. Which room?" : "Verified.");
  });
});

test("only successful read-only operations retain eligibility for provisional prose", async (t) => {
  const id = "gid://shopify/Product/123";
  const product = { id, title: "Linen", description: "Fixture", url: "https://shop.example/products/linen" };
  for (const [operation, args, outcome, expected] of [
    ["search_products", { queries: ["linen"] }, { products: [product], messages: [] }, true],
    ["search_products", { queries: ["linen"] }, { error: "Busy", catalogError: "rate_limited" }, false],
    ["get_store_support", {}, { status: "found", phone: "0800 000 0000" }, true],
    ["get_store_support", {}, { status: "unavailable" }, false],
  ]) await t.test(operation + " " + expected, async () => {
    const before = terminal("completed", undefined, [{ type: "function_call", call_id: "prior", name: operation, arguments: JSON.stringify(args) }]);
    const question = streamingQuestion("presentation", { ...questionHeader, productIds: outcome.products ? [id] : [], message: "Result." });
    const app = setup([events(before), events(question.added, ...question.deltas, question.completed)]);
    const drafts = [];
    await app.run(undefined, { origin: "https://shop.example", execute: async () => outcome, onDraft: (draft) => drafts.push(plain(draft)) });
    assert.equal(drafts.length > 0, expected);
    if (outcome.products) assert.deepEqual(drafts[0].productIds, [id]);
  });
});
const EXPECTED_PRIMARY_MODEL = "gpt-6.1-terra";
const healthTerminal = (model = EXPECTED_PRIMARY_MODEL, argumentsJson = '{"ok":true}') => ({
  type: "response.completed",
  response: {
    status: "completed",
    model,
    output: [{ type: "function_call", name: "report_api_health", arguments: argumentsJson }],
  },
});
const servedTerminal = (model) => {
  const event = terminal();
  event.response.model = model;
  event.response.service_tier = "default";
  return event;
};

test("configured Terra access rejection transparently uses Luna Standard for text and voice", async (t) => {
  for (const mode of ["text", "voice"])
    await t.test(mode, async () => {
      const rejection = new StubAPIError(403, "model_not_found");
      const app = setup([
        async () => { throw rejection; },
        events(servedTerminal("gpt-6-luna")),
      ]);
      const reply = await app.run(undefined, { mode });
      assert.equal(app.primaryModel, EXPECTED_PRIMARY_MODEL);
      assert.equal(app.fallbackModel, "gpt-6-luna");
      assert.deepEqual(app.requests.map(([request]) => request.model), [
        EXPECTED_PRIMARY_MODEL, "gpt-6-luna",
      ]);
      assert.ok(app.requests.every(([request]) => request.service_tier === (request.model === EXPECTED_PRIMARY_MODEL ? "fast" : "default") &&
        request.reasoning.effort === "medium" && request.store === false));
      assert.equal(reply.model, "gpt-6-luna");
      assert.equal(reply.serviceTier, "default");
      assert.equal(reply.questionPresentation.question, "Which room are you shopping for?");
      assert.doesNotMatch(reply.text, /unavailable|fallback|switch.*model/i);
      assert.deepEqual(app.records.map((entry) => entry.status), [
        "pending", "unavailable", "pending", "completed",
      ]);
      assert.deepEqual(app.incidents, ["fallback"]);
      assert.equal(await app.status(), "degraded");
    });
});

test("configured Terra to Luna failover retains completed tools without replay in either channel", async (t) => {
  for (const mode of ["text", "voice"])
    await t.test(mode, async () => {
      const first = toolRound();
      first.response.model = EXPECTED_PRIMARY_MODEL;
      first.response.service_tier = "default";
      first.response.output.unshift({
        type: "reasoning", id: "primary-reasoning", encrypted_content: "primary-only-state",
      });
      const app = setup([
        events(first),
        async () => { throw new StubAPIError(403, "model_not_found"); },
        events(servedTerminal("gpt-6-luna")),
      ]);
      let actions = 0;
      const reply = await app.run(undefined, {
        mode,
        execute: async () => {
          actions++;
          return { products: [], messages: [] };
        },
      });
      assert.equal(actions, 1);
      assert.equal(reply.model, "gpt-6-luna");
      assert.equal(reply.questionPresentation.question, "Which room are you shopping for?");
      assert.deepEqual(app.requests.map(([request]) => request.model), [
        EXPECTED_PRIMARY_MODEL, EXPECTED_PRIMARY_MODEL, "gpt-6-luna",
      ]);
      const primaryRetryInput = app.requests[1][0].input;
      const lunaInput = app.requests[2][0].input;
      const results = (input) => plain(input.filter((item) => item.type === "function_call_output"));
      assert.equal(results(lunaInput).length, 1);
      assert.deepEqual(results(lunaInput), results(primaryRetryInput));
      assert.equal(lunaInput.filter((item) => item.type === "function_call" && item.call_id === "tool_call_1").length, 1);
      assert.equal(primaryRetryInput.some((item) => item.type === "reasoning"), true);
      assert.equal(lunaInput.some((item) => item.type === "reasoning" || item.type === "compaction"), false);
      assert.ok(app.requests.every(([request]) => request.service_tier === (request.model === EXPECTED_PRIMARY_MODEL ? "fast" : "default")));
      assert.deepEqual(app.incidents, ["fallback"]);
      assert.equal(await app.status(), "degraded");
    });
});

test("configured Luna remains usable while background probes recover Terra for later turns", async (t) => {
  for (const mode of ["text", "voice"])
    await t.test(mode, async () => {
      const rejected = async () => { throw new StubAPIError(403, "model_not_found"); };
      const app = setup([
        rejected, events(servedTerminal("gpt-6-luna")),
        rejected,
        events(servedTerminal("gpt-6-luna")),
        events(healthTerminal()),
        events(servedTerminal(EXPECTED_PRIMARY_MODEL)),
      ]);
      assert.equal((await app.run(undefined, { mode })).model, "gpt-6-luna");
      assert.equal(await app.tick(), 1_000);
      assert.equal(await app.status(), "degraded");
      assert.equal((await app.run(undefined, { mode })).model, "gpt-6-luna");
      assert.equal(await app.tick(), 2_000);
      assert.equal(await app.status(), "available");
      assert.equal((await app.run(undefined, { mode })).model, EXPECTED_PRIMARY_MODEL);
      assert.deepEqual(app.incidents, ["fallback", "healthy"]);
      assert.deepEqual(app.requests.map(([request]) => request.model), [
        EXPECTED_PRIMARY_MODEL, "gpt-6-luna", EXPECTED_PRIMARY_MODEL, "gpt-6-luna", EXPECTED_PRIMARY_MODEL, EXPECTED_PRIMARY_MODEL,
      ]);
      assert.ok(app.requests.every(([request]) => request.service_tier === (request.model === EXPECTED_PRIMARY_MODEL ? "fast" : "default")));
      assert.equal(app.records.filter((entry) => entry.status === "pending").length, 4);
    });
});

test("text and voice advisor rounds request Fast and retain the actual served tier", async (t) => {
  for (const mode of ["text", "voice"]) {
    await t.test(mode, async () => {
      const first = toolRound();
      const last = terminal();
      first.response.model = last.response.model = EXPECTED_PRIMARY_MODEL;
      first.response.service_tier = "fast";
      // A returned tier is authoritative even when it differs from the request.
      last.response.service_tier = "default";
      const app = setup([events(first), events(last)]);
      const reply = await app.run(undefined, { mode });
      assert.equal(app.requests.length, 2);
      assert.ok(app.requests.every(([request]) =>
        request.model === app.primaryModel && request.service_tier === "fast" &&
        request.reasoning.effort === "medium" && request.store === false));
      assert.deepEqual(app.records.filter((entry) => entry.status === "completed")
        .map((entry) => entry.serviceTier), ["fast", "default"]);
      assert.equal(reply.serviceTier, "default");
    });
  }
});

test("saved-photo terminal has no question and uses server tools without a browser operation", async () => {
  const windowId = "abbf52a1-79c2-41b5-aafc-90089c6f3c34",
    calls = [];
  const app = setup([
    events(
      terminal("completed", tokens(20, 5), [
        {
          type: "function_call",
          name: "list_windows",
          call_id: "photos",
          arguments: '{"query":null,"cursor":null}',
        },
      ]),
    ),
    events(
      terminal("completed", tokens(25, 5), [
        {
          type: "function_call",
          name: "present_photos",
          call_id: "answer-with-photos",
          arguments: JSON.stringify({
            message: "Choose a saved window or upload a room photo.",
            photoPresentation: { kind: "windows", windowIds: [windowId] },
            clarification: null,
          }),
        },
      ]),
    ),
  ]);
  const reply = await app.run(undefined, {
    execute: () =>
      assert.fail("Photo selection must not use the storefront executor"),
    visualizations: {
      allows: () => true,
      execute: async (...args) => {
        calls.push(args);
        return { windows: [{ id: windowId, title: "Kitchen" }], total: 1 };
      },
      validatePresentation: async (input) => {
        assert.equal(input.windowIds[0], windowId);
        return input;
      },
    },
  });
  assert.equal(app.requests.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(reply.photoPresentation.callId, "answer-with-photos");
  assert.equal(reply.questionPresentation, undefined);
  assert.equal(reply.presentation, undefined);
  assert.equal(reply.photoPresentation.windowIds[0], windowId);
  const schema = app.requests[0][0].tools.find(
    (tool) => tool.name === "present_photos",
  ).parameters;
  assert.deepEqual(plain(schema.required), ["photoPresentation", "clarification", "message"]);
  assert.equal(schema.properties.question, undefined);
  const questionSchema = app.requests[0][0].tools.find(
    (tool) => tool.name === "ask_question",
  ).parameters;
  assert.equal(questionSchema.properties.photoPresentation, undefined);
});

test("a stale photo presentation repairs only the terminal answer without repeating a server action", async () => {
  let calls = 0;
  const base = {
    message: "Your preview has started.",
    productIds: [],
    question: "Would you like to keep shopping?",
    answers: ["Continue shopping"],
  };
  const app = setup([
    events(
      terminal("completed", tokens(20, 5), [
        {
          type: "function_call",
          name: "create_visualization",
          call_id: "start-preview",
          arguments:
            '{"windowId":"synthetic","productPath":"/products/blind"}',
        },
      ]),
    ),
    events(
      terminal("completed", tokens(25, 5), [
        {
          type: "function_call",
          name: "present_photos",
          call_id: "stale-photo",
          arguments: JSON.stringify({
            message: "Choose a saved window or upload a room photo.",
            photoPresentation: { kind: "windows", windowIds: ["deleted"] },
            clarification: null,
          }),
        },
      ]),
    ),
    events(
      terminal("completed", tokens(25, 5), [
        {
          type: "function_call",
          name: "ask_question",
          call_id: "repaired",
          arguments: JSON.stringify(base),
        },
      ]),
    ),
  ]);
  const reply = await app.run(undefined, {
    visualizations: {
      allows: () => true,
      execute: async () => {
        calls++;
        return { id: "accepted", status: "awaiting_product" };
      },
      validatePresentation: async (input) => {
        if (input) throw new Error("A selected photo was deleted.");
        return null;
      },
    },
  });
  assert.equal(calls, 1);
  assert.equal(app.requests.length, 3);
  assert.equal(reply.photoPresentation, undefined);
  const repair = app.requests[2][0].tool_choice.tools;
  assert.ok(
    repair.every(
      (tool) => ["ask_question", "ask_measurement", "present_photos"].includes(tool.name),
    ),
  );
  assert.ok(repair.some((tool) => tool.name === "present_photos"),
    "an unfinished customer photo request can still use the photo terminal");
});

for (const mode of ["text", "voice"]) {
  test(`${mode} can offer a first upload without any saved-photo tools`, async () => {
    const photoPresentation = { kind: "upload", suggestedTitle: "Kitchen" };
    const args = (selection) => JSON.stringify({ message: "Upload your kitchen photo.", photoPresentation: selection, clarification: null });
    const app = setup([
      events(terminal("completed", tokens(20, 5), [{ type: "function_call", name: "present_photos", call_id: "foreign-photo",
        arguments: args({kind: "windows", windowIds: ["abbf52a1-79c2-41b5-aafc-90089c6f3c34"]}) }])),
      events(terminal("completed", tokens(20, 5), [{ type: "function_call", name: "present_photos", call_id: "first-upload",
        arguments: args(photoPresentation) }])),
    ]);
    const reply = await app.run(undefined, { mode, visualizations: "upload-only" });
    const tools = app.requests[0][0].tools;
    assert.equal(tools.some((tool) => ["list_windows", "select_window", "rename_window", "create_visualization"].includes(tool.name)), false);
    const schema = tools.find((tool) => tool.name === "present_photos").parameters.properties;
    assert.deepEqual(plain(schema.photoPresentation.properties.kind.enum), ["upload"]);
    assert.equal(schema.clarification.type, "null");
    assert.match(JSON.stringify(app.requests[1][0].input), /no saved photos/i);
    assert.deepEqual(plain(reply.photoPresentation), {...photoPresentation, callId: "first-upload"});
  });

  test(`${mode} photo picker rejects mixed widgets and repairs to one upload carousel`, async () => {
    const photoPresentation = { kind: "upload", suggestedTitle: "Kitchen" };
    const photoReply = {
      message: "Choose a saved window or upload a room photo.",
      photoPresentation,
      clarification: null,
    };
    const app = setup([
      events(terminal("completed", tokens(20, 5), [{
        type: "function_call", name: "present_photos", call_id: "mixed-picker",
        arguments: JSON.stringify({ ...photoReply, question: "Choose a photo?", answers: ["Upload"] }),
      }])),
      events(terminal("completed", tokens(20, 5), [{
        type: "function_call", name: "present_photos", call_id: "clean-picker",
        arguments: JSON.stringify(photoReply),
      }])),
    ]);
    let validations = 0;
    const reply = await app.run(undefined, {
      mode,
      visualizations: {
        allows: () => true,
        execute: () => assert.fail("Photo picker must not execute an action"),
        validatePresentation: async (input) => { validations++; return input; },
      },
    });
    assert.equal(validations, 1);
    assert.equal(app.requests.length, 2);
    assert.equal(reply.text, photoReply.message);
    assert.deepEqual(plain(reply.photoPresentation), { ...photoPresentation, callId: "clean-picker" });
    assert.equal(reply.questionPresentation, undefined);
    assert.equal(reply.presentation, undefined);
    assert.match(JSON.stringify(app.requests[1][0].input), /no separate question, answers or measurement/);
  });
}

for (const mode of ["text", "voice"]) {
  test(`${mode} reference photos share one normal clarification with quick answers`, async () => {
    const windowId = "313171f9-923f-4b44-a12f-79b2a247cb0b";
    const message = "I’m comparing the fully visible window above the desk.";
    const clarification = {
      question: "Could the width and height labels have been swapped?",
      answers: ["My measurements are correct", "Swap width and height"],
    };
    const photoPresentation = {kind: "windows", windowIds: [windowId], purpose: "reference"};
    const app = setup([events(terminal("completed", tokens(20, 5), [{
      type: "function_call", name: "present_photos", call_id: "reference-check",
      arguments: JSON.stringify({message, photoPresentation, clarification}),
    }]))]);
    const reply = await app.run(undefined, {
      mode,
      execute: () => assert.fail("A reference question must not change the storefront"),
      visualizations: {
        allows: () => true,
        execute: () => assert.fail("Showing a reference must not select a photo or generate a preview"),
        validatePresentation: async (input) => input,
      },
    });
    assert.equal(app.requests.length, 1);
    assert.deepEqual(plain(reply.questionPresentation), {...clarification, callId: "reference-check"});
    assert.deepEqual(plain(reply.photoPresentation), {...photoPresentation, callId: "reference-check"});
    assert.equal(reply.presentation, undefined);
    assert.equal(reply.text, mode === "voice" ? `${message} ${clarification.question}` : message);
    const schema = app.requests[0][0].tools.find((tool) => tool.name === "present_photos").parameters;
    const questionSchema = app.requests[0][0].tools.find((tool) => tool.name === "ask_question").parameters;
    assert.deepEqual(plain(schema.properties.clarification.anyOf[1].properties.answers), plain(questionSchema.properties.answers));
  });
}

test("photo clarification rejects pickers, duplicate wording and malformed answers with terminal-only repair", async (t) => {
  const reference = {kind: "windows", windowIds: ["313171f9-923f-4b44-a12f-79b2a247cb0b"], purpose: "reference"};
  const clarification = {question: "Could the labels be swapped?", answers: ["Keep my readings", "Swap them"]};
  const valid = {message: "This is the window I’m comparing.", photoPresentation: reference, clarification};
  const variations = {
    upload: {...valid, photoPresentation: {kind: "upload", suggestedTitle: "Bedroom"}},
    selection: {...valid, photoPresentation: {...reference, purpose: "selection"}},
    preview: {...valid, photoPresentation: {...reference, purpose: "preview"}},
    "repeated question": {...valid, message: clarification.question},
    "duplicate answers": {...valid, clarification: {...clarification, answers: ["Keep", "keep"]}},
    "numeric field": {...valid, clarification: {...clarification, measurement: {label: "Width"}}},
    "missing answers": {...valid, clarification: {question: clarification.question}},
  };
  for (const [name, invalid] of Object.entries(variations)) await t.test(name, async () => {
    const app = setup([
      events(terminal("completed", tokens(20, 5), [{
        type: "function_call", name: "present_photos", call_id: "invalid-reference",
        arguments: JSON.stringify(invalid),
      }])),
      events(terminal("completed", tokens(20, 5), [{
        type: "function_call", name: "present_photos", call_id: "valid-reference",
        arguments: JSON.stringify(valid),
      }])),
    ]);
    const reply = await app.run(undefined, {
      visualizations: {
        allows: () => true,
        execute: () => assert.fail("Terminal repair must not perform an action"),
        validatePresentation: async (input) => input,
      },
    });
    assert.equal(app.requests.length, 2);
    assert.deepEqual(plain(reply.questionPresentation), {...clarification, callId: "valid-reference"});
    assert.ok(app.requests[1][0].tool_choice.tools.every((tool) => ["ask_question", "ask_measurement", "present_photos"].includes(tool.name)));
  });
});

test("an explicitly configured single advisor rejects outages without a lower-model attempt", async () => {
  const rejection = new StubAPIError(404, "model_not_found");
  const app = setup([async () => { throw rejection; }], "healthy", { fallback: null });
  assert.equal(app.primaryModel, EXPECTED_PRIMARY_MODEL);
  assert.equal(app.fallbackModel, null);
  await assert.rejects(app.run(), (error) => error === rejection);
  assert.deepEqual(app.requests.map(([request]) => request.model), [app.primaryModel]);
  assert.deepEqual(app.records.map((entry) => entry.status), ["pending", "unavailable"]);
  assert.deepEqual(app.incidents, ["outage"]);
  assert.equal(await app.status(), "suspended");
  await assert.rejects(app.run(), { status: 503 });
  assert.equal(app.requests.length, 1);
});

test("a saved retired fallback incident suspends until the sole current advisor recovers", async () => {
  const app = setup([events(healthTerminal())], "fallback", { fallback: null });
  assert.equal(await app.status(), "suspended");
  assert.deepEqual(app.incidents, ["outage"]);
  await assert.rejects(app.run(), { status: 503 });
  assert.equal(app.requests.length, 0);
  assert.equal(await app.tick(), 1_000);
  assert.equal(await app.status(), "available");
  assert.deepEqual(app.requests.map(([request]) => request.model), [app.primaryModel]);
  assert.deepEqual(app.incidents, ["outage", "healthy"]);
});

test("single-advisor recovery keeps capped backoff and probes only the configured model", async () => {
  const unavailable = new StubAPIError(503, "server_error");
  const app = setup([
    ...Array.from({ length: 6 }, () => async () => { throw unavailable; }),
    events(healthTerminal()),
  ], "outage", { fallback: null });
  assert.equal(await app.status(), "suspended");
  const delays = [];
  for (let index = 0; index < 6; index++) delays.push(await app.tick());
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
  assert.equal(await app.status(), "suspended");
  assert.equal(await app.tick(), 30_000);
  assert.equal(await app.status(), "available");
  assert.deepEqual(app.incidents, ["healthy"]);
  assert.ok(app.requests.every(([request]) =>
    request.model === app.primaryModel && request.input === "Call report_api_health with ok set to true." &&
    request.reasoning.effort === "medium" && request.service_tier === "fast" &&
    request.store === false));
});

test("recovery exercises the advisor's strict streamed function envelope without executing it", async () => {
  const app = setup([events(healthTerminal(EXPECTED_PRIMARY_MODEL, ' { "ok" : true } '))], "outage", { fallback: null });
  assert.equal(await app.status(), "suspended");
  await app.tick();
  assert.equal(await app.status(), "available");
  assert.equal(app.requests.length, 1);
  const [request, options] = app.requests[0];
  assert.equal(request.model, app.primaryModel);
  assert.equal(request.stream, true);
  assert.equal(request.service_tier, "fast");
  assert.equal(request.reasoning.effort, "medium");
  assert.equal(request.max_output_tokens, 1024);
  assert.equal(request.store, false);
  assert.equal(request.parallel_tool_calls, false);
  assert.deepEqual(plain(request.prompt_cache_options), { mode: "implicit", ttl: "30m" });
  assert.ok(request.prompt_cache_key);
  assert.deepEqual(plain(request.include), ["reasoning.encrypted_content"]);
  assert.deepEqual(plain(request.tool_choice), {
    type: "allowed_tools", mode: "required",
    tools: [{ type: "function", name: "report_api_health" }],
  });
  assert.equal(request.tools.length, 1);
  assert.equal(request.tools[0].strict, true);
  assert.equal(request.tools[0].parameters.additionalProperties, false);
  assert.deepEqual(plain(request.tools[0].parameters.required), ["ok"]);
  assert.equal(request.context_management, undefined);
  assert.equal(options.signal, app.probeDeadlines[0].controller.signal);
  assert.equal(app.probeDeadlines[0].ms, 10_000);
  assert.deepEqual(plain(app.clients), [{ maxRetries: 0, timeout: 10_000 }]);
  assert.equal(app.probeReservations.length, 1);
  assert.equal(app.probeReservations[0].kind, "probe");
  assert.equal(app.probeReservations[0].maxDurationMs, 10_000);
  assert.ok(app.probeReservations[0].usd > 0);
  assert.deepEqual(app.records, []);
});

test("plain, incomplete or incorrect health responses cannot reopen suspended input", async () => {
  const wrongModel = healthTerminal("gpt-6-luna");
  const wrongFunction = healthTerminal();
  wrongFunction.response.output[0].name = "add_to_cart";
  const multipleCalls = healthTerminal();
  multipleCalls.response.output.push({ ...multipleCalls.response.output[0] });
  const wrongStatus = healthTerminal();
  wrongStatus.response.status = "incomplete";
  const scripts = [
    async () => ({ status: "completed" }),
    events(),
    events({ type: "response.incomplete" }),
    events({ type: "response.failed" }),
    events({ type: "error" }),
    events(wrongModel),
    events(wrongFunction),
    events(multipleCalls),
    events(wrongStatus),
    ...['{"ok":false}', '{"ok":true,"other":true}', '{"ok":false,"ok":true}', 'not JSON'].map(
      (args) => events(healthTerminal(EXPECTED_PRIMARY_MODEL, args)),
    ),
  ];
  for (const script of scripts) {
    const app = setup([script], "outage", { fallback: null });
    assert.equal(await app.status(), "suspended");
    await app.tick();
    assert.equal(await app.status(), "suspended");
    assert.deepEqual(app.incidents, []);
    assert.equal(app.requests.length, 1);
  }
});

test("the explicit health deadline cancels a started stream which never completes", async () => {
  let app;
  app = setup([async function* () {
    yield { type: "response.created" };
    const signal = app.requests[0][1].signal;
    await new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }], "outage", { fallback: null });
  assert.equal(await app.status(), "suspended");
  await app.tick();
  assert.equal(app.requests.length, 1);
  assert.equal(app.probeDeadlines[0].ms, 10_000);
  app.probeDeadlines[0].controller.abort(new Error("Synthetic deadline elapsed."));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await app.status(), "suspended");
  assert.deepEqual(app.incidents, []);
  assert.equal(app.requests.length, 1);
  assert.equal(app.timers.filter((timer) => !timer.ran && !timer.cancelled).length, 1);
  assert.equal(app.timers.find((timer) => !timer.ran && !timer.cancelled).ms, 2_000);
});

test("a sole-advisor failure after a tool result preserves the completed action without replay", async () => {
  const unavailable = new StubAPIError(503, "server_error");
  const app = setup([events(toolRound()), async () => { throw unavailable; }], "healthy", { fallback: null });
  let actions = 0;
  await assert.rejects(app.run(undefined, { execute: async () => {
    actions++;
    return { products: [], messages: [] };
  } }), (error) => error === unavailable);
  assert.equal(actions, 1);
  assert.deepEqual(app.requests.map(([request]) => request.model), [app.primaryModel, app.primaryModel]);
  assert.equal(await app.status(), "suspended");
  assert.deepEqual(app.incidents, ["outage"]);
});

test("a primary access rejection falls back before output and records both attempts", async () => {
  const rejection = new StubAPIError(403, "model_not_found");
  const app = setup([
    async () => {
      throw rejection;
    },
    events(terminal()),
  ], "healthy", { fallback: "gpt-5.6-luna" });
  const reply = await app.run();
  assert.equal(
    reply.questionPresentation.question,
    "Which room are you shopping for?",
  );
  assert.equal(app.requests.length, 2);
  assert.deepEqual(
    app.requests.map(([request]) => request.model),
    [app.primaryModel, "gpt-5.6-luna"],
  );
  assert.deepEqual(
    app.records.map((entry) => entry.status),
    ["pending", "unavailable", "pending", "completed"],
  );
  assert.deepEqual(
    app.records.filter((entry) => entry.status === "pending").map((entry) => entry.model),
    [app.primaryModel, "gpt-5.6-luna"],
  );
  assert.deepEqual(app.incidents, ["fallback"]);
  assert.equal(await app.status(), "degraded");
  assert.deepEqual(plain(app.diagnostics(rejection)), {
    providerHttpStatus: 403,
    providerCode: "model_not_found",
  });
  assert.doesNotMatch(
    JSON.stringify(app.diagnostics(rejection)),
    /Provider error body/,
  );
});

test("both model rejections suspend service without losing usage attempts", async () => {
  const rejection = new StubAPIError(403, "model_not_found");
  const app = setup([
    async () => {
      throw rejection;
    },
    async () => {
      throw rejection;
    },
  ], "healthy", { fallback: "gpt-5.6-luna" });
  await assert.rejects(app.run(), (error) => error === rejection);
  assert.equal(app.requests.length, 2);
  assert.deepEqual(
    app.records.map((entry) => entry.status),
    ["pending", "unavailable", "pending", "unavailable"],
  );
  assert.deepEqual(app.incidents, ["fallback", "outage"]);
  assert.equal(await app.status(), "suspended");
  await assert.rejects(app.run(), { status: 503 });
  assert.equal(app.requests.length, 2);
});

test("provider rate limits use the fallback, but invalid prompts do not", async () => {
  const rejection = new StubAPIError(429, "rate_limit_exceeded");
  const app = setup([
    async () => {
      throw rejection;
    },
    events(terminal()),
  ], "healthy", { fallback: "gpt-5.6-luna" });
  await app.run();
  assert.equal(app.requests.length, 2);
  assert.equal(await app.status(), "available");
  assert.deepEqual(app.incidents, []);
  assert.deepEqual(plain(app.diagnostics(rejection)), {
    providerHttpStatus: 429,
    providerCode: "rate_limit_exceeded",
  });
  const invalid = new StubAPIError(400, "invalid_prompt");
  const rejected = setup([async () => { throw invalid; }]);
  await assert.rejects(rejected.run(), (error) => error === invalid);
  assert.equal(rejected.requests.length, 1);
  assert.deepEqual(rejected.incidents, []);
});

test("transient rate limits on both text models do not open a fleet outage", async () => {
  const throttle = async () => { throw new StubAPIError(429, "rate_limit_exceeded"); };
  const app = setup([throttle, throttle, events(terminal())]);
  await assert.rejects(app.run(), { status: 429 });
  assert.equal(await app.status(), "available");
  assert.deepEqual(app.incidents, []);
  await app.run();
  assert.deepEqual(app.requests.map(([request]) => request.model), [
    app.primaryModel,
    app.fallbackModel,
    app.primaryModel,
  ]);
});

test("connection, authentication and model access failures trigger fallback, while policy failures do not", async () => {
  const failures = [
    new StubAPIConnectionError(),
    new StubAPIError(401, "invalid_api_key"),
    new StubAPIError(403, "permission_denied"),
    new StubAPIError(404, "model_not_found"),
  ];
  for (const failure of failures) {
    const app = setup([
      async () => { throw failure; },
      events(terminal()),
    ], "healthy", { fallback: "gpt-5.6-luna" });
    await app.run();
    assert.deepEqual(app.requests.map(([request]) => request.model), [
      app.primaryModel,
      "gpt-5.6-luna",
    ]);
    assert.equal(await app.status(), "degraded");
  }
  const policy = new StubAPIError(403, "bio_policy");
  const blocked = setup([async () => { throw policy; }]);
  await assert.rejects(blocked.run(), (error) => error === policy);
  assert.equal(blocked.requests.length, 1);
  assert.equal(await blocked.status(), "available");
});

test("suspended service probes both models with capped backoff and resumes on fallback recovery", async () => {
  const unavailable = new StubAPIError(503, "server_error");
  const scripts = [
    async () => { throw unavailable; },
    async () => { throw unavailable; },
    ...Array.from({ length: 6 }, () => [
      async () => { throw unavailable; },
      async () => { throw unavailable; },
    ]).flat(),
    async () => { throw unavailable; },
    events(healthTerminal("gpt-5.6-luna")),
    events(healthTerminal()),
  ];
  const app = setup(scripts, "healthy", { fallback: "gpt-5.6-luna" });
  await assert.rejects(app.run(), (error) => error === unavailable);
  assert.equal(await app.status(), "suspended");
  const delays = [];
  for (let index = 0; index < 6; index++) delays.push(await app.tick());
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
  assert.equal(await app.status(), "suspended");
  assert.equal(await app.tick(), 30_000);
  assert.equal(await app.status(), "degraded");
  assert.equal(await app.tick(), 1_000);
  assert.equal(await app.status(), "available");
  assert.deepEqual(app.incidents, ["fallback", "outage", "fallback", "healthy"]);
  assert.equal(app.requests.slice(2).every(([request]) => request.input === "Call report_api_health with ok set to true."), true);
  assert.equal(app.requests.slice(2).every(([request]) => request.max_output_tokens === 1024), true);
  assert.equal(app.requests.slice(2).every(([request]) => request.reasoning.effort === "medium"), true);
  assert.equal(app.requests.slice(2).every(([request]) => request.service_tier === (request.model === EXPECTED_PRIMARY_MODEL ? "fast" : "default") && request.store === false), true);
});

test("a later provider round falls back using prior tool results without replaying the action", async () => {
  const unavailable = new StubAPIError(503, "server_error");
  const first = toolRound();
  first.response.output.unshift({
    type: "reasoning",
    id: "reasoning-from-primary",
    encrypted_content: "opaque-model-specific-state",
  });
  const app = setup([
    events(first),
    async () => { throw unavailable; },
    events(terminal()),
  ], "healthy", { fallback: "gpt-5.6-luna" });
  let actions = 0;
  await app.run(undefined, {
    execute: async () => {
      actions++;
      return { products: [], messages: [] };
    },
  });
  assert.equal(actions, 1);
  assert.deepEqual(app.requests.map(([request]) => request.model), [
    app.primaryModel,
    app.primaryModel,
    "gpt-5.6-luna",
  ]);
  assert.equal(app.requests[2][0].input.some((item) => item.type === "function_call_output"), true);
  assert.equal(app.requests[1][0].input.some((item) => item.type === "reasoning"), true);
  assert.equal(app.requests[2][0].input.some((item) => item.type === "reasoning"), false);
});

test("a persisted outage remains suspended after restart until a probe succeeds", async () => {
  const app = setup([events(healthTerminal())], "outage");
  assert.equal(await app.status(), "suspended");
  assert.equal(app.requests.length, 0);
  assert.equal(await app.tick(), 1_000);
  assert.equal(await app.status(), "available");
  assert.deepEqual(app.incidents, ["healthy"]);
});

test("two hosts observe remote suspension and recovery while only the lease owner probes", async () => {
  const store = { state: "healthy", failures: 0, claim: null };
  let time = Date.now();
  class Clock extends Date { static now() { return time; } }
  const first = setup([], "healthy", { store, clock: Clock });
  let resume;
  const hold = new Promise((resolve) => { resume = resolve; });
  const second = setup([async () => {
    await hold;
    return events(healthTerminal())();
  }], "healthy", { store, clock: Clock });
  assert.equal(await first.status(), "available");
  store.state = "outage";
  assert.equal(await second.status(), "suspended");
  assert.equal(await first.status(), "available");
  time += 3_000;
  assert.equal(await first.status(), "suspended");
  await second.tick();
  await first.tick();
  assert.equal(second.requests.length, 1);
  assert.equal(first.requests.length, 0);
  resume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await second.status(), "available");
  time += 3_000;
  assert.equal(await first.status(), "available");
  assert.equal(first.requests.length, 0);
});

test("every tool round records a durable attempt and its own provider-reported usage", async () => {
  const app = setup([
    events(toolRound()),
    events(terminal("completed", tokens(40, 8, 25, 3))),
  ]);
  await app.run(async (usage) => {
    app.records.push(plain(usage));
    if (usage.status === "pending")
      assert.equal(
        app.requests.length,
        app.records.filter((r) => r.status === "pending").length - 1,
      );
  });
  assert.deepEqual(
    app.records.map((r) => r.status),
    ["pending", "completed", "pending", "completed"],
  );
  assert.equal(app.records[0].id, app.records[1].id);
  assert.equal(app.records[2].id, app.records[3].id);
  assert.notEqual(app.records[0].id, app.records[2].id);
  const reported = app.records.filter((r) => r.status === "completed");
  assert.equal(
    reported.reduce((sum, r) => sum + r.totalTokens, 0),
    73,
  );
  assert.deepEqual(
    reported.map((r) => [r.cachedInputTokens, r.reasoningTokens]),
    [
      [10, 2],
      [25, 3],
    ],
  );
  assert.ok(
    reported.every(
      (r) =>
        r.model === "gpt-5.6-terra-observed" && r.serviceTier === "priority",
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(app.records),
    /Private synthetic|Synthetic reply|tool_call_1|blackout/,
  );
});

test("initial message-limit recovery records both attempts and preserves the original request", async () => {
  const app = setup([events(messageLimit()), events(terminal())]);
  const phases = [];
  await app.run(undefined, {
    deadlineAtMonotonicMs: performance.now() + 60_000,
    onDiagnostic: (phase) => phases.push(plain(phase)),
    execute: async () => assert.fail("An incomplete response must not execute tools"),
  });
  assert.equal(app.requests.length, 2);
  assert.deepEqual(plain(app.requests[1][0]), plain(app.requests[0][0]));
  assert.deepEqual(app.records.map(({ status }) => status), ["pending", "incomplete", "pending", "completed"]);
  assert.equal(app.records[0].id, app.records[1].id);
  assert.equal(app.records[2].id, app.records[3].id);
  assert.notEqual(app.records[0].id, app.records[2].id);
  assert.equal(app.records[1].outputTokens, 1302);
  assert.equal(app.records[1].reasoningTokens, 1000);
  const { remainingDeadlineMs, ...incomplete } = phases.find(({ type }) => type === "provider_incomplete");
  assert.ok(remainingDeadlineMs > 0 && remainingDeadlineMs <= 60_000);
  assert.deepEqual(incomplete, {
    type: "provider_incomplete", ordinal: 1, usageId: app.records[1].id,
    reason: "max_messages", maxOutputTokens: 8192, recovery: "initial_request_retry",
    aborted: false, priorToolResults: 0,
  });
  assert.deepEqual(app.incidents, []);
  assert.equal(await app.status(), "available");
});

test("a repeated initial message limit fails without replenishing the retry budget on fallback", async (t) => {
  for (const fallback of [false, true]) await t.test(fallback ? "availability fallback" : "same model", async () => {
    const app = setup([
      events(messageLimit()),
      ...(fallback ? [async () => { throw new StubAPIError(503, "server_error"); }] : []),
      events(messageLimit()),
      events(terminal()),
    ]);
    const phases = [];
    await assert.rejects(app.run(undefined, {
      onDiagnostic: (phase) => phases.push(plain(phase)),
      onText: () => assert.fail("Incomplete output must not be published"),
      execute: async () => assert.fail("Incomplete output must not execute tools"),
    }), (error) => {
      assert.deepEqual(plain(app.diagnostics(error)), {
        providerStatus: "incomplete", incompleteReason: "max_messages",
      });
      return true;
    });
    assert.equal(app.requests.length, fallback ? 3 : 2);
    assert.deepEqual(phases.filter(({ type }) => type === "provider_incomplete").map(({ recovery }) => recovery), ["initial_request_retry", "none"]);
    assert.deepEqual(app.incidents, fallback ? ["fallback"] : []);
  });
});

test("initial message-limit recovery respects cancellation and an expired turn deadline", async (t) => {
  for (const outcome of ["cancelled", "expired"]) await t.test(outcome, async () => {
    const app = setup([events(messageLimit()), events(terminal())]);
    const phases = [];
    await assert.rejects(app.run(async (usage) => {
      app.records.push(plain(usage));
      if (usage.status === "incomplete" && outcome === "cancelled") app.controller.abort();
    }, {
      deadlineAtMonotonicMs: outcome === "expired" ? performance.now() - 1 : performance.now() + 60_000,
      onDiagnostic: (phase) => phases.push(plain(phase)),
      onText: () => assert.fail("Unfinished output must not be published"),
      execute: async () => assert.fail("Unfinished output must not execute tools"),
    }), outcome === "cancelled" ? { name: "AbortError" } : /did not complete/);
    assert.equal(app.requests.length, 1);
    assert.deepEqual(app.records.map(({ status }) => status), ["pending", "incomplete"]);
    const incomplete = phases.find(({ type }) => type === "provider_incomplete");
    assert.equal(incomplete.recovery, "none");
    assert.equal(incomplete.aborted, outcome === "cancelled");
    if (outcome === "expired") assert.equal(incomplete.remainingDeadlineMs, 0);
    assert.deepEqual(app.incidents, []);
  });
});

test("output exhaustion before a tool decision retries once without retaining or executing partial output", async () => {
  const incomplete = outputLimit(undefined, [
    {
      type: "reasoning",
      id: "PRIVATE_INCOMPLETE_REASONING",
      encrypted_content: "PRIVATE_INCOMPLETE_STATE",
    },
    {
      type: "function_call",
      name: "clear_cart",
      call_id: "PRIVATE_INCOMPLETE_MUTATION",
      arguments: "{}",
    },
    {
      ...terminal().response.output[0],
      call_id: "PRIVATE_INCOMPLETE_QUESTION",
    },
    {
      type: "function_call",
      name: "search_products",
      call_id: "PRIVATE_INCOMPLETE_JSON",
      arguments: '{"queries":[',
    },
  ]);
  const app = setup([
    events(
      { type: "response.output_text.delta", delta: "PRIVATE_INCOMPLETE_TEXT" },
      incomplete,
    ),
    events(toolRound()),
    events(terminal()),
  ]);
  const executions = [], visible = [];
  const reply = await app.run(undefined, {
    onText: (text) => visible.push(text),
    execute: async (callId, name) => {
      executions.push([callId, name]);
      return { products: [], messages: [] };
    },
  });
  assert.deepEqual(executions, [["tool_call_1", "search_products"]]);
  assert.deepEqual(visible, [reply.text]);
  assert.equal(reply.questionPresentation.callId, "synthetic-question");
  assert.equal(app.requests.length, 3);
  assert.deepEqual(app.requests.map(([request]) => request.max_output_tokens), [8192, 16384, 16384]);
  const [initial, retry] = app.requests.map(([request]) => plain(request));
  assert.equal(initial.max_output_tokens, 8192);
  assert.equal(retry.max_output_tokens, 16384);
  assert.deepEqual(retry, { ...initial, max_output_tokens: 16384 });
  assert.doesNotMatch(JSON.stringify({ requests: app.requests, reply, visible }), /PRIVATE_INCOMPLETE/);
  assert.deepEqual(app.incidents, []);
  assert.equal(await app.status(), "available");
});

test("output exhaustion after a successful search retains catalogue evidence and every usage attempt", async () => {
  const product = {
    id: "gid://shopify/Product/123",
    title: "Verified catalogue shade",
    description: "",
    url: "https://shop.example/products/shade",
  };
  const search = toolRound();
  search.response.output.unshift({
    type: "reasoning",
    id: "completed-reasoning",
    encrypted_content: "completed-model-state",
  });
  const final = terminal("completed", tokens(40, 12, 25, 3));
  final.response.output[0].arguments = JSON.stringify({
    ...JSON.parse(final.response.output[0].arguments),
    productIds: [product.id],
  });
  const app = setup([
    events(search),
    events(outputLimit()),
    events(final),
  ]);
  const executions = [], phases = [];
  const reply = await app.run(undefined, {
    deadlineAtMonotonicMs: performance.now() + 60_000,
    onDiagnostic: (phase) => phases.push(plain(phase)),
    execute: async (callId, name) => {
      executions.push([callId, name]);
      return { products: [product], messages: [] };
    },
  });
  assert.deepEqual(executions, [["tool_call_1", "search_products"]]);
  assert.deepEqual(plain(reply.presentation.productRefs), [{ id: product.id, title: product.title }]);
  assert.deepEqual(app.requests.map(([request]) => request.model), [app.primaryModel, app.primaryModel, app.primaryModel]);
  assert.deepEqual(app.requests.map(([request]) => request.max_output_tokens), [8192, 8192, 16384]);
  const previous = plain(app.requests[1][0]);
  const retry = plain(app.requests[2][0]);
  assert.deepEqual(retry, { ...previous, max_output_tokens: 16384 });
  const result = retry.input.find((item) => item.type === "function_call_output");
  assert.equal(result.call_id, "tool_call_1");
  assert.deepEqual(JSON.parse(result.output), { products: [product], messages: [] });
  assert.equal(retry.input.some((item) => item.encrypted_content === "completed-model-state"), true);
  assert.deepEqual(app.records.map((entry) => entry.status), [
    "pending", "completed", "pending", "incomplete", "pending", "completed",
  ]);
  const attempts = app.records.filter((entry) => entry.status === "pending");
  const reported = app.records.filter((entry) => entry.status !== "pending");
  assert.equal(new Set(attempts.map((entry) => entry.id)).size, 3);
  assert.deepEqual(attempts.map((entry) => entry.id), reported.map((entry) => entry.id));
  assert.deepEqual(reported.map((entry) => [entry.totalTokens, entry.reasoningTokens]), [
    [25, 2], [8222, 8000], [52, 3],
  ]);
  const incompletePhases = phases.filter((phase) => phase.type === "provider_incomplete");
  assert.equal(incompletePhases.length, 1);
  const [{ remainingDeadlineMs, ...incomplete }] = incompletePhases;
  assert.ok(Number.isInteger(remainingDeadlineMs) && remainingDeadlineMs > 0 && remainingDeadlineMs <= 60_000);
  assert.deepEqual(incomplete, {
    type: "provider_incomplete",
    ordinal: 2,
    usageId: reported[1].id,
    reason: "max_output_tokens",
    maxOutputTokens: 8192,
    recovery: "output_budget_retry",
    aborted: false,
    priorToolResults: 1,
  });
  assert.deepEqual(phases.map(({ type, ordinal }) => [type, ordinal]), [
    ["request", 1], ["request", 2], ["provider_incomplete", 2], ["request", 3],
  ]);
  assert.deepEqual(app.incidents, []);
  assert.equal(await app.status(), "available");
});

test("a second exhausted output budget fails without fallback or another retry", async () => {
  const app = setup([
    events(outputLimit()),
    events(outputLimit(tokens(30, 16384, 10, 16000))),
    events(terminal()),
  ]);
  const phases = [];
  await assert.rejects(app.run(undefined, {
    onDiagnostic: (phase) => phases.push(plain(phase)),
    onText: () => assert.fail("Incomplete output must not be published"),
    execute: async () => assert.fail("Incomplete output must not execute tools"),
  }), (error) => {
    assert.deepEqual(plain(app.diagnostics(error)), {
      providerStatus: "incomplete", incompleteReason: "max_output_tokens",
    });
    return true;
  });
  assert.equal(app.requests.length, 2);
  assert.deepEqual(app.requests.map(([request]) => request.max_output_tokens), [8192, 16384]);
  assert.deepEqual(app.records.map((entry) => entry.status), ["pending", "incomplete", "pending", "incomplete"]);
  assert.deepEqual(app.records.filter((entry) => entry.status === "incomplete").map((entry) => entry.outputTokens), [8192, 16384]);
  assert.deepEqual(phases.filter((phase) => phase.type === "provider_incomplete").map(({
    maxOutputTokens, recovery, remainingDeadlineMs,
  }) => [maxOutputTokens, recovery, remainingDeadlineMs]), [
    [8192, "output_budget_retry", null],
    [16384, "none", null],
  ]);
  assert.deepEqual(app.incidents, []);
  assert.equal(await app.status(), "available");
});

test("a completed tool round cannot replenish the turn's exhausted output retry budget", async () => {
  const app = setup([
    events(outputLimit()),
    events(toolRound()),
    events(outputLimit(tokens(30, 16384, 10, 16000))),
    events(terminal()),
  ]);
  let executions = 0;
  await assert.rejects(app.run(undefined, {
    onText: () => assert.fail("Incomplete output must not be published"),
    execute: async () => {
      executions++;
      return { products: [], messages: [] };
    },
  }), /did not complete/);
  assert.equal(executions, 1);
  assert.equal(app.requests.length, 3);
  assert.deepEqual(app.requests.map(([request]) => request.max_output_tokens), [8192, 16384, 16384]);
  assert.deepEqual(app.records.map((entry) => entry.status), [
    "pending", "incomplete", "pending", "completed", "pending", "incomplete",
  ]);
  assert.deepEqual(app.incidents, []);
});

test("cancellation after exhausted-output usage is saved prevents a retry and keeps its counts", async () => {
  const app = setup([events(outputLimit()), events(terminal())]);
  const phases = [];
  await assert.rejects(app.run(async (usage) => {
    app.records.push(plain(usage));
    if (usage.status === "incomplete") app.controller.abort();
  }, {
    deadlineAtMonotonicMs: performance.now(),
    onDiagnostic: (phase) => phases.push(plain(phase)),
    onText: () => assert.fail("Cancelled output must not be published"),
    execute: async () => assert.fail("Cancelled output must not execute tools"),
  }), { name: "AbortError" });
  assert.equal(app.requests.length, 1);
  assert.deepEqual(app.records.map((entry) => entry.status), ["pending", "incomplete"]);
  assert.equal(app.records[1].totalTokens, 8222);
  assert.equal(app.records[1].reasoningTokens, 8000);
  assert.deepEqual(phases.at(-1), {
    type: "provider_incomplete",
    ordinal: 1,
    usageId: app.records[1].id,
    reason: "max_output_tokens",
    maxOutputTokens: 8192,
    recovery: "none",
    remainingDeadlineMs: 0,
    aborted: true,
    priorToolResults: 0,
  });
  assert.deepEqual(app.incidents, []);
});

test("incomplete telemetry records terminal repair and redacts an unknown provider reason", async (t) => {
  for (const reason of ["max_messages", "PRIVATE_PROVIDER_REASON"]) {
    await t.test(reason, async () => {
      const incomplete = terminal("incomplete");
      incomplete.response.incomplete_details = { reason };
      const app = setup([events(toolRound()), events(incomplete), events(terminal())]);
      const phases = [], visible = [], executions = [];
      const reply = app.run(undefined, {
        onDiagnostic: (phase) => phases.push(plain(phase)),
        onText: (value) => visible.push(value),
        execute: async (callId, name) => {
          executions.push([callId, name]);
          return { products: [], messages: [] };
        },
      });
      if (reason === "max_messages") {
        const result = await reply;
        assert.deepEqual(visible, [result.text]);
        assert.equal(app.requests.length, 3);
      } else {
        await assert.rejects(reply, /did not complete/);
        assert.deepEqual(visible, []);
        assert.equal(app.requests.length, 2);
      }
      assert.deepEqual(executions, [["tool_call_1", "search_products"]]);
      assert.deepEqual(app.incidents, []);
      assert.deepEqual(phases.find((phase) => phase.type === "provider_incomplete"), {
        type: "provider_incomplete",
        ordinal: 2,
        usageId: app.records[3].id,
        reason: reason === "max_messages" ? reason : "unknown",
        maxOutputTokens: 8192,
        recovery: reason === "max_messages" ? "terminal_repair" : "none",
        remainingDeadlineMs: null,
        aborted: false,
        priorToolResults: 1,
      });
      assert.doesNotMatch(JSON.stringify(phases), /PRIVATE_PROVIDER_REASON/);
    });
  }
});

test("each new turn starts with its normal output limit and one available retry", async () => {
  const app = setup([
    events(outputLimit()), events(terminal()),
    events(outputLimit()), events(terminal()),
  ]);
  await app.run();
  await app.run();
  assert.deepEqual(app.requests.map(([request]) => request.max_output_tokens), [8192, 16384, 8192, 16384]);
  assert.deepEqual(app.incidents, []);
});

for (const status of ["failed", "incomplete"]) {
  test(`a ${status} terminal event preserves its usage and earlier successful tool rounds`, async () => {
    const app = setup([
      events(toolRound()),
      events(terminal(status, tokens(30, 4, 10, 1))),
    ]);
    await assert.rejects(app.run(), /did not complete/);
    assert.deepEqual(
      app.records.map((r) => r.status),
      ["pending", "completed", "pending", status],
    );
    assert.equal(app.records[1].totalTokens, 25);
    assert.equal(app.records[3].totalTokens, 34);
  });
}

test("missing and invalid numeric usage remains unavailable while genuine zero is preserved", async () => {
  for (const [usage, expected] of [
    [null, [null, null, null, null, null]],
    [tokens(0, 0), [0, 0, 0, 0, 0]],
    [
      {
        input_tokens: 5,
        output_tokens: 2,
        total_tokens: -1,
        input_tokens_details: { cached_tokens: 10 },
        output_tokens_details: { reasoning_tokens: NaN },
      },
      [5, null, 2, null, null],
    ],
  ]) {
    const app = setup([events(terminal("completed", usage))]);
    await app.run();
    const last = app.records.at(-1);
    assert.deepEqual(
      [
        last.inputTokens,
        last.cachedInputTokens,
        last.outputTokens,
        last.reasoningTokens,
        last.totalTokens,
      ],
      expected,
    );
  }
});

test("lost streaming replies retain known rounds and record the final attempt as unavailable", async () => {
  const app = setup([
    events(toolRound()),
    async function* () {
      yield {
        type: "response.output_text.delta",
        delta: "A private partial reply",
      };
      throw new Error("Provider disconnected");
    },
  ]);
  await assert.rejects(app.run(), /disconnected/);
  assert.deepEqual(
    app.records.map((r) => r.status),
    ["pending", "completed", "pending", "unavailable"],
  );
  assert.equal(app.records[1].totalTokens, 25);
  assert.equal(app.records[3].totalTokens, null);
});

test("cache-write usage is a separate input subset, with missing and invalid values left unknown", async () => {
  for (const [write, expected] of [
    [undefined, null],
    [0, 0],
    [6, 6],
    [11, null],
    [-1, null],
    [NaN, null],
  ]) {
    const usage = tokens(20, 5, 10, 2);
    if (write !== undefined)
      usage.input_tokens_details.cache_write_tokens = write;
    const app = setup([events(terminal("completed", usage))]);
    await app.run();
    assert.equal(app.records[0].cacheWriteInputTokens, null);
    assert.equal(app.records.at(-1).cacheWriteInputTokens, expected);
    assert.equal(app.records.at(-1).cachedInputTokens, 10);
    assert.equal(app.records.at(-1).inputTokens, 20);
  }
});

test("cancellation after terminal usage receipt cannot erase the reported counts", async () => {
  const app = setup([events(terminal())]);
  await assert.rejects(
    app.run(async (usage) => {
      app.records.push(plain(usage));
      if (usage.status === "completed") app.controller.abort();
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(
    app.records.map((r) => r.status),
    ["pending", "completed"],
  );
  assert.equal(app.records[1].totalTokens, 15);
});

test("an attempt persistence failure prevents the provider request", async () => {
  const app = setup([events(terminal())]);
  await assert.rejects(
    app.run(async () => {
      throw new Error("Database unavailable");
    }),
    /Database unavailable/,
  );
  assert.equal(app.requests.length, 0);
});

test("terminal text and voice replies preserve authored questions and usage without a narration round", async () => {
  for (const mode of ["text", "voice"]) {
    const app = setup([events(terminal())]);
    const reply = plain(await app.run(undefined, { mode }));
    assert.equal(app.requests.length, 1);
    assert.equal(app.requests[0][0].max_output_tokens, 8192);
    assert.deepEqual(
      app.records.map((usage) => usage.status),
      ["pending", "completed"],
    );
    assert.equal(app.records.at(-1).totalTokens, 15);
    assert.equal(reply.questionPresentation.callId, "synthetic-question");
    assert.deepEqual(reply.questionPresentation.answers, [
      "Bedroom",
      "Kitchen",
    ]);
    assert.equal(
      reply.questionPresentation.question,
      "Which room are you shopping for?",
    );
    assert.equal(
      reply.text,
      mode === "text"
        ? "Synthetic reply."
        : "Synthetic reply. Which room are you shopping for?",
    );
    assert.equal(reply.model, "gpt-5.6-terra-observed");
    assert.equal(reply.serviceTier, "priority");
  }
});

test("a model-selected follow-up remains authoritative instead of becoming a generic menu", async () => {
  const question = {
    question: "Which room are you measuring?",
    answers: ["Kitchen", "Bedroom"],
  };
  for (const mode of ["text", "voice"]) {
    const overview =
      mode === "text"
        ? "Let's start with your room."
        : `Let's start with your room. ${question.question}`;
    const app = setup([
      events(
        terminal("completed", tokens(20, 5), [
          {
            type: "function_call",
            name: "ask_question",
            call_id: "chosen-question",
            arguments: JSON.stringify({
              productIds: [],
              message: "Let's start with your room.",
              ...question,
            }),
          },
        ]),
      ),
    ]);
    const reply = plain(await app.run(undefined, { mode }));
    assert.deepEqual(reply.questionPresentation, {
      callId: "chosen-question",
      ...question,
    });
    assert.equal(reply.text, overview);
    assert.equal(app.requests.length, 1);
    assert.deepEqual(
      app.records.map((entry) => entry.status),
      ["pending", "completed"],
    );
    assert.equal(app.records.at(-1).totalTokens, 25);
    assert.doesNotMatch(
      JSON.stringify(reply),
      /next-actions-|What would you like to do next/,
    );
  }
});

test("failed, cancelled and empty replies cannot turn into successful next-action menus", async (t) => {
  for (const mode of ["text", "voice"]) {
    for (const outcome of ["failed", "incomplete", "empty", "cancelled"]) {
      await t.test(`${mode}: ${outcome}`, async () => {
        const app = setup([
          events(
            outcome === "empty"
              ? terminal("completed", tokens(10, 0), [])
              : terminal(outcome === "cancelled" ? "completed" : outcome),
          ),
        ]);
        let reply;
        await assert.rejects(
          async () => {
            reply = await app.run(
              async (usage) => {
                app.records.push(plain(usage));
                if (outcome === "cancelled" && usage.status === "completed")
                  app.controller.abort();
              },
              { mode },
            );
          },
          outcome === "cancelled"
            ? { name: "AbortError" }
            : outcome === "empty"
              ? /empty reply/
              : /did not complete/,
        );
        assert.equal(reply, undefined);
        assert.equal(app.requests.length, 1);
        assert.equal(app.records.length, 2);
        assert.equal(
          app.records.at(-1).status,
          outcome === "empty" || outcome === "cancelled"
            ? "completed"
            : outcome,
        );
      });
    }
  }
});

test("an invalid saved-question resume records its bounded repair without inventing a replacement menu", async () => {
  const resumeQuestion = {
    type: "question",
    version: 1,
    invocationId: "saved-question",
    question: "Which room are you measuring?",
    answers: ["Kitchen", "Bedroom"],
  };
  const app = setup([events(terminal()), events(terminal())]);
  await assert.rejects(
    app.run(undefined, { mode: "voice", resumeQuestion }),
    /did not finish with a valid answer request/,
  );
  assert.equal(app.requests.length, 2);
  assert.deepEqual(
    app.records.map((entry) => entry.status),
    ["pending", "completed", "pending", "completed"],
  );
  assert.equal(
    app.records
      .filter((entry) => entry.status === "completed")
      .reduce((sum, entry) => sum + entry.totalTokens, 0),
    30,
  );
  assert.match(
    JSON.stringify(app.requests[1][0].input),
    /Resume only the saved unanswered question/,
  );
});

test("unreadable PDP guides preserve usage while the model chooses a supported next step", async () => {
  const app = setup([
    events(
      terminal("completed", tokens(20, 5), [
        {
          type: "function_call",
          name: "get_product_guides",
          call_id: "unavailable-guide",
          arguments: JSON.stringify({
            productPath: "/products/blind",
            kinds: ["measuring"],
            refresh: false,
            library: null,
            documentMode: "original",
          }),
        },
      ]),
    ),
    events(
      terminal("completed", tokens(30, 7), [
        {
          type: "function_call",
          name: "ask_question",
          call_id: "supported-next-step",
          arguments: JSON.stringify({
            productIds: [],
            message: "I couldn't read this product's measuring guide.",
            question: "Would you like another product?",
            answers: ["Explore products", "Find my style"],
          }),
        },
      ]),
    ),
  ]);
  const reply = plain(
    await app.run(undefined, {
      mode: "voice",
      origin: "https://shop.example",
      execute: async () => ({
        status: "unavailable",
        productPath: "/products/blind",
        guides: [],
      }),
    }),
  );
  assert.equal(reply.questionPresentation.callId, "supported-next-step");
  assert.deepEqual(reply.questionPresentation.answers, [
    "Explore products",
    "Find my style",
  ]);
  assert.equal(app.requests.length, 2);
  assert.equal(
    app.records
      .filter((entry) => entry.status === "completed")
      .reduce((sum, entry) => sum + entry.totalTokens, 0),
    62,
  );
  const output = app.requests[1][0].input.find(
    (entry) =>
      entry.call_id === "unavailable-guide" &&
      entry.type === "function_call_output",
  );
  assert.equal(JSON.parse(output.output).documentStatus, "unavailable");
  assert.match(JSON.parse(output.output).instruction, /Try discover_guides/);
});

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: 'export * from "./admin/guides/summary.server.ts"; export * from "./admin/guides/summarizer.server.ts";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  plugins: [{
    name: "mock-guide-provider",
    setup(builder) {
      builder.onResolve({ filter: /^openai$/ }, ({ path }) => ({ path, namespace: "guide-test" }));
      builder.onResolve({ filter: /\/conversations\/availability\.server$/ }, ({ path }) => ({ path, namespace: "guide-test" }));
      builder.onLoad({ filter: /.*/, namespace: "guide-test" }, ({ path }) => ({
        contents: path === "openai"
          ? "export default class OpenAI {constructor(options){mock.options=options;this.responses={create:(...args)=>mock.create(...args)}}}"
          : 'export const PRIMARY_TEXT_MODEL = "configured-terra"; export const TEXT_SERVICE_TIER = "default";',
      }));
    },
  }],
});

const plain = (value) => JSON.parse(JSON.stringify(value));
const file = {
  type: "input_file",
  filename: "private-context-does-not-propagate.pdf",
  file_data: "data:application/pdf;base64,JVBERi0xLjc=",
  detail: "high",
};
const summary = {
  document: "Measuring for Roman blinds",
  branches: [{
    appliesTo: "Roman blind in a standard recess",
    pages: [2, 3],
    steps: ["Use a metal tape.", "Measure wall to wall at the top, middle and bottom.", "Use the smallest measurement."],
  }],
  limitations: ["The guide does not cover bay windows."],
};
const successfulResponse = {
  status: "completed",
  model: "provider-terra-snapshot",
  service_tier: "default",
  output_text: JSON.stringify(summary),
  usage: {
    input_tokens: 600,
    input_tokens_details: { cached_tokens: 100 },
    output_tokens: 200,
    total_tokens: 800,
  },
};

function setup(create = async () => successfulResponse) {
  const module = { exports: {} };
  const calls = [];
  const mock = {
    create: (...args) => {
      calls.push(args);
      return create(...args);
    },
  };
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, require, mock, AbortSignal,
  });
  return { api: module.exports, calls, mock };
}

test("a guide summary makes one bounded provider request using only the PDF", async () => {
  const { api, calls, mock } = setup();
  const usage = [];
  const signal = new AbortController().signal;
  const result = await api.summarizeGuidePdf(file, signal, (event) => usage.push(event));
  assert.deepEqual(plain(result), { summary, model: "provider-terra-snapshot" });
  assert.equal(calls.length, 1);
  const [[request, options]] = calls;
  assert.deepEqual(plain(request.input), [{
    role: "user",
    content: [{ ...file, filename: "guide.pdf" }],
  }]);
  assert.equal(request.model, "configured-terra");
  assert.equal(request.service_tier, "default");
  assert.equal(request.store, false);
  assert.equal(request.text.format.strict, true);
  assert.equal(mock.options.maxRetries, 0);
  assert.equal(mock.options.timeout, 30_000);
  assert.equal(options.signal.aborted, false);
  assert.deepEqual(usage.map(({ status }) => status), ["pending", "completed"]);
  assert.equal(usage[0].id, usage[1].id);
  assert.equal(usage[1].cachedInputTokens, 100);
});

test("response usage remains recorded when summary generation cannot yield a saved result", async () => {
  const badResponses = [
    { response: { ...successfulResponse, output_text: "private provider text" }, status: "completed" },
    { response: { ...successfulResponse, status: "incomplete" }, status: "incomplete" },
  ];
  for (const { response, status } of badResponses) {
    const { api, calls } = setup(async () => response);
    const usage = [];
    await assert.rejects(
      api.summarizeGuidePdf(file, new AbortController().signal, (event) => usage.push(event)),
      { message: /^Invalid PDF guide summary output\.$|^PDF guide summary did not complete\.$/ },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(usage.map((event) => event.status), ["pending", status]);
    assert.equal(usage[1].totalTokens, 800);
  }
});

test("guide summary cancellation aborts the provider request without a retry", async () => {
  const controller = new AbortController();
  let started;
  const requestStarted = new Promise((resolve) => { started = resolve; });
  const { api, calls } = setup(async (_request, { signal }) => {
    started();
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const usage = [];
  const completion = api.summarizeGuidePdf(file, controller.signal, (event) => usage.push(event));
  await requestStarted;
  controller.abort(new Error("Cancelled by caller"));
  await assert.rejects(completion, /Cancelled by caller/);
  assert.equal(calls.length, 1);
  assert.deepEqual(usage.map(({ status }) => status), ["pending", "failed"]);
});

test("the stored summary codec rejects extra fields, invalid pages and oversize notes", () => {
  const { api } = setup();
  assert.deepEqual(plain(api.parseGuideSummary(summary)), summary);
  const bad = [
    { ...summary, shopperReadings: "private data" },
    { ...summary, branches: [{ ...summary.branches[0], pages: [0] }] },
    { ...summary, branches: [{ ...summary.branches[0], steps: [] }] },
    { ...summary, branches: [{ ...summary.branches[0], steps: [" ".repeat(30)] }] },
    { ...summary, branches: [
      ...Array.from({ length: 8 }, () => ({
        ...summary.branches[0],
        steps: Array.from({ length: 5 }, () => "m".repeat(250)),
      })),
    ] },
  ];
  for (const value of bad) assert.throws(() => api.parseGuideSummary(value), /PDF guide/);
});

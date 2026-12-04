import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { parse } from "parse5";

const root = new URL("../../", import.meta.url);
const origin = "https://shopify-single-dev.hdecom.com";
const productPath = "/products/duoshade-cordless-terrazzo-sandstone-thermal-blind";
const snapshot = new URL("fixtures/sandstone-guide-summaries.json", import.meta.url);
const receiptName = "sandstone-guide-fixture.json";
const fixtureName = "sandstone-ireland-pinned-summaries";

function receiptPath(suite) {
  assert.match(suite ?? "", /^\d{8}-serial-\d{6}$/u, "Use a fresh browser suite ID");
  return new URL(`.agents/roman-browser-e2e/${suite}/${receiptName}`, root);
}

export async function readSandstoneGuideFixtureReceipt(suite) {
  const file = receiptPath(suite);
  let receipt;
  try {
    receipt = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`Missing or unreadable ${receiptName}. Run node dev/testing/sandstone-guide-fixture.mjs --suite ${suite} before launching F.`, { cause: error });
  }
  assert.equal(receipt.fixture, fixtureName);
  assert.equal(receipt.suite, suite);
  assert.equal(receipt.productPath, productPath);
  assert.equal(receipt.scope, "advisor_context_only");
  assert.equal(receipt.liveVerification, false);
  assert.equal(receipt.modelCalled, false);
  const pinned = JSON.parse(await readFile(snapshot, "utf8"));
  assert.deepEqual(receipt.documents, documentReceipts(pinned));
  assert.deepEqual(receipt.checks, {
    frontToHandleMm: 50,
    click2GoInstallation: "documented",
    exactClick2GoMinimumDepth: "not_established",
  });
  return receipt;
}

function documentReceipts(pinned) {
  return pinned.map(({ kind, url, sha256, formatVersion, model, summarizedAt }) =>
    ({ kind, url, sha256, formatVersion, model, summarizedAt, evidence: "condensed_pdf" }));
}

export async function checkSandstoneGuideFixture(suite = null) {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { createGuideTurn } from "./admin/conversations/guide-turn.server.ts";
        export { bindProductGuideSources } from "./admin/guides/storefront-source.server.ts";
        export { GUIDE_SUMMARY_FORMAT_VERSION, parseGuideSummary } from "./admin/guides/summary.server.ts";
      `,
      resolveDir: fileURLToPath(root),
    },
    bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports,
  );
  const { bindProductGuideSources, createGuideTurn, GUIDE_SUMMARY_FORMAT_VERSION, parseGuideSummary } = module.exports;
  const pinned = JSON.parse(await readFile(snapshot, "utf8"));
  assert.deepEqual(pinned.map(({ kind }) => kind), ["measuring", "fitting"]);
  const expiresAt = Date.now() + 60_000;
  const summaries = new Map(pinned.map(({ url, sha256, summary, formatVersion }) => {
    assert.equal(formatVersion, GUIDE_SUMMARY_FORMAT_VERSION);
    assert.match(sha256, /^[\da-f]{64}$/u);
    return [url, { url, sha256, summary: parseGuideSummary(summary), expiresAt }];
  }));

  // Public documents from the indexed Ireland PDP, bound to a synthetic page.
  // The canonical binder still decides which exact product/URL pairs qualify.
  const sections = pinned.map(({ kind, url }) => `<section>
    <h2 id="${kind}">${kind === "measuring" ? "Measuring Guide" : "Easy Fitting Guide"}</h2>
    <div role="region" aria-labelledby="${kind}"><a href="${url}">Download Guide</a></div>
  </section>`).join("");
  const document = parse(`<!doctype html><body class="template-product"><app-provider><main id="main">
    <main-product update-url="true" product-url="${productPath}">${sections}</main-product>
  </main></app-provider></body>`);
  const candidate = { status: "found", productPath, guides: pinned.map(({ kind, url }) => ({ kind, url })) };
  const wrong = bindProductGuideSources(document, origin, {
    ...candidate, guides: [{ kind: "measuring", url: new URL("/cdn/shop/files/wrong.pdf?v=1", origin).href }],
  });
  assert.equal(wrong.status, "unavailable");
  assert.deepEqual(wrong.guides, []);

  let discoveries = 0;
  let lookupCount = 0;
  const signal = AbortSignal.timeout(10_000);
  const turn = createGuideTurn({
    signal,
    storefrontOrigin: origin,
    trackTool: (_name, action) => action(),
    execute: async (_id, name, params) => {
      assert.equal(name, "get_product_guides");
      assert.equal(params.productPath, productPath);
      discoveries++;
      return bindProductGuideSources(document, origin, candidate);
    },
    guideReuse: {
      summaries: {
        async lookup(urls) {
          lookupCount++;
          assert.deepEqual(urls, [...summaries.keys()]);
          return new Map(urls.map(url => [url, summaries.get(url)]));
        },
        async read() { throw new Error("This fixture must use its pinned summaries without downloading a PDF."); },
      },
      read() {},
      clear() {},
    },
  });
  const { output } = await turn.read({
    call_id: "g38-sandstone-fixture",
    name: "get_product_guides",
    arguments: JSON.stringify({
      productPath, kinds: ["measuring", "fitting"], refresh: false, library: null, documentMode: "available",
    }),
  });
  assert.equal(output.status, "found");
  assert.equal(output.originalsAttached, false);
  assert.equal(discoveries, 1);
  assert.equal(lookupCount, 1);
  assert.deepEqual(output.guides.map(({ kind, url, evidence }) => ({ kind, url, evidence })),
    candidate.guides.map(guide => ({ ...guide, evidence: "condensed_pdf" })));

  const context = turn.context();
  assert.equal(context.carriesSummaries, true);
  const summaryInput = context.input.filter(({ role, content }) =>
    role === "user" && typeof content === "string" &&
    content.startsWith("Document summaries from verified guide PDFs."),
  );
  assert.equal(summaryInput.length, 1);
  const content = summaryInput[0].content;
  const injected = JSON.parse(content.slice(content.indexOf("\n") + 1));
  assert.deepEqual(injected, {
    productPath,
    summaries: [...summaries.values()].map(({ url, summary }) => ({ url, ...summary })),
  });
  assert.ok(injected.summaries[0].branches.some(({ appliesTo, steps }) =>
    /^Recess fitting:/u.test(appliesTo) && steps.some(step => /50\s*mm/iu.test(step) && /handle.*front of the recess/iu.test(step))),
  "The measuring summary must carry the 50 mm front-to-handle check");
  assert.ok(injected.summaries[1].branches.some(({ appliesTo, steps }) =>
    /^Click2Go rail upgrade:/u.test(appliesTo) && steps.some(step => /top of the recess/iu.test(step))),
  "The fitting summary must carry the Click2Go installation steps");

  return {
    fixture: fixtureName,
    suite,
    productPath,
    scope: "advisor_context_only",
    liveVerification: false,
    modelCalled: false,
    documents: documentReceipts(pinned),
    checks: {
      frontToHandleMm: 50,
      click2GoInstallation: "documented",
      // Neither document establishes the exact hardware minimum; this is not a fit verdict.
      exactClick2GoMinimumDepth: "not_established",
    },
  };
}

async function main() {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || args.length === 2 && args[0] === "--suite",
    "Usage: node dev/testing/sandstone-guide-fixture.mjs [--suite <id>]");
  const suite = args[1];
  const file = suite === undefined ? undefined : receiptPath(suite);
  const receipt = await checkSandstoneGuideFixture(suite);
  if (file) await writeFile(file, JSON.stringify(receipt, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  console.log(JSON.stringify(receipt));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

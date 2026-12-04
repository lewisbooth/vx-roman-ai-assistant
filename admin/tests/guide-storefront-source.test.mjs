import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["admin/guides/storefront-source.server.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [{
    name: "mock-guide-catalog-transports",
    setup(builder) {
      builder.onLoad({ filter: /public-https\.server\.ts$/ }, () => ({
        contents: `
          export class PublicHttpsResponseError extends Error {
            constructor(status) {
              super("HTTP " + status);
              this.status = status;
            }
          }
          export async function readPublicHttpsBody(url, options) {
            const result = await mock.read(url, options);
            if (typeof result === "number") throw new PublicHttpsResponseError(result);
            return result;
          }
          export const raceAbort = promise => promise;
        `,
      }));
    },
  }],
});

const origin = "https://shopify-single-dev.hdecom.com";
const libraryTitle = "Measuring blinds";
const libraryBody = `
  <table><tr><td><h2>Roller</h2></td><td><h2>Roman</h2></td></tr>
  <tr><td><p>Use a metal tape.</p><a href="/cdn/shop/files/roller.pdf">Roller PDF</a></td>
  <td><p>Check the depth.</p><a href="https://example.org/foreign.pdf">Third-party PDF</a></td></tr></table>
  <script>hidden script text</script>
  <p hidden>hidden instructions</p>
  <p>Read attachment instructions separately.</p>
`;
const pageResponse = (page = {}) => ({
  page: {
    handle: "measuring-blinds",
    title: libraryTitle,
    body: libraryBody,
    ...page,
  },
});

function setup({ html = () => 403, query = () => pageResponse(), method = "readStorefrontGuideLibrary" } = {}) {
  const module = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: createRequire(import.meta.url),
    AbortSignal,
    Buffer,
    URL,
    mock: {
      async read(url, options) {
        if (options.contentType === "text/html") return html(url);
        assert.equal(options.contentType, "application/json");
        return Buffer.from(JSON.stringify({ data: await query(url, JSON.parse(options.json)) }));
      },
    },
  });
  return module.exports[method];
}

test("only a server-observed product page denial marks an unavailable guide source", async () => {
  const productPath = "/products/synthetic-roller";
  const candidate = {
    status: "found", productPath,
    guides: [{ kind: "measuring", url: origin + "/cdn/shop/files/roller.pdf" }],
  };
  const signal = new AbortController().signal;
  for (const status of [403, 429]) {
    const read = setup({
      method: "verifyProductGuideDiscovery",
      html: (url) => {
        assert.equal(url.pathname, productPath);
        return status;
      },
    });
    const result = await read(candidate, origin, signal);
    assert.equal(result.status, "unavailable");
    assert.equal(result.guideSourceUnavailable, status === 403 ? true : undefined);
    assert.equal(result.guides.length, 0);
  }
  const noLinks = setup({
    method: "verifyProductGuideDiscovery",
    html: () => assert.fail("An ordinary no-link result needs no verification request"),
  });
  const result = await noLinks({ ...candidate, status: "unavailable", guides: [] }, origin, signal);
  assert.equal(result.guideSourceUnavailable, undefined);
});

test("published Pages data recovers denied guide HTML using the existing library parser", async () => {
  const signal = new AbortController().signal;
  const htmlRead = setup({
    html: () => Buffer.from(`<main id="main"><div id="shopify__main" class="shopify-section">
      <h1>${libraryTitle}</h1><div class="rte">${libraryBody}</div></div></main>`),
    query: () => assert.fail("Verified HTML must remain the primary source"),
  });
  const apiRead = setup({
    html: (url) => {
      assert.equal(url.href, origin + "/pages/measuring-blinds");
      return 403;
    },
    query: async (source, { query, variables }) => {
      assert.equal(source.href, origin + "/api/2026-07/graphql.json");
      assert.match(query, /page\(handle: \$handle\)/);
      assert.equal(JSON.stringify(variables), '{"handle":"measuring-blinds"}');
      return pageResponse();
    },
  });

  const html = await htmlRead("blinds", origin, signal);
  const fallback = await apiRead("blinds", origin, signal);
  assert.equal(JSON.stringify(fallback), JSON.stringify(html));
  assert.deepEqual(Array.from(fallback.guides, (guide) => guide.url), [origin + "/cdn/shop/files/roller.pdf"]);
  assert.doesNotMatch(JSON.stringify(fallback.sections), /hidden script text|hidden instructions/);
});

test("a substituted handle, missing page or unusable body cannot create guide evidence", async () => {
  const signal = new AbortController().signal;
  for (const result of [null, {page: null}, pageResponse({ handle: "measuring-curtains" }),
    pageResponse({ body: "<script>deceptive text</script>" }), pageResponse({ title: false })]) {
    const read = setup({ query: async () => result });
    await assert.rejects(read("blinds", origin, signal));
  }
});

test("the curtains library reads only its own exact published handle", async () => {
  const read = setup({
    html: (url) => {
      assert.equal(url.pathname, "/pages/measuring-curtains");
      return 403;
    },
    query: (_url, { variables }) => {
      assert.equal(variables.handle, "measuring-curtains");
      return pageResponse({ handle: variables.handle, title: "Measuring curtains" });
    },
  });
  const result = await read("curtains", origin, new AbortController().signal);
  assert.equal(result.pagePath, "/pages/measuring-curtains");
  assert.equal(result.title, "Measuring curtains");
});

test("ambiguity, throttling and caller cancellation do not start another fetch", async () => {
  const query = () => assert.fail("Only an HTML access denial should trigger fallback");
  const malformed = setup({ html: () => Buffer.from("<main id=main></main>"), query });
  await assert.rejects(malformed("blinds", origin, new AbortController().signal), /unavailable or ambiguous/);
  const throttled = setup({ html: () => 429, query });
  await assert.rejects(throttled("blinds", origin, new AbortController().signal), /HTTP 429/);

  const stop = new AbortController();
  const cancelled = setup({
    html: () => {
      stop.abort(new Error("caller cancelled"));
      return 403;
    },
    query,
  });
  await assert.rejects(cancelled("blinds", origin, stop.signal), /caller cancelled/);
});

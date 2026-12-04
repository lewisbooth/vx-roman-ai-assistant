import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
  entryPoints: ["admin/routes/app.conversations.$id.tsx"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
  external: [
    "../auth.server",
    "../db.server",
    "../insights/repository.server",
    "../visualizations/repository.server",
  ],
  loader: { ".css": "empty" },
});
const require = createRequire(import.meta.url);
const {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} = require("react-router");
const shop = "hd-dev-single.myshopify.com";
const id = "78b1ba71-5a92-40ef-a9db-768a0c96a2e0";
const url = "https://roman.example/app/conversations/" + id;

function detailRoute(authenticateMerchantAdmin, getConversationInspection, gallery = {}) {
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    (path) => {
      if (path === "../auth.server") return { authenticateMerchantAdmin };
      if (path === "../insights/repository.server")
        return { getConversationInspection };
      if (path === "../db.server")
        return { conversation: { findFirst: gallery.findConversation } };
      if (path === "../visualizations/repository.server") return gallery;
      return require(path);
    },
    module,
    module.exports,
  );
  return {
    id: "detail",
    path: "/app/conversations/:id",
    Component: module.exports.default,
    loader: module.exports.loader,
    action: module.exports.action,
  };
}

test("detail authenticates before validating each independent page and rejects invalid requests without reading data", async () => {
  const denied = new Response(null, { status: 401 });
  const unauthenticated = detailRoute(
    () => {
      throw denied;
    },
    () => assert.fail("unexpected inspection read"),
  );
  await assert.rejects(
    unauthenticated.loader({
      request: new Request(url + "?model=-1"),
      params: { id },
    }),
    (error) => error === denied,
  );
  const authenticated = detailRoute(
    () => ({ session: { shop } }),
    () => assert.fail("unexpected inspection read"),
  );
  for (const query of [
    "tools=1&tools=2",
    "images=0",
    "transcript=1.5",
    "voice=9999999999999",
    "model=",
  ]) {
    await assert.rejects(
      authenticated.loader({
        request: new Request(url + "?" + query),
        params: { id },
      }),
      (error) =>
        error instanceof Response &&
        error.status === 400 &&
        error.headers.get("Cache-Control") === "no-store",
    );
  }
});

test("detail forwards merchant pages to the repository and renders links preserving the other controls", async () => {
  const request = new Request(
    url + "?host=embed&tools=2&model=3&voice=4&images=5",
  );
  const pages = { transcript: 1, tools: 2, model: 3, voice: 4, images: 5 };
  const route = detailRoute(
    () => ({ session: { shop } }),
    (merchant, conversationId, requested) => {
      assert.equal(merchant, shop);
      assert.equal(conversationId, id);
      assert.deepEqual(requested, { tools: 2, model: 3, voice: 4, images: 5 });
      return {
        galleryLinked: true,
        conversation: {
          id,
          origin: "https://" + shop,
          status: "active",
          turnCount: 0,
          voiceSessions: 0,
          createdAt: "2026-12-03",
          updatedAt: "2026-12-03",
        },
        usage: {
          inputTokens: null,
          cachedInputTokens: null,
          cacheWriteInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: null,
          voiceSeconds: null,
          modelCalls: 0,
          reportedModelCalls: 0,
          voiceSessions: 0,
          reportedVoiceSessions: 0,
        },
        cost: {
          modelUsd: null,
          voiceUsd: null,
          imageUsd: null,
          totalUsd: null,
          pricedModelCalls: 0,
          unpricedModelCalls: 0,
          pricedVoiceSessions: 0,
          unpricedVoiceSessions: 0,
          pricedImageAttempts: 0,
          unpricedImageAttempts: 0,
          estimatedImageAttempts: 0,
        },
        messages: [],
        tools: [],
        modelUsage: [],
        voiceSessions: [],
        imageAttempts: [],
        windows: [],
        visualizations: [],
        pages: Object.fromEntries(
          Object.entries(pages).map(([section, page]) => [
            section,
            { page, next: page + 1 },
          ]),
        ),
      };
    },
  );
  const handler = createStaticHandler([route]);
  const context = await handler.query(request);
  assert.equal(context.errors, null);
  assert.equal(context.loaderHeaders.detail.get("Cache-Control"), "no-store");
  const router = createStaticRouter(handler.dataRoutes, context);
  const html = renderToStaticMarkup(
    createElement(StaticRouterProvider, { router, context, hydrate: false }),
  );
  const document = JSDOM.fragment(html);
  assert.equal(document.querySelector('input[value="review-gallery-media"]')?.name, "intent");
  assert.equal(document.querySelector('input[value="delete-gallery-media"]'), null);
  for (const [section, page] of Object.entries(pages)) {
    const links = [...document.querySelectorAll("#" + section + " nav a")];
    assert.deepEqual(
      links.map((link) => link.textContent),
      page === 1 ? ["Next"] : ["Previous", "Next"],
    );
    for (const link of links) {
      const target = link.textContent === "Next" ? page + 1 : page - 1;
      const expected = new URL(request.url);
      if (target === 1) expected.searchParams.delete(section);
      else expected.searchParams.set(section, String(target));
      expected.hash = section;
      assert.equal(
        new URL(link.getAttribute("href"), request.url).href,
        expected.href,
      );
    }
  }
});

test("Gallery removal authenticates independently and requires an explicit confirmed POST", async () => {
  function request(form, method = "POST") {
    return {
      request: new Request(url, {
        method,
        body: form ? new URLSearchParams(form) : undefined,
      }),
      params: { id },
    };
  }
  const denied = new Response(null, { status: 401 });
  const unauthorized = detailRoute(() => { throw denied; }, null);
  await assert.rejects(
    unauthorized.action(request({ intent: "delete-gallery-media", confirmation: "delete-all" })),
    (error) => error === denied,
  );
  const authenticated = detailRoute(() => ({ session: { shop } }), null, {
    findConversation: () => assert.fail("unexpected database lookup"),
  });
  await assert.rejects(
    authenticated.action(request(null, "DELETE")),
    (error) => error.status === 405 && error.headers.get("Allow") === "POST",
  );
  await assert.rejects(
    authenticated.action(request({ intent: "delete-gallery-media" })),
    (error) => error.status === 400,
  );
});

test("Gallery removal derives its target from the inspected conversation and authenticated shop", async () => {
  const ownerId = "owned-gallery";
  let linked = null;
  const calls = [];
  const route = detailRoute(() => ({ session: { shop } }), null, {
    findConversation(query) {
      assert.deepEqual(query.where, { id, shop, galleryOwner: { shop } });
      return linked;
    },
    inspectGalleryMediaErasure(owner) {
      calls.push(["inspect", owner]);
      return { uploads: 2, previews: 1 };
    },
    eraseGalleryMedia(owner) {
      calls.push(["erase", owner]);
      return { uploads: 0, previews: 1 };
    },
  });
  const request = (intent) => ({
    request: new Request(url, {
      method: "POST",
      body: new URLSearchParams({ intent, confirmation: "delete-all", ownerId: "other-gallery" }),
    }),
    params: { id },
  });
  await assert.rejects(
    route.action(request("delete-gallery-media")),
    (error) => error.status === 404,
  );
  assert.deepEqual(calls, []);
  linked = { galleryOwnerId: ownerId };
  const review = await route.action(request("review-gallery-media"));
  assert.deepEqual(review.data, { reviewing: true, uploads: 2, previews: 1 });
  const erase = await route.action(request("delete-gallery-media"));
  assert.deepEqual(erase.data, { reviewing: false, uploads: 0, previews: 1 });
  assert.deepEqual(calls, [["inspect", ownerId], ["erase", ownerId]]);
});

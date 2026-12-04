import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import { cwd } from "node:process";
import { setImmediate as nextTick } from "node:timers/promises";
import { build } from "esbuild";

const bundle = await build({ stdin: { contents: "export {createGalleryClient} from './frontend/src/visualizations/client'", resolveDir: cwd() }, bundle: true, write: false, format: "cjs", platform: "browser" });
const ownerId = randomUUID();
const credential = { ownerId, token: "x".repeat(43), apiBaseUrl: "https://roman.example/api/gallery" };
const photoId = randomUUID();
const photo = { id: photoId, title: "Kitchen", revision: 1, width: 1024, height: 1024, createdAt: "2026-10-06T12:00:00Z" };
const gallery = { enabled: true, liveWindowIds: [photoId], liveVisualizationIds: [], visualizationInventoryComplete: true, windows: [photo], visualizations: [], nextWindowsCursor: null, nextVisualizationsCursor: null };
function setup(t, respond) {
  const calls = [];
  const storage = new Map([["roman-gallery-v1", JSON.stringify(credential)]]);
  let conversation = { id: randomUUID() };
  let prepared = 0;
  let contextRefreshes = 0;
  const timers = new Map();
  let nextTimer = 0;
  const module = { exports: {} };
  const ctx = { module, exports: module.exports, AbortController, AbortSignal, URL, URLSearchParams, crypto: { randomUUID }, FormData, XMLHttpRequest: class {}, navigator: {}, document: { hidden: false, addEventListener() {}, removeEventListener() {} }, localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) }, location: { origin: "https://shopify-single-dev.hdecom.com" }, fetch: async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/apps/roman/gallery")) return Response.json({ credential, gallery });
    if (url.endsWith("/link")) return Response.json({ conversationId: conversation?.id });
    return respond(url, init, calls);
  }, window: {
    clearTimeout(id) { timers.delete(id); },
    setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
  } };
  runInNewContext(bundle.outputFiles[0].text, ctx);
  const client = module.exports.createGalleryClient({ getSnapshot: () => ({ conversation }), ensureMediaConversation: async () => ({ conversationId: conversation.id, conversationToken: "c".repeat(43) }), refreshMediaContext: async () => { contextRefreshes++; }, prepareVisualizationProduct: async (path) => { prepared++; return { productPath: path, references: [{ url: "https://cdn.shopify.com/s/files/1/files/blind.jpg", role: "unknown", alt: "Blind" }] }; } });
  t.after(() => client.dispose());
  return { client, calls, storage, end: () => { conversation = null; }, prepared: () => prepared, contextRefreshes: () => contextRefreshes, async poll() {
    assert.equal(timers.size, 1);
    const [id, callback] = timers.entries().next().value;
    timers.delete(id);
    callback();
    await nextTick();
  } };
}
test("Gallery capability survives End Chat and reads independently", async (t) => {
  const { client, calls, storage, end } = setup(t, async () => Response.json(gallery));
  await client.restore();
  await Promise.all([client.link(), client.link()]);
  end();
  await client.refresh();
  assert.equal(client.getSnapshot().windows[0].id, photoId);
  assert.equal(JSON.parse(storage.get("roman-gallery-v1")).ownerId, ownerId);
  assert.equal(calls.filter((call) => call.url.endsWith("/link")).length, 1);
  assert.equal(calls.at(-1).init.headers.Authorization, `Bearer ${"x".repeat(43)}`);
  assert.ok(!calls.at(-1).url.includes("token"));
});
test("opening and refreshing Gallery without a chat only reads the shopper's gallery", async (t) => {
  const { client, calls, end } = setup(t, async () => Response.json(gallery));
  end();
  await client.restore();
  await client.refresh();
  assert.deepEqual(calls.map(({ url }) => new URL(url, "https://shopify-single-dev.hdecom.com").pathname), [
    "/apps/roman/gallery",
    `/api/gallery/${ownerId}/list`,
  ]);
  assert.equal(client.getSnapshot().windows[0].id, photoId);
});
test("forget closes Gallery access and clears the stored credential after a confirmed response", async (t) => {
  const { client, calls, storage } = setup(t, async () => Response.json({ closed: true }));
  await client.restore();
  assert.equal(client.getSnapshot().hasAccess, true);
  await client.forget();
  assert.match(calls.at(-1).url, /\/forget$/);
  assert.equal(storage.has("roman-gallery-v1"), false);
  assert.equal(client.getSnapshot().hasAccess, false);
  assert.equal(client.getSnapshot().windows.length, 0);
});
test("a verified closed Gallery clears cached metadata on the next authorized read", async (t) => {
  const { client, storage } = setup(t, async () => Response.json({ error: { code: "gallery_closed", message: "This Gallery was closed." } }, { status: 410 }));
  await client.restore();
  await assert.rejects(client.refresh(), { message: "This Gallery was closed." });
  assert.equal(storage.has("roman-gallery-v1"), false);
  assert.equal(client.getSnapshot().windows.length, 0);
});
test("a closed linked chat does not remove the independent Gallery credential", async (t) => {
  const { client, storage } = setup(t, async () => Response.json({ error: { code: "gone", message: "Please start a new chat." } }, { status: 410 }));
  await client.restore();
  const selected = client.getSnapshot().windows[0];
  await assert.rejects(client.select(selected), { message: "Please start a new chat." });
  assert.equal(JSON.parse(storage.get("roman-gallery-v1")).ownerId, ownerId);
  assert.equal(client.getSnapshot().hasAccess, true);
});
test("A lost start acknowledgement recovers the exact request without another paid start", async (t) => {
  const id = randomUUID();
  const requestId = randomUUID();
  const job = { id, windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "generating", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: photo.createdAt, completedAt: null, error: null, resultAvailable: false };
  let starts = 0;
  const { client, contextRefreshes } = setup(t, async (url, init) => {
    if (url.endsWith("/start")) { starts++; throw new TypeError("Lost acknowledgement"); }
    assert.ok(url.endsWith(`/request-status?requestId=${requestId}`));
    return Response.json({ job });
  });
  const result = await client.start(photo, job.productPath, requestId);
  assert.equal(result.id, id);
  assert.equal(starts, 1);
  assert.equal((await client.recoverStart(requestId)).id, id);
  assert.equal(starts, 1);
  assert.equal(contextRefreshes(), 2, "Both accepted and recovered jobs refresh their durable inline event");
});

test("an incomplete visualization inventory retains historical receipts until exact lookup confirms deletion", async (t) => {
  const historical = { id: randomUUID(), windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "unknown", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: null, completedAt: null, error: null, resultAvailable: false };
  const failed = { ...historical, id: randomUUID(), status: "failed" };
  const retained = { ...historical, id: randomUUID(), status: "completed", resultAvailable: true };
  const initial = { ...gallery, liveVisualizationIds: [retained.id], visualizations: [historical, failed, retained], visualizationInventoryComplete: false };
  let queried = 0;
  let deleted = false;
  const { client } = setup(t, async (url, init) => {
    if (url.endsWith("/references")) {
      queried++;
      const requested = JSON.parse(init.body).jobIds;
      assert.deepEqual(new Set(requested), new Set([historical.id, failed.id]));
      return Response.json({ windows: [], visualizations: deleted ? [failed] : [historical, failed] });
    }
    if (url.includes("/list")) return Response.json({ ...initial, visualizations: [retained] });
    throw new Error("Unexpected gallery request");
  });
  await client.restore();
  await client.loadReferences([{ type: "media", kind: "visualization", jobId: historical.id }, { type: "media", kind: "visualization", jobId: failed.id }]);
  await client.refresh();
  assert.ok(queried >= 2);
  assert.deepEqual(new Set(client.getSnapshot().visualizations.map(({id}) => id)), new Set([retained.id, historical.id, failed.id]));
  deleted = true;
  await client.refresh();
  assert.deepEqual(new Set(client.getSnapshot().visualizations.map(({id}) => id)), new Set([failed.id, retained.id]));
});

test("an incomplete inventory cannot confirm a lost deletion acknowledgement", async (t) => {
  const item = { id: randomUUID(), windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "unknown", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: null, completedAt: null, error: null, resultAvailable: false };
  let stillPresent = true;
  const { client } = setup(t, async (url) => {
    if (url.endsWith("/delete-job")) throw new Error("Lost acknowledgement");
    if (url.endsWith("/references")) return Response.json({ windows: [], visualizations: stillPresent ? [item] : [] });
    assert.ok(url.endsWith("/list"));
    return Response.json({ ...gallery, visualizationInventoryComplete: false });
  });
  await assert.rejects(client.deleteVisualization(item), /Lost acknowledgement/);
  assert.equal(client.getSnapshot().visualizations[0].id, item.id);
  stillPresent = false;
  await client.deleteVisualization(item);
  assert.equal(client.getSnapshot().visualizations.length, 0);
});

test("an omitted inventory-completeness indicator cannot confirm a lost deletion", async (t) => {
  const job = { id: randomUUID(), windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "completed", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: photo.createdAt, completedAt: photo.createdAt, error: null, resultAvailable: true };
  const { client } = setup(t, async (url) => {
    if (url.endsWith("/delete-job")) throw new TypeError("Lost acknowledgement");
    return Response.json({ ...gallery, visualizationInventoryComplete: undefined });
  });
  await assert.rejects(client.deleteVisualization(job), /Lost acknowledgement/);
});

test("failed chat history never pushes an older retained product preview out of the client cache", async (t) => {
  const complete = { id: randomUUID(), windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "completed", width: 1024, height: 1024, createdAt: "2020-01-01T00:00:00Z", startedAt: null, completedAt: photo.createdAt, error: null, resultAvailable: true };
  const failed = Array.from({ length: 500 }, () => ({ ...complete, id: randomUUID(), status: "failed", createdAt: photo.createdAt, resultAvailable: false }));
  const byId = new Map(failed.map((item) => [item.id, item]));
  const { client } = setup(t, async (url, init) => {
    if (url.endsWith("/references")) {
      const { jobIds } = JSON.parse(init.body);
      assert.ok(jobIds.length <= 24);
      return Response.json({ windows: [], visualizations: jobIds.map((id) => byId.get(id)) });
    }
    if (url.includes("/product-visualizations?"))
      return Response.json({ productPath: complete.productPath, visualizations: [complete] });
    return Response.json({ ...gallery, liveVisualizationIds: [complete.id], visualizationInventoryComplete: false });
  });
  await client.loadReferences(failed.map(({id}) => ({ type: "media", kind: "visualization", jobId: id })));
  await client.loadProductVisualizations(complete.productPath);
  assert.ok(client.getSnapshot().visualizations.some(({id}) => id === complete.id));
  assert.ok(client.getSnapshot().visualizations.some(({id}) => id === failed[0].id));
});

test("A disabled Gallery reads pending jobs without starting product preparation", async (t) => {
  const job = { id: randomUUID(), windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "awaiting_product", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: null, completedAt: null, error: null, resultAvailable: false };
  const { client, calls, prepared } = setup(t, async () => Response.json({ ...gallery, enabled: false, liveVisualizationIds: [job.id], visualizations: [job] }));
  await client.refresh();
  for (let i = 0; i < 3; i++) await nextTick();
  assert.equal(client.getSnapshot().enabled, false);
  assert.equal(prepared(), 0);
  assert.equal(calls.filter((call) => call.url.endsWith("/claim")).length, 0);
});

test("Gallery polling reads only active media, then reconciles the full list on settlement", async (t) => {
  const pending = { id: randomUUID(), windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "generating", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: photo.createdAt, completedAt: null, error: null, resultAvailable: false };
  const finished = { ...pending, status: "completed", completedAt: photo.createdAt, resultAvailable: true };
  let settled = false;
  const { client, calls, poll } = setup(t, async (url, init) => {
    if (url.endsWith("/start")) return Response.json(pending);
    if (url.endsWith("/references")) {
      assert.deepEqual(JSON.parse(init.body), { windowIds: [], jobIds: [pending.id] });
      return Response.json({ windows: [], visualizations: [settled ? finished : pending] });
    }
    assert.ok(url.endsWith("/list"));
    return Response.json({ ...gallery, liveWindowIds: [], windows: [], liveVisualizationIds: [pending.id], visualizations: [finished] });
  });
  await client.start(photo, pending.productPath);
  await poll();
  assert.equal(client.getSnapshot().visualizations[0].status, "generating");
  assert.equal(calls.filter(({ url }) => url.endsWith("/list")).length, 0);
  settled = true;
  await poll();
  assert.equal(client.getSnapshot().visualizations[0].status, "completed");
  assert.equal(client.getSnapshot().windows.length, 0, "Final reconciliation sees other-tab removals");
  assert.equal(calls.filter(({ url }) => url.endsWith("/list")).length, 1);
});

test("A late active-media poll does not replace a newer foreground preview status", async (t) => {
  const pending = { id: randomUUID(), windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "generating", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: photo.createdAt, completedAt: null, error: null, resultAvailable: false };
  const finished = { ...pending, status: "completed", completedAt: photo.createdAt, resultAvailable: true };
  let finishPoll;
  const { client, calls, poll } = setup(t, async (url) => {
    if (url.endsWith("/start")) return Response.json(pending);
    if (url.endsWith("/references")) return new Promise((resolve) => { finishPoll = resolve; });
    if (url.includes("/job?id=")) return Response.json(finished);
    assert.ok(url.endsWith("/list"));
    return Response.json({ ...gallery, liveVisualizationIds: [pending.id], visualizations: [finished] });
  });
  await client.start(photo, pending.productPath);
  await poll();
  assert.equal((await client.check(pending)).status, "completed");
  finishPoll(Response.json({ windows: [], visualizations: [pending] }));
  await nextTick();
  assert.equal(client.getSnapshot().visualizations[0].status, "completed");
  assert.equal(calls.filter(({ url }) => url.endsWith("/list")).length, 1);
});

test("Gallery refresh removes photos deleted elsewhere and rejects late private-image cache writes", async (t) => {
  let finishImage;
  const { client, calls } = setup(t, async (url) => {
    if (url.includes(`/media/window/${photoId}`)) return new Promise((resolve) => { finishImage = resolve; });
    return Response.json({ ...gallery, liveWindowIds: [], windows: [] });
  });
  await client.restore();
  const image = client.windowSource(photo);
  await nextTick();
  const fetch = calls.find((call) => call.url.includes(`/media/window/${photoId}`));
  assert.ok(fetch);
  await client.refresh();
  assert.equal(client.getSnapshot().windows.length, 0);
  assert.equal(fetch.init.signal.aborted, true);
  finishImage(new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/jpeg" } }));
  assert.equal(await image, null, "A response completing after deletion must not create a cached object URL");
});
test("A chat restore does not treat an earlier in-flight inventory as proof of deletion", async (t) => {
  let finishList;
  const earlierInventory = new Promise((resolve) => { finishList = resolve; });
  const { client, calls } = setup(t, async (url) => {
    if (url.endsWith("/references")) throw new TypeError("Reference lookup interrupted");
    assert.ok(url.endsWith("/list"));
    return earlierInventory;
  });
  await client.restore();
  const earlier = client.refresh();
  await nextTick();
  const restored = client.loadReferences([{type: "media", version: 1, kind: "window", windowId: photoId, title: photo.title, customerIntent: true}]);
  finishList(Response.json({ ...gallery, liveWindowIds: [], windows: [] }));
  await earlier;
  assert.equal(calls.filter(({url}) => url.endsWith("/list")).length, 1);
  const result = await restored;
  assert.equal(result.resolved, false);
  assert.equal(result.absentWindowIds.has(photoId), false);
});
test("A chat restore does not infer deletion from inconsistent Gallery metadata", async (t) => {
  const { client } = setup(t, async (url) => {
    if (url.endsWith("/references")) throw new TypeError("Reference lookup interrupted");
    assert.ok(url.endsWith("/list"));
    return Response.json({ ...gallery, liveWindowIds: [] });
  });
  const result = await client.loadReferences([{type: "media", version: 1, kind: "window", windowId: photoId, title: photo.title, customerIntent: true}]);
  assert.equal(result.resolved, false);
  assert.equal(result.absentWindowIds.has(photoId), false);
});
test("Awaiting-product preflight claims once and returns immutable target references", async (t) => {
  const id = randomUUID();
  const job = { id, windowId: photoId, windowTitle: "Kitchen", productPath: "/products/blind", productTitle: "Blind", status: "awaiting_product", width: 1024, height: 1024, createdAt: photo.createdAt, startedAt: null, completedAt: null, error: null, resultAvailable: false };
  const { client, calls, prepared } = setup(t, async (url) => {
    if (url.endsWith("/start")) return Response.json(job);
    if (url.endsWith("/claim")) return Response.json({ claim: { token: "a".repeat(43), productPath: job.productPath } });
    if (url.endsWith("/prepare")) return Response.json({ ...job, status: "generating" });
    return Response.json({ ...gallery, liveVisualizationIds: [job.id], visualizations: [job] });
  });
  await client.start(photo, job.productPath);
  for (let i = 0; i < 5; i++) await nextTick();
  assert.equal(prepared(), 1);
  assert.equal(calls.filter((call) => call.url.endsWith("/claim")).length, 1);
  const submission = JSON.parse(calls.find((call) => call.url.endsWith("/prepare")).init.body);
  assert.equal(submission.preparation.productPath, job.productPath);
  assert.equal(client.getSnapshot().visualizations[0].status, "generating");
});

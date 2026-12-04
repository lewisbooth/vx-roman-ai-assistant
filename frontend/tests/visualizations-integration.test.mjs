import assert from "node:assert/strict";
import { cwd } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { historySnapshot } from "./helpers/history-snapshot.mjs";

const bundle = await build({
  stdin: { contents: `
    import {StrictMode} from 'react';
    import {createRoot} from 'react-dom/client';
    import {AssistantApp} from './frontend/src/app';
    export function mount(target,props){const root=createRoot(target);let navigate;
      root.render(<StrictMode><AssistantApp {...props} onNavigate={value=>{navigate=value;}}/></StrictMode>);
      const dispose=()=>root.unmount(); dispose.navigate=(...args)=>navigate(...args); return dispose;}
  `, loader: "tsx", resolveDir: cwd() },
  bundle: true, write: false, platform: "browser", format: "iife", globalName: "MediaIntegration", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"' },
});
const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const previousGallery = {ownerId: "ffffffff-ffff-4fff-8fff-ffffffffffff", token: "f".repeat(43), apiBaseUrl: "https://roman.example/api/gallery"};
const windowId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const jobId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const retryJobId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const questionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const photo = () => ({id: windowId, title: "Kitchen window", revision: 1, width: 864, height: 1152, createdAt: "2026-10-06T12:00:00Z"});
const job = (window = photo()) => ({id: jobId, windowId: window.id, windowTitle: window.title, productPath: "/products/linen", productTitle: "Linen blind", status: "generating", width: window.width, height: window.height, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), completedAt: null, error: null, resultAvailable: false});
const row = (id, role, parts) => ({id, role, parts, status: "complete", createdAt: "2026-10-06T12:00:00Z"});
function conversation({active = false, parts = []} = {}) {
  return historySnapshot({id: "conversation", status: "active", revision: 1, busy: false, tools: [],
    current: {activeProduct: active ? {path: "/products/linen", title: "Linen blind"} : null, pendingQuestion: null, hasCustomerReply: !!parts.length, selectedWindow: null},
    messages: parts.length ? [row("saved-media", "context", parts)] : [],
  });
}
async function until(condition, message, maxChecks = 150) {
  for (let index = 0; index < maxChecks; index++) { if (condition()) return; await delay(5); }
  assert.fail(message);
}
async function endChat(ctx) {
  ctx.container.querySelector(".roman-end-chat").click();
  await until(() => ctx.container.querySelector("[data-roman-confirm-end]"), "End Chat confirmation did not open");
  ctx.container.querySelector("[data-roman-confirm-end]").click();
  await until(() => !ctx.container.querySelector("[data-roman-confirm-end]") && !ctx.container.querySelector(".roman-end-chat")?.disabled, "End Chat did not finish");
}

const fullscreenViewer = (ctx) => ctx.container.querySelector("dialog.roman-visualization-fullscreen[open]");
const buttonWithText = (element, label) => [...element.querySelectorAll("button")].find((button) => button.textContent.trim() === label);
const downloadButton = (viewer) => [...viewer.querySelectorAll("footer button")].find((button) => button.textContent.includes("Download"));
const deletedImages = (ctx) => [...ctx.container.querySelectorAll("p")].filter((element) => element.textContent === "This image was deleted");

async function openImageDeletion(ctx) {
  const viewer = fullscreenViewer(ctx);
  const remove = buttonWithText(viewer, "Delete this image");
  assert.ok(remove, "The viewer should offer a delete button");
  remove.focus();
  remove.click();
  const confirm = () => ctx.container.querySelector("[data-roman-confirm-delete-image]");
  await until(confirm, "The shared deletion confirmation did not open");
  const dialog = confirm().closest("dialog");
  assert.equal(dialog.querySelector("h2").textContent, "Delete this image?");
  assert.equal(confirm().textContent.trim(), "Delete image");
  const cancel = buttonWithText(dialog, "Cancel");
  assert.ok(cancel);
  return {cancel, confirm: confirm(), dialog};
}

async function setup(t, options = {}) {
  const nativeProduct = options.nativeProduct ?? (options.active ? {path: "/products/linen", title: "Linen blind"} : null);
  const nativeMarkup = nativeProduct ? `<app-provider><main id="main"><main-product update-url="true" product-url="${nativeProduct.path}"><h1>${nativeProduct.title}</h1><dynamic-pricing><form data-dynamic-pricing-form></form></dynamic-pricing></main-product></main></app-provider>` : "";
  const dom = new JSDOM(`<!doctype html>${nativeMarkup}<roman-ai-assistant></roman-ai-assistant>`, {url: "https://shop.example" + (nativeProduct?.path ?? "/products/background"), runScripts: "outside-only", pretendToBeVisual: true});
  const {window} = dom;
  if (options.galleryRestoreStatus || options.saved || options.windows || options.jobs || options.productJobs) {
    window.localStorage.setItem("roman-gallery-v1", JSON.stringify(previousGallery));
  }
  Object.assign(window, {Request, Response, Headers});
  if (nativeProduct) window.document.body.classList.add("template-product");
  window.document.documentElement.setAttribute("data-roman-open", "");
  window.matchMedia = () => ({matches: false, addEventListener() {}, removeEventListener() {}});
  window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  window.HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  window.HTMLImageElement.prototype.decode = async () => {};
  Object.defineProperty(window.HTMLImageElement.prototype, "naturalWidth", {get: () => 600});
  Object.defineProperty(window.HTMLImageElement.prototype, "naturalHeight", {get: () => 800});
  window.IntersectionObserver = class { constructor(callback) { this.callback = callback; } observe() { queueMicrotask(() => this.callback([{isIntersecting: true}])); } disconnect() {} };
  let urlCounter = 0;
  window.URL.createObjectURL = () => `blob:https://shop.example/${++urlCounter}`;
  window.URL.revokeObjectURL = () => {};
  const xhrs = [];
  window.XMLHttpRequest = class {
    constructor() { this.upload = {}; this.headers = new Map(); xhrs.push(this); }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(name, value) { this.headers.set(name, value); }
    send(body) { this.body = body; }
    abort() { this.onabort?.(); this.onloadend?.(); }
    complete(value, status = 200) { this.status = status; this.responseText = JSON.stringify(value); this.onload?.(); this.onloadend?.(); }
    fail() { this.onerror?.(); this.onloadend?.(); }
  };
  const errors = [], calls = [], sent = [], sentRequestIds = [], voiceAnswers = [], activity = [], listeners = new Set();
  window.console.error = (...args) => errors.push(args);
  let state = {conversation: options.conversation ?? (options.active ? conversation({active: true}) : null), galleryEnabled: options.enabled ?? true, pending: !!options.pending, restoring: false, error: null, voice: {status: options.voice ? "active" : "idle", muted: false, error: null}};
  let windows = options.windows ?? (options.saved ? [photo()] : []), visualizations = options.jobs ?? [], historicalJobs = options.productJobs ?? [], pendingParts = [];
  let loseStart = !!options.loseStart, loseStatus = !!options.loseStart, loseUploadStatus = !!options.loseUpload;
  let retryRequestId;
  const update = (patch) => { state = {...state, ...patch}; listeners.forEach((listener) => listener()); };
  const snapshot = () => ({enabled: options.enabled ?? true, liveWindowIds: windows.map((item) => item.id), liveVisualizationIds: [...new Set([...visualizations, ...historicalJobs].map((item) => item.id))], visualizationInventoryComplete: true, windows: options.firstPageWindowIds ? windows.filter((item) => options.firstPageWindowIds.includes(item.id)) : windows, visualizations, nextWindowsCursor: options.firstPageWindowIds ? "older-uploads" : null, nextVisualizationsCursor: historicalJobs.length ? "older-page" : null});
  const respond = (value) => new Response(JSON.stringify(value), {headers: {"Content-Type": "application/json"}});
  window.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url)), path = parsed.pathname, body = init.body ? JSON.parse(init.body) : null;
    calls.push({path, query: parsed.searchParams, body});
    if (path === "/cart.js") return respond({currency: "GBP", item_count: 0, total_price: 0, items: []});
    if (path === "/apps/roman/gallery") {
      if (!body.ownerId) await options.onCreateGallery?.();
      if (body.ownerId && options.galleryRestoreStatus) {
        if (options.galleryRestoreStatus === "network") throw new Error("Gallery is unreachable");
        return new Response(JSON.stringify({error: {message: "Gallery could not be restored"}}), {
          status: options.galleryRestoreStatus, headers: {"Content-Type": "application/json"},
        });
      }
      return respond({credential: {ownerId, token: "a".repeat(43), apiBaseUrl: "https://roman.example/api/gallery"}, gallery: snapshot()});
    }
    const operation = path.split("/").at(-1);
    if (operation === "link") return respond({});
    if (operation === "list") { await options.onListRead?.(); return respond(snapshot()); }
    if (operation === "product-visualizations") {
      await options.onProductRead?.();
      const productPath = parsed.searchParams.get("productPath");
      return respond({productPath, visualizations: [...new Map([...historicalJobs, ...visualizations].map((item) => [item.id, item])).values()].filter((item) => item.productPath === productPath && item.status === "completed" && item.resultAvailable)});
    }
    if (operation === "references") {
      const references = {windows: windows.filter((item) => body.windowIds.includes(item.id)), visualizations: visualizations.filter((item) => body.jobIds.includes(item.id))};
      await options.onReferencesRead?.();
      return respond(references);
    }
    if (operation === "select") {
      update({conversation: {...state.conversation, current: {...state.conversation.current, selectedWindow: windows.find((item) => item.id === body.windowId)}}});
      await options.onSelect?.();
      return respond(windows.find((item) => item.id === body.windowId));
    }
    if (operation === "start") {
      visualizations = [job(windows[0])];
      pendingParts.push({type: "media", version: 1, kind: "visualization", jobId, customerIntent: true});
      if (loseStart) { loseStart = false; throw new Error("Start acknowledgement lost"); }
      return respond(visualizations[0]);
    }
    if (operation === "retry") {
      const previous = visualizations.find((item) => item.id === body.jobId && item.status === "failed");
      assert.ok(previous, "Retry must reference the failed preview");
      if (retryRequestId) {
        assert.equal(body.requestId, retryRequestId, "An uncertain acknowledgement must reuse the request ID");
        return respond(visualizations[0]);
      }
      retryRequestId = body.requestId;
      visualizations = [{...job(windows[0]), id: retryJobId, productPath: previous.productPath, productTitle: previous.productTitle}, ...visualizations];
      pendingParts.push({type: "media", version: 1, kind: "visualization", jobId: retryJobId, customerIntent: true});
      if (loseStart) { loseStart = false; throw new Error("Retry acknowledgement lost"); }
      return respond(visualizations[0]);
    }
    if (operation === "request-status") {
      if (loseStatus) { loseStatus = false; throw new Error("Status temporarily unavailable"); }
      return respond({job: visualizations[0] ?? null});
    }
    if (operation === "upload-status") {
      if (loseUploadStatus) { loseUploadStatus = false; throw new Error("Upload status temporarily unavailable"); }
      const status = await options.onUploadStatus?.(init.signal);
      return respond(status ?? (windows.length ? {status: "ready", window: windows[0]} : {status: "not_found", window: null}));
    }
    if (operation === "job") return respond(visualizations[0]);
    if (operation === "delete-window") {
      windows = windows.filter((item) => item.id !== body.windowId);
      await options.onWindowDeleted?.();
      return respond({deleted: true});
    }
    if (operation === "delete-job") {
      await options.onDeleteJob?.();
      visualizations = visualizations.filter((item) => item.id !== body.jobId); historicalJobs = historicalJobs.filter((item) => item.id !== body.jobId);
      return respond({deleted: true});
    }
    if (path.includes("/media/")) return new Response(new Uint8Array([1, 2]), {headers: {"Content-Type": "image/jpeg"}});
    assert.fail(`Unexpected media operation: ${path}`);
  };
  const session = {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    clearError() {}, getCachedProducts: () => [], loadProducts: async () => ({products: [], messages: []}), loadOlderHistory: async () => {},
    ensureMediaConversation: async () => { if (!state.conversation) update({conversation: conversation()}); return {conversationId: "conversation", conversationToken: "token"}; },
    refreshMediaContext: async () => {
      await options.onRefresh?.();
      if (pendingParts.length && state.conversation) {
        const parts = pendingParts; pendingParts = [];
        update({conversation: historySnapshot({...state.conversation, revision: state.conversation.revision + 1,
          current: {...state.conversation.current, selectedWindow: parts.some((part) => part.kind === "window") ? windows[0] : state.conversation.current.selectedWindow, hasCustomerReply: state.conversation.current.hasCustomerReply || parts.some((part) => part.customerIntent)},
          messages: [...state.conversation.messages, row(`context-${state.conversation.revision}`, "context", parts)]})});
      }
    },
    noteMediaActivity: () => activity.push("activity"),
    prepareVisualizationProduct: async () => assert.fail("Known generating jobs must not reprepare"),
    sendMessage: async (text, _productChoice, requestId) => { sent.push(text); sentRequestIds.push(requestId); await options.onSend?.(); },
    sendVoiceAnswer: async (questionId, answer) => { voiceAnswers.push({questionId, answer}); },
    startVoice: async () => {}, stopVoice: async () => {},
    end: async () => update({conversation: null, voice: {status: "idle", muted: false, error: null}}),
  };
  window.eval(`${bundle.outputFiles[0].text};window.MediaIntegration=MediaIntegration;`);
  const container = window.document.querySelector("roman-ai-assistant").attachShadow({mode: "open"});
  const page = {url: window.location.href, pending: false, error: null};
  const dispose = window.MediaIntegration.mount(container, {logoUrl: "/logo.svg", session,
    navigation: {getSnapshot: () => page, subscribe: () => () => {}, navigate: async () => {}}, onReady() {}, onError: (error) => errors.push(error)});
  t.after(async () => { dispose(); await delay(0); window.close(); assert.deepEqual(errors, []); });
  if (options.galleryRestoreStatus)
    await until(() => calls.some((call) => call.path === "/apps/roman/gallery"), "Saved Gallery was not requested");
  else if (options.enabled === false) await until(() => container.querySelector(".roman-view-nav"), "Roman did not mount");
  else await until(() => container.querySelector("[data-roman-upload]"), "Media-enabled shop did not offer the camera");
  const camera = () => container.querySelector("[data-roman-upload]");
  const dialog = () => container.querySelector(".roman-visualization-dialog");
  const setText = async (input, text) => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, text); input.dispatchEvent(new window.Event("input", {bubbles: true})); await delay(0); };
  const loaded = async () => { await until(() => dialog()?.querySelector(".roman-photo-preview img"), "Review preview did not load"); dialog().querySelector(".roman-photo-preview img").dispatchEvent(new window.Event("load")); await delay(0); };
  function savePhoto(analysis) {
    const request = xhrs.at(-1);
    assert.equal(request.headers.get("X-Roman-Upload-Chat"), "conversation.token");
    assert.equal(request.body.has("conversationId"), false);
    assert.equal(request.body.has("conversationToken"), false);
    windows = [{...photo(), createdAt: new Date().toISOString(), title: xhrs.at(-1).body.get("title"), ...(analysis ? {analysis} : {})}];
    pendingParts.push({type: "media", version: 1, kind: "window", windowId, title: windows[0].title, customerIntent: true});
    return windows[0];
  }
  return {window, container, session, update, calls, sent, sentRequestIds, voiceAnswers, xhrs, activity, camera, dialog, setText, loaded,
    launchProduct(path) { return dispose.navigate("/", {state: {visualizeProduct: path, requestId: window.crypto.randomUUID()}}); },
    savePhoto,
    completeUpload(loseAck = false, analysis) {
      const saved = savePhoto(analysis);
      if (loseAck) xhrs.at(-1).fail(); else xhrs.at(-1).complete(saved);
    },
    setWindows(value) { windows = value; },
    finishAnalysis() { windows = windows.map((item) => ({...item, analysis: {...item.analysis, status: "completed", completedAt: new Date().toISOString()}})); },
    async selectTab(name) { const tab = () => [...container.querySelectorAll(".roman-view-nav a")].find((item) => item.textContent === name); tab().click(); await until(() => tab()?.getAttribute("aria-current") === "page", "Gallery did not become active"); },
    setCompletedJob() { visualizations = [{...job(), status: "completed", resultAvailable: true, completedAt: new Date().toISOString()}]; },
  };
}

test("a verified erased Gallery is replaced only when the shopper submits another upload", async (t) => {
  const ctx = await setup(t, {galleryRestoreStatus: 410});
  await until(() => !ctx.window.localStorage.getItem("roman-gallery-v1"), "Erased Gallery credential was not discarded");
  await ctx.selectTab("Gallery");
  assert.deepEqual(ctx.calls.filter((call) => call.path === "/apps/roman/gallery").map((call) => call.body), [
    {ownerId: previousGallery.ownerId, token: previousGallery.token},
  ]);
  await ctx.selectTab("Chat");
  await uploadRoom(ctx);
  assert.deepEqual(ctx.calls.filter((call) => call.path === "/apps/roman/gallery").map((call) => call.body), [
    {ownerId: previousGallery.ownerId, token: previousGallery.token}, {},
  ]);
  assert.equal(JSON.parse(ctx.window.localStorage.getItem("roman-gallery-v1")).ownerId, ownerId);
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1, "Replacement Gallery did not save the photo");
});

test("authorization and transport failures leave a saved Gallery credential intact", async (t) => {
  for (const galleryRestoreStatus of [401, 503, "network"]) await t.test(String(galleryRestoreStatus), async (t) => {
    const ctx = await setup(t, {galleryRestoreStatus});
    assert.deepEqual(JSON.parse(ctx.window.localStorage.getItem("roman-gallery-v1")), previousGallery);
    assert.ok(ctx.calls.filter((call) => call.path === "/apps/roman/gallery").every((call) => call.body.ownerId === previousGallery.ownerId));
  });
});

test("restored product previews include previous Gallery pages and remain readable with generation disabled", async (t) => {
  const completed = {...job(), status: "completed", completedAt: "2026-10-06T12:00:01Z", resultAvailable: true};
  const unrelated = {...completed, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", productPath: "/products/other", productTitle: "Other blind"};
  const ctx = await setup(t, {active: true, saved: true, enabled: false, productJobs: [completed, unrelated]});
  await until(() => ctx.container.querySelector('.roman-gallery-thumbnails [aria-label*="AI preview for Kitchen window"]'), "The selected product did not receive its older private preview");
  assert.equal(ctx.camera(), null);
  assert.equal(ctx.container.querySelectorAll(".roman-gallery-preview-star").length, 1);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/product-visualizations")).length, 1, "StrictMode and metadata arrival should not repeat the lookup");
  assert.equal(ctx.session.getSnapshot().conversation.current.activeProduct.path, "/products/linen");
  assert.deepEqual(ctx.sent, []);
  ctx.container.querySelector('.roman-gallery-enlarge').click();
  await until(() => ctx.dialog()?.classList.contains("roman-visualization-fullscreen"), "Private preview did not open the A/B viewer");
  assert.equal(ctx.dialog().querySelector("h2").textContent, "Linen blind");
  assert.ok([...ctx.dialog().querySelectorAll("p")].some((item) => item.textContent === "Shown in 'Kitchen window'"));
  ctx.dialog().querySelector('[aria-label="Close"]').click();
  await delay(0);
  assert.equal(ctx.dialog(), null);
});

test("newly completed and removed previews update the selected gallery without another product lookup", async (t) => {
  const ctx = await setup(t, {active: true, saved: true});
  await until(() => ctx.calls.some((call) => call.path.endsWith("/product-visualizations")), "Initial optional read did not run");
  const active = ctx.session.getSnapshot().conversation.current.activeProduct;
  ctx.setCompletedJob();
  await ctx.selectTab("Gallery");
  await until(() => ctx.container.querySelector(".roman-gallery .roman-visualization-card"), "Gallery refresh did not publish the completed preview");
  await ctx.selectTab("Chat");
  await until(() => ctx.container.querySelector('.roman-gallery-thumbnails [aria-label*="AI preview"]'), "Completed preview did not reach the product pane");
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/product-visualizations")).length, 1);
  assert.deepEqual(ctx.session.getSnapshot().conversation.current.activeProduct, active);
  await ctx.selectTab("Gallery");
  assert.equal(ctx.container.querySelector(".roman-gallery details"), null, "Gallery cards no longer have an overflow menu");
  ctx.container.querySelector('.roman-gallery [aria-label="View Linen blind in Kitchen window"]').click();
  await until(() => fullscreenViewer(ctx), "The saved preview did not open its viewer");
  const {confirm} = await openImageDeletion(ctx);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/delete-job")).length, 0);
  confirm.click();
  await until(() => !fullscreenViewer(ctx) && !ctx.container.querySelector(".roman-gallery .roman-visualization-card"), "The viewer or the deleted preview stayed in Gallery");
  assert.ok(ctx.container.querySelector('.roman-gallery [aria-label="View Kitchen window"]'));
  await ctx.selectTab("Chat");
  assert.equal(ctx.container.querySelector('.roman-gallery-thumbnails [aria-label*="AI preview"]'), null);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/product-visualizations")).length, 1);
});

test("deleting an upload keeps linked visualizations viewable and individually removable", async (t) => {
  const completed = {...job(), status: "completed", completedAt: "2026-10-06T12:00:01Z", resultAvailable: true};
  const sibling = {...completed, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", productTitle: "Oak blind"};
  const parts = [
    {type: "media", version: 1, kind: "window", windowId, title: "Kitchen window", customerIntent: true},
    {type: "media", version: 1, kind: "visualization", jobId, customerIntent: true},
  ];
  let galleryDeletes = 0;
  let holdReferences = false, staleReferencesPending = false, finishStaleReferences;
  const staleReferences = new Promise((resolve) => { finishStaleReferences = resolve; });
  const ctx = await setup(t, {saved: true, jobs: [completed, sibling], conversation: conversation({parts}),
    onWindowDeleted: () => { throw new Error("Upload deletion acknowledgement lost"); },
    onDeleteJob: () => { if (++galleryDeletes === 1) throw new Error("Deletion temporarily unavailable"); },
    onReferencesRead: () => {
      if (holdReferences) { holdReferences = false; staleReferencesPending = true; return staleReferences; }
    },
  });
  await until(() => ctx.container.querySelector('.roman-inline-window [aria-label="Use Kitchen window"]'), "The saved image did not appear in Chat");
  holdReferences = true;
  await ctx.selectTab("Gallery");
  await until(() => staleReferencesPending, "References did not refresh when Gallery opened");
  const upload = ctx.container.querySelector(".roman-gallery .roman-window-card");
  upload.querySelector('[aria-label="View Kitchen window"]').click();
  await until(() => fullscreenViewer(ctx), "The upload did not open its viewer");
  const {confirm: deleteUpload} = await openImageDeletion(ctx);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/delete-window")).length, 0);
  deleteUpload.click();
  await until(() => !fullscreenViewer(ctx) && !ctx.container.querySelector(".roman-gallery .roman-window-card"), "The upload deletion acknowledgement was not recovered");
  assert.deepEqual(ctx.calls.find((call) => call.path.endsWith("/delete-window")).body, {windowId});
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/delete-window")).length, 1);
  assert.equal(ctx.container.querySelectorAll(".roman-gallery .roman-visualization-card").length, 2);
  finishStaleReferences();
  await delay(0);
  assert.equal(ctx.container.querySelector(".roman-gallery .roman-window-card"), null, "An earlier reference response resurrected the deleted upload");
  await ctx.selectTab("Chat");
  await until(() => deletedImages(ctx).length === 1, "Chat did not show the upload deletion");
  assert.equal(ctx.container.querySelector('.roman-inline-window [aria-label="Use Kitchen window"]'), null);
  assert.ok(ctx.container.querySelector('.roman-inline-media [aria-label="View Linen blind in Kitchen window"]'));
  await ctx.selectTab("Gallery");

  const preview = ctx.container.querySelector('.roman-gallery [aria-label="View Linen blind in Kitchen window"]');
  preview.click();
  await until(() => fullscreenViewer(ctx)?.querySelector('[role="slider"]'), "The retained preview lost its before image");
  assert.equal(fullscreenViewer(ctx).querySelectorAll("img").length, 2);
  assert.ok(ctx.calls.some((call) => call.path.endsWith(`/media/before/${jobId}`)));
  const {dialog, confirm} = await openImageDeletion(ctx);
  confirm.click(); confirm.click();
  await until(() => dialog.querySelector('[role="alert"]'), "The deletion error did not stay in the confirmation");
  assert.equal(galleryDeletes, 1, "A pending confirmation should submit only one deletion");
  assert.ok(fullscreenViewer(ctx));
  assert.ok(preview.isConnected);
  confirm.click();
  await until(() => !fullscreenViewer(ctx) && !preview.isConnected, "Deleted visualization stayed in Gallery");
  assert.deepEqual(ctx.calls.find((call) => call.path.endsWith("/delete-job")).body, {jobId});
  assert.ok(ctx.container.querySelector('.roman-gallery [aria-label="View Oak blind in Kitchen window"]'));
  await ctx.selectTab("Chat");
  await until(() => deletedImages(ctx).length === 2, "Chat did not show both deleted image cards");
  assert.equal(ctx.container.querySelector('.roman-inline-media [aria-label="View Linen blind in Kitchen window"]'), null);
  assert.deepEqual(ctx.sent, []);
});

test("an optional preview read failure retries once when Gallery is opened and leaves chat available", async (t) => {
  let fail = true;
  const completed = {...job(), status: "completed", completedAt: "2026-10-06T12:00:01Z", resultAvailable: true};
  const ctx = await setup(t, {active: true, saved: true, productJobs: [completed], onProductRead: () => { if (fail) { fail = false; throw new Error("Product metadata temporarily unavailable"); } }});
  await until(() => ctx.calls.some((call) => call.path.endsWith("/product-visualizations")), "Optional preview read did not run");
  await delay(10);
  assert.equal(ctx.container.querySelector("textarea").disabled, false);
  await ctx.selectTab("Gallery");
  await until(() => ctx.calls.filter((call) => call.path.endsWith("/product-visualizations")).length === 2 && ctx.container.querySelector(".roman-gallery .roman-visualization-card"), "Opening Gallery did not retry the failed preview read");
  await delay(25);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/product-visualizations")).length, 2);
  assert.equal(ctx.container.querySelector('.roman-gallery [role="alert"]'), null);
});

test("camera opens a neutral upload without changing voice, pending chat or the mounted composer", async (t) => {
  const ctx = await setup(t, {voice: true, pending: true, saved: true});
  const form = ctx.container.querySelector(".roman-composer form"), voice = ctx.container.querySelector(".roman-voice-bar");
  ctx.camera().click(); await until(ctx.dialog, "Camera did not open upload");
  assert.equal(ctx.dialog().querySelector(".roman-window-choice"), null, "Upload does not duplicate saved-photo selection");
  assert.equal(ctx.dialog().querySelector('[aria-label="Your Uploads"]'), null);
  assert.equal(ctx.container.querySelector(".roman-chat").getAttribute("data-welcome-theme"), "true");
  assert.deepEqual(ctx.sent, []);
  assert.equal(ctx.container.querySelector(".roman-voice-bar"), voice);
  ctx.dialog().querySelector('[aria-label="Close"]').click(); await delay(0);
  assert.equal(ctx.container.querySelector(".roman-composer form"), form);
  assert.deepEqual(ctx.sent, []);
  assert.equal(ctx.calls.filter((call) => call.path === "/apps/roman/gallery").length, 1, "StrictMode must not duplicate bootstrap");
  await ctx.selectTab("Gallery");
  assert.equal(ctx.container.querySelector("#roman-gallery-uploads").textContent, "Your Uploads");
  assert.ok(ctx.container.querySelector('.roman-gallery [aria-label="View Kitchen window"]'));
  assert.equal(ctx.container.querySelector(".roman-voice-bar"), voice);
  assert.deepEqual(ctx.sent, []);
});

test("the home visualization tile supplies its real intent with or without an open product while the camera stays neutral", async (t) => {
  for (const nativeProduct of [null, {path: "/products/background", title: "Background blind"}]) await t.test(nativeProduct ? "with PDP" : "without PDP", async (t) => {
    const ctx = await setup(t, {nativeProduct});
    [...ctx.container.querySelectorAll(".roman-welcome-tile")].find((tile) => tile.textContent.includes("Visualize in room")).click();
    await until(() => ctx.sent.length === 1, "Tile did not enter the canonical advisor");
    assert.equal(ctx.sent[0], "I'd like to visualize blinds in my room.");
    assert.equal(ctx.dialog(), null);
    assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
    ctx.camera().click(); await until(ctx.dialog, "Camera did not remain direct");
    assert.equal(ctx.sent.length, 1);
    assert.doesNotMatch(ctx.dialog().textContent, /Visualizing/);
  });
});

test("explicit PDP entry opens upload directly and waits for matching activation without adopting a later product", async (t) => {
  const ctx = await setup(t, {saved: true, nativeProduct: {path: "/products/background", title: "Background blind"}});
  await ctx.launchProduct("/products/background"); await until(ctx.dialog, "Explicit PDP launch did not open upload");
  await until(() => ctx.sent.length === 1, "Existing advisor activation was not requested");
  assert.match(ctx.sent[0], /Background blind.*photo setup only.*Do not create a preview yet/);
  assert.doesNotMatch(ctx.sent[0], /\/products\//);
  assert.equal(ctx.dialog().querySelector(".roman-window-choice"), null);
  const picker = ctx.dialog().querySelector('[type="file"]');
  Object.defineProperty(picker, "files", {value: [new ctx.window.File(["photo"], "room.jpg", {type: "image/jpeg"})]});
  picker.dispatchEvent(new ctx.window.Event("change", {bubbles: true})); await ctx.loaded();
  assert.equal(ctx.dialog().querySelector('[type="text"]'), null);
  ctx.dialog().querySelector('[type="checkbox"]').click(); await delay(0);
  const submit = () => ctx.dialog().querySelector('[type="submit"]');
  assert.equal(submit().disabled, true);
  const active = conversation({active: true}); active.current.activeProduct = {path: "/products/background", title: "Background blind"};
  ctx.update({conversation: active}); await until(() => !submit().disabled, "Matching activation did not enable preview");
  ctx.update({conversation: conversation({active: true})}); await until(() => submit().disabled, "Product switch did not protect frozen preview");
  assert.match(ctx.dialog().textContent, /Visualizing Background blind/);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
  ctx.dialog().querySelector('[aria-label="Close"]').click(); await delay(0);
  await ctx.launchProduct("/products/unverified"); await delay(0);
  assert.equal(ctx.dialog(), null);
  assert.equal(ctx.sent.length, 1);
});

test("normalized restored photo pickers retain their historical words without duplicate quick answers", async (t) => {
  for (const saved of [false, true]) await t.test(saved ? "saved window picker" : "upload picker", async (t) => {
    const prompt = saved ? "Which saved window?" : "Would you like to upload a room photo?";
    const presentation = saved ? {kind: "windows", windowIds: [windowId], purpose: "selection"} : {kind: "upload", suggestedTitle: null};
    const history = conversation({active: true, parts: [{type: "text", text: prompt}, {type: "media", version: 1, ...presentation}]});
    const ctx = await setup(t, {active: true, saved, conversation: history});
    await until(() => ctx.container.querySelectorAll(".roman-window-carousel li").length === (saved ? 2 : 1), "Restored picker did not load");
    assert.equal(ctx.container.querySelector(".roman-question"), null);
    assert.equal(ctx.session.getSnapshot().conversation.current.pendingQuestion, null);
    assert.equal([...ctx.container.querySelectorAll(".roman-message-text")].filter((paragraph) => paragraph.textContent === prompt).length, 1);
    assert.equal([...ctx.container.querySelectorAll(".roman-window-carousel button")].filter((button) => button.textContent === "Upload a room photo or mood board").length, 1);
    assert.deepEqual(ctx.sent, []);
    assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
  });
});

test("reference photos keep one measurement clarification actionable through the normal text and voice answer handlers", async (t) => {
  const prompt = "Your photo looks taller than it is wide, but the supplied width is larger than the height. Are your measurements correct?";
  const answers = ["My measurements are correct", "Swap width and height"];
  for (const voice of [false, true]) for (const answer of answers) await t.test(`${voice ? "voice" : "text"}: ${answer}`, async (t) => {
    const voiceReply = voice ? {voiceReply: {voiceId: ownerId, afterSequence: 0}} : {};
    const question = {type: "question", version: 1, invocationId: questionId, question: prompt, answers, ...voiceReply};
    const history = conversation({active: true, parts: [{type: "media", version: 1, kind: "windows", windowIds: [windowId], purpose: "reference", ...voiceReply}, question]});
    history.current.pendingQuestion = question;
    const ctx = await setup(t, {active: true, saved: true, voice, conversation: history});
    await until(() => ctx.container.querySelector('.roman-window-carousel img')?.getAttribute("src")?.startsWith("blob:") && ctx.container.querySelectorAll(".roman-question button").length === answers.length && [...ctx.container.querySelectorAll(".roman-question button")].every((button) => !button.disabled), "Reference photo and clarification did not become ready");
    const carousel = ctx.container.querySelector(".roman-window-carousel");
    const voiceBar = ctx.container.querySelector(".roman-voice-bar");
    const image = carousel.querySelector("img");
    assert.equal(carousel.querySelectorAll("li").length, 1, "Reference presentation shows only the requested saved photo");
    assert.equal(image.alt, "Kitchen window");
    assert.equal(carousel.querySelector("button"), null, "A reference photo offers neither upload nor selection");
    assert.equal(carousel.textContent.includes("Upload a room photo"), false);
    assert.equal(carousel.textContent.includes("Use this image"), false);
    assert.equal(ctx.container.querySelectorAll(".roman-question").length, 1);
    assert.equal([...ctx.container.querySelectorAll(".roman-message-text")].filter((paragraph) => paragraph.textContent === prompt).length, 1, "The normal QuestionPart owns the sole clarification text");
    assert.deepEqual([...ctx.container.querySelectorAll(".roman-question button")].map((button) => button.textContent), answers);
    assert.ok(ctx.calls.some((call) => call.path.endsWith(`/media/window/${windowId}`)), "The card must resolve the saved source image");
    assert.deepEqual(ctx.sent, []);
    assert.deepEqual(ctx.voiceAnswers, []);
    image.click();
    await delay(0);
    assert.equal(ctx.dialog(), null, "The source reference is read-only");
    [...ctx.container.querySelectorAll(".roman-question button")].find((button) => button.textContent === answer).click();
    await until(() => ctx.sent.length + ctx.voiceAnswers.length === 1, "Clarification answer did not use the existing question handler");
    assert.deepEqual(ctx.sent, voice ? [] : [answer]);
    assert.deepEqual(ctx.voiceAnswers, voice ? [{questionId, answer}] : []);
    assert.equal(ctx.session.getSnapshot().conversation.current.selectedWindow, null);
    assert.equal(ctx.calls.filter((call) => call.path.endsWith("/select") || call.path.endsWith("/start")).length, 0, "Showing and answering a reference does not select a photo or start a paid preview");
    assert.equal(ctx.xhrs.length, 0);
    assert.equal(ctx.container.querySelector(".roman-local-media"), null);
    if (voice) {
      assert.equal(ctx.session.getSnapshot().voice.status, "active");
      assert.equal(ctx.container.querySelector(".roman-voice-bar"), voiceBar);
    }
  });
});

test("saved-photo cards submit neutral selection rather than implicitly requesting a new paid job", async (t) => {
  const ctx = await setup(t, {active: true, saved: true, conversation: conversation({active: true, parts: [{type: "media", version: 1, kind: "windows", windowIds: [windowId], purpose: "preview"}]})});
  await until(() => ctx.container.querySelector('.roman-window-carousel [aria-label="Use Kitchen window"]'), "Saved window card did not load");
  const choices = [...ctx.container.querySelectorAll(".roman-window-carousel .roman-window-choice")];
  assert.equal(choices.length, 2);
  assert.equal(choices[0].textContent, "Upload a room photo or mood board");
  ctx.container.querySelector('.roman-window-carousel [aria-label="Use Kitchen window"]').click();
  await until(() => ctx.sent.length === 1, "Selection did not enter chat");
  assert.equal(ctx.sent[0], 'Use my uploaded image “Kitchen window”.');
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
});

test("photo upload presentations use the same picker with or without saved windows and open only the upload review", async (t) => {
  for (const saved of [false, true]) await t.test(saved ? "with saved windows" : "without saved windows", async (t) => {
    const ctx = await setup(t, {saved, conversation: conversation({parts: [{type: "media", version: 1, kind: "upload", suggestedTitle: "Office window"}]})});
    await until(() => ctx.container.querySelector(".roman-window-carousel"), "Photo picker did not load");
    await until(() => ctx.container.querySelectorAll(".roman-window-carousel li").length === (saved ? 2 : 1), "Saved windows did not join the picker");
    const choices = [...ctx.container.querySelectorAll(".roman-window-carousel .roman-window-choice")];
    assert.equal(choices[0].textContent, "Upload a room photo or mood board");
    assert.equal(ctx.container.querySelectorAll(".roman-inline-media > .roman-media-button").length, 0);
    assert.equal(ctx.container.querySelector(".roman-question"), null);
    choices[0].click(); await until(ctx.dialog, "Upload review did not open");
    assert.equal(ctx.dialog().querySelector(".roman-window-choice"), null, "Saved photos remain in the chat carousel");
    const picker = ctx.dialog().querySelector('[type="file"]');
    Object.defineProperty(picker, "files", {value: [new ctx.window.File(["photo"], "room.jpg", {type: "image/jpeg"})]});
    picker.dispatchEvent(new ctx.window.Event("change", {bubbles: true})); await ctx.loaded();
    assert.equal(ctx.dialog().querySelector('[type="text"]'), null, "Chat uploads leave naming to Roman rather than asking again");
    assert.deepEqual(ctx.sent, []);
    assert.equal(ctx.calls.filter((call) => call.path.endsWith("/select") || call.path.endsWith("/start")).length, 0);
  });
});

test("an empty upload picker remains upload-only after its new photo is saved", async (t) => {
  const picker = {type: "media", version: 1, kind: "upload", suggestedTitle: null, windowIds: []};
  const ctx = await setup(t, {active: true, conversation: conversation({active: true, parts: [picker]})});
  await until(() => ctx.container.querySelector(".roman-window-carousel"), "Empty upload picker did not appear");
  const carousel = ctx.container.querySelector(".roman-window-carousel");
  carousel.querySelector("button").click(); await until(ctx.dialog, "Upload picker did not open the modal");
  await submitRoomFile(ctx);
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1 && ctx.container.querySelector(".roman-inline-window") && !ctx.container.querySelector(".roman-local-media"), "Photo upload did not settle into its single saved card");
  assert.equal(ctx.container.querySelector(".roman-window-carousel"), carousel);
  assert.equal(carousel.querySelectorAll("li").length, 1, "The earlier picker does not acquire the new upload");
  assert.equal(carousel.querySelector("img"), null);
  assert.equal(ctx.container.querySelectorAll(".roman-inline-window").length, 1);
  await ctx.selectTab("Gallery");
  assert.ok(ctx.container.querySelector('.roman-gallery [aria-label="View Uploaded image"]'), "The upload still joins the live Gallery");
  await ctx.selectTab("Chat");
  assert.equal(carousel.querySelectorAll("li").length, 1, "Gallery refresh does not rewrite the earlier picker");
});

test("restored upload pickers retain only their persisted IDs, resolve older Gallery pages and use current names and deletions", async (t) => {
  const newer = {...photo(), id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", title: "Living room", createdAt: "2026-10-06T12:01:00Z"};
  const picker = {type: "media", version: 1, kind: "upload", suggestedTitle: null, windowIds: [windowId]};
  const ctx = await setup(t, {windows: [newer, photo()], firstPageWindowIds: [newer.id], conversation: conversation({parts: [picker]})});
  const carousel = () => ctx.container.querySelector(".roman-window-carousel");
  await until(() => carousel()?.querySelector('[aria-label="Use Kitchen window"]'), "Historical upload IDs did not resolve outside the first Gallery page");
  assert.equal(carousel().querySelectorAll("li").length, 2);
  assert.equal(carousel().querySelector('[aria-label="Use Living room"]'), null, "A later Gallery upload is not an earlier picker choice");
  assert.ok(ctx.calls.some((call) => call.path.endsWith("/references") && call.body.windowIds.includes(windowId)));
  ctx.setWindows([newer, {...photo(), title: "Breakfast window", revision: 2}]);
  await ctx.selectTab("Gallery"); await ctx.selectTab("Chat");
  await until(() => carousel()?.querySelector('[aria-label="Use Breakfast window"]'), "The picker did not reflect the authoritative rename");
  assert.equal(carousel().querySelector('[aria-label="Use Kitchen window"]'), null);
  ctx.setWindows([newer]);
  await ctx.selectTab("Gallery"); await ctx.selectTab("Chat");
  await until(() => carousel()?.textContent.includes("This image was deleted"), "The persisted picker did not show the deleted image");
  assert.equal(carousel().querySelectorAll("li").length, 2);
  assert.equal(carousel().querySelector('[aria-label="Use Breakfast window"]'), null);
  assert.equal(carousel().querySelector("img"), null);
  assert.deepEqual(ctx.sent, []);
});

test("legacy upload pickers exclude photos saved after the historical message even when restored with a populated Gallery", async (t) => {
  const newer = {...photo(), id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", title: "Living room", createdAt: "2026-10-06T12:01:00Z"};
  const picker = {type: "media", version: 1, kind: "upload", suggestedTitle: null};
  const ctx = await setup(t, {windows: [newer, photo()], conversation: conversation({parts: [picker]})});
  await until(() => ctx.container.querySelector('.roman-window-carousel [aria-label="Use Kitchen window"]'), "An existing historical upload did not appear");
  assert.equal(ctx.container.querySelectorAll(".roman-window-carousel li").length, 2);
  assert.equal(ctx.container.querySelector('.roman-window-carousel [aria-label="Use Living room"]'), null);
  await ctx.selectTab("Gallery");
  assert.ok(ctx.container.querySelector('.roman-gallery [aria-label="View Living room"]'));
  await ctx.selectTab("Chat");
  assert.equal(ctx.container.querySelectorAll(".roman-window-carousel li").length, 2);
});

test("a historical photo picker marks deleted entries after references load and keeps surviving choices", async (t) => {
  const saved = {...photo(), id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", title: "Living room"};
  const parts = [{type: "media", version: 1, kind: "windows", windowIds: [windowId, saved.id], purpose: "selection"}];
  const ctx = await setup(t, {windows: [saved], conversation: conversation({parts})});
  const carousel = () => ctx.container.querySelector(".roman-window-carousel");
  await until(() => carousel()?.textContent.includes("This image was deleted"), "Deleted photo state did not settle");
  assert.ok(carousel().querySelector('[aria-label="Use Living room"]'));
  assert.equal(carousel().querySelector('[aria-label="Use Kitchen window"]'), null);
  assert.equal(carousel().querySelectorAll("img").length, 1);
  assert.equal(ctx.container.querySelector(".roman-question"), null);
  assert.deepEqual(ctx.sent, []);
});

test("a restored upload deletion uses the verified inventory even if references fail", async (t) => {
  const completed = {...job(), status: "completed", completedAt: "2026-10-06T12:00:01Z", resultAvailable: true};
  const parts = [
    {type: "media", version: 1, kind: "window", windowId, title: "Kitchen window", customerIntent: true},
    {type: "media", version: 1, kind: "visualization", jobId, customerIntent: true},
  ];
  const ctx = await setup(t, {jobs: [completed], conversation: conversation({parts}),
    onReferencesRead: () => { throw new Error("Media lookup temporarily unavailable"); },
  });
  await until(() => deletedImages(ctx).length === 1, "The restored upload did not use the complete inventory");
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/list")).length, 1);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/references")).length, 1);
  const preview = ctx.container.querySelector('.roman-inline-media [aria-label="View Linen blind in Kitchen window"]');
  assert.ok(preview, "The linked result must remain in Chat");
  preview.click();
  await until(() => fullscreenViewer(ctx)?.querySelector('[role="slider"]'), "The retained preview lost its before image");
  assert.ok(ctx.calls.some((call) => call.path.endsWith(`/media/before/${jobId}`)));
});

test("missing Chat media is not marked deleted when its reference lookup is unverified", async (t) => {
  const parts = [{type: "media", version: 1, kind: "window", windowId, title: "Kitchen window", customerIntent: true}];
  const fail = () => { throw new Error("Media lookup temporarily unavailable"); };
  const fixtures = [
    ["live upload outside the first page", {windows: [photo()], firstPageWindowIds: []}],
    ["unavailable inventory", {windows: [], onListRead: fail}],
    ["inventory is at its cap", {windows: Array.from({length: 100}, (_, index) => ({...photo(), id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`})), firstPageWindowIds: []}],
  ];
  for (const [label, options] of fixtures) await t.test(label, async (t) => {
    const ctx = await setup(t, {...options, conversation: conversation({parts}), onReferencesRead: fail});
    await until(() => /Uploaded image could not load/i.test(ctx.container.textContent), "A failed lookup did not show a load error");
    assert.equal(deletedImages(ctx).length, 0);
  });
});

test("read-only Gallery keeps saved photo choices visible while disabling the new upload card", async (t) => {
  const ctx = await setup(t, {active: true, saved: true, enabled: false, conversation: conversation({active: true, parts: [{type: "media", version: 1, kind: "upload", suggestedTitle: null}]})});
  await until(() => ctx.container.querySelectorAll(".roman-window-carousel .roman-window-choice").length === 2, "Saved photo picker did not load");
  const choices = [...ctx.container.querySelectorAll(".roman-window-carousel .roman-window-choice")];
  assert.equal(choices[0].disabled, true);
  assert.equal(choices[1].disabled, false);
  choices[0].click();
  assert.equal(ctx.dialog(), null);
  assert.deepEqual(ctx.sent, []);
});

test("late saved-photo card selection after End Chat cannot send an intent into a new conversation", async (t) => {
  let finish; const selected = new Promise((resolve) => {finish = resolve;});
  const history = conversation({active: true, parts: [{type: "media", version: 1, kind: "windows", windowIds: [windowId], purpose: "selection"}]});
  const ctx = await setup(t, {active: true, saved: true, conversation: history, onSelect: () => selected});
  const choice = () => ctx.container.querySelector('.roman-window-carousel [aria-label="Use Kitchen window"]');
  await until(choice, "Saved photo card not ready"); choice().click();
  await until(() => ctx.calls.some((call) => call.path.endsWith("/select")), "Selection did not start");
  await ctx.session.end(); finish(); await delay(20);
  assert.deepEqual(ctx.sent, []);
  assert.equal(ctx.session.getSnapshot().conversation, null);
});

test("sample Cart navigation preserves a pending numeric question, its draft and source without a customer turn", async (t) => {
  const question = {type: "question", version: 1, invocationId: questionId, question: "What is the recess width?", answers: [], measurement: {productPath: "/products/linen", label: "Width", unit: "cm", instructions: "Use the smallest of three recess readings."}, navigationActions: [{label: "View Cart", view: "cart"}]};
  const history = conversation({active: true, parts: [question]}); history.current.pendingQuestion = question;
  const ctx = await setup(t, {active: true, conversation: history});
  const shortcut = () => [...ctx.container.querySelectorAll(".roman-question button")].find((button) => button.textContent === "View Cart");
  await until(() => shortcut() && !shortcut().disabled, "Cart shortcut did not become usable");
  const input = ctx.container.querySelector(".roman-measurement-field input"); await ctx.setText(input, "150");
  shortcut().click(); await until(() => ctx.container.querySelector('.roman-view-nav a[href="/cart"]').getAttribute("aria-current") === "page", "Cart did not open");
  await ctx.selectTab("Chat");
  assert.equal(ctx.container.querySelector(".roman-measurement-field input"), input);
  assert.equal(input.value, "150");
  assert.deepEqual(ctx.session.getSnapshot().conversation.current.pendingQuestion, question);
  assert.deepEqual(ctx.sent, []);
});

test("new photo saves before product selection, publishes immediate normalized progress and survives End Chat", async (t) => {
  const ctx = await setup(t);
  const textarea = ctx.container.querySelector("textarea");
  ctx.camera().click(); await until(ctx.dialog, "Upload dialog missing");
  const picker = ctx.dialog().querySelector('[type="file"]');
  Object.defineProperty(picker, "files", {value: [new ctx.window.File(["photo"], "room.jpg", {type: "image/jpeg"})]});
  picker.dispatchEvent(new ctx.window.Event("change", {bubbles: true}));
  await ctx.loaded();
  assert.equal(ctx.dialog().querySelector('[type="text"]'), null);
  const consent = ctx.dialog().querySelector('[type="checkbox"]'); consent.click(); await delay(0);
  ctx.dialog().querySelector("form").dispatchEvent(new ctx.window.Event("submit", {bubbles: true, cancelable: true}));
  await until(() => ctx.xhrs.length === 1, "Upload did not start");
  assert.equal(ctx.xhrs[0].body.get("title"), "Uploaded image", "The transport uses a provisional name until Roman knows the context");
  assert.equal(ctx.xhrs[0].body.has("cleanup"), false);
  assert.equal(ctx.dialog(), null);
  assert.equal(ctx.container.querySelector("textarea"), textarea);
  assert.equal(ctx.container.querySelector(".roman-chat").getAttribute("data-welcome-theme"), null);
  const uploadCard = ctx.container.querySelector(".roman-local-media .roman-visualization-card");
  assert.equal(uploadCard.querySelector('[role="status"]').textContent, "Uploading your image");
  assert.equal(uploadCard.querySelector(".roman-media-disclaimer"), null, "A neutral upload does not claim an AI product preview");
  assert.doesNotMatch(uploadCard.textContent, /visualization|AI preview/i);
  const card = ctx.container.querySelector(".roman-local-media .roman-visualization-card-image");
  assert.equal(card.style.aspectRatio, "864 / 1152");
  const uploadProgress = () => ctx.container.querySelector('[role="progressbar"][aria-label="Upload progress"]');
  assert.equal(uploadProgress().getAttribute("aria-valuenow"), "0");
  ctx.xhrs[0].upload.onprogress({lengthComputable: true, loaded: 4, total: 10});
  await until(() => uploadProgress()?.getAttribute("aria-valuenow") === "40", "Normalized upload progress did not render");
  assert.equal(uploadProgress().getAttribute("aria-valuenow"), "40");
  assert.equal(uploadProgress().getAttribute("aria-valuetext"), "40% uploaded.");
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1 && !ctx.container.querySelector(".roman-local-media"), "Saved photo did not continue the existing conversation once");
  assert.equal(ctx.sent[0], 'My image is saved.');
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/select")).length, 0, "Upload already selects its window without another request or photo card");
  assert.equal(ctx.session.getSnapshot().conversation.messages.flatMap((message) => message.parts).filter((part) => part.type === "media" && part.kind === "window").length, 1);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
  assert.ok(ctx.window.localStorage.getItem("roman-gallery-v1"));
  await endChat(ctx); await until(() => ctx.container.querySelector(".roman-welcome"), "End Chat did not clear chat");
  await ctx.selectTab("Gallery");
  assert.match(ctx.container.querySelector(".roman-gallery").textContent, /Uploaded image/);
  assert.equal(ctx.container.querySelector(".roman-local-media"), null);
  assert.equal(ctx.container.querySelector(".roman-chat").getAttribute("data-welcome-theme"), null, "Gallery never inherits the burgundy welcome");
});

test("a slow upload continuation retains only the persisted photo after a no-product upload", async (t) => {
  let finishSend;
  let sendFinished = false;
  const pending = new Promise((resolve) => { finishSend = resolve; });
  const ctx = await setup(t, {onSend: async () => { await pending; sendFinished = true; }});
  ctx.camera().click(); await until(ctx.dialog, "Upload dialog missing");
  const picker = ctx.dialog().querySelector('[type="file"]');
  Object.defineProperty(picker, "files", {value: [new ctx.window.File(["photo"], "room.jpg", {type: "image/jpeg"})]});
  picker.dispatchEvent(new ctx.window.Event("change", {bubbles: true})); await ctx.loaded();
  ctx.dialog().querySelector('[type="checkbox"]').click(); await delay(0);
  ctx.dialog().querySelector("form").dispatchEvent(new ctx.window.Event("submit", {bubbles: true, cancelable: true}));
  await until(() => ctx.xhrs.length === 1, "Upload did not start");
  ctx.completeUpload();
  try {
    await until(() => ctx.sent.length === 1 && ctx.container.querySelector(".roman-inline-window"), "Saved image did not hand off to the advisor");
    await delay(30);
    assert.equal(sendFinished, false, "Advisor transport should still be blocked");
    assert.equal(ctx.container.querySelectorAll(".roman-inline-window").length, 1);
    assert.equal(ctx.container.querySelector(".roman-local-media"), null, "Queued slow continuation must not retain the optimistic upload card");
    assert.equal(ctx.calls.filter((call) => call.path.endsWith("/select")).length, 0);
  } finally { finishSend(); await delay(0); }
});

async function uploadRoom(ctx) {
  ctx.camera().click(); await until(ctx.dialog, "Upload dialog missing");
  await submitRoomFile(ctx);
}

async function submitRoomFile(ctx, waitForUpload = true) {
  const picker = ctx.dialog().querySelector('[type="file"]');
  Object.defineProperty(picker, "files", {value: [new ctx.window.File(["photo"], "room.jpg", {type: "image/jpeg"})]});
  picker.dispatchEvent(new ctx.window.Event("change", {bubbles: true})); await ctx.loaded();
  assert.equal(ctx.dialog().querySelector('[type="text"]'), null);
  assert.equal(ctx.dialog().querySelectorAll('[type="checkbox"]').length, 1, "Only consent remains editable");
  ctx.dialog().querySelector('[type="checkbox"]').click(); await delay(0);
  ctx.dialog().querySelector("form").dispatchEvent(new ctx.window.Event("submit", {bubbles: true, cancelable: true}));
  if (waitForUpload) await until(() => ctx.xhrs.length === 1, "Upload did not start");
}

test("a first upload can retry a failed Gallery admission with the same consented file", async (t) => {
  let starts = 0;
  const ctx = await setup(t, {onCreateGallery: () => { if (++starts === 1) throw new Error("Gallery temporarily unavailable"); }});
  ctx.camera().click(); await until(ctx.dialog, "Upload dialog missing");
  await submitRoomFile(ctx, false);
  await until(() => buttonWithText(ctx.container, "Retry upload"), "Admission failure did not offer a retry");
  assert.equal(ctx.xhrs.length, 0);
  buttonWithText(ctx.container, "Retry upload").click();
  await until(() => ctx.xhrs.length === 1, "Retry did not send the approved upload", 500);
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1, "Successful retry did not continue the chat");
  assert.equal(starts, 2);
});

test("new photo analysis follows upload progress, ends as soon as ready and never creates a second advisor turn", async (t) => {
  const ctx = await setup(t, {voice: true});
  const composer = ctx.container.querySelector(".roman-composer form");
  await uploadRoom(ctx);
  assert.equal(ctx.container.querySelector('[aria-label="Estimated room analysis progress"]'), null);
  const queuedAt = new Date().toISOString();
  ctx.completeUpload(false, {status: "analyzing", queuedAt, startedAt: queuedAt, completedAt: null});
  await until(() => ctx.sent.length === 1 && ctx.container.querySelector('[aria-label="Estimated room analysis progress"]'), "Uploaded photo did not show analysis");
  assert.equal(ctx.container.querySelector(".roman-reply-activity").textContent, "Roman is analyzing your room...");
  assert.equal(ctx.container.querySelectorAll(".roman-inline-window").length, 1);
  assert.equal(ctx.container.querySelector(".roman-local-media"), null);
  ctx.finishAnalysis();
  await until(() => !ctx.container.querySelector('[aria-label="Estimated room analysis progress"]'), "Ready analysis retained its fake progress");
  assert.ok(Date.now() - Date.parse(queuedAt) < 3000, "Fast analysis should not enforce a three-second delay");
  assert.equal(ctx.container.querySelector(".roman-reply-activity"), null);
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.session.getSnapshot().voice.status, "active");
  assert.equal(ctx.container.querySelector(".roman-composer form"), composer);
});

test("analysis starts on the upload acknowledgement without waiting for transcript refresh", async (t) => {
  let finishRefresh;
  const pending = new Promise((resolve) => { finishRefresh = resolve; });
  const ctx = await setup(t, {onRefresh: () => pending});
  await uploadRoom(ctx);
  const queuedAt = new Date().toISOString();
  ctx.completeUpload(false, {status: "analyzing", queuedAt, startedAt: queuedAt, completedAt: null});
  try {
    await until(() => ctx.container.querySelector('.roman-local-media [aria-label="Estimated room analysis progress"]'), "Uploaded card waited for transcript refresh before analysis");
    assert.equal(ctx.container.querySelector(".roman-reply-activity").textContent, "Roman is analyzing your room...");
    assert.equal(ctx.sent.length, 0);
  } finally { finishRefresh(); }
  await until(() => ctx.sent.length === 1 && !ctx.container.querySelector(".roman-local-media"), "Persisted photo did not replace its analyzing upload card");
  assert.equal(ctx.container.querySelectorAll('[aria-label="Estimated room analysis progress"]').length, 1);
});

test("analysis progress expires at ten seconds and a late result never adds a reply", async (t) => {
  const ctx = await setup(t);
  await uploadRoom(ctx);
  const queuedAt = new Date(Date.now() - 9700).toISOString();
  ctx.completeUpload(false, {status: "analyzing", queuedAt, startedAt: queuedAt, completedAt: null});
  await until(() => ctx.container.querySelector('[aria-label="Estimated room analysis progress"]'), "Analysis wait missing");
  await until(() => !ctx.container.querySelector('[aria-label="Estimated room analysis progress"]'), "Analysis wait exceeded the upload deadline");
  assert.equal(ctx.container.querySelector(".roman-reply-activity"), null);
  assert.equal(ctx.sent.length, 1);
  ctx.finishAnalysis();
  await ctx.selectTab("Gallery"); await ctx.selectTab("Chat");
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.container.querySelector('[aria-label="Estimated room analysis progress"]'), null);
});

test("a camera upload stays neutral even when a blind is selected", async (t) => {
  const ctx = await setup(t, {active: true});
  await uploadRoom(ctx);
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1, "Neutral upload did not reach the advisor");
  assert.equal(ctx.sent[0], 'My image is saved.');
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/select")).length, 0);
  assert.equal(ctx.container.querySelector(".roman-local-media"), null);
});

test("an explicit PDP upload starts one preview and reports the accepted job without requesting it again", async (t) => {
  const ctx = await setup(t, {active: true});
  await ctx.launchProduct("/products/linen"); await until(ctx.dialog, "Explicit PDP launch did not open upload");
  await submitRoomFile(ctx);
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1, "Product-bound upload did not reach the advisor");
  assert.equal(ctx.sent[0], 'My image “Uploaded image” is saved and its preview with Linen blind has already started.');
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 1);
  assert.equal(ctx.sentRequestIds[0], ctx.calls.find((call) => call.path.endsWith("/start")).body.requestId, "The saved continuation and accepted preview share durable provenance");
  assert.equal("cleanup" in ctx.calls.find((call) => call.path.endsWith("/start")).body, false);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/select")).length, 0);
  assert.equal(ctx.container.querySelector(".roman-local-media"), null);
});

test("a new customer turn during upload suppresses its stale automatic continuation", async (t) => {
  const ctx = await setup(t);
  await uploadRoom(ctx);
  const current = ctx.session.getSnapshot().conversation;
  ctx.update({conversation: historySnapshot({...current, messages: [...current.messages, row("changed-mind", "user", [{type: "text", text: "Leave the photo for now, help me with the cart."}])]})});
  ctx.completeUpload();
  await until(() => ctx.container.querySelector(".roman-inline-window") && !ctx.container.querySelector(".roman-local-media"), "Photo did not settle after the customer's interruption");
  assert.deepEqual(ctx.sent, []);
});

test("a new caption extending the same customer voice bubble suppresses the stale upload continuation", async (t) => {
  const caption = {...row("first-caption", "user", [{type: "voice", version: 1, voiceId: questionId, text: "Here is the room.", startMs: 100, endMs: 200}]), sequence: 3, sourceSequence: 3, sourceEndSequence: 3};
  const current = conversation();
  const ctx = await setup(t, {voice: true, conversation: historySnapshot({...current, messages: [caption]})});
  await uploadRoom(ctx);
  const extended = {...caption, sourceEndSequence: 6, parts: [{...caption.parts[0], text: "Here is the room. Actually, leave this for now.", endMs: 400}]};
  ctx.update({conversation: historySnapshot({...ctx.session.getSnapshot().conversation, messages: [extended]})});
  ctx.completeUpload();
  await until(() => ctx.container.querySelector(".roman-inline-window") && !ctx.container.querySelector(".roman-local-media"), "Photo did not settle after further customer speech");
  assert.deepEqual(ctx.sent, []);
  assert.equal(ctx.session.getSnapshot().voice.status, "active");
});

test("opening a Gallery upload shows a single fullscreen image with download and deletion controls", async (t) => {
  const ctx = await setup(t, {active: true, saved: true});
  await ctx.selectTab("Gallery");
  const choice = ctx.container.querySelector('.roman-gallery [aria-label="View Kitchen window"]');
  assert.equal(choice.querySelector(".roman-window-use").textContent, "View image →");
  choice.focus();
  choice.click();
  await until(() => ctx.dialog()?.querySelector("img"), "Fullscreen upload image did not load");
  assert.ok(ctx.dialog().classList.contains("roman-visualization-fullscreen"));
  assert.equal(ctx.dialog().querySelector("h2").textContent, "Kitchen window");
  assert.equal(ctx.dialog().querySelectorAll("img").length, 1);
  assert.equal(ctx.dialog().querySelector("img").alt, "Kitchen window");
  assert.equal(ctx.dialog().querySelector('input, form, [role="slider"]'), null);
  assert.ok(!ctx.dialog().textContent.includes("AI preview only"));
  const downloads = [];
  ctx.window.HTMLAnchorElement.prototype.click = function () { downloads.push({name: this.download, href: this.href}); };
  const download = downloadButton(fullscreenViewer(ctx));
  assert.ok(download);
  assert.equal(download.disabled, false);
  assert.equal(download.nextElementSibling?.textContent.trim(), "Delete this image");
  download.click();
  await until(() => downloads.length === 1, "Download did not save the displayed image");
  assert.match(downloads[0].name, /\.jpg$/i);
  assert.equal(downloads[0].href, fullscreenViewer(ctx).querySelector("img").src);
  const {cancel} = await openImageDeletion(ctx);
  cancel.click();
  await until(() => !ctx.container.querySelector("[data-roman-confirm-delete-image]"), "The delete confirmation did not close");
  assert.ok(fullscreenViewer(ctx));
  assert.equal(ctx.calls.some((call) => call.path.endsWith("/delete-window")), false);
  ctx.dialog().dispatchEvent(new ctx.window.Event("cancel", {cancelable: true}));
  await until(() => !ctx.dialog(), "Cancelling did not close the viewer");
  assert.equal(ctx.container.activeElement, choice);
  assert.equal(ctx.container.querySelector(".roman-gallery details"), null);
  assert.ok(!ctx.calls.some((call) => /\/(?:rename|select|start)$/.test(call.path)));
  assert.deepEqual(ctx.sent, []);
  assert.equal(ctx.xhrs.length, 0);
});

test("a text-only product chat can visit the empty Gallery and dismiss the camera without allocating a Gallery", async (t) => {
  const history = historySnapshot({...conversation({active: true}), messages: [row("shopper", "user", [{type: "text", text: "How wide can this blind be?"}])]});
  const ctx = await setup(t, {active: true, conversation: history});
  await until(() => ctx.container.querySelector(".roman-message-user"), "Text-only history did not restore");
  await ctx.selectTab("Gallery");
  assert.equal(ctx.container.querySelector(".roman-gallery-section-heading button"), null);
  await ctx.selectTab("Chat");
  ctx.container.querySelector("[data-roman-upload]").click();
  await until(ctx.dialog, "Chat upload did not open");
  assert.equal(ctx.dialog().querySelector('[type="text"]'), null, "Roman still names ordinary uploads from context");
  ctx.dialog().querySelector('[aria-label="Close"]').click();
  await until(() => !ctx.dialog(), "Camera did not dismiss");
  assert.ok(!ctx.calls.some((call) => call.path.includes("/gallery")), "Passive browsing should not request Gallery storage or metadata");
  assert.equal(ctx.window.localStorage.getItem("roman-gallery-v1"), null);
});

test("Gallery hides failed previews and Chat starts an idempotent fresh preview from its original photo and blind", async (t) => {
  const failed = {...job(), status: "failed", error: "Generation failed"};
  const original = conversation({parts: [{type: "media", version: 1, kind: "visualization", jobId, customerIntent: true}]});
  const ctx = await setup(t, {saved: true, jobs: [failed], conversation: original, loseStart: true});
  await ctx.selectTab("Gallery");
  assert.equal(ctx.container.querySelector(".roman-gallery .roman-visualization-card"), null);
  assert.match(ctx.container.querySelector(".roman-gallery").textContent, /Your room previews will appear here/);
  assert.equal(ctx.container.querySelector(".roman-gallery details"), null);
  await ctx.selectTab("Chat");
  const retry = () => [...ctx.container.querySelectorAll(".roman-inline-media button")].find((button) => button.textContent === "Try again");
  const requests = () => ctx.calls.filter((call) => call.path.endsWith("/retry"));
  await until(retry, "Retry is available in the original chat even without a selected blind");
  const button = retry();
  button.click(); button.click();
  await until(() => ctx.container.querySelector(".roman-inline-media [role='alert']"), "Uncertain retry did not show a recoverable error");
  assert.equal(requests().length, 1);
  assert.equal(requests()[0].body.jobId, jobId);
  assert.equal(requests()[0].body.conversationId, original.id);
  assert.equal(ctx.dialog(), null);
  await until(retry, "Uncertain retry did not allow checking the same request");
  retry().click();
  await until(() => ctx.container.querySelectorAll(".roman-inline-media .roman-visualization-card").length === 2, "The new preview did not appear alongside the original card");
  assert.equal(requests().length, 2);
  assert.equal(requests()[1].body.requestId, requests()[0].body.requestId);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
  assert.equal(ctx.xhrs.length, 0);
  assert.deepEqual(ctx.sent, []);
  assert.ok(ctx.calls.some((call) => call.path.endsWith("/request-status") && call.query.get("requestId") === requests()[0].body.requestId));
  await endChat(ctx);
  await ctx.selectTab("Gallery");
  await until(() => ctx.container.querySelector(".roman-gallery .roman-visualization-card"), "The in-flight preview should still show after End Chat");
  assert.equal(ctx.container.querySelectorAll(".roman-gallery .roman-visualization-card").length, 1);
  assert.doesNotMatch(ctx.container.querySelector(".roman-gallery").textContent, /Try again|could not create/);
});

test("lost upload acknowledgements keep the original file and request identity until status recovery without reuploading", async (t) => {
  const ctx = await setup(t, {loseUpload: true});
  ctx.camera().click(); await until(ctx.dialog, "Upload dialog missing");
  const picker = ctx.dialog().querySelector('[type="file"]');
  Object.defineProperty(picker, "files", {value: [new ctx.window.File(["photo"], "room.jpg", {type: "image/jpeg"})]});
  picker.dispatchEvent(new ctx.window.Event("change", {bubbles: true})); await ctx.loaded();
  ctx.dialog().querySelector('[type="checkbox"]').click(); await delay(0);
  ctx.dialog().querySelector("form").dispatchEvent(new ctx.window.Event("submit", {bubbles: true, cancelable: true}));
  await until(() => ctx.xhrs.length, "Upload did not start");
  const requestId = ctx.xhrs[0].body.get("requestId");
  ctx.completeUpload(true);
  await until(() => [...ctx.container.querySelectorAll(".roman-local-media button")].some((button) => button.textContent === "Check status"), "Interrupted upload lost its recoverable card");
  ctx.camera().click(); await until(ctx.dialog, "Recoverable upload draft was lost"); await ctx.loaded();
  ctx.dialog().querySelector("form").dispatchEvent(new ctx.window.Event("submit", {bubbles: true, cancelable: true}));
  await until(() => !ctx.container.querySelector(".roman-local-media") && ctx.sent.length === 1, "Saved upload did not recover and continue discovery");
  assert.equal(ctx.xhrs.length, 1, "A successful but unacknowledged upload must not be resubmitted");
  assert.ok(ctx.calls.filter((call) => call.path.endsWith("/upload-status")).every((call) => call.query.get("requestId") === requestId));
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.session.getSnapshot().conversation.messages.flatMap((message) => message.parts).filter((part) => part.type === "media" && part.kind === "window").length, 1, "Status recovery must retain one uploaded-photo card");
});

test("lost upload acknowledgement recovery preserves a later saved-image name instead of restoring the provisional title", async (t) => {
  const ctx = await setup(t, {loseUpload: true});
  await uploadRoom(ctx);
  const requestId = ctx.xhrs[0].body.get("requestId");
  assert.equal(ctx.xhrs[0].body.get("title"), "Uploaded image");
  ctx.completeUpload(true);
  await until(() => [...ctx.container.querySelectorAll(".roman-local-media button")].some((button) => button.textContent === "Check status"), "Interrupted upload did not retain its recoverable attempt");
  await ctx.selectTab("Gallery");
  await until(() => ctx.container.querySelector('.roman-gallery [aria-label="View Uploaded image"]'), "Saved upload did not appear in Gallery");
  ctx.setWindows([{...photo(), createdAt: new Date().toISOString(), title: "Daughter's bedroom", revision: 2}]);
  await ctx.selectTab("Chat");
  [...ctx.container.querySelectorAll(".roman-local-media button")].find((button) => button.textContent === "Check status").click();
  await until(() => !ctx.container.querySelector(".roman-local-media") && ctx.sent.length === 1, "Renamed upload did not recover");
  assert.equal(ctx.xhrs.length, 1, "A recovered upload is never submitted twice");
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/rename")).length, 0, "Recovery must not undo a later Roman name");
  assert.equal(ctx.sent[0], "My image “Daughter's bedroom” is saved.");
  assert.ok(ctx.calls.filter((call) => call.path.endsWith("/upload-status")).every((call) => call.query.get("requestId") === requestId));
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/start")).length, 0);
  await ctx.selectTab("Gallery");
  assert.ok(ctx.container.querySelector('.roman-gallery [aria-label="View Daughter\'s bedroom"]'));
  assert.equal(ctx.container.querySelector('.roman-gallery [aria-label="View Uploaded image"]'), null);
});

test("an interrupted upload reconciles saving to ready without resending or reselecting the image", async (t) => {
  let firstCheck = true;
  const ctx = await setup(t, {onUploadStatus: () => {
    if (firstCheck) { firstCheck = false; return {status: "saving", window: null}; }
    return {status: "ready", window: ctx.savePhoto()};
  }});
  await uploadRoom(ctx);
  const requestId = ctx.xhrs[0].body.get("requestId");
  ctx.xhrs[0].fail();
  await until(() => buttonWithText(ctx.container, "Check status") === undefined &&
    ctx.container.querySelector('.roman-local-media [role="status"]')?.textContent === "Checking your upload",
  "Interrupted upload did not present its current status check");
  await until(() => ctx.sent.length === 1 && !ctx.container.querySelector(".roman-local-media"), "A saved upload did not resume its original chat once", 500);
  assert.deepEqual(ctx.sent, ["My image is saved."]);
  assert.equal(ctx.xhrs.length, 1);
  assert.equal(ctx.session.getSnapshot().conversation.current.selectedWindow.id, windowId);
  const statusReads = ctx.calls.filter((call) => call.path.endsWith("/upload-status"));
  assert.equal(statusReads.length, 2);
  assert.ok(statusReads.every((call) => call.body === null && call.query.get("requestId") === requestId));
  assert.equal(ctx.calls.filter((call) => /\/(?:select|start)$/.test(call.path)).length, 0);
});

test("Check status only reads an absent upload until an explicit retry reuses the original consent, file and ID", async (t) => {
  const ctx = await setup(t, {loseUpload: true});
  await uploadRoom(ctx);
  const first = ctx.xhrs[0].body;
  ctx.xhrs[0].fail();
  await until(() => buttonWithText(ctx.container, "Check status"), "Uncertain upload did not keep its Check status option");
  buttonWithText(ctx.container, "Check status").click();
  await until(() => buttonWithText(ctx.container, "Retry upload"), "Repeated not-found results did not enable explicit retry", 500);
  assert.equal(ctx.xhrs.length, 1, "Checking an absent upload must never POST the file");
  assert.deepEqual(ctx.sent, []);
  const retry = buttonWithText(ctx.container, "Retry upload");
  retry.click(); retry.click();
  await until(() => ctx.xhrs.length === 2 && ctx.xhrs[1].body, "Explicit retry did not send the original attempt", 500);
  for (const key of ["requestId", "consent", "photo", "conversationId", "title"]) assert.equal(ctx.xhrs[1].body.get(key), first.get(key));
  assert.equal(ctx.xhrs[1].body.get("consent"), "true");
  const statusReads = ctx.calls.filter((call) => call.path.endsWith("/upload-status"));
  assert.equal(statusReads.length, 7, "Both reconciliation windows must run before retrying after the failed read");
  assert.ok(statusReads.every((call) => call.body === null && call.query.get("requestId") === first.get("requestId")));
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1 && !ctx.container.querySelector(".roman-local-media"), "Explicit retry did not continue the saved upload once");
  await ctx.selectTab("Gallery");
  assert.equal(ctx.container.querySelectorAll(".roman-gallery .roman-window-card").length, 1);
  assert.equal(ctx.session.getSnapshot().conversation.messages.flatMap((message) => message.parts).filter((part) => part.type === "media" && part.kind === "window").length, 1);
  assert.equal(ctx.xhrs.length, 2);
  assert.deepEqual(ctx.sent, ["My image is saved."]);
});

test("a busy upload can be retried from its retained picker with one save and no initial status polling", async (t) => {
  const ctx = await setup(t);
  await uploadRoom(ctx);
  const request = ctx.xhrs[0].body;
  const statusReads = () => ctx.calls.filter((call) => call.path.endsWith("/upload-status"));
  ctx.xhrs[0].complete({error: {code: "gallery_upload_busy", message: "The gallery is busy. Please try again in a moment."}}, 429);
  await until(() => buttonWithText(ctx.container, "Retry upload"), "The rejected transfer did not become retryable");
  assert.equal(statusReads().length, 0, "The server declined this transfer before it could save");
  assert.equal(ctx.xhrs.length, 1, "Roman should wait for the shopper's retry");
  assert.deepEqual(ctx.sent, []);

  await ctx.selectTab("Gallery");
  ctx.camera().click();
  await until(ctx.dialog, "The picker did not retain the rejected upload");
  await ctx.loaded();
  assert.equal(ctx.dialog().querySelector('[type="checkbox"]').checked, true);
  ctx.dialog().querySelector('button[type="submit"]').click();
  await until(() => ctx.xhrs.length === 2 && ctx.xhrs[1].body, "The reopened picker did not retry the upload", 500);
  for (const key of ["requestId", "consent", "photo", "title"]) assert.equal(ctx.xhrs[1].body.get(key), request.get(key));
  assert.equal(statusReads().length, 3, "The manual retry still verifies that the request ID is absent");
  ctx.completeUpload();
  await until(() => ctx.sent.length === 1 && !ctx.container.querySelector(".roman-local-media"), "Retried upload did not resume the original chat");
  assert.deepEqual(ctx.sent, ["My image is saved."]);
  assert.equal(ctx.xhrs.length, 2);
  assert.equal(ctx.session.getSnapshot().conversation.messages.flatMap((message) => message.parts).filter((part) => part.type === "media" && part.kind === "window").length, 1);
});

test("an explicit retry observes a late saved upload before sending any bytes again", async (t) => {
  const ctx = await setup(t);
  await uploadRoom(ctx);
  ctx.xhrs[0].fail();
  await until(() => buttonWithText(ctx.container, "Retry upload"), "Absent upload did not become retryable", 500);
  ctx.savePhoto();
  buttonWithText(ctx.container, "Retry upload").click();
  await until(() => ctx.sent.length === 1 && !ctx.container.querySelector(".roman-local-media"), "Late save was not recovered");
  assert.equal(ctx.xhrs.length, 1);
  assert.deepEqual(ctx.sent, ["My image is saved."]);
});

test("a pending status stays non-retryable and End Chat cancels reconciliation", async (t) => {
  let reads = 0, hold = false, statusSignal;
  const ctx = await setup(t, {onUploadStatus: (signal) => {
    if (!hold) return {status: ++reads === 1 ? "saving" : "not_found", window: null};
    statusSignal = signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
  }});
  await uploadRoom(ctx);
  ctx.xhrs[0].fail();
  await until(() => buttonWithText(ctx.container, "Check status"), "An ambiguous save must leave a read-only check", 500);
  assert.equal(reads, 3);
  assert.equal(buttonWithText(ctx.container, "Retry upload"), undefined);
  assert.deepEqual(ctx.sent, []);
  hold = true;
  buttonWithText(ctx.container, "Check status").click();
  await until(() => statusSignal, "Explicit status check did not start");
  await endChat(ctx);
  await until(() => statusSignal.aborted, "End Chat did not cancel the active status read");
  assert.equal(ctx.xhrs.length, 1);
  assert.equal(ctx.session.getSnapshot().conversation, null);
  assert.deepEqual(ctx.sent, []);
  assert.equal(ctx.container.querySelector(".roman-local-media"), null);
});

test("a lost conversation refresh after upload acknowledgement keeps the saved photo and one advisor continuation", async (t) => {
  let loseRefresh = true;
  const ctx = await setup(t, {onRefresh: () => {
    if (loseRefresh) { loseRefresh = false; throw new Error("Conversation refresh lost"); }
  }});
  await uploadRoom(ctx);
  ctx.completeUpload();
  await until(() => buttonWithText(ctx.container, "Check status"), "Saved photo did not keep a way to refresh the existing chat");
  assert.deepEqual(ctx.sent, []);
  buttonWithText(ctx.container, "Check status").click();
  await until(() => ctx.sent.length === 1 && !ctx.container.querySelector(".roman-local-media"), "Checking the saved photo did not refresh its original selection");
  assert.equal(ctx.xhrs.length, 1);
  assert.equal(ctx.session.getSnapshot().conversation.current.selectedWindow.id, windowId);
  assert.equal(ctx.calls.filter((call) => /\/(?:select|start)$/.test(call.path)).length, 0);
  assert.deepEqual(ctx.sent, ["My image is saved."]);
});

test("End Chat during an accepted photo upload preserves the photo without silently creating another chat or discovery turn", async (t) => {
  const ctx = await setup(t);
  ctx.camera().click(); await until(ctx.dialog, "Upload dialog missing");
  const picker = ctx.dialog().querySelector('[type="file"]');
  Object.defineProperty(picker, "files", {value: [new ctx.window.File(["photo"], "room.jpg", {type: "image/jpeg"})]});
  picker.dispatchEvent(new ctx.window.Event("change", {bubbles: true})); await ctx.loaded();
  ctx.dialog().querySelector('[type="checkbox"]').click(); await delay(0);
  ctx.dialog().querySelector("form").dispatchEvent(new ctx.window.Event("submit", {bubbles: true, cancelable: true}));
  await until(() => ctx.xhrs.length, "Upload did not start");
  await endChat(ctx);
  await until(() => ctx.container.querySelector(".roman-welcome"), "End Chat did not return to welcome");
  ctx.completeUpload(); await delay(30);
  assert.equal(ctx.session.getSnapshot().conversation, null);
  assert.deepEqual(ctx.sent, []);
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/select") || call.path.endsWith("/start")).length, 0);
  assert.equal(ctx.container.querySelector(".roman-local-media"), null);
  await ctx.selectTab("Gallery");
  assert.match(ctx.container.querySelector(".roman-gallery").textContent, /Uploaded image/);
});

test("late selection acknowledgement after End Chat cannot clear a new review of the same saved window", async (t) => {
  let finishSelection;
  const selected = new Promise((resolve) => { finishSelection = resolve; });
  const original = conversation({parts: [{type: "media", version: 1, kind: "window", windowId, customerIntent: true}]});
  const ctx = await setup(t, {saved: true, conversation: original, onSelect: () => selected});
  const documentChoice = () => ctx.container.querySelector('.roman-inline-window [aria-label="Use Kitchen window"]');
  await until(documentChoice, "Inline saved image did not appear");
  documentChoice().click();
  await until(ctx.dialog, "Saved-window review did not open");
  await ctx.loaded();
  ctx.dialog().querySelector("form").dispatchEvent(new ctx.window.Event("submit", {bubbles: true, cancelable: true}));
  await until(() => ctx.calls.some((call) => call.path.endsWith("/select")), "Selection did not start");
  await endChat(ctx);
  await until(() => ctx.container.querySelector(".roman-welcome"), "End Chat did not clear chat");
  ctx.update({conversation: {...original, id: "next-conversation"}});
  await until(documentChoice, "Saved image did not appear in the new chat");
  documentChoice().click();
  await until(ctx.dialog, "Saved-window review did not open in the new chat");
  await ctx.loaded();
  finishSelection(); await delay(40);
  assert.ok(ctx.dialog().querySelector(".roman-photo-preview img"), "Old selection completion must not clear the new window review");
  assert.deepEqual(ctx.sent, [], "Old selection must not start discovery after End Chat");
  assert.equal(ctx.session.getSnapshot().conversation.id, "next-conversation");
});

test("inline visualization, quick answers and full screen comparison appear before text reveal, with no implicit customer turn", async (t) => {
  const ctx = await setup(t, {active: true, saved: true});
  ctx.setCompletedJob();
  const question = {type: "question", version: 1, invocationId: questionId, question: "What would you like next?", answers: ["Keep shopping", "View cart"]};
  const reply = row("reply", "assistant", [{type: "text", text: "Here is your room preview. ".repeat(80)}, {type: "media", version: 1, kind: "visualization", jobId, customerIntent: false}, question]);
  const next = conversation({active: true});
  next.current = {...next.current, hasCustomerReply: true, pendingQuestion: question};
  next.messages = [row("customer", "user", [{type: "text", text: "Show me the preview."}])];
  ctx.update({conversation: historySnapshot({...next, current: {...next.current, pendingQuestion: null}})});
  await until(() => ctx.container.querySelector(".roman-message-user"), "Customer row did not mount the timeline");
  next.messages = [...next.messages, reply];
  ctx.update({conversation: historySnapshot(next)});
  await until(() => ctx.container.querySelector(".roman-inline-media .roman-visualization-card"), "Inline result waited for typewriter text");
  const previewCard = ctx.container.querySelector(".roman-inline-media .roman-visualization-card");
  const cardTarget = previewCard.querySelector("button.roman-window-choice");
  const productName = cardTarget.querySelector(".roman-product-title");
  assert.equal(productName.textContent, "Linen blind");
  assert.equal(cardTarget.querySelector(".roman-product-price").textContent, "Kitchen window");
  assert.equal(cardTarget.querySelector("button"), null);
  assert.doesNotMatch(previewCard.textContent, /AI preview only/);
  const offered = ctx.container.querySelector(".roman-question");
  assert.ok(offered, "Quick answers appear with the visualization before prose finishes");
  assert.equal(offered.closest('[aria-hidden="true"], [inert]'), null);
  productName.click();
  await until(() => ctx.container.querySelector('.roman-visualization-fullscreen [role="slider"]'), "Full screen comparison did not resolve its private assets");
  assert.equal(ctx.container.querySelector('.roman-visualization-fullscreen input[type="file"]'), null);
  assert.equal(fullscreenViewer(ctx).querySelector("h2").textContent, "Linen blind");
  assert.ok([...fullscreenViewer(ctx).querySelectorAll("p")].some((item) => item.textContent === "Shown in 'Kitchen window'"));
  assert.equal(downloadButton(fullscreenViewer(ctx)).nextElementSibling?.textContent.trim(), "Delete this image");
  assert.match(ctx.dialog().textContent, /AI preview only/);
  assert.deepEqual(ctx.sent, []);
  assert.ok(ctx.calls.filter((call) => call.path.includes("/media/")).every((call) => !call.query.size), "Private URLs must not expose capability tokens");
});

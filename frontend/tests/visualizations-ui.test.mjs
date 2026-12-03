import assert from "node:assert/strict";
import { cwd } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {ImageComparison} from './shared/visualizations/ImageComparison';
      import {saveVisualization} from './shared/visualizations/save-visualization';
      import {UploadModal} from './frontend/src/visualizations/UploadModal';
      import {WindowCard,WindowCarousel} from './frontend/src/visualizations/WindowCard';
      import {PrivateImage} from './frontend/src/visualizations/PrivateImage';
      import {ImageViewer} from './shared/visualizations/ImageViewer';
      import {VisualizationCard,estimatedGenerationProgress} from './frontend/src/visualizations/VisualizationCard';
      import {photoAnalysisProgress,usePhotoAnalysisClock} from './frontend/src/visualizations/photo-analysis-progress';
      export {saveVisualization, estimatedGenerationProgress, photoAnalysisProgress, flushSync};
      function PhotoAnalysisClock({analyses}) {
        const now=usePhotoAnalysisClock(analyses);
        return <output>{photoAnalysisProgress(analyses[0],now) ?? 'expired'}</output>;
      }
      export function mount(target, kind) {
        const root=createRoot(target);
        const Component={comparison:ImageComparison,upload:UploadModal,window:WindowCard,windows:WindowCarousel,image:PrivateImage,viewer:ImageViewer,visualization:VisualizationCard,analysisClock:PhotoAnalysisClock}[kind];
        return {render(props){flushSync(()=>root.render(<Component {...props}/>));},dispose(){flushSync(()=>root.unmount());}};
      }
    `,
    resolveDir: cwd(), loader: "tsx",
  },
  bundle: true, write: false, format: "iife", globalName: "RomanMediaTest", platform: "browser", jsx: "automatic",
  loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' },
});

function setup(t, kind) {
  const dom = new JSDOM("<!doctype html><button data-roman-upload>Upload</button><div id='mount'></div>", {
    runScripts: "outside-only", url: "https://shop.example/", pretendToBeVisual: true,
  });
  const {window} = dom;
  const errors = [];
  window.console.error = (...args) => errors.push(args);
  window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  window.HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  window.HTMLImageElement.prototype.decode = function () { return this.src.includes("unavailable") ? Promise.reject(new Error("bad")) : Promise.resolve(); };
  Object.defineProperty(window.HTMLImageElement.prototype, "naturalWidth", { get: () => 100 });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100});
  const pointers = new Set();
  window.HTMLElement.prototype.setPointerCapture = (id) => pointers.add(id);
  window.HTMLElement.prototype.hasPointerCapture = (id) => pointers.has(id);
  window.HTMLElement.prototype.releasePointerCapture = (id) => pointers.delete(id);
  const observers = [];
  window.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {} disconnect() {}
  };
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.eval(bundle.outputFiles[0].text);
  const mount = window.document.querySelector("#mount");
  const api = kind ? window.RomanMediaTest.mount(mount, kind) : null;
  t.after(() => { api?.dispose(); assert.deepEqual(errors, []); window.close(); });
  return {window, mount, api, observers, exports: window.RomanMediaTest};
}

function pointer(window, element, type, values) {
  const event = new window.Event(type, {bubbles: true, cancelable: true});
  Object.assign(event, {pointerId: 1, pointerType: "touch", button: 0, isPrimary: true, clientX: 100, clientY: 0}, values);
  element.dispatchEvent(event);
}

const completedPreview = {id: "preview", windowId: "room", windowTitle: "Kitchen", productPath: "/products/linen", productTitle: "Linen blind", status: "completed", width: 800, height: 600, createdAt: "2026-10-08T12:00:00Z", startedAt: null, completedAt: "2026-10-08T12:00:20Z", error: null, resultAvailable: true};

test("failed previews show a single retry in the overlay and retain detail when retry is unavailable", async (t) => {
  const {mount, api} = setup(t, "visualization");
  const job = {...completedPreview, status: "failed", resultAvailable: false, error: "The product images could not be prepared. Please try again."};
  api.render({job});
  assert.equal(mount.querySelector("button"), null);
  assert.equal(mount.querySelector(".roman-generation-content small").textContent, job.error);
  const retried = [];
  api.render({job, onRetry: async (item, requestId) => retried.push({id: item.id, requestId})});
  const overlay = mount.querySelector(".roman-generation-content");
  const retry = overlay.querySelector("button");
  assert.equal(retry.textContent, "Try again");
  assert.equal(mount.querySelector("[role='status']").textContent, "We could not create this visualization");
  assert.equal(mount.querySelectorAll("button").length, 1);
  assert.doesNotMatch(overlay.textContent, /could not be prepared/);
  assert.equal(mount.querySelector(".roman-window-choice"), null);
  retry.click();
  await delay(0);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].id, job.id);
  assert.match(retried[0].requestId, /^[a-f0-9-]{36}$/);
  assert.equal(mount.querySelector("button"), null);
  assert.match(mount.textContent, /New preview started/);
});

test("fullscreen image deletion requires confirmation and blocks repeated or cancelled pending requests", async (t) => {
  const {window, mount, api} = setup(t, "viewer");
  let calls = 0, closed = 0, finish;
  api.render({title: "Kitchen", width: 600, height: 800, loadImage: async () => null, filename: "kitchen.jpg",
    onDelete: () => { calls++; return new Promise((resolve) => { finish = resolve; }); }, onClose: () => { closed++; }});
  const remove = [...mount.querySelectorAll("button")].find((button) => button.textContent === "Delete this image");
  const confirmation = () => mount.querySelector(".roman-image-delete-confirmation");
  const open = async () => {
    remove.focus(); remove.click();
    await delay(5);
    return confirmation();
  };
  let dialog = await open();
  assert.equal(calls, 0);
  assert.equal(dialog.querySelector("h2").textContent, "Delete this image?");
  assert.match(dialog.textContent, /Previews using it keep the original for Before\/After/);
  assert.equal(window.document.activeElement.textContent, "Cancel");
  dialog.querySelector("button").click(); await delay(5);
  assert.equal(confirmation(), null);
  assert.equal(window.document.activeElement, remove);
  assert.equal(calls, 0);
  dialog = await open();
  dialog.dispatchEvent(new window.Event("cancel", {cancelable: true})); await delay(5);
  assert.equal(confirmation(), null);
  dialog = await open();
  const confirm = dialog.querySelector("[data-roman-confirm-delete-image]");
  confirm.click(); confirm.click(); await delay(5);
  assert.equal(calls, 1);
  assert.equal(dialog.getAttribute("aria-busy"), "true");
  assert.ok([...dialog.querySelectorAll("button")].every((button) => button.disabled));
  dialog.dispatchEvent(new window.Event("cancel", {cancelable: true})); await delay(5);
  assert.equal(confirmation(), dialog);
  finish(); await delay(5);
  assert.equal(closed, 1);
  assert.equal(calls, 1);
});

test("failed full-size image deletion keeps the common confirmation open for retry", async (t) => {
  const {window, mount, api} = setup(t, "viewer");
  let calls = 0, closed = 0;
  api.render({title: "Linen blind", roomName: "Kitchen", width: 600, height: 800, loadImage: async () => null, before: async () => null,
    filename: "preview.jpg", onClose: () => { closed++; }, onDelete: async () => { if (++calls === 1) throw new window.Error("Please retry."); }});
  [...mount.querySelectorAll("button")].find((button) => button.textContent === "Delete this image").click(); await delay(5);
  assert.match(mount.querySelector(".roman-image-delete-confirmation").textContent, /permanently deletes this preview/);
  mount.querySelector("[data-roman-confirm-delete-image]").click(); await delay(5);
  assert.equal(mount.querySelector('[role="alert"]').textContent, "Please retry.");
  assert.equal(mount.querySelector("[data-roman-confirm-delete-image]").disabled, false);
  mount.querySelector("[data-roman-confirm-delete-image]").click(); await delay(5);
  assert.equal(calls, 2);
  assert.equal(closed, 1);
});

test("image picker offers one upload card before named images and keeps upload and selection separate", (t) => {
  const {mount, api} = setup(t, "windows");
  const windows = [{id: "kitchen", title: "Kitchen window"}, {id: "study", title: "Study window"}];
  const selected = []; let uploads = 0;
  api.render({windows, windowSource: (photo) => `/${photo.id}.jpg`, onUpload: () => uploads++, onSelect: (photo) => selected.push(photo.id)});
  const choices = [...mount.querySelectorAll(".roman-window-carousel button")];
  assert.equal(mount.querySelector('[role="region"]').getAttribute("aria-label"), "uploaded images");
  assert.deepEqual(choices.map((button) => button.getAttribute("aria-label") ?? button.textContent), ["Upload a room photo or mood board", "Use Kitchen window", "Use Study window"]);
  choices[0].click();
  assert.equal(uploads, 1);
  assert.deepEqual(selected, []);
  choices[2].click();
  assert.deepEqual(selected, ["study"]);
  assert.equal(uploads, 1);
});

test("an empty window picker retains the same carousel and a usable upload card", (t) => {
  const {mount, api} = setup(t, "windows");
  let uploads = 0;
  api.render({windows: [], windowSource: () => assert.fail("No saved photo should load"), onUpload: () => uploads++, onSelect: () => assert.fail("No saved photo should be selected")});
  assert.equal(mount.querySelectorAll(".roman-product-carousel").length, 1);
  assert.equal(mount.querySelectorAll(".roman-window-carousel li").length, 1);
  mount.querySelector("button").click();
  assert.equal(uploads, 1);
});

test("reference photo carousels show the named photos without upload, selection or preview actions", (t) => {
  const {mount, api} = setup(t, "windows");
  const forbidden = () => assert.fail("Reference photos must be read-only");
  api.render({windows: [{id: "kitchen", title: "Kitchen window"}, {id: "study", title: "Study window"}], referenceOnly: true, windowSource: (photo) => `/${photo.id}.jpg`, onUpload: forbidden, onSelect: forbidden});
  assert.equal(mount.querySelectorAll(".roman-window-carousel li").length, 2);
  assert.equal(mount.querySelector("button"), null);
  assert.doesNotMatch(mount.textContent, /Upload|Use this image/);
});

test("photo analysis progress estimates three seconds but stops immediately at terminal state or the ten-second deadline", (t) => {
  const {exports} = setup(t);
  const queuedAt = new Date(10_000).toISOString();
  const analysis = {status: "queued", queuedAt, startedAt: null, completedAt: null};
  assert.equal(exports.photoAnalysisProgress(analysis, 10_000), 0);
  assert.equal(exports.photoAnalysisProgress(analysis, 11_500), 47.5);
  assert.equal(exports.photoAnalysisProgress({...analysis, status: "analyzing"}, 13_000), 95);
  assert.equal(exports.photoAnalysisProgress(analysis, 15_000), 95);
  assert.equal(exports.photoAnalysisProgress(analysis, 19_999), 95);
  assert.equal(exports.photoAnalysisProgress(analysis, 20_000), null);
  assert.equal(exports.photoAnalysisProgress({...analysis, status: "completed"}, 10_500), null);
  assert.equal(exports.photoAnalysisProgress({...analysis, status: "failed"}, 10_500), null);
  assert.equal(exports.photoAnalysisProgress(undefined, 10_500), null);
});

test("photo analysis clock expires when its effect starts after the deadline", async (t) => {
  const {window, mount, api} = setup(t, "analysisClock");
  const analysis = {status: "queued", queuedAt: new Date(10_000).toISOString(), startedAt: null, completedAt: null};
  let reads = 0;
  window.Date.now = () => reads++ === 0 ? 19_700 : 20_001;
  window.setInterval = window.setTimeout = () => assert.fail("Expired analysis must not install a timer");
  api.render({analyses: [analysis]});
  await delay(0);
  assert.equal(mount.querySelector("output").textContent, "expired");
});

test("photo analysis clock keeps waiting when its expiry timer fires before the deadline", (t) => {
  const {window, mount, api, exports} = setup(t, "analysisClock");
  const analysis = {status: "queued", queuedAt: new Date(10_000).toISOString(), startedAt: null, completedAt: null};
  let now = 19_700, nextId = 0;
  const intervals = new Map(), timeouts = new Map();
  window.Date.now = () => now;
  window.setInterval = (callback, duration) => { const id = ++nextId; intervals.set(id, {callback, duration}); return id; };
  window.setTimeout = (callback, duration) => { const id = ++nextId; timeouts.set(id, {callback, duration}); return id; };
  window.clearInterval = (id) => intervals.delete(id);
  window.clearTimeout = (id) => timeouts.delete(id);
  const fireExpiry = () => {
    assert.equal(timeouts.size, 1);
    const [id, timer] = [...timeouts][0];
    timeouts.delete(id);
    exports.flushSync(timer.callback);
  };
  api.render({analyses: [analysis]});
  assert.equal(mount.querySelector("output").textContent, "95");
  assert.equal([...intervals.values()][0].duration, 100);
  assert.equal([...timeouts.values()][0].duration, 300);
  now = 19_999;
  fireExpiry();
  assert.equal(mount.querySelector("output").textContent, "95");
  assert.equal(intervals.size, 1, "An early expiry must retain the pending clock");
  assert.equal([...timeouts.values()][0].duration, 1);
  now = 20_000;
  fireExpiry();
  assert.equal(mount.querySelector("output").textContent, "expired");
  assert.equal(intervals.size, 0);
  assert.equal(timeouts.size, 0);
});

test("a saved upload card reserves the same image while analysis starts and finishes", (t) => {
  const {mount, api} = setup(t, "window");
  const props = {photo: {id: "kitchen", title: "Kitchen window"}, source: "/room.jpg", onSelect() {}};
  api.render({...props, analysisProgress: 38});
  const image = mount.querySelector(".roman-window-image");
  assert.equal(mount.querySelector('[role="progressbar"]').getAttribute("aria-valuenow"), "38");
  assert.equal(mount.querySelector(".roman-window-use"), null);
  api.render({...props, analysisProgress: null});
  assert.equal(mount.querySelector(".roman-window-image"), image);
  assert.equal(mount.querySelector('[role="progressbar"]'), null);
  assert.ok(mount.querySelector(".roman-window-use"));
});

test("comparison preserves vertical touch scroll, supports horizontal dragging and keyboard bounds", async (t) => {
  const {window, mount, api} = setup(t, "comparison");
  api.render({before: "/before.jpg", image: "/after.jpg", alt: "After visualization", width: 600, height: 800});
  await delay(25);
  const slider = mount.querySelector('[role="slider"]');
  assert.ok(slider);
  assert.equal(mount.firstElementChild.style.aspectRatio, "600 / 800");
  pointer(window, slider, "pointerdown", {});
  pointer(window, slider, "pointermove", {clientX: 105, clientY: 30});
  await delay(5);
  assert.equal(slider.getAttribute("aria-valuenow"), "50");
  pointer(window, slider, "pointercancel", {});
  pointer(window, slider, "pointerdown", {});
  pointer(window, slider, "pointermove", {clientX: 150, clientY: 2});
  await delay(5);
  assert.equal(slider.getAttribute("aria-valuenow"), "75");
  pointer(window, slider, "pointerup", {});
  slider.dispatchEvent(new window.KeyboardEvent("keydown", {key: "End", bubbles: true}));
  await delay(5);
  slider.dispatchEvent(new window.KeyboardEvent("keydown", {key: "ArrowRight", bubbles: true}));
  await delay(5);
  assert.equal(slider.getAttribute("aria-valuenow"), "100");
});

test("comparison keeps its reserved canvas and disables the slider if either image is unavailable", async (t) => {
  const {mount, api} = setup(t, "comparison");
  api.render({before: "/before.jpg", image: "/unavailable.jpg", alt: "After visualization", width: 800, height: 600});
  await delay(25);
  assert.equal(mount.querySelector('[role="slider"]'), null);
  assert.match(mount.textContent, /unavailable/);
  assert.equal(mount.firstElementChild.style.aspectRatio, "800 / 600");
});

test("comparison releases replaced private image leases while retaining the displayed pair", async (t) => {
  const {mount, api} = setup(t, "comparison");
  const active = new Set(); let count = 0;
  const source = () => { const url = `/private-${++count}.jpg`; active.add(url); return {url, release: () => active.delete(url)}; };
  api.render({before: source, image: source, alt: "After visualization"});
  await delay(25);
  assert.equal(active.size, 2);
  for (const image of mount.querySelectorAll("img")) assert.ok(active.has(image.getAttribute("src")));
  api.render({before: "/borrowed-before.jpg", image: "/borrowed-after.jpg", alt: "After visualization"});
  await delay(25);
  assert.equal(active.size, 0);
  assert.equal(mount.querySelector('[role="slider"]').getAttribute("aria-valuenow"), "50");
});

test("closing a comparison releases its loaded half without waiting for the other source", async (t) => {
  const {api} = setup(t, "comparison");
  const active = new Set();
  const lease = (url) => { active.add(url); return {url, release: () => active.delete(url)}; };
  let resolve;
  const pending = new Promise((done) => { resolve = done; });
  api.render({before: () => lease("/before.jpg"), image: () => pending, alt: "After visualization"});
  await delay(15);
  assert.equal(active.size, 1);
  api.render({before: "/replacement-before.jpg", image: "/replacement-after.jpg", alt: "After visualization"});
  await delay(15);
  assert.equal(active.size, 0, "loaded half should release even while the other request is pending");
  resolve(lease("/late-after.jpg"));
  await delay(15);
  assert.equal(active.size, 0, "late response must release without being rendered");
});

test("fullscreen viewer shares one display and download lease and releases both comparison images when replaced", async (t) => {
  const {window, mount, api} = setup(t, "viewer");
  const active = new Set(); let count = 0;
  const source = () => { const url = `/private-${++count}.jpg`; active.add(url); return {url, release: () => active.delete(url)}; };
  const result = () => Promise.resolve({...source(), blob: new window.Blob(["fixture"], {type: "image/jpeg"})});
  const props = {width: 600, height: 800, filename: "kitchen.jpg", onClose() {}};
  api.render({...props, title: "Linen blind", roomName: "Kitchen", loadImage: result, before: source});
  await delay(25);
  assert.equal(active.size, 2);
  assert.equal(mount.querySelector("h2").textContent, "Linen blind");
  assert.equal(mount.querySelector(".roman-visualization-dialog-subtitle").textContent, "Shown in 'Kitchen'");
  assert.equal(mount.querySelector(".roman-visualization-save").disabled, false);
  api.render({...props, title: "Unavailable", loadImage: async () => null});
  await delay(25);
  assert.equal(active.size, 0);
  assert.equal(mount.querySelector(".roman-visualization-save").disabled, true);
  api.render({...props, title: "Kitchen", loadImage: result});
  await delay(25);
  assert.equal(active.size, 1);
  assert.equal(mount.querySelector("img").alt, "Kitchen");
  assert.ok(mount.querySelector(".roman-visualization-viewer-footer"));
  assert.doesNotMatch(mount.textContent, /AI preview only/);
  assert.equal(mount.querySelector(".roman-visualization-save").disabled, false);
  api.render({...props, title: "Unavailable", loadImage: async () => null});
  await delay(25);
  assert.equal(active.size, 0);
});

test("private Gallery images resolve only near view and release decoded pixels offscreen", async (t) => {
  const {mount, api, observers} = setup(t, "image");
  let requests = 0;
  api.render({source: () => { requests++; return "/private.jpg"; }, sourceKey: "window-1", alt: "Kitchen"});
  assert.equal(requests, 0);
  observers[0].callback([{isIntersecting: true}]);
  await delay(10);
  assert.equal(requests, 1);
  assert.ok(mount.querySelector("img"));
  observers[0].callback([{isIntersecting: false}]);
  await delay(5);
  assert.equal(mount.querySelector("img"), null);
  observers[0].callback([{isIntersecting: true}]);
  await delay(5);
  assert.equal(requests, 2);
});

test("ordinary upload asks only for consent and uses a provisional name until Roman supplies one from context", async (t) => {
  const {window, mount, api} = setup(t, "upload");
  const submitted = [];
  const props = {
    draft: {file: new window.File(["jpeg"], "room.jpg", {type: "image/jpeg"}), window: null, preview: "/room.jpg", title: "", consent: false},
    onDraftChange() {}, onFile() {}, onSubmit: (draft) => submitted.push(draft), onClose() {},
  };
  window.document.querySelector("[data-roman-upload]").focus();
  api.render(props);
  assert.equal(window.document.activeElement.getAttribute("aria-label"), "Close");
  assert.equal(mount.querySelector("[role='tablist']"), null);
  assert.equal(mount.querySelector('[type="text"]'), null);
  assert.equal(mount.querySelectorAll('[type="checkbox"]').length, 1);
  assert.doesNotMatch(mount.textContent, /Clean up my room/);
  await delay(10);
  mount.querySelector("img").dispatchEvent(new window.Event("load"));
  await delay(5);
  assert.equal(mount.querySelector("button[type='submit']").disabled, true);
  api.render({...props, draft: {...props.draft, consent: true}});
  await delay(5);
  const button = mount.querySelector("button[type='submit']");
  assert.equal(button.textContent, "Upload image");
  assert.equal(button.disabled, false);
  mount.querySelector("form").dispatchEvent(new window.Event("submit", {bubbles: true, cancelable: true}));
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].title, "Uploaded image");
  assert.equal("cleanup" in submitted[0], false);
  api.dispose();
  assert.equal(window.document.activeElement.getAttribute("data-roman-upload"), "");
});

test("new uploads require consent and use the default name", async (t) => {
  const {window, mount, api} = setup(t, "upload");
  const submitted = [];
  const props = {
    draft: {file: new window.File(["jpeg"], "mood-board.jpg", {type: "image/jpeg"}), window: null, preview: "/board.jpg", title: "", consent: false},
    onDraftChange() {}, onFile() {}, onSubmit: (draft) => submitted.push(draft), onClose() {},
  };
  api.render(props);
  await delay(10);
  mount.querySelector("img").dispatchEvent(new window.Event("load"));
  await delay(5);
  assert.equal(mount.querySelector('[type="text"]'), null);
  assert.equal(mount.querySelector("button[type='submit']").disabled, true);
  api.render({...props, draft: {...props.draft, consent: true}});
  await delay(5);
  assert.equal(mount.querySelector("button[type='submit']").disabled, false);
  mount.querySelector("form").dispatchEvent(new window.Event("submit", {bubbles: true, cancelable: true}));
  assert.equal(submitted[0].title, "Uploaded image");
});

test("saved-image review reuses consent, title and identity", async (t) => {
  const {window, mount, api} = setup(t, "upload");
  const photo = {id: "window-1", title: "Kitchen", revision: 3, width: 600, height: 800, cleanup: true, createdAt: "2026-10-06"};
  const submitted = [];
  api.render({draft: {file: null, window: photo, preview: "/saved.jpg", title: photo.title, consent: true},
    onDraftChange() {}, onFile() {}, onSubmit: (draft) => submitted.push(draft), onClose() {}});
  await delay(10);
  mount.querySelector("img").dispatchEvent(new window.Event("load"));
  await delay(5);
  assert.equal(mount.querySelectorAll("input[type='checkbox']").length, 0);
  assert.equal(mount.querySelector('[type="text"]'), null);
  assert.equal(mount.querySelector("button[type='submit']").textContent, "Use image");
  mount.querySelector("form").dispatchEvent(new window.Event("submit", {bubbles: true, cancelable: true}));
  assert.equal(submitted[0].window.id, "window-1");
  assert.equal(submitted[0].title, "Kitchen");
  assert.equal(submitted[0].file, null);
});

test("native share cancellation never initiates a download; unsupported or failed share does", async (t) => {
  const {window, exports} = setup(t);
  let downloads = 0;
  window.HTMLAnchorElement.prototype.click = () => downloads++;
  window.navigator.canShare = () => true;
  const asset = {url: "blob:private", blob: new window.Blob(["jpeg"], {type: "image/jpeg"})};
  window.navigator.share = () => Promise.reject(new window.DOMException("cancelled", "AbortError"));
  assert.equal(await exports.saveVisualization(asset, "roman.jpg", true), "cancelled");
  assert.equal(downloads, 0);
  window.navigator.share = () => Promise.reject(new Error("unsupported"));
  assert.equal(await exports.saveVisualization(asset, "roman.jpg", true), "downloaded");
  assert.equal(downloads, 1);
  window.navigator.share = () => Promise.resolve();
  assert.equal(await exports.saveVisualization(asset, "roman.jpg", true), "shared");
  assert.equal(downloads, 1);
});

test("estimated generation advances linearly for fifteen seconds and stops at 95%", (t) => {
  const {exports} = setup(t);
  assert.equal(exports.estimatedGenerationProgress(1000, 500), 0);
  assert.equal(exports.estimatedGenerationProgress(1000, 8500), 47.5);
  assert.equal(exports.estimatedGenerationProgress(1000, 16000), 95);
  assert.equal(exports.estimatedGenerationProgress(1000, 100000), 95);
  assert.equal(exports.estimatedGenerationProgress(NaN, 100000), 0);
});

test("preview preparation keeps the photo ready until dispatch, and saved results replace the estimate", (t) => {
  const {window, mount, api, exports} = setup(t, "visualization");
  let now = 30_000, hidden = false, tick;
  window.Date.now = () => now;
  Object.defineProperty(window.document, "hidden", {get: () => hidden});
  window.setInterval = (callback, duration) => { assert.equal(duration, 200); tick = callback; return 1; };
  window.clearInterval = () => { tick = undefined; };
  const timestamp = (value) => new Date(value).toISOString();
  const preparing = {...completedPreview, status: "preparing_assets", createdAt: timestamp(1000), completedAt: null, resultAvailable: false};
  api.render({job: preparing});
  const bar = mount.querySelector('[role="progressbar"]');
  assert.equal(bar.getAttribute("aria-valuetext"), "Room photo ready. Preparing your visualization.");
  assert.equal(bar.getAttribute("aria-valuenow"), "100");
  assert.equal(tick, undefined);

  const generating = {...preparing, status: "generating", startedAt: timestamp(now)};
  api.render({job: generating});
  assert.equal(mount.querySelector('[role="progressbar"]'), bar);
  assert.equal(bar.getAttribute("aria-valuenow"), "0");
  now += 7500;
  exports.flushSync(tick);
  assert.equal(bar.getAttribute("aria-valuenow"), "48");

  const changeVisibility = () => exports.flushSync(() => window.document.dispatchEvent(new window.Event("visibilitychange")));
  hidden = true;
  changeVisibility();
  assert.equal(tick, undefined);
  now += 15_000;
  hidden = false;
  changeVisibility();
  assert.equal(bar.getAttribute("aria-valuetext"), "Still generating. Estimated progress.");
  assert.equal(bar.getAttribute("aria-valuenow"), "95");
  api.render({job: {...generating, status: "saving"}});
  assert.equal(bar.getAttribute("aria-valuenow"), "95");
  assert.equal(mount.querySelector(".roman-window-use"), null);

  api.render({job: {...generating, status: "completed", completedAt: timestamp(now), resultAvailable: true}, onOpen() {}});
  assert.equal(mount.querySelector('[role="progressbar"]'), null);
  assert.ok(mount.querySelector(".roman-window-use"));
  assert.equal(tick, undefined);
});

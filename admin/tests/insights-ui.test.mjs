import assert from "node:assert/strict";
import { cwd } from "node:process";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const [viewBundle, routeBundle] = await Promise.all([
  build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import * as views from './admin/insights/ConversationViews';
        import * as pricingViews from './admin/pricing/PricingViews';
        import * as spendViews from './admin/insights/SpendViews';
        import * as metricsViews from './admin/insights/SessionMetricsView';
        import { ChatVolumeView } from './admin/insights/ChatVolumeView';
        export * from './admin/insights/format';
        export { readSpendRange } from './admin/insights/spend';
        export function dispatch(node, event) { flushSync(() => node.dispatchEvent(event)); }
        export function mount(container) {
          const root = createRoot(container);
          return {
            render(name, props) {
              const View = views[name] ?? pricingViews[name] ?? spendViews[name] ?? metricsViews[name] ?? { ChatVolumeView }[name];
              flushSync(() => root.render(<View {...props} />));
            },
            dispose() { root.unmount(); },
          };
        }
      `,
      resolveDir: cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "RomanInsightsTest",
    platform: "browser",
    jsx: "automatic",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
  }),
  build({
    stdin: {
      contents: `
        export { loader as layoutLoader } from './admin/routes/app.tsx';
        export { loader as overviewLoader } from './admin/routes/app._index.tsx';
        export { loader as inspectionLoader } from './admin/routes/app.conversations.$id.tsx';
      `,
      resolveDir: cwd(),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    loader: { ".css": "empty" },
    plugins: [
      {
        name: "inspection-route-boundaries",
        setup(build) {
          build.onResolve(
            { filter: /(?:shopify|db|repository|spend|session-metrics|chat-volume)\.server$/ },
            (args) => ({ path: args.path, namespace: "mock" }),
          );
          build.onResolve(
            {
              filter:
                /^(?:react-router|@shopify\/shopify-app-react-router\/(?:react|server))$/,
            },
            (args) => ({ path: args.path, namespace: "mock" }),
          );
          build.onLoad({ filter: /chat-volume\.server$/, namespace: "mock" }, () => ({
            contents: "export const getChatVolume = (...args) => mock.chatVolume(...args);",
          }));
          build.onLoad({ filter: /visualizations\/repository\.server$/, namespace: "mock" }, () => ({
            contents: "export const eraseGalleryMedia = () => {}; export const inspectGalleryMediaErasure = () => {};",
          }));
          build.onLoad({ filter: /db\.server$/, namespace: "mock" }, () => ({
            contents: "export default {};",
          }));
          build.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
            contents: args.path.endsWith("shopify.server")
              ? "export const authenticate = { admin: (request) => mock.authenticate(request) };"
              : args.path.endsWith("spend.server")
                ? "export const getDailySpendReport = (...args) => mock.spend(...args);"
                : args.path.endsWith("session-metrics.server")
                  ? "export const getSessionMetrics = (...args) => mock.metrics(...args);"
                  : args.path.endsWith("repository.server")
                    ? "export const getConversationOverview = (...args) => mock.overview(...args); export const getConversationInspection = (...args) => mock.inspection(...args);"
                    : args.path === "react-router"
                      ? "export const data = (value, init) => ({data:value, init}); export const useFetcher=()=>{}; export const useLoaderData=()=>{}; export const useRevalidator=()=>{}; export const Outlet=()=>null; export const useRouteError=()=>{}; export const Link=()=>null; export const useSearchParams=()=>[];"
                      : args.path.endsWith("/react")
                        ? "export const AppProvider=()=>null;"
                        : "export const boundary={headers:()=>({})};",
          }));
        },
      },
    ],
  }),
]);

const ORIGIN = "https://hd-dev-single.myshopify.com";
const NOW = "2026-09-15T10:00:00.000Z";
const ID = "78b1ba71-5a92-40ef-a9db-768a0c96a2e0";
const EMPTY_USAGE = {
  inputTokens: null,
  cachedInputTokens: null,
  cacheWriteInputTokens: null,
  outputTokens: null,
  reasoningTokens: null,
  totalTokens: null,
  modelCalls: 2,
  reportedModelCalls: 0,
  voiceSeconds: null,
  voiceSessions: 1,
  reportedVoiceSessions: 0,
};
const EMPTY_COST = {
  totalUsd: null,
  modelUsd: null,
  voiceUsd: null,
  imageUsd: null,
  pricedModelCalls: 0,
  unpricedModelCalls: 0,
  pricedVoiceSessions: 0,
  unpricedVoiceSessions: 0,
  pricedImageAttempts: 0,
  unpricedImageAttempts: 0,
  estimatedImageAttempts: 0,
};

function setupView(t) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "https://roman.example/app",
    runScripts: "outside-only",
  });
  dom.window.eval(
    `${viewBundle.outputFiles[0].text}\nwindow.api = RomanInsightsTest;`,
  );
  const container = dom.window.document.querySelector("#root");
  const view = dom.window.api.mount(container);
  t.after(() => {
    view.dispose();
    dom.window.close();
  });
  return { ...view, container, api: dom.window.api };
}

function setupRoutes(shop = "hd-dev-single.myshopify.com") {
  const calls = [];
  const mock = {
    authenticate: async (request) => {
      calls.push(["authenticate", request]);
      return { session: { shop } };
    },
    overview: async (...args) => {
      calls.push(["overview", ...args]);
      return { page: args[1] };
    },
    spend: async (...args) => {
      calls.push(["spend", ...args]);
      return args[1];
    },
    metrics: async (...args) => {
      calls.push(["metrics", ...args]);
      return { sessions: 0 };
    },
    chatVolume: async (...args) => {
      calls.push(["chatVolume", ...args]);
      return { counts: Array(24).fill(0) };
    },
    inspection: async (...args) => {
      calls.push(["inspection", ...args]);
      return { conversation: { id: args[1] } };
    },
  };
  const module = { exports: {} };
  runInNewContext(routeBundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    mock,
    Response,
    URL,
    URLSearchParams,
    process: { env: { SHOPIFY_API_KEY: "public-app-key" } },
  });
  return { ...module.exports, calls, mock };
}

test("inspection resolves current photo names and tombstones without leaking storage paths", (t) => {
  const { render, container } = setupView(t);
  const windowId = "8719f7a8-1239-4d0f-ae31-21ac0b466ae2";
  const messages = [
    {
      id: "photo",
      role: "context",
      status: "complete",
      createdAt: NOW,
      parts: [
        {
          type: "media",
          version: 1,
          kind: "window",
          windowId,
          title: "Old title",
          customerIntent: true,
        },
      ],
    },
  ];
  render("ConversationTimeline", {
    origin: ORIGIN,
    conversationId: ID,
    messages,
    media: {
      windows: [
        {
          id: windowId,
          title: "Nursery window",
          width: 1000,
          height: 800,
          available: true,
          deletable: true,
        },
      ],
      visualizations: [],
    },
  });
  assert.match(container.textContent, /Nursery window/);
  assert.doesNotMatch(container.textContent, /Old title/);
  assert.equal(
    container.querySelector("img").getAttribute("src"),
    `/app/conversations/${ID}/media/window/${windowId}`,
  );
  assert.equal(container.querySelector("button").textContent.trim(), "View image");
  assert.doesNotMatch(container.textContent, /Delete (photo|this image)/);
  render("ConversationTimeline", {
    origin: ORIGIN,
    conversationId: ID,
    messages,
    media: {
      windows: [
        {
          id: windowId,
          title: "Nursery window",
          width: 1000,
          height: 800,
          available: false,
          deletable: false,
        },
      ],
      visualizations: [],
    },
  });
  assert.equal(container.querySelector("img"), null);
  assert.match(container.textContent, /unavailable|deleted/i);
});

test("inspection opens fullscreen media and confirms deletion only for this conversation's images", async (t) => {
  const { render, container, api } = setupView(t);
  const { defaultView: window } = container.ownerDocument;
  window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  window.HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  window.HTMLImageElement.prototype.decode = async function () {};
  Object.defineProperty(window.HTMLImageElement.prototype, "naturalWidth", { get: () => 1000 });
  const requests = [];
  let nextUrl = 0;
  window.URL.createObjectURL = () => `blob:https://roman.example/${++nextUrl}`;
  window.URL.revokeObjectURL = () => {};
  window.fetch = async (url, { method = "GET", credentials, cache }) => {
    requests.push({ method, url, credentials, cache });
    return method === "DELETE"
      ? new Response(null, { status: 204 })
      : new Response("fixture", { headers: { "Content-Type": "image/jpeg" } });
  };
  const photo = (id, title, deletable) => ({ id, title, deletable, width: 1000, height: 800, available: true });
  const reused = photo("reuse-photo", "Dining room", false);
  const owned = photo("owned-photo", "Nursery", true);
  const job = { id: "preview", productTitle: "Thermal blind", windowTitle: owned.title, width: 1000, height: 800, status: "completed", error: null, available: true, deleted: false };
  let removals = 0;
  render("ConversationTimeline", {
    origin: ORIGIN,
    conversationId: ID,
    messages: [{
      id: "media",
      role: "context",
      status: "complete",
      createdAt: NOW,
      parts: [reused, owned].map(({ id: windowId, title }) => ({ type: "media", version: 1, kind: "window", windowId, title, customerIntent: true }))
        .concat({ type: "media", version: 1, kind: "visualization", jobId: job.id }),
    }],
    media: { windows: [reused, owned], visualizations: [job] },
    onMediaRemoved: () => { removals += 1; },
  });
  const click = (button) => {
    assert.ok(button);
    api.dispatch(button, new window.MouseEvent("click", { bubbles: true }));
  };
  const buttonNamed = (scope, label) => [...scope.querySelectorAll("button")].find((button) =>
    (button.getAttribute("aria-label") ?? button.textContent.trim()) === label);
  const viewer = () => container.querySelector("dialog.roman-visualization-fullscreen[open]");
  const confirm = () => [...container.querySelectorAll("dialog[open]")].find((dialog) =>
    dialog !== viewer() && /Delete this image/i.test(dialog.querySelector("h2")?.textContent ?? ""));
  const expectEventually = async (ready, reason) => {
    for (let attempt = 0; attempt < 20 && !ready(); attempt++) await wait(5);
    assert.ok(ready(), reason);
  };
  const open = (alt) => click([...container.querySelectorAll("img")].find((image) => image.alt === alt)?.closest("button"));
  const deletedUrls = () => requests.filter(({ method }) => method === "DELETE").map(({ url }) => url);
  assert.equal(buttonNamed(container, "Delete this image"), undefined);
  assert.deepEqual(requests, []);

  open(reused.title);
  assert.equal(viewer().querySelector("h2").textContent, reused.title);
  assert.equal(buttonNamed(viewer(), "Delete this image"), undefined);
  await expectEventually(() => viewer()?.querySelector("img"), "Reused image did not render");
  assert.match(viewer().textContent, /Download/);
  assert.equal(viewer().querySelector('[role="slider"]'), null);
  click(buttonNamed(viewer(), "Close"));

  open(owned.title);
  click(buttonNamed(viewer(), "Delete this image"));
  assert.ok(confirm());
  assert.deepEqual(deletedUrls(), []);
  click(buttonNamed(confirm(), "Cancel"));
  assert.equal(confirm(), undefined);
  assert.ok(viewer());
  click(buttonNamed(viewer(), "Delete this image"));
  const confirmDeletion = () => [...confirm().querySelectorAll("button")].find((button) => /^Delete\b/.test(button.textContent.trim()));
  click(confirmDeletion());
  await expectEventually(() => !viewer(), "Successful deletion did not close the photo viewer");
  assert.equal(removals, 1);

  open(`${job.productTitle} in ${job.windowTitle}`);
  assert.equal(viewer().querySelector("h2").textContent, job.productTitle);
  assert.match(viewer().textContent, /Shown in ['’]?Nursery/);
  await expectEventually(() => viewer()?.querySelector('[role="slider"]'), "Comparison did not load both images");
  assert.match(viewer().textContent, /Download/);
  click(buttonNamed(viewer(), "Delete this image"));
  click(confirmDeletion());
  await expectEventually(() => !viewer(), "Successful deletion did not close the comparison viewer");
  assert.equal(removals, 2);

  const base = `/app/conversations/${ID}/media/`;
  assert.deepEqual(deletedUrls(), [`${base}window/${owned.id}`, `${base}result/${job.id}`]);
  for (const { credentials, cache } of requests) assert.deepEqual([credentials, cache], ["same-origin", "no-store"]);
  assert.deepEqual(requests.filter(({ method }) => method === "GET").map(({ url }) => url).sort(), [
    `${base}window/${reused.id}`, `${base}window/${owned.id}`, `${base}before/${job.id}`, `${base}result/${job.id}`,
  ].sort());
});

test("inspection shows the same verified guide selection using safe PDF links", (t) => {
  const { render, container } = setupView(t);
  const part = {
    type: "guides",
    version: 1,
    invocationId: ID,
    productPath: "/products/shade",
    guides: [
      { kind: "fitting", url: `${ORIGIN}/cdn/shop/files/fitting.pdf?v=2` },
      { kind: "measuring", url: `${ORIGIN}/cdn/shop/files/measuring.pdf?v=1` },
    ],
  };
  const message = {
    id: "guides",
    role: "assistant",
    status: "complete",
    createdAt: NOW,
    parts: [part],
  };
  render("ConversationTimeline", { origin: ORIGIN, messages: [message] });
  const links = [...container.querySelectorAll("a")];
  assert.deepEqual(
    links.map((link) => link.textContent),
    ["Fitting guide", "Measuring guide"],
  );
  assert.deepEqual(
    links.map((link) => link.href),
    part.guides.map((guide) => guide.url),
  );
  for (const link of links) {
    assert.equal(link.target, "_blank");
    assert.equal(link.rel, "noopener noreferrer");
  }
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [
      {
        ...message,
        parts: [
          {
            ...part,
            guides: [
              {
                kind: "fitting",
                url: "https://other-shop.myshopify.com/cdn/shop/files/fitting.pdf",
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(container.querySelectorAll("a").length, 0);
  assert.match(container.textContent, /guides are unavailable/);
});

test("inspection retains original question choices as literal read-only history after a reply", (t) => {
  const { render, container } = setupView(t);
  const question = "What matters most? <img src=x onerror=alert(1)>";
  const answers = ["Full blackout", "[Daytime privacy](https://example.com)"];
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [
      {
        id: "question",
        role: "assistant",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "products",
            version: 1,
            invocationId: "products",
            productIds: ["gid://shopify/Product/23"],
          },
          {
            type: "question",
            version: 1,
            invocationId: ID,
            question,
            answers,
            voiceReply: { voiceId: "voice-1", afterSequence: 2 },
          },
        ],
      },
      {
        id: "answer",
        role: "user",
        status: "complete",
        createdAt: NOW,
        parts: [{ type: "text", text: "Full blackout" }],
      },
    ],
  });
  const rows = [...container.querySelectorAll("ol[aria-label] > li")];
  assert.equal(rows.length, 2);
  assert.ok(rows[0].textContent.includes(question));
  assert.ok(
    rows[0].textContent.indexOf("Product carousel") <
      rows[0].textContent.indexOf(question),
  );
  assert.match(rows[0].textContent, /Offered answers/);
  assert.match(rows[0].textContent, /Offered question/);
  assert.deepEqual(
    [...rows[0].querySelectorAll("ul:last-child li")].map(
      (item) => item.textContent,
    ),
    answers,
  );
  assert.equal(
    container.querySelectorAll("button, s-button, input, a, img").length,
    0,
  );
  assert.match(rows[1].textContent, /Full blackout/);
});

test("inspection identifies a saved library source separately from product-linked guides", (t) => {
  const { render, container } = setupView(t);
  const url = "https://cdn.shopify.com/s/files/1/0123/4567/files/bay.pdf?v=123";
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [
      {
        id: "library",
        role: "assistant",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "guides",
            version: 2,
            invocationId: ID,
            libraryPagePath: "/pages/measuring-blinds",
            guides: [{ kind: "measuring", url }],
            voiceReply: { voiceId: ID, afterSequence: 2 },
          },
        ],
      },
    ],
  });
  assert.match(container.textContent, /Library guide/);
  assert.doesNotMatch(container.textContent, /Product guides/);
  assert.equal(container.querySelector("a").href, url);
  assert.equal(container.querySelector("a").target, "_blank");
  assert.equal(container.querySelector("a").rel, "noopener noreferrer");
});

test("inspection keeps measurement instructions, unit and product as read-only history after the answer", (t) => {
  const { render, container } = setupView(t);
  const instructions = "Measure the top width. <img src=x onerror=alert(1)>";
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [
      {
        id: "question",
        role: "assistant",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "question",
            version: 1,
            invocationId: ID,
            question: "What is the width?",
            answers: [],
            measurement: {
              productPath: "/products/shade",
              label: "Width",
              unit: "mm",
              instructions,
            },
          },
        ],
      },
      {
        id: "answer",
        role: "user",
        status: "complete",
        createdAt: NOW,
        parts: [{ type: "text", text: "Width: 500 mm" }],
      },
    ],
  });
  assert.ok(container.textContent.includes(instructions));
  assert.match(container.textContent, /Measurement input: Width \(mm\)/);
  assert.match(container.textContent, /Width: 500 mm/);
  assert.doesNotMatch(container.textContent, /Offered answers/);
  assert.doesNotMatch(container.textContent, /Offered question/);
  assert.equal(
    container.querySelectorAll("button, s-button, input, img").length,
    0,
  );
  const link = container.querySelector("a");
  assert.equal(link.href, `${ORIGIN}/products/shade`);
  assert.equal(link.target, "_blank");
});

test("inspection distinguishes confirmed Roman navigation from ordinary visits and escapes page titles", (t) => {
  const { render, container } = setupView(t);
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [
      {
        id: "navigation",
        role: "context",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "navigation",
            version: 1,
            invocationId: ID,
            path: "/products/shade",
            title: "<img src=x> Shade",
          },
        ],
      },
    ],
  });
  assert.match(container.textContent, /Roman navigated to <img src=x> Shade/);
  assert.equal(container.querySelector("img"), null);
  assert.equal(container.querySelector("a").href, `${ORIGIN}/products/shade`);
});

test("inspection shows voice lifecycle activity as plain labels without provider data or controls", (t) => {
  const { render, container } = setupView(t);
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: ["started", "ended", "disconnected"].map((event) => ({
      id: event,
      role: "context",
      status: "complete",
      createdAt: NOW,
      parts: [{ type: "voice_event", version: 1, voiceId: ID, event }],
    })),
  });
  assert.deepEqual(
    [...container.querySelectorAll("li > div:last-child p")].map(
      (paragraph) => paragraph.textContent,
    ),
    ["Voice chat started", "Voice chat ended", "Voice chat disconnected"],
  );
  assert.equal(
    container.querySelectorAll("button, s-button, input, a").length,
    0,
  );
  assert.doesNotMatch(container.textContent, new RegExp(ID));
  assert.equal(
    [...container.querySelectorAll("strong")].every(
      (label) => label.textContent === "Activity",
    ),
    true,
  );
});

test("inspection renders confirmed cart additions as literal product facts and omits unknown dimensions", (t) => {
  const { render, container } = setupView(t);
  const part = {
    type: "cart_added",
    version: 1,
    invocationId: ID,
    product: {
      productPath: "/en-gb/products/shade",
      title: "<img src=x onerror=alert(1)> shade",
      measurements: { width: 18.125, height: 36.5, unit: "in" },
    },
  };
  const message = {
    id: "addition",
    role: "context",
    status: "complete",
    createdAt: NOW,
    parts: [part],
  };
  render("ConversationTimeline", { origin: ORIGIN, messages: [message] });
  assert.match(
    container.textContent,
    /Added to cart: <img src=x onerror=alert\(1\)> shade/,
  );
  assert.match(container.textContent, /Width 18\.125 in · Drop 36\.5 in/);
  assert.equal(container.querySelector("img"), null);
  assert.equal(
    container.querySelector("a").href,
    `${ORIGIN}/en-gb/products/shade`,
  );
  const { measurements, ...product } = part.product;
  assert.ok(measurements);
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [{ ...message, parts: [{ ...part, product }] }],
  });
  assert.match(container.textContent, /Added to cart/);
  assert.doesNotMatch(container.textContent, /Width|Drop|undefined/);
});

test("inspection identifies confirmed sample additions without calling them products", (t) => {
  const { render, container } = setupView(t);
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [
      {
        id: "sample-addition",
        role: "context",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "cart_sample_added",
            version: 1,
            invocationId: ID,
            sample: {
              productPath: "/products/shade",
              title: "<img src=x onerror=alert(1)> sample",
            },
          },
        ],
      },
    ],
  });
  assert.match(
    container.textContent,
    /Sample added to cart: <img src=x onerror=alert\(1\)> sample/,
  );
  assert.doesNotMatch(container.textContent, /^Added to cart:/);
  assert.equal(container.querySelector("img"), null);
  assert.equal(container.querySelector("a").href, `${ORIGIN}/products/shade`);
});

test("inspection retains saved timeline order and safely renders text, voice, visits and widget references", (t) => {
  const { render, container } = setupView(t);
  render("ConversationTimeline", {
    origin: ORIGIN,
    messages: [
      {
        id: "1",
        role: "user",
        status: "complete",
        createdAt: NOW,
        parts: [{ type: "text", text: "<img src=x onerror=alert(1)>" }],
      },
      {
        id: "2",
        role: "assistant",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "text",
            text: "**Blackout** [blind](/products/example)\n\n[unsafe](javascript:alert(1))\n<script>alert(1)</script>",
          },
        ],
      },
      {
        id: "3",
        role: "context",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "page_view",
            version: 1,
            title: "Kitchen blind",
            path: "/products/example",
            occurredAt: NOW,
          },
        ],
      },
      {
        id: "4",
        role: "assistant",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "voice",
            version: 1,
            voiceId: "voice1",
            text: "Voice **stays plain**",
            startMs: 1.5,
            endMs: 200.1,
          },
        ],
      },
      {
        id: "5",
        role: "assistant",
        status: "complete",
        createdAt: NOW,
        parts: [
          {
            type: "products",
            version: 1,
            invocationId: "tool1",
            productIds: ["gid://shopify/Product/23"],
          },
        ],
      },
    ],
  });
  const rows = [...container.querySelectorAll("ol[aria-label] > li")];
  assert.equal(rows.length, 5);
  assert.match(rows[0].textContent, /<img src=x/);
  assert.equal(rows[1].querySelector("p strong").textContent, "Blackout");
  assert.match(rows[2].textContent, /Viewed Kitchen blind/);
  assert.match(rows[3].textContent, /Voice \*\*stays plain\*\*/);
  assert.match(
    rows[4].textContent,
    /Product carousel.*gid:\/\/shopify\/Product\/23/s,
  );
  assert.equal(container.querySelectorAll("img, script, iframe").length, 0);
  assert.equal(container.querySelectorAll("a").length, 2);
  for (const link of container.querySelectorAll("a")) {
    assert.equal(link.href, `${ORIGIN}/products/example`);
    assert.equal(link.target, "_blank");
    assert.match(link.rel, /noopener/);
  }
});

test("inspection cleans both speakers' voice captions without changing stored parts or hiding failures", (t) => {
  const { render, container } = setupView(t);
  const voicePart = (text) => ({
    type: "voice",
    version: 1,
    voiceId: ID,
    text,
    startMs: 0,
    endMs: 100,
  });
  const row = (id, role, parts, extra = {}) => ({
    id,
    role,
    status: "complete",
    createdAt: NOW,
    parts,
    ...extra,
  });
  const messages = [
    row("customer", "user", [voicePart(" [BREATH] . Yes [chuckle] please. ")]),
    row("roman", "assistant", [
      voicePart(" [Chuckle] ! Of course.\n\n[breath] Next window? "),
    ]),
    row("cue-only", "assistant", [voicePart(" [chuckle] [breath] ")]),
    row("mixed", "assistant", [
      voicePart("[breath]"),
      { type: "text", text: "Saved text remains." },
    ]),
    row("failed", "assistant", [voicePart("[chuckle]")], {
      status: "failed",
      error: "A real failure remains visible.",
    }),
    row("complete-with-error", "user", [voicePart("[breath]")], {
      error: "An explicit error remains visible.",
    }),
  ];
  const original = structuredClone(messages);
  render("ConversationTimeline", { origin: ORIGIN, messages });
  const rows = [
    ...container.querySelectorAll(
      'ol[aria-label="Conversation transcript"] > li',
    ),
  ];
  assert.equal(rows.length, 5);
  assert.equal(rows[0].querySelector("strong").textContent, "Customer");
  assert.equal(rows[0].querySelector("p").textContent, "Yes please.");
  assert.equal(rows[1].querySelector("strong").textContent, "Roman");
  assert.equal(
    rows[1].querySelector("p").textContent,
    "Of course.\n\n Next window?",
  );
  assert.match(rows[2].textContent, /Saved text remains/);
  assert.doesNotMatch(rows[2].textContent, /Voice/);
  assert.match(rows[3].textContent, /failed.*A real failure remains visible/);
  assert.match(rows[4].textContent, /An explicit error remains visible/);
  assert.doesNotMatch(container.textContent, /\[(?:chuckle|breath)\]/i);
  assert.deepEqual(messages, original);
  render("ConversationTimeline", { origin: ORIGIN, messages: [messages[2]] });
  assert.equal(container.querySelectorAll("li").length, 0);
  assert.deepEqual(messages, original);
});

test("inspection hides accepted voice bookkeeping while retaining questions and failed work", (t) => {
  const { render, container } = setupView(t);
  const marker = {
    type: "voice_turn",
    version: 1,
    voiceId: ID,
    throughSequence: 92,
    offsetMs: 43600,
  };
  const row = (id, parts, extra = {}) => ({
    id,
    role: "context",
    status: "complete",
    createdAt: NOW,
    parts,
    ...extra,
  });
  const messages = [
    row("marker-only", [marker]),
    row("question", [marker, {
      type: "question",
      version: 1,
      invocationId: "question-1",
      question: "Does avoiding drilling matter?",
      answers: ["Yes", "Regular fitting is fine"],
      voiceReply: { voiceId: ID, afterSequence: 94 },
    }]),
    row("pending", [marker], { status: "pending" }),
    row("failed", [marker], {
      status: "failed",
      error: "The accepted reply could not be completed.",
    }),
  ];
  const original = structuredClone(messages);
  render("ConversationTimeline", { origin: ORIGIN, messages });
  const rows = [...container.querySelectorAll('ol[aria-label="Conversation transcript"] > li')];
  assert.equal(rows.length, 3);
  assert.match(rows[0].textContent, /Offered question.*Does avoiding drilling matter\?.*Regular fitting is fine/s);
  assert.match(rows[1].textContent, /pending/);
  assert.match(rows[2].textContent, /failed.*The accepted reply could not be completed/s);
  assert.doesNotMatch(container.textContent, /voice_turn|throughSequence|offsetMs|43600|78b1ba71/);
  assert.deepEqual(messages, original);
  render("ConversationTimeline", { origin: ORIGIN, messages: [messages[0]] });
  assert.equal(container.querySelectorAll("li").length, 0);
  assert.match(container.textContent, /No messages recorded/);
});

test("transcript links reject other origins, credentials and private routes", (t) => {
  const { api } = setupView(t);
  assert.equal(
    api.storefrontHref("/products/shade", ORIGIN),
    `${ORIGIN}/products/shade`,
  );
  for (const href of [
    "https://elsewhere.example/",
    "javascript:alert(1)",
    "//elsewhere.example/",
    "https://user:pass@hd-dev-single.myshopify.com/products/a",
    "/account",
    "/checkout",
    "/%61ccount",
    "/products/a?token=private",
    "/products/a#fragment",
  ]) {
    assert.equal(api.storefrontHref(href, ORIGIN), null, href);
  }
});

test("usage distinguishes missing reporting from measured zero and states coverage", (t) => {
  const { render, container } = setupView(t);
  render("RecordedUsage", { usage: EMPTY_USAGE });
  assert.equal(container.querySelectorAll("dd").length, 7);
  assert.ok(
    [...container.querySelectorAll("dd")].every(
      (node) => node.textContent === "Not recorded",
    ),
  );
  assert.match(
    container.textContent,
    /0 of 2 backend calls and 0 of 1 GPT-Live sessions/,
  );
  render("RecordedUsage", {
    usage: {
      ...EMPTY_USAGE,
      inputTokens: 0,
      totalTokens: 1_234,
      voiceSeconds: 2.5,
      reportedModelCalls: 1,
      reportedVoiceSessions: 1,
    },
  });
  const values = [...container.querySelectorAll("dd")].map(
    (node) => node.textContent,
  );
  assert.equal(values[0], "0");
  assert.equal(values[5], "1,234");
  assert.equal(values[6], "2.5");
});

test("tool and voice failures display stored status and error rather than inferred success", (t) => {
  const { render, container } = setupView(t);
  render("ToolActivity", {
    tools: [
      {
        id: "a",
        name: "navigate",
        status: "failed",
        createdAt: NOW,
        completedAt: NOW,
        error: "Full navigation interrupted confirmation.",
      },
      {
        id: "b",
        name: "search_products",
        status: "running",
        createdAt: NOW,
        completedAt: null,
        error: null,
      },
    ],
  });
  assert.match(
    container.textContent,
    /navigatefailed.*Full navigation interrupted confirmation/s,
  );
  assert.match(container.textContent, /search_productsrunning/);
  assert.equal(container.querySelectorAll("button, s-button").length, 0);
  render("VoiceActivity", {
    sessions: [
      {
        id: "v",
        model: null,
        status: "failed",
        createdAt: NOW,
        closedAt: NOW,
        usageSeconds: null,
        usageActiveSeconds: null,
        usagePausedSeconds: null,
        error: "Connection closed.",
        cost: { usd: null, rateId: null, reason: "missing_usage" },
      },
    ],
  });
  assert.match(container.textContent, /Not recordedfailed/);
  assert.match(container.textContent, /Connection closed/);
});

test("conversation list uses bounded paging links and handles empty pages", (t) => {
  const { render, container } = setupView(t);
  const overview = {
    page: 2,
    hasNextPage: true,
    conversations: [
      {
        id: ID,
        status: "active",
        createdAt: NOW,
        updatedAt: NOW,
        turnCount: 2,
        voiceSessions: 1,
        cost: EMPTY_COST,
      },
    ],
  };
  render("ConversationList", { overview });
  assert.equal(
    container.querySelector("s-link").getAttribute("href"),
    `/app/conversations/${ID}`,
  );
  assert.deepEqual(
    [...container.querySelectorAll("s-button")].map((node) =>
      node.getAttribute("href"),
    ),
    ["/app?page=1", "/app?page=3"],
  );
  render("ConversationList", {
    overview,
    range: { from: "2026-10-01", to: "2026-10-09" },
  });
  assert.deepEqual(
    [...container.querySelectorAll("s-button")].map((node) =>
      node.getAttribute("href"),
    ),
    [
      "/app?page=1&from=2026-10-01&to=2026-10-09",
      "/app?page=3&from=2026-10-01&to=2026-10-09",
    ],
  );
  render("ConversationList", {
    overview: { ...overview, page: 1, hasNextPage: false, conversations: [] },
  });
  assert.match(container.textContent, /No conversations yet/);
  assert.equal(container.querySelectorAll("s-button").length, 0);
});

test("conversation totals distinguish combined, partial, unavailable and reported zero costs", (t) => {
  const { render, container } = setupView(t);
  const complete = {
    ...EMPTY_COST,
    modelUsd: 0.106789,
    voiceUsd: 0.05,
    imageUsd: 0.3,
    totalUsd: 0.456789,
    pricedModelCalls: 1,
    pricedVoiceSessions: 1,
    pricedImageAttempts: 1,
  };
  const costs = [
    complete,
    { ...complete, unpricedImageAttempts: 1 },
    { ...EMPTY_COST, unpricedModelCalls: 1 },
    { ...EMPTY_COST, modelUsd: 0, totalUsd: 0, pricedModelCalls: 1 },
  ];
  render("ConversationList", {
    overview: {
      page: 1,
      hasNextPage: false,
      conversations: costs.map((cost, index) => ({
        id: `${ID}-${index}`,
        status: "ended",
        createdAt: NOW,
        updatedAt: NOW,
        turnCount: 1,
        voiceSessions: 1,
        cost,
      })),
    },
  });
  const rows = [...container.querySelectorAll("s-table-body s-table-row")];
  assert.deepEqual(
    rows.map((row) => row.querySelector("s-table-cell:last-child").textContent),
    ["USD 0.46", "USD 0.46Partial estimate", "Unavailable", "USD 0.00"],
  );
  assert.match(
    container.textContent,
    /model calls, voice and image generation/,
  );
  assert.match(
    container.textContent,
    /Partial totals exclude activity without recorded usage or rates/,
  );
});

test("daily spend shows cents, gaps and keyboard-selected day details while retaining range controls", (t) => {
  const { render, container, api } = setupView(t);
  const priced = {
    ...EMPTY_COST,
    modelUsd: 1.123456,
    totalUsd: 1.123456,
    pricedModelCalls: 1,
  };
  const partial = {
    ...priced,
    modelUsd: 0.2,
    totalUsd: 0.2,
    unpricedModelCalls: 1,
  };
  const report = {
    from: "2026-10-01",
    to: "2026-10-04",
    cost: {
      ...priced,
      modelUsd: 1.323456,
      totalUsd: 1.323456,
      pricedModelCalls: 2,
      unpricedModelCalls: 2,
    },
    days: [
      { day: "2026-10-01", cost: priced },
      { day: "2026-10-02", cost: { ...EMPTY_COST, unpricedModelCalls: 1 } },
      { day: "2026-10-03", cost: EMPTY_COST },
      { day: "2026-10-04", cost: partial },
    ],
  };
  render("DailySpend", { report, page: 2 });
  assert.equal(container.querySelector("dd").textContent, "USD 1.32");
  assert.equal(container.querySelector('input[name="page"]').value, "2");
  assert.equal(
    container.querySelector('input[name="from"]').value,
    report.from,
  );
  assert.equal(container.querySelector('input[name="to"]').value, report.to);
  assert.match(
    container.textContent,
    /Partial estimate.*Unpriced activity is excluded/,
  );
  assert.equal(container.querySelectorAll('path[fill="none"]').length, 2);
  const points = [...container.querySelectorAll('svg [role="button"]')];
  assert.equal(
    points.filter((node) => node.getAttribute("tabindex") === "0").length,
    1,
  );
  assert.match(
    points[1].getAttribute("aria-label"),
    /Unavailable.*Unpriced activity only/,
  );
  assert.match(
    points[2].getAttribute("aria-label"),
    /USD 0.00.*No recorded activity/,
  );
  const window = container.ownerDocument.defaultView;
  api.dispatch(points[1], new window.MouseEvent("click", { bubbles: true }));
  assert.match(
    container.querySelector('[role="status"]').textContent,
    /2026-10-02.*Unavailable/,
  );
  api.dispatch(
    points[1],
    new window.KeyboardEvent("keydown", { bubbles: true, key: "End" }),
  );
  assert.equal(points[3].getAttribute("tabindex"), "0");
  assert.match(
    container.querySelector('[role="status"]').textContent,
    /2026-10-04.*USD 0.20.*Partial/,
  );
  render("DailySpend", {
    page: 1,
    report: {
      from: "2026-10-09",
      to: "2026-10-09",
      cost: EMPTY_COST,
      days: [{ day: "2026-10-09", cost: EMPTY_COST }],
    },
  });
  assert.equal(
    container.querySelector('input[name="from"]').value,
    "2026-10-09",
  );
  assert.equal(container.querySelector('input[name="page"]'), null);
  assert.match(container.textContent, /No recorded activity in this range/);
  assert.doesNotMatch(
    container.querySelector('[role="status"]').textContent,
    /2026-10-04/,
  );
});

test("dashboard ranges default to 30 UTC days and reject duplicate boundaries", (t) => {
  const { container, api } = setupView(t);
  const params = container.ownerDocument.defaultView.URLSearchParams;
  const defaults = api.readSpendRange(
    new params(),
    new Date("2026-10-09T23:59:59Z"),
  );
  assert.equal(defaults.from, "2026-09-10");
  assert.equal(defaults.to, "2026-10-09");
  for (const query of [
    "from=2026-10-01&from=2026-10-02",
    "to=2026-10-08&to=2026-10-09",
  ])
    assert.throws(
      () => api.readSpendRange(new params(query)),
      /one date for each/,
    );
  for (const query of [
    "from=0000-01-01&to=0000-01-02",
    "from=9999-12-30&to=9999-12-31",
  ])
    assert.throws(
      () => api.readSpendRange(new params(query)),
      /valid UTC date range/,
    );
});

test("session dashboard uses distinct-session shares and an accessible voice/text donut", (t) => {
  const { render, container } = setupView(t);
  const metrics = {
    sessions: 10,
    voiceSessions: 4,
    textSessions: 6,
    visualizerSessions: 3,
    sampleCartSessions: 2,
    productCartSessions: 1,
  };
  const range = { from: "2026-10-01", to: "2026-10-09" };
  render("SessionMetricsView", { metrics, range });
  assert.equal(
    container.querySelector('svg[role="img"]').getAttribute("aria-label"),
    "4 sessions used voice; 6 sessions were text-only",
  );
  assert.match(container.textContent, /4 · 40%.*6 · 60%/);
  assert.match(container.textContent, /Used visualizer30%3 of 10 sessions/);
  assert.match(
    container.textContent,
    /Added sample to cart20%2 of 10 sessions/,
  );
  assert.match(
    container.textContent,
    /Added product to cart10%1 of 10 sessions/,
  );
  assert.match(container.textContent, /confirmed additions/);
  render("SessionMetricsView", {
    range,
    metrics: {
      sessions: 0,
      voiceSessions: 0,
      textSessions: 0,
      visualizerSessions: 0,
      sampleCartSessions: 0,
      productCartSessions: 0,
    },
  });
  assert.equal(container.querySelector('svg[role="img"]'), null);
  assert.match(container.textContent, /No sessions started in this range/);
  assert.doesNotMatch(container.textContent, /NaN|Infinity|0%/);
});

test("chat volume shows store hourly starts with selection and keyboard controls", (t) => {
  const { container, render, api } = setupView(t);
  const { defaultView: window } = container.ownerDocument;
  const counts = Array(24).fill(0);
  counts[5] = 21;
  counts[23] = 1;
  render("ChatVolumeView", { report: {
    counts, start: Date.parse(NOW), windowMs: 3_600_000,
  } });
  const plot = container.querySelector('svg[aria-label="New chats chart"]');
  const points = [...plot.querySelectorAll('[role="button"]')];
  const status = container.querySelector('[role="status"]');
  assert.equal(points.length, 24);
  assert.match(container.textContent, /22 new chats in this store · Peak 21 per hour/);
  assert.match(status.textContent, /Hover or select an interval/);

  api.dispatch(points[5], new window.MouseEvent("click", { bubbles: true }));
  assert.match(status.textContent, /UTC · 21 new chats/);
  assert.equal(points[5].getAttribute("aria-pressed"), "true");
  assert.equal(points[5].getAttribute("tabindex"), "0");

  api.dispatch(points[5], new window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
  assert.match(status.textContent, /UTC · 1 new chat$/);
  assert.equal(container.ownerDocument.activeElement, points[23]);
});

test("layout, overview and transcript deny a third authenticated shop before any data read", async () => {
  const { layoutLoader, overviewLoader, inspectionLoader, calls } = setupRoutes("other.myshopify.com");
  for (const [loader, path] of [
    [layoutLoader, "/app"],
    [overviewLoader, "/app"],
    [inspectionLoader, `/app/conversations/${ID}`],
  ]) {
    const request = new Request(`https://roman.example${path}?shop=hd-dev-single.myshopify.com`);
    await assert.rejects(loader({ request, params: { id: ID } }), (error) => error.status === 403);
    assert.deepEqual(calls.splice(0), [["authenticate", request]]);
  }
});

test("overview authenticates independently and scopes data to the authenticated shop", async () => {
  const { overviewLoader, calls } = setupRoutes();
  const request = new Request(
    "https://roman.example/app?page=2&from=2026-10-01&to=2026-10-09&shop=other.myshopify.com",
  );
  const result = await overviewLoader({ request, params: {} });
  assert.equal(calls[0][0], "authenticate");
  assert.equal(calls[0][1], request);
  assert.deepEqual(calls[1], ["overview", "hd-dev-single.myshopify.com", 2]);
  for (const [index, name] of [
    [2, "spend"],
    [3, "metrics"],
  ]) {
    assert.equal(calls[index][0], name);
    assert.equal(calls[index][1], "hd-dev-single.myshopify.com");
    assert.equal(calls[index][2].from, "2026-10-01");
    assert.equal(calls[index][2].to, "2026-10-09");
  }
  assert.deepEqual(calls[4], ["chatVolume", "hd-dev-single.myshopify.com"]);
  assert.equal(result.data.chatVolume.counts.length, 24);
  assert.equal(result.data.overview.page, 2);
  assert.equal(result.init.headers["Cache-Control"], "no-store");
  assert.match(
    result.data.themeEditorUrl,
    /^https:\/\/hd-dev-single\.myshopify\.com\/admin\/themes\/current\/editor\?/,
  );
});

test("invalid pagination is rejected after authentication and before data access", async () => {
  for (const query of [
    "page=",
    "page=0",
    "page=-1",
    "page=1.5",
    "page=1e2",
    "page=10001",
    "page=1&page=2",
  ]) {
    const { overviewLoader, calls } = setupRoutes();
    await assert.rejects(
      overviewLoader({
        request: new Request(`https://roman.example/app?${query}`),
        params: {},
      }),
      (error) =>
        error instanceof Response &&
        error.status === 400 &&
        error.headers.get("Cache-Control") === "no-store",
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "authenticate");
  }
});

test("invalid spend dates are rejected after authentication before reporting queries", async () => {
  for (const query of [
    "from=2026-02-30&to=2026-03-01",
    "from=2026-10-09&to=2026-10-01",
    "from=2026-10-01&from=2026-10-02",
    "from=2024-01-01&to=2026-10-09",
  ]) {
    const { overviewLoader, calls } = setupRoutes();
    await assert.rejects(
      overviewLoader({
        request: new Request(`https://roman.example/app?${query}`),
        params: {},
      }),
      (error) =>
        error instanceof Response &&
        error.status === 400 &&
        error.headers.get("Cache-Control") === "no-store",
    );
    assert.equal(calls.length, 1);
  }
});

test("detail authenticates independently and sends only the authenticated shop to the inspection query", async () => {
  const { inspectionLoader, calls } = setupRoutes();
  const request = new Request(
    `https://roman.example/app/conversations/${ID}?shop=other.myshopify.com`,
  );
  const result = await inspectionLoader({ request, params: { id: ID } });
  assert.equal(calls[0][0], "authenticate");
  const [operation, shop, conversationId, pages] = calls[1];
  assert.deepEqual([operation, shop, conversationId], ["inspection", "hd-dev-single.myshopify.com", ID]);
  assert.deepEqual(Object.keys(pages), []);
  assert.equal(result.init.headers["Cache-Control"], "no-store");
});

test("missing or unavailable conversation returns the same no-store 404", async () => {
  const { inspectionLoader, mock } = setupRoutes();
  mock.inspection = async () => null;
  for (const params of [{}, { id: ID }]) {
    await assert.rejects(
      inspectionLoader({
        request: new Request("https://roman.example/app/conversations/missing"),
        params,
      }),
      (error) =>
        error instanceof Response &&
        error.status === 404 &&
        error.headers.get("Cache-Control") === "no-store",
    );
  }
});

test("authentication failure stops both page loaders before querying conversations", async () => {
  const { overviewLoader, inspectionLoader, mock, calls } = setupRoutes();
  const failure = new Response(null, {
    status: 302,
    headers: { Location: "/auth/login" },
  });
  mock.authenticate = async () => {
    throw failure;
  };
  for (const loader of [overviewLoader, inspectionLoader]) {
    await assert.rejects(
      loader({
        request: new Request("https://roman.example/app"),
        params: { id: ID },
      }),
      (error) => error === failure,
    );
  }
  assert.equal(calls.length, 0);
});

test("USD formatting preserves missing values, measured zero and tiny positive estimates", (t) => {
  const { api } = setupView(t);
  assert.equal(api.estimatedUsd(null), "Unavailable");
  assert.equal(api.estimatedUsd(0), "USD 0.00");
  assert.equal(api.estimatedUsd(0.0000001), "< USD 0.000001");
  assert.equal(api.estimatedUsd(0.000001), "USD 0.000001");
  assert.equal(api.estimatedUsd(1.23456789), "USD 1.234568");
  assert.equal(api.estimatedUsd(1200.1), "USD 1,200.10");
  assert.equal(api.estimatedUsd(null, "cents"), "Unavailable");
  assert.equal(api.estimatedUsd(0.004, "cents"), "USD 0.00");
  assert.equal(api.estimatedUsd(0.005, "cents"), "USD 0.01");
  assert.equal(api.estimatedUsd(1.23456789, "cents"), "USD 1.23");
});

test("estimated totals distinguish partial pricing from a complete measured zero", (t) => {
  const { render, container } = setupView(t);
  const cost = {
    totalUsd: 0.000004,
    modelUsd: 0.000004,
    voiceUsd: null,
    imageUsd: null,
    pricedModelCalls: 1,
    unpricedModelCalls: 2,
    pricedVoiceSessions: 0,
    unpricedVoiceSessions: 1,
    pricedImageAttempts: 0,
    unpricedImageAttempts: 0,
    estimatedImageAttempts: 0,
  };
  render("EstimatedCosts", { cost });
  assert.deepEqual(
    [...container.querySelectorAll("dd")].map((node) => node.textContent),
    ["USD 0.000004", "USD 0.000004", "Unavailable", "Unavailable"],
  );
  assert.match(container.textContent, /Partial estimate/);
  assert.match(
    container.textContent,
    /Priced 1 of 3 model calls and 0 of 1 voice sessions/,
  );
  assert.match(container.textContent, /Unpriced activity is excluded/);
  render("EstimatedCosts", {
    cost: {
      ...cost,
      totalUsd: 0,
      modelUsd: 0,
      voiceUsd: 0,
      imageUsd: 0,
      unpricedModelCalls: 0,
      unpricedVoiceSessions: 0,
      pricedVoiceSessions: 1,
    },
  });
  assert.ok(
    [...container.querySelectorAll("dd")].every(
      (node) => node.textContent === "USD 0.00",
    ),
  );
  assert.doesNotMatch(container.textContent, /Partial estimate|Unavailable/);
});

test("cost cells expose distinct missing-usage, missing-rate and invalid-usage reasons", (t) => {
  const { render, container } = setupView(t);
  for (const [reason, expected] of [
    ["missing_usage", "Required usage not recorded"],
    ["missing_rate", "No rate for this model, tier or date"],
    ["invalid_usage", "Usage is inconsistent; cannot estimate"],
  ]) {
    render("CostValue", { cost: { usd: null, rateId: null, reason } });
    assert.match(container.textContent, /Unavailable/);
    assert.ok(container.textContent.includes(expected));
    assert.doesNotMatch(container.textContent, /USD 0\.00/);
  }
  render("CostValue", {
    cost: { usd: 0, rateId: "luna-period-a", reason: null },
  });
  assert.match(container.textContent, /USD 0\.00.*Rate: luna-period-a/);
});

test("pricing history shows exact UTC boundaries, tier rates, context thresholds and sources", (t) => {
  const { render, container } = setupView(t);
  const base = {
    id: "luna-standard-test",
    kind: "tokens",
    model: "gpt-5.6-luna",
    currency: "USD",
    serviceTier: "default",
    effectiveFrom: "2026-09-15T00:00:00.000Z",
    effectiveTo: "2026-09-16T12:34:56.789Z",
    verifiedAt: "2026-09-15T15:36:00.000Z",
    sourceUrl: "https://developers.openai.com/api/docs/pricing",
    prices: {
      inputPerMillion: 0.2,
      cachedInputPerMillion: 0.02,
      cacheWriteInputPerMillion: 0.25,
      outputPerMillion: 1.2,
    },
    longContext: {
      aboveInputTokens: 272000,
      prices: {
        inputPerMillion: 0.4,
        cachedInputPerMillion: 0.04,
        cacheWriteInputPerMillion: 0.5,
        outputPerMillion: 1.8,
      },
    },
  };
  render("PricingHistory", {
    prices: [
      base,
      {
        ...base,
        id: "luna-fast-test",
        serviceTier: "priority",
        effectiveTo: null,
      },
      {
        ...base,
        id: "live-test",
        model: "gpt-live-1",
        kind: "voice",
        serviceTier: null,
        effectiveTo: null,
        perMinute: 0.05,
        sourceUrl: "https://developers.openai.com/api/docs/models/gpt-live-1",
      },
      {
        ...base,
        id: "sol-ultrafast-test",
        model: "gpt-6.1-sol",
        serviceTier: "ultrafast",
        effectiveFrom: "2026-10-09T00:00:00.000Z",
        effectiveTo: null,
        prices: {
          inputPerMillion: 12,
          cachedInputPerMillion: 0.6,
          cacheWriteInputPerMillion: 15,
          outputPerMillion: 60,
        },
        longContext: null,
      },
      {
        ...base,
        id: "live-1.1-test",
        model: "gpt-live-1.1",
        kind: "voice",
        serviceTier: null,
        effectiveFrom: "2026-11-19T00:00:00.000Z",
        effectiveTo: null,
        perMinute: 0.05,
        pausedPerMinute: 0.02,
        sourceUrl: "https://developers.openai.com/api/docs/models/gpt-live-1.1",
      },
    ],
  });
  const rows = [...container.querySelectorAll("s-table-body s-table-row")];
  assert.equal(rows.length, 5);
  assert.match(
    container.textContent,
    /From \(inclusive\).*Until \(exclusive\)/s,
  );
  assert.match(rows[0].textContent, /2026-09-15 00:00:00\.000 UTC/);
  assert.match(rows[0].textContent, /2026-09-16 12:34:56\.789 UTC/);
  assert.match(rows[0].textContent, /Standard \(default\)/);
  assert.match(
    rows[0].textContent,
    /Short context: up to 272,000 input tokens/,
  );
  assert.match(rows[0].textContent, /Long context: over 272,000 input tokens/);
  assert.match(rows[0].textContent, /Cache-write inputUSD 0\.25/);
  assert.match(rows[0].textContent, /Cache-write inputUSD 0\.50/);
  assert.match(rows[1].textContent, /Fast \(priority\).*Open ended/s);
  assert.match(rows[2].textContent, /USD 0\.05 per minute/);
  assert.match(rows[3].textContent, /gpt-6\.1-solUltrafast/);
  assert.match(rows[3].textContent, /2026-10-09 00:00:00\.000 UTC/);
  assert.match(rows[3].textContent, /Cache-write inputUSD 15\.00/);
  assert.match(rows[4].textContent, /USD 0\.05 per active minute/);
  assert.match(rows[4].textContent, /USD 0\.02 per standby minute/);
  assert.match(
    container.textContent,
    /whole request, not just tokens above the threshold/,
  );
  assert.match(
    container.textContent,
    /provider-reported seconds at the applicable active and standby rates/,
  );
  assert.equal(
    rows[0].querySelector('time[datetime="2026-09-15T15:36:00.000Z"]')
      .textContent,
    "2026-09-15 15:36:00.000 UTC",
  );
  assert.equal(
    rows[2].querySelector("s-link").getAttribute("href"),
    "https://developers.openai.com/api/docs/models/gpt-live-1",
  );
  assert.equal(
    rows[2].querySelector("s-link").getAttribute("target"),
    "_blank",
  );
  assert.equal(
    container.querySelectorAll("input, s-text-field, s-button").length,
    0,
  );
});

test("model and voice activity show per-attempt costs with actual tiers and cache-write usage", (t) => {
  const { render, container } = setupView(t);
  render("ModelActivity", {
    usage: [
      {
        id: "call1",
        assistantId: "message1",
        model: "gpt-5.6-luna",
        serviceTier: "priority",
        status: "complete",
        createdAt: NOW,
        completedAt: NOW,
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheWriteInputTokens: 30,
        outputTokens: 10,
        reasoningTokens: 2,
        totalTokens: 110,
        cost: { usd: 0.000015, rateId: "luna-fast-test", reason: null },
      },
    ],
  });
  assert.match(container.textContent, /Fast \(priority\)/);
  assert.match(container.textContent, /100 \/ 20 \/ 30/);
  assert.match(container.textContent, /USD 0\.000015.*Rate: luna-fast-test/s);
  render("VoiceActivity", {
    sessions: [
      {
        id: "voice1",
        model: "gpt-live-1",
        status: "closed",
        createdAt: NOW,
        closedAt: NOW,
        usageSeconds: 24,
        usageActiveSeconds: null,
        usagePausedSeconds: null,
        error: null,
        cost: { usd: 0.02, rateId: "live-test", reason: null },
      },
      {
        id: "voice2",
        model: "gpt-live-1.1",
        status: "closed",
        createdAt: NOW,
        closedAt: NOW,
        usageSeconds: 120,
        usageActiveSeconds: 60,
        usagePausedSeconds: 60,
        error: null,
        cost: { usd: 0.07, rateId: "live-1.1-test", reason: null },
      },
    ],
  });
  assert.match(container.textContent, /24USD 0\.02.*Rate: live-test/s);
  assert.match(
    container.textContent,
    /12060 active \/ 60 standbyUSD 0\.07.*Rate: live-1\.1-test/s,
  );
});

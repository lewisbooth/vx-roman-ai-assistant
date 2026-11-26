import assert from "node:assert/strict";
import { cwd } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { Timeline } from './frontend/src/chat/Timeline';
      export { reconcileReplyReveal, advanceReplyReveal } from './frontend/src/chat/useReplyReveal';
      export function mount(container) {
        const root = createRoot(container);
        const navigation = {}, onContentChange = () => {}, onAnswer = async (part, answer) => {
          window.answers.push({ invocationId: part.invocationId, answer });
        };
        const session = {
          getCachedProducts: ids => ids.flatMap(id => window.catalogCache[id] ? [window.catalogCache[id]] : []),
          loadProducts: async (ids) => {
            window.catalogLoads.push(ids);
            return { products: ids.map(id => ({ id, title: 'Blind ' + id,
              url: '/products/' + id, imageUrl: 'https://shop.example/cdn/shop/files/' + id + '.jpg', priceLabel: 'From GBP 20.00' })), messages: [] };
          },
        };
        return {
          render(props) { flushSync(() => root.render(<div className="roman-chat-history"><Timeline navigation={navigation} session={session}
            onContentChange={onContentChange} onAnswer={onAnswer} {...props}/></div>)); },
          tick(ms) { flushSync(() => window.tick(ms)); },
          dispose() { flushSync(() => root.unmount()); },
        };
      }
    `,
    resolveDir: cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "RevealTest",
  platform: "browser",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});

function setup(t) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  dom.window.catalogLoads = [];
  dom.window.catalogCache = {};
  dom.window.answers = [];
  const errors = [];
  const timers = new Map();
  const nativeSetTimeout = dom.window.setTimeout.bind(dom.window);
  const nativeClearTimeout = dom.window.clearTimeout.bind(dom.window);
  let now = 0,
    timerId = 10000;
  dom.window.console.error = (...args) => errors.push(args);
  Object.defineProperty(dom.window.performance, "now", { value: () => now });
  dom.window.setTimeout = (callback, delay, ...args) => {
    if (!(delay > 0 && delay <= 32)) return nativeSetTimeout(callback, delay, ...args);
    const id = ++timerId;
    timers.set(id, callback);
    return id;
  };
  dom.window.clearTimeout = (id) => {
    if (!timers.delete(id)) nativeClearTimeout(id);
  };
  dom.window.tick = (ms) => {
    now += ms;
    const pending = [...timers.values()];
    timers.clear();
    for (const callback of pending) callback();
  };
  dom.window.eval(`${bundle.outputFiles[0].text};window.api=RevealTest;`);
  const container = dom.window.document.querySelector("#root");
  const view = dom.window.api.mount(container);
  t.after(() => {
    view.dispose();
    assert.equal(timers.size, 0, "Unmount must release the reveal timer");
    dom.window.close();
    assert.deepEqual(errors, []);
  });
  return {
    ...view,
    container,
    timers,
    window: dom.window,
    api: dom.window.api,
  };
}

const message = (id, role, parts, status = "complete") => ({
  id,
  role,
  parts,
  status,
  createdAt: "2026-09-21T12:00:00Z",
});
const text = (value) => ({ type: "text", text: value });
const user = (id = "user") => message(id, "user", [text("Help me choose")]);
const question = (overrides = {}) => ({
  type: "question",
  version: 1,
  invocationId: "q",
  question: "Which style would you like?",
  answers: ["Plain", "Patterned"],
  ...overrides,
});
const displayed = (ctx) =>
  [...ctx.container.querySelectorAll(".roman-rich-text:not([aria-hidden])")]
    .map((node) => node.textContent)
    .join("");
const choices = (ctx) =>
  [...ctx.container.querySelectorAll(".roman-question")].find(
    (node) => !node.closest("[inert]"),
  ) ?? null;
const products = (overrides = {}) => ({
  type: "products",
  version: 1,
  invocationId: "carousel",
  productIds: ["plain", "patterned"],
  ...overrides,
});

test("a streamed opening shows whole words before commit and hands off to reserved prose and controls", (t) => {
  const ctx = setup(t);
  const messages = [user(), message("reply", "assistant", [text("")], "pending")];
  const draft = { assistantId: "reply", attempt: 1, productIds: ["plain"], question: "Which one?", answers: ["Plain"] };
  ctx.render({ messages });
  const slot = ctx.container.querySelector("[data-reply-draft]");
  assert.ok(slot?.hasAttribute("inert"));
  ctx.render({ messages, replyDraft: { ...draft, text: "Cho" } });
  assert.equal(displayed(ctx), "");
  ctx.render({ messages, replyDraft: { ...draft, text: "Choose **plain** for pri" } });
  assert.equal(displayed(ctx), "Choose plain for");
  assert.equal(ctx.container.querySelector("[data-reply-draft]"), slot);
  assert.equal(ctx.container.querySelector("button"), null);
  assert.equal(ctx.container.querySelector(".roman-products"), null);
  const full = "Choose **plain** for privacy. A roller blind will fit this recess.";
  ctx.render({ messages: [messages[0], message("reply", "assistant", [text(full), question()])], activeQuestionId: "q" });
  assert.equal(ctx.container.querySelector("[data-reply-draft]"), null);
  assert.equal(displayed(ctx), "Choose plain for", "Previously shown words stay visible on commit");
  assert.match(ctx.container.querySelector(".roman-reply-reservation").textContent, /will fit this recess/);
  assert.ok(choices(ctx));
  ctx.tick(1500);
  assert.equal(displayed(ctx), full.replaceAll("**", ""));
});

test("a replacement attempt, disconnection, or mismatching final reply drops the provisional opening", (t) => {
  const ctx = setup(t);
  const messages = [user(), message("reply", "assistant", [], "pending")];
  const draft = { assistantId: "reply", attempt: 1, productIds: [], question: "", answers: [] };
  ctx.render({ messages, replyDraft: { ...draft, text: "See [the private guide](https://example.com/fi" } });
  assert.equal(displayed(ctx), "See");
  ctx.render({ messages, replyDraft: { ...draft, attempt: 2, text: "" } });
  assert.equal(displayed(ctx), "");
  ctx.render({ messages, replyDraft: { ...draft, attempt: 2, text: "A different answer " } });
  assert.equal(displayed(ctx), "A different answer");
  ctx.render({ messages, replyDraft: null });
  assert.equal(displayed(ctx), "");
  ctx.render({ messages, replyDraft: { ...draft, text: "Do this immediately " } });
  ctx.render({ messages: [messages[0], message("reply", "assistant", [text("Please verify the measurements.")])] });
  assert.equal(displayed(ctx), "");
  ctx.tick(1500);
  assert.equal(displayed(ctx), "Please verify the measurements.");
});

test("a card header warms only the first two cached thumbnails without a catalogue call or actionable cards", (t) => {
  const ctx = setup(t);
  const messages = [user(), message("reply", "assistant", [], "pending")];
  const ids = ["plain", "patterned", "stripe"];
  for (const id of ids) ctx.window.catalogCache[id] = {
    id, imageUrl: "https://shop.example/cdn/shop/files/" + id + ".jpg",
  };
  const draft = { assistantId: "reply", attempt: 1, productIds: ids, question: "", answers: [], text: "" };
  ctx.render({ messages, replyDraft: draft });
  const warmed = [...ctx.container.querySelectorAll("[hidden] img[src]")];
  assert.equal(warmed.length, 2);
  assert.equal(ctx.window.catalogLoads.length, 0);
  assert.equal(ctx.container.querySelector("button"), null);
  ctx.render({ messages, replyDraft: { ...draft, text: "Compare these " } });
  assert.equal(ctx.container.querySelector("[hidden] img"), warmed[0]);
  ctx.render({ messages, replyDraft: null });
  assert.equal(ctx.container.querySelector("[hidden] img"), null);
});

test("carousels, receipts and usable quick answers appear while their text reveals", async (t) => {
  const ctx = setup(t);
  ctx.render({ messages: [user()] });
  ctx.render({
    messages: [
      user(),
      message("reply", "assistant", [
        text("Here are two light-filtering blinds to compare."),
        products(),
        question(),
      ]),
      message("receipt", "context", [
        {
          type: "cart_sample_added",
          version: 1,
          invocationId: "sample",
          sample: { title: "Plain blind" },
        },
      ]),
    ],
    activeQuestionId: "q",
  });
  await delay(0);
  const cards = ctx.container.querySelector(".roman-products");
  assert.ok(cards);
  assert.equal(cards.closest("[hidden]"), null);
  assert.equal(
    ctx.window.catalogLoads.length,
    1,
    "Catalog preloads while prose reveals",
  );
  assert.equal(
    ctx.container.querySelectorAll('.roman-products img[src]').length,
    2,
    "Both carousel images warm before reveal ends",
  );
  assert.ok(ctx.container.querySelector(".roman-cart-added"));
  const offered = choices(ctx);
  assert.ok(offered, "Quick answers appear without waiting for prose");
  assert.equal(offered.closest("[aria-hidden=true]"), null);
  assert.ok([...offered.querySelectorAll("button")].every(button => !button.disabled));
  assert.ok(displayed(ctx).length < "Here are two light-filtering blinds to compare.".length);
  offered.querySelector("button").click();
  assert.deepEqual(ctx.window.answers.map(answer => answer.answer), ["Plain"]);
  ctx.tick(1000);
  assert.equal(
    ctx.container.querySelector(".roman-products"),
    cards,
    "The visible carousel keeps its loaded content",
  );
  assert.ok(choices(ctx));
  assert.equal(choices(ctx), offered, "Reveal keeps the same panel and layout");
  assert.equal(choices(ctx).closest("[inert]"), null);
  assert.equal(choices(ctx).closest("[aria-hidden=true]"), null);
});

test("pending quick answers are visible immediately while operation disabling stays intact", async (t) => {
  const ctx = setup(t);
  ctx.render({ messages: [user()] });
  ctx.render({
    messages: [user(), message("reply", "assistant", [products(), question()], "pending")],
    activeQuestionId: "q",
    questionDisabled: true,
  });
  await delay(0);
  const cards = ctx.container.querySelector(".roman-products");
  assert.equal(cards.closest("[hidden]"), null);
  assert.equal(ctx.window.catalogLoads.length, 1);
  const offered = choices(ctx);
  assert.ok(offered);
  assert.equal(offered.closest("[aria-hidden=true]"), null);
  assert.ok([...offered.querySelectorAll("button")].every(button => button.disabled));
  offered.querySelector("button").click();
  assert.deepEqual(ctx.window.answers, [], "Pending operation must still prevent submission");
  ctx.tick(1000);
  assert.equal(cards.closest("[hidden]"), null);
  assert.equal(choices(ctx), offered, "Pending source does not hide its answers");
  ctx.render({
    messages: [
      user(),
      message("reply", "assistant", [
        text("Here is the finished comparison."),
        products(),
        question(),
      ]),
    ],
    activeQuestionId: "q",
  });
  assert.equal(cards.closest("[hidden]"), null);
  assert.equal(choices(ctx), offered);
  assert.ok([...offered.querySelectorAll("button")].every(button => !button.disabled));
  assert.equal(displayed(ctx), "", "Answers do not wait for final prose to reveal");
  ctx.tick(1000);
  assert.ok(choices(ctx));
});

test("older and voice carousels are not hidden by a new text reply", async (t) => {
  const ctx = setup(t);
  const history = [
    user("old-user"),
    message("old-reply", "assistant", [text("Previous results."), products()]),
  ];
  ctx.render({ messages: history });
  await delay(0);
  const previous = ctx.container.querySelector(".roman-products");
  assert.equal(previous.closest("[hidden]"), null);
  ctx.render({
    messages: [
      ...history,
      user("new-user"),
      message("new-reply", "assistant", [
        text("A new reply is being revealed."),
        products({
          invocationId: "voice-carousel",
          voiceReply: { voiceId: "voice", afterSequence: 1 },
        }),
      ]),
    ],
  });
  await delay(0);
  assert.equal(previous.closest("[hidden]"), null);
  assert.ok(
    [...ctx.container.querySelectorAll(".roman-products")].every(
      (node) => !node.closest("[hidden]"),
    ),
  );
});

test("new complete blocks reveal alongside immediate answers and do not restart on polling", (t) => {
  const ctx = setup(t);
  ctx.render({ messages: [user()] });
  const response =
    "Here are **calm, light-filtering blinds** for your living room.";
  const messages = [
    user(),
    message("reply", "assistant", [text(response), question()]),
  ];
  ctx.render({ messages, activeQuestionId: "q" });
  assert.equal(displayed(ctx), "");
  const offered = choices(ctx);
  assert.ok(offered);
  assert.equal(ctx.container.querySelector("[aria-busy=true]")?.tagName, "LI");
  assert.equal(ctx.timers.size, 1);
  ctx.tick(150);
  const partial = displayed(ctx);
  assert.ok(partial.length > 0 && partial.length < 50);
  assert.equal(choices(ctx), offered);
  ctx.render({ messages: structuredClone(messages), activeQuestionId: "q" });
  assert.equal(displayed(ctx), partial);
  ctx.tick(1000);
  assert.equal(displayed(ctx), response.replaceAll("**", ""));
  assert.equal(
    ctx.container.querySelector("strong").textContent,
    "calm, light-filtering blinds",
  );
  assert.ok(choices(ctx));
  assert.equal(ctx.container.querySelector("[aria-busy=true]"), null);
  assert.equal(ctx.timers.size, 0);
});

test("streamed appends keep quick answers visible before source and reveal finish", (t) => {
  const ctx = setup(t);
  ctx.render({ messages: [user()] });
  const offered = question();
  ctx.render({
    messages: [
      user(),
      message(
        "reply",
        "assistant",
        [text("Measure the width."), offered],
        "pending",
      ),
    ],
    activeQuestionId: "q",
  });
  const panel = choices(ctx);
  assert.ok(panel, "Answers appear as soon as the streamed question exists");
  ctx.tick(1000);
  assert.equal(displayed(ctx), "Measure the width.");
  assert.equal(
    choices(ctx),
    panel,
    "A pending reply does not hide the available question",
  );
  ctx.render({
    messages: [
      user(),
      message("reply", "assistant", [
        text("Measure the width. Use the shortest measurement."),
        offered,
      ]),
    ],
    activeQuestionId: "q",
  });
  assert.equal(displayed(ctx), "Measure the width.");
  assert.equal(choices(ctx), panel);
  ctx.tick(1000);
  assert.ok(choices(ctx));
});

test("long committed multipart prose finishes in 1.5 seconds across polls", (t) => {
  const ctx = setup(t);
  const first = "a".repeat(200);
  const second = "b".repeat(400);
  ctx.render({ messages: [user()] });
  const props = {
    messages: [user(), message("reply", "assistant", [text(first), text(second), question()])],
    activeQuestionId: "q",
  };
  ctx.render(props);
  const panel = choices(ctx);
  assert.ok(panel);
  ctx.tick(750);
  assert.equal(displayed(ctx), first + second.slice(0, 100));
  ctx.render(structuredClone(props));
  ctx.tick(750);
  assert.equal(displayed(ctx), first + second);
  assert.equal(choices(ctx), panel);
  assert.equal(ctx.timers.size, 0);
});

test("reduced motion shows a newly committed answer and its controls immediately", (t) => {
  const ctx = setup(t);
  ctx.window.matchMedia = () => ({ matches: true });
  ctx.render({ messages: [user()] });
  const response = "Visible immediately. ".repeat(30).trim();
  ctx.render({
    messages: [user(), message("reply", "assistant", [text(response), question()])],
    activeQuestionId: "q",
  });
  assert.equal(displayed(ctx), response);
  assert.ok(choices(ctx));
  assert.equal(ctx.timers.size, 0);
});

test("measurement input appears while its accompanying text reveals", (t) => {
  const ctx = setup(t);
  ctx.render({ messages: [user()] });
  const offered = question({
    measurement: {
      productPath: "/products/blind",
      label: "Width",
      unit: "mm",
      instructions: "Take the shortest width.",
    },
  });
  ctx.render({
    messages: [
      user(),
      message("reply", "assistant", [text("Measure the width."), offered]),
    ],
    activeQuestionId: "q",
  });
  assert.equal(displayed(ctx), "");
  assert.ok(ctx.container.querySelector(".roman-measurement-form"));
});

test("restored history, question-only replies and voice captions remain immediate", (t) => {
  const ctx = setup(t);
  ctx.render({
    messages: [
      user(),
      message("history", "assistant", [text("Already read."), question()]),
    ],
    activeQuestionId: "q",
  });
  assert.equal(displayed(ctx), "Already read.");
  assert.ok(choices(ctx));
  assert.equal(ctx.timers.size, 0);
  ctx.render({
    messages: [
      user("new"),
      message("question-only", "assistant", [question()]),
    ],
    activeQuestionId: "q",
  });
  assert.ok(choices(ctx));
  const voice = {
    type: "voice",
    version: 1,
    voiceId: "voice",
    text: "Here is your answer.",
    startMs: 0,
    endMs: 1000,
  };
  ctx.render({
    messages: [
      user("voice-user"),
      message("voice", "assistant", [voice]),
      message("offered", "context", [
        question({ voiceReply: { voiceId: "voice", afterSequence: 1 } }),
      ]),
    ],
    activeQuestionId: "q",
    voice: true,
  });
  assert.equal(
    ctx.container.querySelector(".roman-voice-caption p").textContent,
    voice.text,
  );
  assert.ok(choices(ctx));
  assert.equal(ctx.timers.size, 0);
});

test("a new customer message finishes prior reveal without reviving retired answers", (t) => {
  const ctx = setup(t);
  ctx.render({ messages: [user()] });
  const reply = message("reply", "assistant", [
    text("A response which is still being revealed."),
    question(),
  ]);
  ctx.render({ messages: [user(), reply], activeQuestionId: "q" });
  ctx.tick(50);
  ctx.render({ messages: [user(), reply, user("next")] });
  assert.equal(displayed(ctx), reply.parts[0].text);
  assert.equal(choices(ctx), null);
  assert.equal(ctx.container.querySelector("[data-active-question]"), null, "Retired answers leave no active panel");
  assert.equal(ctx.timers.size, 0);
});

test("final same-ID rewrites and failures reconcile safely and removed replies release state", (t) => {
  const { api } = setup(t);
  let state = api.reconcileReplyReveal(undefined, [user()]);
  state = api.reconcileReplyReveal(state, [
    user(),
    message("reply", "assistant", [text("A longer streamed draft")], "pending"),
  ]);
  state = api.advanceReplyReveal(state, 120);
  const prepared = state.parts[0].prepared;
  state = api.reconcileReplyReveal(state, structuredClone(state.messages));
  assert.equal(
    state.parts[0].prepared,
    prepared,
    "Poll clones reuse sanitized Markdown",
  );
  state = api.reconcileReplyReveal(state, [
    user(),
    message("reply", "assistant", [text("Short.")]),
  ]);
  assert.equal(state.parts[0].visible, state.parts[0].prepared.length);
  state = api.reconcileReplyReveal(state, [
    user(),
    message(
      "reply",
      "assistant",
      [text("A final failure explanation.")],
      "failed",
    ),
  ]);
  assert.equal(state.parts[0].visible, state.parts[0].prepared.length);
  state = api.reconcileReplyReveal(state, [user()]);
  assert.equal(state.parts.length, 0);
});

test("one shared reveal budget keeps multi-part replies in order", (t) => {
  const { api } = setup(t);
  let state = api.reconcileReplyReveal(undefined, [user()]);
  state = api.reconcileReplyReveal(state, [
    user(),
    message("reply", "assistant", [text("First part."), text("Second part.")]),
  ]);
  state = api.advanceReplyReveal(state, 50);
  assert.equal(state.parts[0].visible, 6);
  assert.equal(state.parts[1].visible, 0);
  state = api.advanceReplyReveal(state, 1000);
  assert.ok(state.parts.every((part) => part.visible === part.prepared.length));
});

test("loading an older page never typewrites historic text again", (t) => {
  const { api } = setup(t);
  const recent = { ...message("recent", "assistant", [text("Recent answer")]), sequence: 300 };
  const older = { ...message("older", "assistant", [text("Historic answer")]), sequence: 44 };
  let state = api.reconcileReplyReveal(undefined, [recent]);
  state = api.reconcileReplyReveal(state, [older, recent]);
  assert.ok(state.parts.every((part) => part.visible === part.prepared.length));
});

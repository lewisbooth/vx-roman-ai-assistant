import assert from "node:assert/strict";
import { cwd } from "node:process";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const bundle = await build({
  stdin: {
    contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { RichText } from './frontend/src/chat/RichText';
      export { prepareRichText } from './frontend/src/chat/RichText';
      import { Timeline } from './frontend/src/chat/Timeline';
      export { bufferIncompleteMarkdownLinks } from './frontend/src/chat/streaming-markdown';
      export function mount(container, navigation) {
        const root = createRoot(container);
        return {
          render(text, pending = false, visibleCharacters, prepared) {
            flushSync(() => root.render(<RichText text={text} navigation={navigation} pending={pending}
              visibleCharacters={visibleCharacters} prepared={prepared} />));
          },
          timeline(messages) {
            flushSync(() => root.render(<Timeline messages={messages} navigation={navigation}
              session={{}} onContentChange={() => {}} />));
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
  globalName: "RomanRichTextTest",
  platform: "browser",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "count-markdown-work",
      setup(build) {
        build.onResolve({ filter: /^mdast-util-from-markdown$/ }, (args) =>
          args.namespace === "counter"
            ? undefined
            : { path: args.path, namespace: "counter" },
        );
        build.onLoad({ filter: /.*/, namespace: "counter" }, () => ({
          contents: `import { fromMarkdown as parse } from 'mdast-util-from-markdown';
          export function fromMarkdown(...args) {
            window.romanMarkdownRenders = (window.romanMarkdownRenders || 0) + 1;
            return parse(...args);
          }`,
          loader: "jsx",
          resolveDir: cwd(),
        }));
      },
    },
  ],
});

function setup(t) {
  const dom = new JSDOM(
    "<!doctype html><roman-ai-assistant></roman-ai-assistant>",
    {
      url: "https://hd-dev-single.myshopify.com/products/current",
      runScripts: "outside-only",
    },
  );
  const { window } = dom;
  window.eval(
    `${bundle.outputFiles[0].text}\nwindow.RomanRichTextTest = RomanRichTextTest;`,
  );
  const host = window.document.querySelector("roman-ai-assistant");
  const container = window.document.createElement("div");
  host.attachShadow({ mode: "open" }).append(container);
  const calls = [];
  const options = [];
  const view = window.RomanRichTextTest.mount(container, {
    navigate: async (path, _signal, navigationOptions) => {
      calls.push(new URL(path, window.location.origin).href);
      options.push(navigationOptions);
    },
  });
  t.after(() => {
    view.dispose();
    window.close();
  });
  return { window, container, calls, options, ...view };
}

test("unchanged history and control renders do not reparse Markdown; one changed reply does", (t) => {
  const { window, timeline } = setup(t);
  const messages = Array.from({ length: 40 }, (_, index) => ({
    id: `reply-${index}`,
    role: "assistant",
    status: "complete",
    createdAt: "2026-09-15T10:00:00Z",
    parts: [
      {
        type: "text",
        text: `**Reply ${index}** with a [product](/products/shade-${index}).`,
      },
    ],
  }));
  timeline(messages);
  assert.equal(window.romanMarkdownRenders, 40);
  for (let index = 0; index < 10; index++)
    timeline(JSON.parse(JSON.stringify(messages)));
  assert.equal(
    window.romanMarkdownRenders,
    40,
    "historical Markdown should not rerender with new snapshot objects",
  );
  messages[39].parts[0].text += " More streamed text.";
  timeline(messages);
  assert.equal(window.romanMarkdownRenders, 41);
});

test("character reveal preserves rendered Markdown without parsing again on each tick", (t) => {
  const { window, container, render } = setup(t);
  const text =
    "**Bold** and [Store help](/pages/help).\n\n- _First_\n- `Second`";
  const prepared = window.RomanRichTextTest.prepareRichText(text);
  assert.equal(window.romanMarkdownRenders, 1);
  assert.ok(prepared.length < text.length);
  render(text, false, 0, prepared);
  const visible = container.querySelector(".roman-rich-text");
  const reservation = container.querySelector(".roman-reply-reservation");
  assert.equal(visible.textContent, "");
  assert.equal(visible.querySelector("a, strong, li"), null);
  assert.equal(reservation.getAttribute("aria-hidden"), "true");
  assert.ok(reservation.hasAttribute("inert"));
  assert.equal(reservation.querySelector("a").textContent, "Store help");
  assert.equal(reservation.querySelectorAll("li").length, 2);
  for (let count = 1; count <= prepared.length; count++) {
    render(text, false, count, prepared);
    assert.doesNotMatch(visible.textContent, /\*|\[|\/pages\/|`/);
    assert.ok(
      [...visible.querySelectorAll("li")].every((node) =>
        node.textContent.trim(),
      ),
    );
    assert.equal(container.querySelector(".roman-rich-text"), visible);
    assert.equal(
      container.querySelector(".roman-reply-reservation"),
      count < prepared.length ? reservation : null,
      "The same full layout is reserved until reveal finishes",
    );
  }
  assert.equal(
    window.romanMarkdownRenders,
    1,
    "Reveal ticks must not reparse Markdown",
  );
  assert.equal(container.querySelector("strong").textContent, "Bold");
  assert.equal(container.querySelector("em").textContent, "First");
  assert.equal(container.querySelector("code").textContent, "Second");
  assert.equal(container.querySelector("a").textContent, "Store help");
  assert.equal(container.querySelectorAll("li").length, 2);

  // The standalone caller also memoizes source parsing when no prepared tree is supplied.
  for (let count = 0; count <= prepared.length; count++)
    render(text, false, count);
  assert.equal(window.romanMarkdownRenders, 2);
});

test("reveal counts Unicode graphemes without splitting emoji modifiers or combining marks", (t) => {
  const { window, container, render } = setup(t);
  const text = "A**👩🏽‍🔧e\u0301** Z";
  const prepared = window.RomanRichTextTest.prepareRichText(text);
  assert.equal(prepared.length, 5);
  for (const [count, expected] of [
    [0, ""],
    [1, "A"],
    [2, "A👩🏽‍🔧"],
    [3, "A👩🏽‍🔧e\u0301"],
    [4, "A👩🏽‍🔧e\u0301 "],
    [5, "A👩🏽‍🔧e\u0301 Z"],
  ]) {
    render(text, false, count, prepared);
    assert.equal(container.querySelector(".roman-rich-text").textContent, expected);
  }
  assert.equal(container.querySelector("strong").textContent, "👩🏽‍🔧e\u0301");
});

test("every revealed prefix hides PDF captions, URLs, HTML and unfinished streaming links", (t) => {
  const { window, container, render } = setup(t);
  const text =
    "Let's measure.\n\n[Open the private guide](https://cdn.shopify.com/secret.pdf)\n\n**Width first.**\n<script>window.compromised=true</script>\n\n[Unfinished source](https://cdn.shopify.com/leaking";
  const prepared = window.RomanRichTextTest.prepareRichText(text, true);
  for (let count = 0; count <= prepared.length; count++) {
    render(text, true, count, prepared);
    assert.doesNotMatch(
      container.textContent,
      /private|secret|Unfinished|source|leaking|https|compromised/,
    );
    assert.equal(container.querySelector("script, img, iframe, a"), null);
    assert.equal(window.compromised, undefined);
  }
  assert.equal(container.querySelector("strong").textContent, "Width first.");
  assert.equal(window.romanMarkdownRenders, 1);
});

test("link focus and navigation survive reveal ticks and a newly prepared suffix", (t) => {
  const { window, container, calls, render } = setup(t);
  const initial = "[Help](/pages/help) with **measuring**.";
  const prepared = window.RomanRichTextTest.prepareRichText(initial);
  render(initial, false, 4, prepared);
  const link = container.querySelector("a");
  link.focus();
  for (let count = 5; count <= prepared.length; count++) {
    render(initial, false, count, prepared);
    assert.equal(container.querySelector("a"), link);
    assert.equal(container.getRootNode().activeElement, link);
  }
  const extended = `${initial}\n\nNext paragraph.`;
  render(extended, false, prepared.length + 3);
  assert.equal(container.querySelector("a"), link);
  link.click();
  assert.deepEqual(calls, ["https://hd-dev-single.myshopify.com/pages/help"]);
  assert.equal(window.romanMarkdownRenders, 2);
});

test("assistant CommonMark has semantic paragraphs, emphasis, nested lists, headings and code", (t) => {
  const { container, render } = setup(t);
  render(
    [
      "## Measuring your window",
      "",
      "Use **three measurements** and note the _smallest width_.",
      "",
      "- Width",
      "  - Top",
      "  - Middle",
      "- Height",
      "",
      "1. Measure",
      "2. Check",
      "",
      "Keep `120 mm` as the unit.",
      "",
      "```text",
      "width < frame",
      "```",
    ].join("\n"),
  );
  assert.equal(
    container.querySelector("h2").textContent,
    "Measuring your window",
  );
  assert.equal(
    container.querySelector("strong").textContent,
    "three measurements",
  );
  assert.equal(container.querySelector("em").textContent, "smallest width");
  assert.equal(container.querySelectorAll("ul ul > li").length, 2);
  assert.deepEqual(
    [...container.querySelectorAll("ol > li")].map((item) => item.textContent),
    ["Measure", "Check"],
  );
  assert.equal(container.querySelector("p code").textContent, "120 mm");
  assert.equal(
    container.querySelector("pre code").textContent,
    "width < frame\n",
  );
  assert.equal(container.querySelectorAll("p").length, 2);
});

test("model HTML, images and external or unsafe links never become active content", (t) => {
  const { window, container, render, calls } = setup(t);
  render(
    [
      "<script>window.compromised = true</script>",
      "",
      '<img src="https://tracker.example/image" onerror="window.compromised=true">',
      "",
      '<iframe src="https://tracker.example"></iframe>',
      "",
      "![Room photo](https://tracker.example/photo.jpg)",
      "",
      "[Script](javascript:alert(1)) [Encoded](javascript&#58;alert(1))",
      "",
      "[Data](data:text/html,unsafe) [Mail](mailto:someone@example.com)",
      "",
      "[External](https://other-store.example/products/shade) [Protocol](//other-store.example/products/shade)",
      "",
      "[Credentials](https://name:secret@hd-dev-single.myshopify.com/products/shade)",
    ].join("\n"),
  );
  assert.equal(
    container.querySelector("script, img, iframe, object, style, form, svg, a"),
    null,
  );
  assert.equal(container.querySelector("[onerror], [onclick], [srcdoc]"), null);
  assert.equal(window.compromised, undefined);
  assert.match(container.textContent, /External/);
  assert.match(container.textContent, /Script/);
  assert.deepEqual(calls, []);
});

test("same-store information links use background navigation and preserve modified clicks", (t) => {
  const { window, container, render, calls, options } = setup(t);
  render("[Store help](/pages/help)");
  const link = container.querySelector("a");
  const destination = "https://hd-dev-single.myshopify.com/pages/help";
  assert.equal(link.href, destination);
  function click(settings = {}) {
    let intercepted;
    // Observe React's decision before preventing jsdom from attempting native navigation.
    container.addEventListener(
      "click",
      (event) => {
        intercepted = event.defaultPrevented;
        event.preventDefault();
      },
      { once: true },
    );
    link.dispatchEvent(
      new window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ...settings,
      }),
    );
    return intercepted;
  }
  assert.equal(click(), true);
  assert.deepEqual(calls, [destination]);
  assert.equal(options[0].source, "model");
  for (const modifier of ["ctrlKey", "metaKey", "shiftKey", "altKey"])
    assert.equal(click({ [modifier]: true }), false);
  assert.deepEqual(calls, [destination]);
});

test("same-store routes outside the prose link policy render as inert labels", (t) => {
  const { container, render, calls } = setup(t);
  for (const path of [
    "/account",
    "/apps/example",
    "/cart/example",
    "/en-gb/checkout",
    "/collections/roller",
    "/pages/help?unexpected=1",
    "/en-gb/pages/help%2Fdetail",
  ]) {
    render(`[Store information](${path})`);
    assert.equal(container.querySelector("a"), null, path);
    assert.equal(container.textContent, "Store information", path);
  }
  assert.deepEqual(calls, []);
  render("[Returns](/en-gb/policies/refund-policy)");
  assert.equal(
    container.querySelector("a").pathname,
    "/en-gb/policies/refund-policy",
  );
});

test("streamed partial Markdown can complete without duplicate or executable content", (t) => {
  const { window, container, render } = setup(t);
  for (const text of [
    "**Measure",
    "**Measure** the _width",
    "**Measure** the _width_.\n\n[Product](/products/roman",
    "**Measure** the _width_.\n\n[Product](/products/roman)\n\n<script>",
    "**Measure** the _width_.\n\n[Product](/products/roman)\n\n<script>window.compromised=true</script>",
  ]) {
    render(text);
    assert.equal(container.querySelector("script, img, iframe"), null);
    assert.equal(window.compromised, undefined);
  }
  assert.equal(container.querySelectorAll("strong").length, 1);
  assert.equal(container.querySelector("strong").textContent, "Measure");
  assert.equal(container.querySelector("em").textContent, "width");
  assert.equal(container.querySelectorAll("a").length, 0);
  assert.match(container.textContent, /Product/);
});

test("Timeline formats assistant replies while user messages retain literal syntax", (t) => {
  const { container, timeline } = setup(t);
  const text =
    '**Width** [Product](/products/roman) <img src=x onerror="unsafe()">';
  timeline(
    ["user", "assistant"].map((role) => ({
      id: role,
      role,
      parts: [{ type: "text", text }],
      status: "complete",
      createdAt: "2026-09-15T10:00:00.000Z",
    })),
  );
  const user = container.querySelector(".roman-message-user");
  const assistant = container.querySelector(".roman-message-assistant");
  assert.ok(user.textContent.includes(text));
  assert.equal(user.querySelector("strong, a, img"), null);
  assert.equal(assistant.querySelector("strong").textContent, "Width");
  assert.equal(assistant.querySelector("a"), null);
  assert.match(assistant.textContent, /Product/);
  assert.equal(assistant.querySelector("img"), null);
});

test("an existing focused link retains its DOM node while later reply text streams", (t) => {
  const { container, render } = setup(t);
  const initial = "[Store help](/pages/help) before measuring.";
  render(initial);
  const link = container.querySelector("a");
  link.focus();
  assert.equal(container.getRootNode().activeElement, link);
  render(`${initial}\n\nMeasure the **width** in three places.`);
  assert.equal(container.querySelector("a"), link);
  assert.equal(container.getRootNode().activeElement, link);
  assert.equal(container.querySelector("strong").textContent, "width");
});

test("PDF links and their captions disappear without empty paragraphs or list items", (t) => {
  const { container, calls, render } = setup(t);
  for (const url of [
    "/cdn/shop/files/measuring-roman.pdf?v=5729100873718235920",
    "https://cdn.shopify.com/s/files/1/0123/4567/files/angled-bay.pdf?v=123",
    "https://foreign.example/guide.pdf",
    "https://cdn.shopify.com/other.PDF",
  ]) {
    render(
      `Let's measure.\n\n[Open the measuring guide](${url})\n\n- [Fitting guide](${url})\n\nWhich room is this for?`,
    );
    assert.equal(container.querySelector("a, ul, li"), null);
    assert.deepEqual(
      [...container.querySelectorAll("p")].map((p) => p.textContent),
      ["Let's measure.", "Which room is this for?"],
    );
    assert.doesNotMatch(container.textContent, /Open|guide|https:|PDF/);
  }
  assert.deepEqual(calls, []);
});

test("reference links, autolinks and bare PDF sources stay hidden while product links retain their spacing", (t) => {
  const { container, render } = setup(t);
  const url =
    "https://cdn.shopify.com/s/files/1/0123/4567/files/angled-bay.pdf?v=123";
  render(
    `[Open guide][source]\n\n<${url}>\n\n${url}\n\n[source]: ${url}\n\n[One](/products/one) [Two](/products/two)`,
  );
  assert.equal(container.textContent, "One Two");
  assert.equal(container.querySelectorAll("p").length, 1);
  assert.equal(container.querySelectorAll("a").length, 0);
  render("[External page](https://foreign.example/guide.html)");
  assert.equal(container.textContent, "External page");
  assert.equal(container.querySelector("a"), null);
});

test("the current footer's exact external support link opens separately without granting other external links access", (t) => {
  const { window, container, calls, render } = setup(t);
  const url = "https://help.blinds-2go.ie/hc/en-gb/requests/new";
  const footer = window.document.createElement("footer");
  footer.id = "main-footer";
  footer.innerHTML = `<section><p class="text-footer-link-list-heading">Contact us</p>
    <div class="text-footer-caption"><p>01 969 7247</p><p>9am - 5:30pm 7 days a week</p></div>
    <a href="${url}">Contact us</a></section>`;
  window.document.body.append(footer);
  render(
    `Call **01 969 7247**, 9am–5:30pm, 7 days a week.\n\n[Contact page](${url})`,
  );
  const link = container.querySelector("a");
  assert.equal(link.href, url);
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
  const click = new window.MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
  });
  link.dispatchEvent(click);
  assert.equal(click.defaultPrevented, false);
  assert.deepEqual(calls, []);
  assert.equal(container.querySelectorAll("a").length, 1);
  for (const rejected of [
    "https://help.blinds-2go.ie/hc/en-gb/other",
    "https://help.blinds-2go.ie.evil.example/hc/en-gb/requests/new",
    url + "?redirect=https://evil.example",
    url + "#form",
    url.replace("https://", "http://"),
    url.replace("https://", "https://user:secret@"),
  ]) {
    render(`[Contact](${rejected})`);
    assert.equal(container.querySelector("a"), null, rejected);
  }
  render("[Store contact](/pages/contact)");
  const internal = container.querySelector("a");
  internal.dispatchEvent(
    new window.MouseEvent("click", { bubbles: true, cancelable: true }),
  );
  assert.deepEqual(calls, [
    "https://hd-dev-single.myshopify.com/pages/contact",
  ]);
});

test("missing, hidden or ambiguous footer contact details keep an external contact label inert", (t) => {
  const { window, container, render } = setup(t);
  const url = "https://help.example.test/contact";
  const footer = window.document.createElement("footer");
  window.document.body.append(footer);
  for (const markup of [
    "",
    `<section hidden><h3>Contact us</h3><a href="${url}">Contact us</a></section>`,
    `<section><h3>Contact us</h3><a href="${url}">Contact us</a><a href="https://other.example.test/contact">Contact us</a></section>`,
    `<section><h3>Contact us</h3><a href="${url}?token=secret">Contact us</a></section>`,
  ]) {
    footer.innerHTML = markup;
    render("Plain text");
    render(`[Contact the store](${url})`);
    assert.equal(container.querySelector("a"), null);
    assert.equal(container.textContent, "Contact the store");
  }
});

test("pending links hold their unfinished caption and URL without hiding completed prose or links", (t) => {
  const { container, render } = setup(t);
  const prefix = "[Store help](/pages/help).\nHere is the source. ";
  render(prefix, true);
  const existing = container.querySelector("a");
  existing.focus();
  for (const suffix of [
    "[",
    "[Open the angled-bay",
    "[Open the angled-bay guide](",
    "[Open the angled-bay guide](https://cdn.shopify.com/s/files/1/0123/4567/files/angled-bay.pdf?v=123",
  ]) {
    render(`${prefix}${suffix}`, true);
    assert.equal(container.textContent, "Store help.\nHere is the source.");
    assert.equal(container.querySelectorAll("a").length, 1);
    assert.equal(container.querySelector("a"), existing);
    assert.equal(container.getRootNode().activeElement, existing);
    assert.doesNotMatch(container.textContent, /Open|https:|cdn\.shopify/);
  }
  render(
    `${prefix}[Measuring guide](https://cdn.shopify.com/s/files/1/0123/4567/files/angled-bay.pdf?v=123)`,
    true,
  );
  assert.equal(container.querySelectorAll("a").length, 1);
  assert.doesNotMatch(
    container.textContent,
    /Measuring guide|https:|cdn\.shopify/,
  );
});

test("persisted library PDF parts remain audit data without creating customer rows", (t) => {
  const { container, timeline } = setup(t);
  const part = Object.freeze({
    type: "guides",
    version: 2,
    invocationId: "11111111-1111-4111-8111-111111111111",
    libraryPagePath: "/pages/measuring-blinds",
    guides: [
      {
        kind: "measuring",
        url: "https://cdn.shopify.com/s/files/1/0123/4567/files/angled-bay.pdf?v=123",
      },
    ],
    voiceReply: {
      voiceId: "22222222-2222-4222-8222-222222222222",
      afterSequence: 3,
    },
  });
  for (const status of ["pending", "complete"]) {
    timeline([
      {
        id: "library",
        role: "assistant",
        status,
        createdAt: "2026-09-17T10:00:00.000Z",
        parts: [part],
      },
    ]);
    assert.equal(container.querySelector(".roman-message"), null);
    assert.equal(container.querySelector("a"), null);
  }
  assert.equal(part.voiceReply.afterSequence, 3);
  assert.equal(Object.hasOwn(part, "productPath"), false);
});

test("buffering handles nested and angle destinations and optional titles until the actual link closes", (t) => {
  const { window } = setup(t);
  const buffer = window.RomanRichTextTest.bufferIncompleteMarkdownLinks;
  for (const tail of [
    "[Guide](/products/shade_(wide)",
    "[Guide](<https://example.com/guide(a).pdf",
    "[Guide](<https://example.com/guide(a).pdf>",
    '[Guide](/products/shade "Measuring (wide)',
    '[Guide](/products/shade "Measuring (wide)"',
    "[The **measuring** [guide]](/products/shade",
  ])
    assert.equal(buffer(`Keep this prose. ${tail}`), "Keep this prose. ", tail);
  for (const text of [
    "[Guide](/products/shade_(wide))",
    "[Guide](<https://example.com/guide(a).pdf>)",
    '[Guide](/products/shade "Measuring (wide)")',
    "[Guide](/products/shade\\(wide\\))",
  ])
    assert.equal(buffer(text), text);
});

test("paired ordinary brackets, bare URLs, code and escaped link examples remain untouched", (t) => {
  const { window } = setup(t);
  const buffer = window.RomanRichTextTest.bufferIncompleteMarkdownLinks;
  for (const text of [
    "Measure [width] and [drop] in cm.",
    "Read https://example.com/measuring.pdf for details.",
    "Use https://example.com/products?filter[width",
    "\\[literal](https://example.com/incomplete",
    "`[code](https://example.com/incomplete`",
    "``[code](https://example.com/incomplete``",
    "`[unfinished code](https://example.com/incomplete",
    "```text\n[code](https://example.com/incomplete\n```",
    "~~~text\n[code](https://example.com/incomplete\n~~~",
    "    [code](https://example.com/incomplete",
    "[ordinary text\n\nA separate complete paragraph.",
    "[Malformed link](url invalid prose\n\nKeep the next paragraph.",
  ])
    assert.equal(buffer(text), text);
  assert.equal(
    buffer("Keep [width]"),
    "Keep [width]",
    "Closing an ordinary bracket releases the text immediately",
  );
});

test("only pending assistant display is buffered; finished and failed text and stored parts stay exact", (t) => {
  const { container, render, timeline } = setup(t);
  const text = "Keep this. [Unfinished guide](https://example.com/source";
  const part = Object.freeze({ type: "text", text });
  function message(role, status) {
    return {
      id: "reply",
      role,
      status,
      createdAt: "2026-09-17T10:00:00.000Z",
      parts: [part],
    };
  }
  render(text, true);
  assert.equal(
    container.querySelector(".roman-rich-text").textContent,
    "Keep this.",
  );
  for (const status of ["complete", "failed"]) {
    render(message("assistant", status).parts[0].text);
    assert.equal(container.querySelector(".roman-rich-text").textContent, text);
  }
  timeline([message("user", "pending")]);
  assert.equal(
    container.querySelector(".roman-message-text").textContent,
    text,
  );
  assert.equal(part.text, text);
});

test("authored prose returns create separate paragraphs without splitting naturally wrapped text", (t) => {
  const { container, render } = setup(t);
  const first = "These blinds offer privacy while keeping the room bright.";
  const second = "The fabric and fitting can be chosen for your window.";
  for (const separator of ["\n", "\r\n", "\n\n", "  \n"]) {
    render(`${first}${separator}${second}`);
    assert.deepEqual(
      [...container.querySelectorAll(".roman-rich-text > p")].map(
        (paragraph) => paragraph.textContent,
      ),
      [first, second],
    );
    assert.equal(container.querySelector("br"), null);
  }
  const wrapped = `${first} ${second} ${first}`;
  render(wrapped);
  assert.equal(container.querySelectorAll("p").length, 1);
  assert.equal(container.querySelector("p").textContent, wrapped);
});

test("prose returns preserve emphasis and product labels without bypassing product choice", (t) => {
  const { container, render, calls } = setup(t);
  render(
    "**Light filtering\nDaytime privacy**\n[View the\nproduct](/products/roman) and `300 mm`.",
  );
  const paragraphs = [...container.querySelectorAll(".roman-rich-text > p")];
  assert.deepEqual(
    paragraphs.map((paragraph) => paragraph.textContent),
    ["Light filtering", "Daytime privacy", "View the", "product and 300 mm."],
  );
  assert.deepEqual(
    [...container.querySelectorAll("strong")].map((node) => node.textContent),
    ["Light filtering", "Daytime privacy"],
  );
  assert.equal(container.querySelectorAll("a").length, 0);
  assert.equal(paragraphs[3].querySelector("code").textContent, "300 mm");
  assert.deepEqual(calls, []);
});

test("list continuations and code keep their Markdown layout while surrounding prose separates", (t) => {
  const { container, render } = setup(t);
  render(
    [
      "First overview.",
      "Next thought.",
      "",
      "- A **blackout** option",
      "  with a continuation",
      "  - Nested choice",
      "- A light-filtering option",
      "",
      "1. Measure the width",
      "   at three points",
      "2. Measure the drop",
      "",
      "```text",
      "width = 300",
      "drop = 400",
      "```",
      "",
      "Inline `width\ndrop` stays code.",
    ].join("\n"),
  );
  assert.equal(container.querySelectorAll(".roman-rich-text > p").length, 3);
  assert.equal(container.querySelectorAll("ul ul > li").length, 1);
  assert.match(
    container.querySelector("ul > li").textContent,
    /blackout option\nwith a continuation/,
  );
  assert.equal(container.querySelectorAll("li p").length, 0);
  assert.match(
    container.querySelector("ol > li").textContent,
    /width\nat three points/,
  );
  assert.equal(
    container.querySelector("pre code").textContent,
    "width = 300\ndrop = 400\n",
  );
  assert.equal(container.querySelector("p code").textContent, "width drop");
});

test("streamed prose paragraphs preserve link focus and keep HTML and unsafe links inert", (t) => {
  const { window, container, render } = setup(t);
  const initial = "[Store help](/pages/help) before measuring.";
  render(initial);
  const link = container.querySelector("a");
  link.focus();
  render(`${initial}\nMeasure the **width**.`);
  assert.ok(container.querySelector("a") === link);
  assert.ok(container.getRootNode().activeElement === link);
  assert.equal(container.querySelectorAll("p").length, 2);
  render(
    "Safe first line.\n[Unsafe](javascript:alert(1))\n<img src=x onerror=window.compromised=true>\nSafe last line.",
  );
  assert.equal(container.querySelector("img, script, iframe, a"), null);
  assert.equal(window.compromised, undefined);
  assert.match(container.textContent, /Safe first line/);
  assert.match(container.textContent, /Unsafe/);
});

test("displayed prose trims leading text and bold starts without losing internal word spaces", (t) => {
  const { container, render } = setup(t);
  for (const text of [
    "  Roman can help.",
    "&nbsp; Roman can help.",
    "&nbsp; **Roman** can help.",
    "**&#32;Roman** can help.",
  ]) {
    render(text);
    assert.equal(container.querySelector("p").textContent, "Roman can help.");
  }
  render("First thought.\n&nbsp; **Another** thought with  two spaces.");
  assert.deepEqual(
    [...container.querySelectorAll("p")].map(
      (paragraph) => paragraph.textContent,
    ),
    ["First thought.", "Another thought with  two spaces."],
  );
  assert.equal(container.querySelector("strong").textContent, "Another");
});

test("streaming an indented prose start retains a single word separator and stable emphasis", (t) => {
  const { container, render } = setup(t);
  render("&nbsp; **Roman**");
  const bold = container.querySelector("strong");
  for (const suffix of [" can", " can help", " can help you."]) {
    render(`&nbsp; **Roman**${suffix}`);
    assert.equal(container.querySelector("p").textContent, `Roman${suffix}`);
    assert.ok(container.querySelector("strong") === bold);
  }
});

test("leading-space cleanup preserves indented, fenced and inline code whitespace", (t) => {
  const { container, render } = setup(t);
  render("    if (width) {\n      measure();\n    }");
  assert.equal(
    container.querySelector("pre code").textContent,
    "if (width) {\n  measure();\n}\n",
  );
  render("```text\n  width = 300\n    drop = 400\n```");
  assert.equal(
    container.querySelector("pre code").textContent,
    "  width = 300\n    drop = 400\n",
  );
  render("&nbsp; `  300 mm  ` stays code.");
  assert.equal(container.querySelector("p code").textContent, " 300 mm ");
  assert.equal(
    container.querySelector("p").textContent,
    " 300 mm  stays code.",
  );
});

test("voice captions trim displayed edge whitespace while internal spacing and stored text stay unchanged", (t) => {
  const { container, timeline } = setup(t);
  const text = " \n\tHi I'm Roman. Keep  these spaces. ";
  const part = Object.freeze({
    type: "voice",
    version: 1,
    voiceId: "22222222-2222-4222-8222-222222222222",
    text,
    startMs: 0,
    endMs: 100,
  });
  timeline([
    {
      id: "voice-reply",
      role: "assistant",
      status: "complete",
      createdAt: "2026-09-15T10:00:00.000Z",
      parts: [part],
    },
  ]);
  assert.equal(
    container.querySelector(".roman-voice-caption p").textContent,
    "Hi I'm Roman. Keep  these spaces.",
  );
  assert.equal(part.text, text);
});

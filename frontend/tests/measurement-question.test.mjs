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
      import { Question } from './frontend/src/chat/Question';
      export function mount(container) {
        const root = createRoot(container);
        return {
          render(props) { flushSync(() => root.render(<Question key={props.part.invocationId} {...props} />)); },
          flush(callback) { flushSync(callback); },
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
  globalName: "MeasurementQuestionTest",
  platform: "browser",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});

const part = {
  type: "question",
  version: 1,
  invocationId: "482b025d-2e66-4dd7-8fbe-beb2b2ee0c83",
  question: "How much clearance is available?",
  answers: [],
  measurement: {
    productPath: "/products/example-blind",
    label: "Recess clearance",
    unit: "in",
    instructions: "Measure from the handle to the front of the recess.",
  },
};

async function until(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await delay(5);
  }
  assert.fail("The measurement question did not reach its expected state.");
}

function setup(t, options = {}) {
  const dom = new JSDOM(
    "<!doctype html><roman-ai-assistant></roman-ai-assistant>",
    {
      url: "https://hd-dev-single.myshopify.com/products/example-blind",
      runScripts: "outside-only",
    },
  );
  const { window } = dom;
  const failures = [];
  const calls = [];
  window.console.error = (...args) => failures.push(args);
  window.fetch = () =>
    assert.fail("Question UI cannot fetch or mutate the storefront.");
  const shadow = window.document
    .querySelector("roman-ai-assistant")
    .attachShadow({ mode: "open" });
  const elsewhere = window.document.createElement("button");
  elsewhere.textContent = "Mute microphone";
  const container = window.document.createElement("div");
  shadow.append(elsewhere, container);
  elsewhere.focus();
  window.eval(
    `${bundle.outputFiles[0].text};window.MeasurementQuestionTest=MeasurementQuestionTest;`,
  );
  const view = window.MeasurementQuestionTest.mount(container);
  let props = {
    part,
    active: true,
    disabled: false,
    voice: false,
    ...options,
    onAnswer: async (...args) => {
      calls.push(args);
      await options.onAnswer?.(...args, window);
    },
  };
  const render = (updates = {}) => {
    props = { ...props, ...updates };
    view.render(props);
  };
  render();
  t.after(() => {
    view.dispose();
    window.close();
    assert.deepEqual(failures, []);
  });
  const input = () => container.querySelector('input[type="number"]');
  const unitSelect = () => container.querySelector('select[aria-label="Measurement unit"]');
  const chooseUnit = (unit) =>
    view.flush(() => {
      unitSelect().value = unit;
      unitSelect().dispatchEvent(new window.Event("change", { bubbles: true }));
    });
  const fill = (value) =>
    view.flush(() => {
      Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      ).set.call(input(), value);
      input().dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  const submit = () => view.flush(() => container.querySelector("form").requestSubmit());
  return {
    window,
    shadow,
    container,
    elsewhere,
    calls,
    render,
    input,
    unitSelect,
    chooseUnit,
    fill,
    submit,
    flush: view.flush,
  };
}

test("measurement input has an accessible unit selector and guide instructions without stealing voice focus", (t) => {
  const ctx = setup(t, { voice: true });
  const input = ctx.input();
  assert.equal(ctx.shadow.activeElement, ctx.elsewhere);
  assert.equal(input.type, "number");
  assert.equal(input.step, "0.1");
  assert.equal(input.min, "");
  assert.equal(input.max, "");
  assert.equal(input.labels.length, 0);
  assert.equal(input.getAttribute("aria-label"), part.question);
  assert.equal(ctx.unitSelect().value, "in");
  assert.equal(ctx.unitSelect().parentElement, input.parentElement);
  assert.deepEqual([...ctx.unitSelect().options].map(({ value }) => value), ["mm", "cm", "in"]);
  assert.equal(ctx.container.querySelector(".roman-measurement-range"), null);
  assert.equal(
    ctx.shadow.getElementById(input.getAttribute("aria-describedby"))
      .textContent,
    part.measurement.instructions,
  );
  assert.match(
    ctx.container.querySelector(".roman-question .roman-question-hint")
      .textContent,
    /Reply aloud or enter your measurement/,
  );
  assert.deepEqual(
    [...ctx.container.querySelectorAll("button")].map((button) => ({
      label: button.textContent,
      type: button.type,
    })),
    [{ label: "Submit", type: "submit" }],
  );
  assert.equal(
    ctx.container.querySelector(".roman-question").getAttribute("aria-busy"),
    "false",
  );
  assert.deepEqual(ctx.calls, []);
});

test("View Cart navigates without submitting or clearing a numeric draft and does not duplicate a normal choice shortcut", (t) => {
  const navigated = [];
  const ctx = setup(t, {part: {...part, navigationActions: [{label: "View Cart", view: "cart"}]}, onNavigate: (view) => navigated.push(view)});
  ctx.fill("1.5");
  const shortcut = [...ctx.container.querySelectorAll("button")].find((button) => button.textContent === "View Cart");
  assert.equal(ctx.container.querySelectorAll(".roman-action-buttons").length, 1);
  assert.equal(shortcut.parentElement, ctx.container.querySelector(".roman-measurement-entry"));
  assert.equal(shortcut.type, "button");
  ctx.flush(() => shortcut.click());
  assert.deepEqual(navigated, ["cart"]);
  assert.deepEqual(ctx.calls, []);
  assert.equal(ctx.input().value, "1.5");
  assert.equal(ctx.container.querySelector("section").getAttribute("aria-busy"), "false");
  ctx.render({part: {...part, measurement: undefined, question: "Where next?", answers: ["Help me measure", "View Cart"], navigationActions: [{label: "View Cart", view: "cart"}]}});
  const choices = [...ctx.container.querySelectorAll("button")].filter((button) => button.textContent === "View Cart");
  assert.equal(ctx.container.querySelectorAll(".roman-action-buttons").length, 1);
  assert.equal(choices.length, 1);
  ctx.flush(() => choices[0].click());
  assert.deepEqual(navigated, ["cart", "cart"]);
  assert.deepEqual(ctx.calls, []);
});

test("quick answers and direct navigation share one ordered group and lock together while an answer is pending", async (t) => {
  const navigated = [];
  let finish;
  const choicePart = {
    ...part,
    measurement: undefined,
    question: "What would you like next?",
    answers: ["Help me measure", "Explain blind options", "Order a sample"],
    navigationActions: [{ label: "View Cart", view: "cart" }],
  };
  const ctx = setup(t, {
    part: choicePart,
    onNavigate: (view) => navigated.push(view),
    onAnswer: () => new Promise((resolve) => { finish = resolve; }),
  });
  const group = ctx.container.querySelector(".roman-action-buttons");
  const buttons = [...group.children];
  assert.equal(ctx.container.querySelectorAll(".roman-action-buttons").length, 1);
  assert.deepEqual(buttons.map((button) => button.textContent), [...choicePart.answers, "View Cart"]);
  ctx.flush(() => buttons.at(-1).click());
  assert.deepEqual(navigated, ["cart"]);
  assert.deepEqual(ctx.calls, []);
  ctx.flush(() => buttons[0].click());
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0][1], "Help me measure");
  assert.ok(buttons.every((button) => button.disabled));
  ctx.flush(() => buttons.at(-1).click());
  assert.deepEqual(navigated, ["cart"]);
  finish();
  await until(() => !buttons[0].disabled);
  ctx.flush(() => buttons.at(-1).click());
  assert.deepEqual(navigated, ["cart", "cart"]);
  assert.equal(ctx.calls.length, 1);
});

test("navigation shortcuts stay hidden without a navigation owner while legacy cart answers remain usable", async (t) => {
  const ctx = setup(t, {
    part: { ...part, measurement: undefined, answers: ["Help me measure"], navigationActions: [{ label: "View Cart", view: "cart" }] },
  });
  assert.deepEqual([...ctx.container.querySelectorAll("button")].map((button) => button.textContent), ["Help me measure"]);
  ctx.render({ part: { ...part, measurement: undefined, answers: ["View Cart"], navigationActions: [{ label: "View Cart", view: "cart" }] } });
  assert.equal(ctx.container.querySelectorAll("button").length, 1);
  ctx.flush(() => ctx.container.querySelector("button").click());
  await until(() => !ctx.container.querySelector("button").disabled);
  assert.equal(ctx.calls[0][1], "View Cart");
});

test("unknown units default to millimetres", async (t) => {
  const ctx = setup(t, {
    part: {
      ...part,
      measurement: { ...part.measurement, unit: null, instructions: "" },
    },
  });
  assert.equal(ctx.container.querySelector("label"), null);
  assert.equal(
    ctx.container.querySelector(".roman-measurement-instructions"),
    null,
  );
  assert.equal(ctx.unitSelect().value, "mm");
  assert.equal(ctx.input().getAttribute("aria-label"), part.question);
  assert.equal(ctx.input().getAttribute("aria-describedby"), null);
  ctx.fill("420");
  ctx.submit();
  await until(() => !ctx.input().readOnly);
  assert.equal(ctx.calls[0][1], "Recess clearance: 420 mm");
});

test("changing the selector updates the verified range and only applies a unit on submission", async (t) => {
  const ctx = setup(t, {
    measurementRange: { min: 300, max: 2035, unit: "mm" },
    part: {
      ...part,
      question: "What is the recess width?",
      measurement: {
        ...part.measurement,
        label: "Recess width",
        unit: null,
      },
    },
  });
  const range = ctx.container.querySelector(".roman-measurement-range");
  assert.equal(range.textContent, "Range: 300-2035mm");
  assert.equal(ctx.input().min, "300");
  assert.equal(ctx.input().max, "2035");
  assert.equal(range.previousElementSibling.className, "roman-measurement-form");
  assert.equal(ctx.container.querySelector(".roman-question-hint"), null);
  assert.ok(ctx.input().getAttribute("aria-describedby").split(" ").includes(range.id));

  ctx.fill("43");
  ctx.unitSelect().focus();
  ctx.chooseUnit("in");
  assert.equal(range.textContent, "Range: 11.9-80.1in");
  assert.equal(ctx.input().min, "11.9");
  assert.equal(ctx.input().max, "80.1");
  assert.equal(ctx.input().validity.stepMismatch, false);
  assert.equal(ctx.shadow.activeElement, ctx.unitSelect());
  assert.equal(ctx.input().value, "43");
  assert.deepEqual(ctx.calls, []);

  ctx.chooseUnit("cm");
  assert.equal(range.textContent, "Range: 30-203.5cm");
  assert.equal(ctx.input().min, "30");
  assert.equal(ctx.input().max, "203.5");
  ctx.submit();
  await until(() => !ctx.input().readOnly);
  assert.equal(ctx.calls[0][1], "Recess width: 43 cm");
});

test("exact converted endpoints do not lose a tenth to floating point rounding", (t) => {
  const ctx = setup(t, {
    measurementRange: { min: 33.02, max: 39.37, unit: "cm" },
  });
  assert.equal(ctx.container.querySelector(".roman-measurement-range").textContent, "Range: 13-15.5in");
  assert.equal(ctx.input().min, "13");
  assert.equal(ctx.input().max, "15.5");
});

test("a range too narrow to express in the selected unit does not apply limits in the wrong unit", (t) => {
  const ctx = setup(t, { measurementRange: { min: 300, max: 301, unit: "mm" } });
  assert.equal(ctx.container.querySelector(".roman-measurement-range").textContent, "Range: 300-301mm");
  assert.equal(ctx.input().min, "");
  assert.equal(ctx.input().max, "");
  ctx.chooseUnit("mm");
  assert.equal(ctx.input().min, "300");
  assert.equal(ctx.input().max, "301");
});

test("the number helper still sends typed out-of-range and higher-precision readings to Roman", async (t) => {
  const ctx = setup(t, { measurementRange: { min: 10, max: 20, unit: "in" } });
  for (const [value, hint] of [["9", "rangeUnderflow"], ["21", "rangeOverflow"], ["12.75", "stepMismatch"]]) {
    ctx.fill(value);
    assert.equal(ctx.input().validity[hint], true);
    ctx.submit();
    await until(() => !ctx.input().readOnly);
    assert.equal(ctx.calls.at(-1)[1], `Recess clearance: ${value} in`);
  }
});

test("decimal submission uses the canonical answer and locks repeated submissions while pending", async (t) => {
  let finish;
  const navigated = [];
  const ctx = setup(t, {
    part: { ...part, navigationActions: [{ label: "View Cart", view: "cart" }] },
    onNavigate: (view) => navigated.push(view),
    onAnswer: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  ctx.fill("20.5");
  ctx.input().focus();
  ctx.submit();
  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(ctx.calls[0][0], { ...part, navigationActions: [{ label: "View Cart", view: "cart" }] });
  assert.equal(ctx.calls[0][1], "Recess clearance: 20.5 in");
  assert.equal(ctx.input().value, "20.5");
  assert.equal(ctx.input().readOnly, true);
  assert.equal(ctx.unitSelect().disabled, true);
  assert.equal(ctx.shadow.activeElement, ctx.input());
  assert.equal(
    ctx.container.querySelector(".roman-question").getAttribute("aria-busy"),
    "true",
  );
  assert.ok(
    [...ctx.container.querySelectorAll("button")].every(
      (button) => button.disabled,
    ),
  );
  ctx.submit();
  for (const button of ctx.container.querySelectorAll("button")) button.click();
  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(navigated, []);
  finish();
  await until(() => !ctx.input().readOnly);
  assert.equal(ctx.calls.length, 1);
});

for (const measurement of [true, false])
  test(`retiring a keyboard-submitted ${measurement ? "measurement" : "quick answer"} keeps focus in the transcript without outlining history`, async (t) => {
    const ctx = setup(t, {
      part: measurement
        ? part
        : { ...part, measurement: undefined, answers: ["Inside", "Outside"] },
    });
    const control = measurement
      ? ctx.input()
      : ctx.container.querySelector("button");
    assert.equal(control.style.outline, "");
    if (measurement) ctx.fill("20");
    control.focus();
    if (measurement) ctx.submit();
    else ctx.flush(() => control.click());
    ctx.render({ active: false });

    const history = ctx.container.querySelector(".roman-message-text");
    assert.equal(ctx.shadow.activeElement, history);
    assert.equal(history.textContent, part.question);
    assert.equal(history.tabIndex, -1);
    assert.equal(history.style.outline, "none");
    assert.equal(ctx.calls.length, 1);
    await delay(0);
  });

for (const destination of ["composer", "another control"])
  test(`retiring a submitted question does not steal focus back from ${destination}`, async (t) => {
    let finish;
    const ctx = setup(t, {
      onAnswer: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const target =
      destination === "composer"
        ? ctx.window.document.createElement("textarea")
        : ctx.elsewhere;
    if (destination === "composer") {
      target.dataset.romanComposer = "";
      ctx.shadow.append(target);
    }
    ctx.fill("20");
    ctx.input().focus();
    ctx.submit();
    target.focus();
    ctx.render({ active: false });
    assert.equal(ctx.shadow.activeElement, target);
    finish();
    await delay(0);
    assert.equal(ctx.shadow.activeElement, target);
  });

test("retiring a question that did not own submission focus leaves focus alone", async (t) => {
  const ctx = setup(t);
  ctx.fill("20");
  ctx.submit();
  ctx.render({ active: false });
  assert.equal(ctx.shadow.activeElement, ctx.elsewhere);
  await delay(0);
});

test("empty or non-numeric entries stay editable with an associated error and zero remains valid", async (t) => {
  const ctx = setup(t);
  for (const value of ["", " ", "x".repeat(241)]) {
    ctx.fill(value);
    ctx.submit();
    assert.equal(ctx.calls.length, 0);
    assert.equal(ctx.input().getAttribute("aria-invalid"), "true");
    const error = ctx.container.querySelector('[role="alert"]');
    assert.ok(error);
    assert.ok(
      ctx
        .input()
        .getAttribute("aria-describedby")
        .split(" ")
        .includes(error.id),
    );
    assert.equal(ctx.input().readOnly, false);
  }
  ctx.fill("0");
  assert.equal(ctx.container.querySelector('[role="alert"]'), null);
  ctx.submit();
  await until(() => !ctx.input().readOnly);
  assert.equal(ctx.calls[0][1], "Recess clearance: 0 in");
});

test("submission failure retains the value and permits editing/retry without automatic replay", async (t) => {
  let attempts = 0;
  const ctx = setup(t, {
    onAnswer: (_part, _answer, window) => {
      if (++attempts === 1)
        throw new window.Error("Connection lost. Try again.");
    },
  });
  ctx.fill(".5");
  ctx.submit();
  await until(() => ctx.container.querySelector('[role="alert"]'));
  assert.equal(ctx.input().value, ".5");
  assert.equal(ctx.input().readOnly, false);
  assert.equal(ctx.input().getAttribute("aria-invalid"), "false");
  assert.equal(ctx.calls.length, 1);
  assert.match(
    ctx.container.querySelector('[role="alert"]').textContent,
    /Connection lost/,
  );
  ctx.fill(".75");
  ctx.submit();
  await until(() => !ctx.input().readOnly);
  assert.deepEqual(
    ctx.calls.map((call) => call[1]),
    ["Recess clearance: .5 in", "Recess clearance: .75 in"],
  );
});

for (const voice of [false, true])
  test(`an optimistic ${voice ? "voice" : "text"} answer can retire controls and restore its numeric draft and failure for retry`, async (t) => {
    let reject;
    const submission = new Promise((_resolve, fail) => {
      reject = fail;
    });
    const ctx = setup(t, {
      voice,
      part: {
        ...part,
        ...(voice
          ? { voiceReply: { voiceId: "voice-1", afterSequence: 2 } }
          : {}),
      },
      onAnswer: () => submission,
    });
    ctx.chooseUnit("cm");
    ctx.fill("12.5");
    ctx.submit();
    ctx.render({ active: false });
    assert.equal(ctx.container.querySelector(".roman-question"), null);
    assert.equal(ctx.container.children.length, voice ? 0 : 1);
    if (!voice)
      assert.match(
        ctx.container.textContent,
        /How much clearance is available/,
      );
    assert.equal(ctx.calls.length, 1);
    reject(new ctx.window.Error("Connection lost. Please retry."));
    await delay(0);
    ctx.render({ active: true });
    await until(() => ctx.container.querySelector('[role="alert"]'));
    assert.equal(ctx.input().value, "12.5");
    assert.equal(ctx.unitSelect().value, "cm");
    assert.equal(ctx.input().readOnly, false);
    assert.match(ctx.container.textContent, /Connection lost/);
    assert.equal(ctx.calls.length, 1);
  });

test("disabled and retired questions cannot submit; retiring leaves only the short question in history", (t) => {
  const ctx = setup(t, { disabled: true });
  assert.equal(ctx.input().disabled, true);
  assert.equal(ctx.unitSelect().disabled, true);
  assert.ok(
    [...ctx.container.querySelectorAll("button")].every(
      (button) => button.disabled,
    ),
  );
  ctx.submit();
  assert.deepEqual(ctx.calls, []);
  ctx.render({ disabled: false });
  ctx.fill("10");
  ctx.render({ active: false });
  assert.equal(ctx.input(), null);
  assert.equal(
    ctx.container.querySelector("form, button, .roman-question"),
    null,
  );
  assert.ok(ctx.container.textContent.includes(part.question));
  assert.equal(
    ctx.container.textContent.includes(part.measurement.instructions),
    false,
  );
  assert.equal(
    ctx.container.textContent.includes("Recess clearance (in)"),
    false,
  );
  assert.equal(ctx.shadow.activeElement, ctx.elsewhere);
});

test("the next measurement question starts empty without reusing the earlier value or moving focus", (t) => {
  const ctx = setup(t);
  ctx.fill("25");
  ctx.chooseUnit("mm");
  ctx.render({
    part: {
      ...part,
      invocationId: "6cbecb55-dd6f-47d7-ab8c-81272fd01214",
      question: "What is the width?",
      measurement: { ...part.measurement, label: "Width", unit: "cm" },
    },
  });
  assert.equal(ctx.input().value, "");
  assert.equal(ctx.input().getAttribute("aria-label"), "What is the width?");
  assert.equal(ctx.unitSelect().value, "cm");
  assert.equal(ctx.shadow.activeElement, ctx.elsewhere);
});

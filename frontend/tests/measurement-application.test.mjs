import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { cwd } from "node:process";
import { setImmediate } from "node:timers/promises";

const bundle = await build({
  stdin: {
    contents:
      "export { applyMeasurements, readProductMeasurements } from './frontend/src/tools/measurements'; export { createStorefrontExecutor } from './frontend/src/session/storefront-executor'; export { createProductConfigurationTools } from './frontend/src/tools/product-configuration';",
    resolveDir: cwd(),
  },
  bundle: true,
  write: false,
  format: "iife",
  globalName: "Measurement",
  platform: "browser",
});
const draft = {
  productPath: "/products/blind",
  width: 300,
  height: 400,
  unit: "mm",
  kind: "order",
  mount: "exact",
  updatedAt: "2026-09-15T00:00:00.000Z",
};
function setup(t) {
  const dom = new JSDOM(
    `<!doctype html><body class="template-product"><app-provider><main id="main"><dynamic-pricing><form data-dynamic-pricing-form><dynamic-pricing-measurements><select data-measurement-select><option value="mm">MM</option><option value="cm">CM</option></select><div data-input-measurement-group="mm" data-active-input-measurement><input name="_width" data-width-input type="number" min="100" max="2000" step="1" value="200"><input name="_drop" data-drop-input type="number" min="100" max="2000" step="1" value="250"></div><div data-input-measurement-group="cm"><input data-width-input type="number" value="20"><input data-drop-input type="number" value="25"></div></dynamic-pricing-measurements><button type="submit">Add</button></form></dynamic-pricing></main></app-provider>`,
    {
      url: "https://hd-dev-single.myshopify.com/products/blind",
      runScripts: "outside-only",
    },
  );
  const { window } = dom;
  window.TextEncoder = TextEncoder;
  window.customElements.define(
    "dynamic-pricing-measurements",
    class extends window.HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: "open" }).innerHTML = "<slot></slot>";
        const updateUnit = (event) => {
          if (!event.target.matches("[data-measurement-select]")) return;
          for (const group of this.querySelectorAll(
            "[data-input-measurement-group]",
          )) {
            const active =
              group.dataset.inputMeasurementGroup === event.target.value;
            group.toggleAttribute("data-active-input-measurement", active);
            group.hidden = !active;
            if (active && event.target.value === "cm") {
              for (const input of group.querySelectorAll("input")) {
                input.min = "10";
                input.max = "200";
                input.step = "0.1";
              }
            }
            if (active && event.target.value === "inches") {
              for (const select of group.querySelectorAll(
                "[data-width-input],[data-drop-input]",
              )) {
                select.innerHTML = Array.from(
                  { length: 71 },
                  (_, index) =>
                    `<option value="${index + 4}">${index + 4}</option>`,
                ).join("");
              }
            }
          }
        };
        this.addEventListener("input", updateUnit);
        this.addEventListener("change", updateUnit);
      }
    },
  );
  window.eval(`${bundle.outputFiles[0].text};window.Measurement=Measurement;`);
  const form = window.document.querySelector("form");
  const events = [];
  for (const kind of ["input", "change"])
    form.addEventListener(kind, () =>
      events.push(
        [...form.querySelectorAll("[data-active-input-measurement] input")].map(
          (i) => i.value,
        ),
      ),
    );
  form.addEventListener("submit", (event) => {
    if (!event.submitter?.hasAttribute("data-instant-price-button"))
      assert.fail("Measurements must never submit a purchase");
  });
  t.after(() => window.close());
  return { window, form, events, ...window.Measurement };
}

function nativeConfigurationTools(t, ctx) {
  if (!ctx.window.customElements.get("dynamic-pricing"))
    ctx.window.customElements.define(
      "dynamic-pricing",
      class extends ctx.window.HTMLElement {
        constructor() {
          super();
          this.attachShadow({ mode: "open" }).innerHTML = "<slot></slot>";
        }
      },
    );
  const tools = ctx.createProductConfigurationTools();
  t.after(() => tools.dispose());
  return tools;
}

test("confirmed order dimensions update the exact active pair and notify the theme without touching inactive units or purchasing", async (t) => {
  const ctx = setup(t);
  const result = await ctx.applyMeasurements(
    draft,
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "applied");
  assert.equal(result.draftUpdatedAt, draft.updatedAt);
  assert.deepEqual(ctx.events, [
    ["300", "400"],
    ["300", "400"],
    ["300", "400"],
    ["300", "400"],
  ]);
  assert.equal(
    ctx.form.querySelector('[data-input-measurement-group="cm"] input').value,
    "20",
  );
});

test("window drafts, unsupported inches and wrong products never touch live values", async (t) => {
  for (const change of [
    { kind: "window" },
    { unit: "in" },
    { productPath: "/products/other" },
  ])
    await t.test(JSON.stringify(change), async (t) => {
      const ctx = setup(t);
      const before = ctx.form.innerHTML;
      await assert.rejects(() =>
        ctx.applyMeasurements(
          { ...draft, ...change },
          new ctx.window.AbortController().signal,
        ),
      );
      assert.equal(ctx.form.innerHTML, before);
      assert.deepEqual(ctx.events, []);
    });
});

test("order entry floors corrected metric dimensions to whole millimetres and verifies the form readback", async (t) => {
  for (const [unit, width, height, enteredWidth, enteredHeight] of [
    ["mm", 1200, 786.384, 1200, 786],
    ["mm", 1200.999, 786, 1200, 786],
    ["cm", 120.1, 78.6384, 120.1, 78.6],
    ["cm", 120, 51.599999999999994, 120, 51.5],
  ]) await t.test(`${width} × ${height} ${unit}`, async (t) => {
    const ctx = setup(t);
    const mm = ctx.form.querySelector('[data-input-measurement-group="mm"]');
    mm.querySelector("[data-width-input]").value = "1200";
    mm.querySelector("[data-drop-input]").value = "1270";
    const configuration = nativeConfigurationTools(t, ctx);
    const executor = ctx.createStorefrontExecutor({
      execute: (name, { productPath }, signal) => {
        assert.equal(name, "get_product_configuration");
        return configuration.getProductConfiguration(productPath, signal);
      },
    });
    t.after(() => executor.dispose());
    const saved = { ...draft, unit, width, height, mount: "recess" };
    const result = await executor.execute("apply_measurements", { productPath: draft.productPath, draft: saved });
    assert.equal(result.status, "applied");
    assert.equal(result.configuration.measurements.width, enteredWidth);
    assert.equal(result.configuration.measurements.height, enteredHeight);
    assert.equal(result.configuration.measurements.unit, unit);
    assert.equal(result.draftUpdatedAt, saved.updatedAt);
    assert.equal(saved.width, width);
    assert.equal(saved.height, height);
  });
});

test("invalid floored entries leave the live pair intact", async (t) => {
  for (const [change, reason] of [
    [{ unit: "cm", height: 0.099 }, /Drop is below 1mm/],
    [{ width: 301.999 }, /Width 301 mm.*increments of 2 mm/],
  ]) await t.test(JSON.stringify(change), async (t) => {
    const ctx = setup(t);
    const width = ctx.form.querySelector("[data-active-input-measurement] [data-width-input]");
    width.step = "2";
    const executor = ctx.createStorefrontExecutor({ execute: () => assert.fail("No post-state read on rejection") });
    t.after(() => executor.dispose());
    const result = await executor.execute("apply_measurements", {
      productPath: draft.productPath, draft: { ...draft, ...change },
    });
    assert.equal(result.status, "invalid_measurements");
    assert.match(result.message, reason);
    assert.equal(ctx.form.querySelector("[data-measurement-select]").value, "mm");
    assert.equal(width.value, "200");
    assert.equal(ctx.form.querySelector("[data-active-input-measurement] [data-drop-input]").value, "250");
    assert.deepEqual(ctx.events, []);
  });
});

test("native range and increment failures explain the rejected dimension without writing either field", async (t) => {
  for (const [change, details] of [
    [
      { width: 301 },
      /Width 301 mm.*minimum 100 mm, maximum 2000 mm, increments of 2 mm/,
    ],
    [
      { height: 2500 },
      /Drop 2500 mm.*minimum 100 mm, maximum 2000 mm, increments of 1 mm/,
    ],
  ])
    await t.test(JSON.stringify(change), async (t) => {
      const ctx = setup(t);
      ctx.form.querySelector("[data-active-input-measurement] [data-width-input]").step = "2";
      const before = ctx.form.innerHTML;
      const result = await ctx.applyMeasurements(
        { ...draft, ...change },
        new ctx.window.AbortController().signal,
      );
      assert.equal(result.status, "invalid_measurements");
      assert.match(result.message, details);
      assert.match(result.message, /No confirmed dimensions were entered/);
      assert.equal(result.productPath, draft.productPath);
      assert.equal(result.draftUpdatedAt, draft.updatedAt);
      assert.equal(ctx.form.innerHTML, before);
      assert.deepEqual(ctx.events, []);
    });
});

test("70 by 35 cm is a known minimum-drop rejection after switching units and on retry, then a confirmed 40 cm correction applies exactly", async (t) => {
  const ctx = setup(t);
  const component = ctx.form.querySelector("dynamic-pricing-measurements");
  const units = component.querySelector("[data-measurement-select]");
  const cm = component.querySelector('[data-input-measurement-group="cm"]');
  for (const input of cm.querySelectorAll("input")) input.value = "";
  const updateConstraints = (event) => {
    if (event.target !== units || units.value !== "cm") return;
    const width = cm.querySelector("[data-width-input]");
    const drop = cm.querySelector("[data-drop-input]");
    width.min = drop.min = "40";
    width.max = "233";
    drop.max = "240";
    width.step = drop.step = "0.1";
  };
  component.addEventListener("input", updateConstraints);
  component.addEventListener("change", updateConstraints);
  const dimensionEvents = [];
  ctx.form.addEventListener("input", (event) => {
    if (event.target.matches("[data-width-input],[data-drop-input]"))
      dimensionEvents.push(event.target.value);
  });
  let submissions = 0;
  ctx.form.addEventListener("submit", () => submissions++);
  const configurationTools = nativeConfigurationTools(t, ctx);
  const configurationReads = [];
  const executor = ctx.createStorefrontExecutor({
    execute: async (name, input, signal) => {
      assert.equal(name, "get_product_configuration");
      configurationReads.push(input.productPath);
      return configurationTools.getProductConfiguration(input.productPath, signal);
    },
  });
  t.after(() => executor.dispose());
  const invalid = { ...draft, unit: "cm", width: 70, height: 35 };
  for (const attempt of ["unit switch", "same-unit retry"]) {
    const result = await executor.execute("apply_measurements", {
      productPath: draft.productPath,
      draft: invalid,
    });
    assert.equal(result.status, "invalid_measurements", attempt);
    assert.match(
      result.message,
      /Drop 35 cm.*minimum 40 cm, maximum 240 cm, increments of 0\.1 cm/,
    );
    assert.match(result.message, /No confirmed dimensions were entered/);
    assert.equal(units.value, "cm");
    assert.deepEqual(
      [...cm.querySelectorAll("input")].map((input) => input.value),
      ["", ""],
    );
    assert.equal(ctx.readProductMeasurements(ctx.form).width, null);
    assert.equal(ctx.readProductMeasurements(ctx.form).height, null);
  }
  assert.deepEqual(dimensionEvents, []);
  assert.deepEqual(configurationReads, [], "Rejected readings have no post-state read");
  assert.equal(submissions, 0);
  assert.deepEqual(
    [
      ...component.querySelectorAll(
        '[data-input-measurement-group="mm"] input',
      ),
    ].map((input) => input.value),
    ["200", "250"],
  );
  const result = await executor.execute("apply_measurements", {
    productPath: draft.productPath,
    draft: { ...invalid, height: 40, updatedAt: "2026-09-15T00:01:00.000Z" },
  });
  assert.equal(result.status, "applied");
  assert.equal(result.configuration.status, "available");
  assert.deepEqual(configurationReads, [draft.productPath]);
  assert.equal(result.configuration.measurements.width, 70);
  assert.equal(result.configuration.measurements.height, 40);
  assert.equal(result.configuration.measurements.unit, "cm");
  assert.deepEqual(
    [...cm.querySelectorAll("input")].map((input) => input.value),
    ["70", "40"],
  );
  assert.deepEqual(dimensionEvents, ["70", "40"]);
  assert.equal(submissions, 0);
});

test("disabled units or aborted work never alter the current fields", async (t) => {
  for (const change of ["disabled", "abort"])
    await t.test(change, async (t) => {
      const ctx = setup(t),
        controller = new ctx.window.AbortController();
      if (change === "disabled")
        ctx.form.querySelector("select").disabled = true;
      if (change === "abort") controller.abort();
      await assert.rejects(() =>
        ctx.applyMeasurements(draft, controller.signal),
      );
      assert.deepEqual(ctx.events, []);
    });
});

test("a theme correction is reported as uncertain instead of claiming exact application", async (t) => {
  const ctx = setup(t),
    width = ctx.form.querySelector(
      "[data-active-input-measurement] [data-width-input]",
    );
  width.addEventListener("change", () => {
    width.value = "301";
  });
  assert.equal(
    (
      await ctx.applyMeasurements(
        draft,
        new ctx.window.AbortController().signal,
      )
    ).status,
    "uncertain",
  );
});

test("a theme-hidden active unit group cannot be applied", async (t) => {
  const ctx = setup(t);
  ctx.form.querySelector("[data-active-input-measurement]").style.display =
    "none";
  await assert.rejects(() =>
    ctx.applyMeasurements(draft, new ctx.window.AbortController().signal),
  );
  assert.deepEqual(ctx.events, []);
});

test("theme replacement of the active fields reports uncertainty instead of confirming detached inputs", async (t) => {
  const ctx = setup(t);
  const width = ctx.form.querySelector(
    "[data-active-input-measurement] [data-width-input]",
  );
  width.addEventListener(
    "input",
    () => width.replaceWith(width.cloneNode(true)),
    { once: true },
  );
  const result = await ctx.applyMeasurements(
    draft,
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "uncertain");
});

test("ordinary measurement execution fills current controls after its queue wait without preparing an approval", async (t) => {
  const ctx = setup(t);
  const configurationTools = nativeConfigurationTools(t, ctx);
  const calls = [];
  let release;
  const executor = ctx.createStorefrontExecutor({
    execute: async (name, input, signal) => {
      calls.push(name);
      if (name === "get_product_configuration")
        return configurationTools.getProductConfiguration(input.productPath, signal);
      assert.equal(name, "search_products");
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  t.after(() => executor.dispose());
  const search = executor.execute("search_products", { queries: ["blind"] });
  const applying = executor.execute("apply_measurements", {
    productPath: draft.productPath,
    draft,
  });
  await setImmediate();
  assert.deepEqual(ctx.events, []);
  const previous = ctx.form.querySelector(
    "[data-active-input-measurement] [data-width-input]",
  );
  const current = previous.cloneNode(true);
  previous.replaceWith(current);
  current.value = "500";
  release({
    products: [],
    messages: [],
    queries: [{ query: "blind", status: "succeeded", productIds: [] }],
  });
  await search;
  const applied = await applying;
  assert.equal(applied.status, "applied");
  assert.equal(applied.configuration.measurements.width, 300);
  assert.equal(applied.configuration.measurements.height, 400);
  assert.deepEqual(calls, ["search_products", "get_product_configuration"]);
  assert.equal(current.value, "300");
  assert.equal(previous.value, "200");
  assert.deepEqual(ctx.events, [
    ["300", "400"],
    ["300", "400"],
    ["300", "400"],
    ["300", "400"],
  ]);
});

test("measurement post-state captures settled native quote and choices before the next foreground request", async (t) => {
  const ctx = setup(t);
  const submissions = quoteTheme(ctx);
  ctx.form.insertAdjacentHTML(
    "beforeend",
    '<fieldset data-feature="2"><select name="Lining##2"><option value="Light filtering##20" data-feature-option="2##20">Light filtering</option><option value="Blackout##21" data-feature-option="2##21">Blackout</option></select></fieldset>',
  );
  ctx.form.parentElement.insertAdjacentHTML(
    "beforeend",
    '<span data-dynamic-price>£100.00</span>',
  );
  ctx.form.addEventListener("input", () => {
    ctx.window.setTimeout(() => {
      ctx.form.querySelector('[name="Lining##2"]').value = "Blackout##21";
      ctx.form.parentElement.querySelector("[data-dynamic-price]").textContent = "£147.97";
    }, 5);
  }, { once: true });
  const configurationTools = nativeConfigurationTools(t, ctx);
  const calls = [];
  let releaseRead;
  let markReadStarted;
  const readStarted = new Promise((resolve) => { markReadStarted = resolve; });
  const executor = ctx.createStorefrontExecutor({
    execute: async (name, input, signal) => {
      calls.push(name);
      if (name === "get_product_configuration") {
        assert.equal(ctx.form.classList.contains("loading"), false);
        assert.equal(submissions.length, 1);
        await new Promise((resolve) => {
          releaseRead = resolve;
          markReadStarted();
        });
        return configurationTools.getProductConfiguration(input.productPath, signal);
      }
      assert.equal(name, "search_products");
      return { products: [], messages: [], queries: [{ query: "blind", status: "succeeded", productIds: [] }] };
    },
  });
  t.after(() => executor.dispose());
  const applying = executor.execute("apply_measurements", { productPath: draft.productPath, draft });
  const searching = executor.execute("search_products", { queries: ["blind"] });
  await readStarted;
  assert.deepEqual(calls, ["get_product_configuration"], "Post-state read still owns the serial foreground slot");
  releaseRead();
  const result = await applying;
  assert.equal(result.status, "applied");
  assert.equal(result.configuration.status, "available");
  assert.equal(result.configuration.configuredPrice, "£147.97");
  assert.equal(result.configuration.measurements.width, draft.width);
  assert.equal(result.configuration.measurements.height, draft.height);
  assert.equal(result.configuration.measurements.unit, draft.unit);
  assert.equal(result.configuration.controls[0].options[1].selected, true);
  assert.equal(result.configuration.productPath, draft.productPath);
  assert.match(result.configuration.configurationId, /^[a-f0-9-]{36}$/);
  await searching;
  assert.deepEqual(calls, ["get_product_configuration", "search_products"]);
  assert.equal(submissions.length, 1, "Only native quote submitter ran; no purchase was submitted");
});

test("changed or cancelled measurement post-state cannot claim an applied snapshot", async (t) => {
  for (const change of ["width", "height", "unit", "abort"]) {
    await t.test(change, async (t) => {
      const ctx = setup(t);
      const configurationTools = nativeConfigurationTools(t, ctx);
      const controller = new ctx.window.AbortController();
      let reads = 0;
      const executor = ctx.createStorefrontExecutor({
        execute: async (name, input, signal) => {
          assert.equal(name, "get_product_configuration");
          reads++;
          if (change === "width" || change === "height")
            ctx.form.querySelector(`[data-active-input-measurement] [data-${change === "height" ? "drop" : "width"}-input]`).value = "600";
          if (change === "unit") {
            const units = ctx.form.querySelector("[data-measurement-select]");
            units.value = "cm";
            units.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
          }
          const result = configurationTools.getProductConfiguration(input.productPath, signal);
          if (change === "abort") controller.abort(new Error("Cancelled during readback"));
          return result;
        },
      });
      t.after(() => executor.dispose());
      const pending = executor.execute("apply_measurements", { productPath: draft.productPath, draft }, controller.signal);
      if (change === "abort")
        await assert.rejects(pending, (error) => error === controller.signal.reason);
      else {
        const result = await pending;
        assert.equal(result.status, "uncertain");
        assert.equal("configuration" in result, false);
        assert.match(result.message, /changed during configuration readback/);
      }
      assert.equal(reads, 1, "No mutation or readback replay");
    });
  }
});

test("non-applied measurement outcomes never request a configuration read", async (t) => {
  for (const outcome of ["invalid", "corrected", "cancelled after write"]) {
    await t.test(outcome, async (t) => {
      const ctx = setup(t);
      const controller = new ctx.window.AbortController();
      if (outcome !== "invalid")
        ctx.form.querySelector("[data-active-input-measurement] [data-width-input]").addEventListener("change", (event) => {
          if (outcome === "corrected") event.target.value = "301";
          else controller.abort();
        });
      let reads = 0;
      const executor = ctx.createStorefrontExecutor({ execute: async () => {
        reads++;
        assert.fail("A non-applied result cannot request a post-state read");
      } });
      t.after(() => executor.dispose());
      const pending = executor.execute("apply_measurements", {
        productPath: draft.productPath,
        draft: outcome === "invalid" ? { ...draft, height: 2500 } : draft,
      }, controller.signal);
      if (outcome === "cancelled after write")
        await assert.rejects(pending, (error) => error === controller.signal.reason);
      else {
        const result = await pending;
        assert.equal(result.status, outcome === "invalid" ? "invalid_measurements" : "uncertain");
        assert.equal("configuration" in result, false);
      }
      assert.equal(reads, 0);
    });
  }
});

test("queued measurement application validates the current page and cancellation before writing", async (t) => {
  for (const change of ["page", "disabled", "abort"])
    await t.test(change, async (t) => {
      const ctx = setup(t);
      let release;
      const executor = ctx.createStorefrontExecutor({
        execute: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      });
      t.after(() => executor.dispose());
      const controller = new ctx.window.AbortController();
      const search = executor.execute("search_products", {
        queries: ["blind"],
      });
      const applying = executor.execute(
        "apply_measurements",
        { productPath: draft.productPath, draft },
        controller.signal,
      );
      const rejected = assert.rejects(applying);
      await setImmediate();
      if (change === "page")
        ctx.window.history.pushState({}, "", "/products/other");
      if (change === "disabled")
        ctx.form.querySelector("select").disabled = true;
      if (change === "abort") controller.abort();
      release({
        products: [],
        messages: [],
        queries: [{ query: "blind", status: "succeeded", productIds: [] }],
      });
      await search;
      await rejected;
      assert.deepEqual(ctx.events, []);
    });
});

test("confirmed 500 by 500 mm switches a selected cm theme back to mm and fills both live dimensions", async (t) => {
  const ctx = setup(t),
    units = ctx.form.querySelector("select");
  units.value = "cm";
  units.dispatchEvent(new ctx.window.Event("change", { bubbles: true }));
  const result = await ctx.applyMeasurements(
    { ...draft, width: 500, height: 500 },
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "applied");
  assert.equal(units.value, "mm");
  assert.equal(
    ctx.form.querySelector("[data-active-input-measurement]").dataset
      .inputMeasurementGroup,
    "mm",
  );
  assert.deepEqual(
    [
      ...ctx.form.querySelectorAll('[data-input-measurement-group="mm"] input'),
    ].map((input) => input.value),
    ["500", "500"],
  );
  assert.deepEqual(ctx.events.slice(-4), Array(4).fill(["500", "500"]));
});

test("cm application uses the theme's newly selected range and exact decimal step without converting values", async (t) => {
  const ctx = setup(t);
  const result = await ctx.applyMeasurements(
    { ...draft, unit: "cm", width: 30.1, height: 40.2 },
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "applied");
  assert.equal(ctx.form.querySelector("select").value, "cm");
  assert.deepEqual(
    [
      ...ctx.form.querySelectorAll('[data-input-measurement-group="cm"] input'),
    ].map((input) => input.value),
    ["30.1", "40.2"],
  );
});

function addInches(ctx) {
  const component = ctx.form.querySelector("dynamic-pricing-measurements");
  component
    .querySelector("select")
    .insertAdjacentHTML("beforeend", '<option value="inches">Inches</option>');
  const fractions = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]
    .map((value) => `<option value="${value}">${value}</option>`)
    .join("");
  component.insertAdjacentHTML(
    "beforeend",
    `<div data-input-measurement-group="inches" hidden><select data-width-input></select><select data-width-inches-input>${fractions}</select><select data-drop-input></select><select data-drop-inches-input>${fractions}</select></div>`,
  );
}

test("inch dimensions use only the exact available whole and fractional options", async (t) => {
  const ctx = setup(t);
  addInches(ctx);
  const result = await ctx.applyMeasurements(
    { ...draft, unit: "in", width: 20.125, height: 30.75 },
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "applied");
  assert.equal(
    ctx.form.querySelector("[data-measurement-select]").value,
    "inches",
  );
  assert.deepEqual(
    [
      ...ctx.form.querySelectorAll(
        '[data-input-measurement-group="inches"] select',
      ),
    ].map((input) => input.value),
    ["20", "0.125", "30", "0.75"],
  );
});

test("unsupported inch precision is a known rejection even after a unit change and is never rounded", async (t) => {
  const ctx = setup(t);
  addInches(ctx);
  const result = await ctx.applyMeasurements(
    { ...draft, unit: "in", width: 20.1, height: 30.75 },
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "invalid_measurements");
  assert.match(
    result.message,
    /Width 20\.1 in is not one of the product's available sizes or inch fractions/,
  );
  assert.match(result.message, /No confirmed dimensions were entered/);
  const values = [
    ...ctx.form.querySelectorAll(
      '[data-input-measurement-group="inches"] select',
    ),
  ].map((input) => input.value);
  assert.deepEqual(values, ["4", "0", "4", "0"]);
});

test("cancellation or theme failure during a unit change never reports dimensions as applied", async (t) => {
  for (const failure of ["abort", "replace", "reject"])
    await t.test(failure, async (t) => {
      const ctx = setup(t),
        controller = new ctx.window.AbortController();
      const units = ctx.form.querySelector("[data-measurement-select]");
      units.addEventListener("input", () => {
        if (failure === "abort") controller.abort();
        if (failure === "replace") units.replaceWith(units.cloneNode(true));
        if (failure === "reject") units.value = "mm";
      });
      assert.equal(
        (
          await ctx.applyMeasurements(
            { ...draft, unit: "cm", width: 30, height: 40 },
            controller.signal,
          )
        ).status,
        "uncertain",
      );
    });
});

test("configuration measurement reading preserves exact units and reports missing fields as unknown", async (t) => {
  const ctx = setup(t);
  addInches(ctx);
  assert.deepEqual(currentDimensions(ctx), {
    unit: "mm",
    width: 200,
    height: 250,
    availableUnits: ["mm", "cm", "in"],
  });
  ctx.form.querySelector(
    "[data-active-input-measurement] [data-width-input]",
  ).value = "";
  assert.equal(ctx.readProductMeasurements(ctx.form).width, null);
  await ctx.applyMeasurements(
    { ...draft, unit: "in", width: 20.125, height: 30.75 },
    new ctx.window.AbortController().signal,
  );
  assert.deepEqual(currentDimensions(ctx), {
    unit: "in",
    width: 20.125,
    height: 30.75,
    availableUnits: ["mm", "cm", "in"],
  });
});

test("theme-created duplicate active dimensions cannot be reported as applied", async (t) => {
  const ctx = setup(t),
    width = ctx.form.querySelector(
      "[data-active-input-measurement] [data-width-input]",
    );
  width.addEventListener("change", () => width.after(width.cloneNode(true)), {
    once: true,
  });
  assert.equal(
    (
      await ctx.applyMeasurements(
        draft,
        new ctx.window.AbortController().signal,
      )
    ).status,
    "uncertain",
  );
});

test("initial price readiness and invalid-configuration markers do not prevent correcting enabled dimensions", async (t) => {
  for (const state of ["variant-loading", "blocking"])
    await t.test(state, async (t) => {
      const ctx = setup(t);
      ctx.form.classList.add(state);
      for (const input of ctx.form.querySelectorAll(
        "[data-active-input-measurement] input",
      ))
        input.value = "";
      assert.equal(
        (
          await ctx.applyMeasurements(
            { ...draft, width: 500, height: 500 },
            new ctx.window.AbortController().signal,
          )
        ).status,
        "applied",
      );
      assert.deepEqual(
        [
          ...ctx.form.querySelectorAll("[data-active-input-measurement] input"),
        ].map((input) => input.value),
        ["500", "500"],
      );
    });
});

test("actual pricing and cart work still prevent concurrent dimension edits", async (t) => {
  for (const state of ["loading", "adding", "adding-sample"])
    await t.test(state, async (t) => {
      const ctx = setup(t);
      ctx.form.classList.add(state);
      await assert.rejects(() =>
        ctx.applyMeasurements(draft, new ctx.window.AbortController().signal),
      );
      assert.deepEqual(ctx.events, []);
    });
});

function quoteTheme(ctx, outcome = "ready") {
  const product = ctx.form.parentElement;
  product.dataset.multistep = "true";
  ctx.form.classList.add("variant-loading");
  ctx.form.insertAdjacentHTML(
    "beforeend",
    '<button type="submit" data-instant-price-button data-pdp-form-screen="pre-price">Continue customizing</button><div data-pdp-form-screen="post-price" hidden>Product choices</div>',
  );
  const submissions = [];
  ctx.window.customElements.define(
    "dynamic-pricing",
    class extends ctx.window.HTMLElement {
      constructor() {
        super();
        this._instantPriceButton = this.querySelector(
          "[data-instant-price-button]",
        );
        this._addToCartButtons = [
          ...this.querySelectorAll("[data-atc-button]"),
        ];
        const slot = ctx.window.document.createElement("slot");
        this.attachShadow({ mode: "open" }).append(slot);
        slot.addEventListener("submit", (event) => {
          submissions.push({
            guarded: event.defaultPrevented,
            submitter: event.submitter,
          });
          if (outcome === "unhandled") return;
          event.preventDefault();
          if (outcome === "delayed") {
            ctx.form.classList.add("loading");
            return;
          }
          ctx.form.querySelector('[data-pdp-form-screen="post-price"]').hidden =
            false;
          ctx.form.querySelector("[data-instant-price-button]").hidden = true;
          ctx.form.classList.add("loading");
          if (outcome === "timeout") return;
          ctx.window.setTimeout(() => {
            ctx.form.classList.remove("loading", "variant-loading");
            if (outcome === "blocked") ctx.form.classList.add("blocking");
          }, 10);
        });
      }
    },
  );
  if (outcome === "prevented")
    ctx.form.querySelector("[data-instant-price-button]")
      .addEventListener("click", (event) => event.preventDefault());
  return submissions;
}

test("confirmed dimensions advance the exact native quote submitter and wait for pricing without adding to cart", async (t) => {
  const ctx = setup(t),
    submissions = quoteTheme(ctx);
  let complete = false;
  const pending = ctx
    .applyMeasurements(
      { ...draft, width: 500, height: 500 },
      new ctx.window.AbortController().signal,
    )
    .then((result) => {
      complete = true;
      return result;
    });
  assert.equal(complete, false);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].guarded, true);
  assert.equal(
    submissions[0].submitter.hasAttribute("data-instant-price-button"),
    true,
  );
  assert.equal(ctx.form.classList.contains("loading"), true);
  assert.equal((await pending).status, "applied");
  assert.equal(ctx.form.classList.contains("loading"), false);
  assert.deepEqual(
    [...ctx.form.querySelectorAll("[data-active-input-measurement] input")].map(
      (input) => input.value,
    ),
    ["500", "500"],
  );
});

test("the quote waits for asynchronous post-price controls and returns the exact native quote", async (t) => {
  const ctx = setup(t),
    submissions = quoteTheme(ctx, "delayed");
  const configuration = ctx.createProductConfigurationTools();
  const executor = ctx.createStorefrontExecutor({
    execute: (name, { productPath }, signal) => {
      assert.equal(name, "get_product_configuration");
      return configuration.getProductConfiguration(productPath, signal);
    },
  });
  t.after(() => configuration.dispose());
  t.after(() => executor.dispose());
  const marks = new Map();
  Object.assign(ctx.window.performance, {
    getEntriesByName: (name) => name === "roman:measure-replies" ? [{}] : [],
    clearMarks: (name) => marks.delete(name),
    mark: (name, { detail }) => marks.set(name, detail),
  });

  const pending = executor.execute("apply_measurements", {
    productPath: draft.productPath,
    draft: { ...draft, width: 500, height: 700 },
  });
  assert.equal(await Promise.race([pending, setImmediate("pending")]), "pending");
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].guarded, true);
  const screen = ctx.form.querySelector('[data-pdp-form-screen="post-price"]');
  assert.equal(screen.hidden, true);
  screen.hidden = false;
  ctx.form.parentElement.insertAdjacentHTML("beforeend", '<span data-dynamic-price>£84.22</span>');
  ctx.form.classList.remove("loading", "variant-loading");

  const result = await pending;
  assert.equal(result.status, "applied");
  assert.equal(result.configuration.configuredPrice, "£84.22");
  assert.equal(result.configuration.measurements.width, 500);
  assert.equal(result.configuration.measurements.height, 700);
  assert.equal(submissions.length, 1);
  const receipt = marks.get("roman:native-quote");
  assert.equal(receipt.outcome, "ready");
  assert.ok(receipt.submittedMs <= receipt.busyMs);
  assert.ok(receipt.busyMs <= receipt.idleMs);
  assert.ok(receipt.postPriceMs <= receipt.settledMs);
  assert.deepEqual(Object.keys(receipt).sort(), ["busyMs", "idleMs", "outcome", "postPriceMs", "settledMs", "submittedMs"]);
});

test("a blocked or prevented quote truthfully reports filled dimensions needing configuration", async (t) => {
  for (const outcome of ["blocked", "prevented"])
    await t.test(outcome, async (t) => {
      const ctx = setup(t),
        submissions = quoteTheme(ctx, outcome);
      const result = await ctx.applyMeasurements(
        draft,
        new ctx.window.AbortController().signal,
      );
      assert.equal(result.status, "applied");
      assert.match(result.message, /still needs product configuration/);
      assert.equal(submissions.length, outcome === "blocked" ? 1 : 0);
      if (outcome === "blocked") assert.equal(submissions[0].guarded, true);
    });
});

function captureQuoteTimers(ctx) {
  const timers = new Map();
  ctx.window.setTimeout = (callback, delay) => {
    timers.set(delay, callback);
    return delay;
  };
  ctx.window.clearTimeout = (delay) => timers.delete(delay);
  return timers;
}

test("a fresh terminal quote error resolves without waiting for the pricing timeout", async (t) => {
  const ctx = setup(t);
  quoteTheme(ctx, "delayed");
  const timers = captureQuoteTimers(ctx);
  const pending = ctx.applyMeasurements(draft, new ctx.window.AbortController().signal);
  timers.get(250)();
  assert.equal(await Promise.race([pending, setImmediate("pending")]), "pending");
  ctx.form.classList.add("has-error");
  ctx.form.classList.remove("loading");
  const result = await Promise.race([pending, setImmediate("pending")]);
  assert.equal(result.status, "uncertain");
  assert.equal(ctx.form.classList.contains("variant-loading"), true);
  assert.equal(timers.size, 0);
});

test("a previous native block does not reject a newly submitted asynchronous quote", async (t) => {
  const ctx = setup(t);
  const submissions = quoteTheme(ctx, "unhandled");
  ctx.form.classList.add("blocking");
  const timers = captureQuoteTimers(ctx);
  const pending = ctx.applyMeasurements(draft, new ctx.window.AbortController().signal);
  ctx.form.classList.add("adding");
  await setImmediate();
  ctx.form.classList.remove("adding");
  timers.get(250)();
  assert.equal(await Promise.race([pending, setImmediate("pending")]), "pending");
  ctx.form.querySelector('[data-pdp-form-screen="post-price"]').hidden = false;
  ctx.form.classList.remove("blocking", "variant-loading");
  assert.equal((await pending).status, "applied");
  assert.equal(submissions.length, 1);
  assert.equal(timers.size, 0);
});

test("quote wait cancellation, changed forms or fields and timeout cannot become successful measurement results", async (t) => {
  for (const outcome of ["abort", "edited", "duplicate form", "timeout", "unhandled"])
    await t.test(outcome, async (t) => {
      const ctx = setup(t),
        controller = new ctx.window.AbortController();
      quoteTheme(ctx, outcome === "timeout" || outcome === "unhandled" ? outcome : "ready");
      if (outcome === "timeout" || outcome === "unhandled") {
        const setTimeout = ctx.window.setTimeout.bind(ctx.window);
        ctx.window.setTimeout = (fn, delay) =>
          setTimeout(fn, delay === 15000 ? 20 : delay);
      }
      const pending = ctx.applyMeasurements(draft, controller.signal);
      if (outcome === "abort") controller.abort();
      if (outcome === "duplicate form") ctx.form.after(ctx.form.cloneNode(true));
      if (outcome === "edited")
        ctx.form.querySelector(
          "[data-active-input-measurement] [data-width-input]",
        ).value = "600";
      assert.equal((await pending).status, "uncertain");
    });
});

test("the quote path refuses a mislabeled cart button", async (t) => {
  const ctx = setup(t),
    submissions = quoteTheme(ctx);
  ctx.form
    .querySelector("[data-instant-price-button]")
    .setAttribute("data-atc-button", "");
  const result = await ctx.applyMeasurements(
    draft,
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "applied");
  assert.match(result.message, /still needs product configuration/);
  assert.equal(submissions.length, 0);
});

test("the quote marker must match the exact submitter registered by the live theme", async (t) => {
  const ctx = setup(t),
    submissions = quoteTheme(ctx);
  ctx.form.parentElement._instantPriceButton = ctx.form.querySelector(
    "button:not([data-instant-price-button])",
  );
  const result = await ctx.applyMeasurements(
    draft,
    new ctx.window.AbortController().signal,
  );
  assert.equal(result.status, "applied");
  assert.match(result.message, /still needs product configuration/);
  assert.equal(submissions.length, 0);
});

test("single-step products wait through native debounced pricing without clicking a submitter", async (t) => {
  const ctx = setup(t),
    submissions = quoteTheme(ctx);
  ctx.form.parentElement.dataset.multistep = "false";
  ctx.form.addEventListener(
    "input",
    () => {
      ctx.window.setTimeout(() => {
        ctx.form.classList.add("loading");
        ctx.window.setTimeout(
          () => ctx.form.classList.remove("loading", "variant-loading"),
          20,
        );
      }, 150);
    },
    { once: true },
  );
  let complete = false;
  const pending = ctx
    .applyMeasurements(draft, new ctx.window.AbortController().signal)
    .then((result) => {
      complete = true;
      return result;
    });
  await new Promise((resolve) => ctx.window.setTimeout(resolve, 50));
  assert.equal(complete, false);
  assert.equal((await pending).status, "applied");
  assert.equal(ctx.form.classList.contains("loading"), false);
  assert.equal(ctx.form.classList.contains("variant-loading"), false);
  assert.equal(submissions.length, 0);
});

function currentDimensions(ctx) {
  const { unit, width, height, availableUnits } = ctx.readProductMeasurements(
    ctx.form,
  );
  return JSON.parse(JSON.stringify({ unit, width, height, availableUnits }));
}
function nativeMeasurements(ctx) {
  return JSON.parse(JSON.stringify(ctx.readProductMeasurements(ctx.form)));
}

test("measurement discovery exposes native per-unit limits before any measurements or unit switches", (t) => {
  const ctx = setup(t),
    mm = ctx.form.querySelector('[data-input-measurement-group="mm"]'),
    cm = ctx.form.querySelector('[data-input-measurement-group="cm"]');
  for (const field of mm.querySelectorAll("input")) field.value = "";
  cm.hidden = true;
  for (const field of cm.querySelectorAll("input")) {
    field.min = "40";
    field.max = "233";
    field.step = "0.1";
    field.value = "";
  }
  cm.querySelector("[data-drop-input]").max = "240";
  const before = ctx.form.innerHTML;
  const result = nativeMeasurements(ctx);
  assert.equal(result.entry, "single_pair");
  assert.equal(result.width, null);
  assert.equal(result.height, null);
  assert.deepEqual(result.constraints, [
    {
      unit: "mm",
      width: { kind: "number", min: 100, max: 2000, step: 1, stepBase: 100 },
      height: { kind: "number", min: 100, max: 2000, step: 1, stepBase: 100 },
    },
    {
      unit: "cm",
      width: { kind: "number", min: 40, max: 233, step: 0.1, stepBase: 40 },
      height: { kind: "number", min: 40, max: 240, step: 0.1, stepBase: 40 },
    },
  ]);
  assert.equal(ctx.form.innerHTML, before);
  assert.equal(ctx.form.querySelector("[data-measurement-select]").value, "mm");
  assert.deepEqual(ctx.events, []);
});

test("native number semantics preserve unknown bounds, any step and native step bases without converted limits", (t) => {
  const ctx = setup(t),
    cm = ctx.form.querySelector('[data-input-measurement-group="cm"]');
  const width = cm.querySelector("[data-width-input]"),
    drop = cm.querySelector("[data-drop-input]");
  width.setAttribute("value", "20.25");
  width.value = "30";
  width.step = "any";
  width.min = "not a number";
  drop.removeAttribute("value");
  drop.max = "not a number";
  drop.step = "0";
  assert.deepEqual(
    nativeMeasurements(ctx).constraints.find((item) => item.unit === "cm"),
    {
      unit: "cm",
      width: {
        kind: "number",
        min: null,
        max: null,
        step: "any",
        stepBase: 20.25,
      },
      height: { kind: "number", min: null, max: null, step: 1, stepBase: 0 },
    },
  );
  width.min = "1.25";
  width.step = "0.5";
  assert.equal(
    nativeMeasurements(ctx).constraints.find((item) => item.unit === "cm").width
      .stepBase,
    1.25,
  );
  width.step = "1e30";
  assert.equal(
    nativeMeasurements(ctx).constraints.some((item) => item.unit === "cm"),
    false,
  );
});

test("inch constraints retain distinct exact whole and fractional choices without inventing combined bounds", (t) => {
  const ctx = setup(t);
  addInches(ctx);
  assert.equal(
    nativeMeasurements(ctx).constraints.some((item) => item.unit === "in"),
    false,
    "empty controls remain unknown",
  );
  const inches = ctx.form.querySelector(
    '[data-input-measurement-group="inches"]',
  );
  for (const select of inches.querySelectorAll(
    "[data-width-input],[data-drop-input]",
  )) {
    select.innerHTML =
      '<option value="">Choose</option><option value="4">4</option><option value="8">8</option><option value="9">9</option><option value="12" disabled>12</option><optgroup disabled><option value="14">14</option></optgroup>';
  }
  const before = ctx.form.innerHTML;
  assert.deepEqual(
    nativeMeasurements(ctx).constraints.find((item) => item.unit === "in"),
    {
      unit: "in",
      width: { kind: "select", values: [4, 8, 9] },
      height: { kind: "select", values: [4, 8, 9] },
      fractions: {
        width: {
          kind: "select",
          values: [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875],
        },
        height: {
          kind: "select",
          values: [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875],
        },
      },
    },
  );
  assert.equal(ctx.form.innerHTML, before);
  assert.deepEqual(ctx.events, []);
});

test("malformed or oversized inactive choices do not hide valid current dimensions or yield partial limits", async (t) => {
  for (const html of [
    '<option value="4">4</option><option value="4.0">4 again</option>',
    '<option value="4">4</option><option value="wide">Wide</option>',
    '<option value="4.5">4.5</option>',
    Array.from(
      { length: 513 },
      (_, i) => '<option value="' + (i + 1) + '">' + i + "</option>",
    ).join(""),
  ])
    await t.test("reject incomplete native choices", (t) => {
      const ctx = setup(t);
      addInches(ctx);
      const group = ctx.form.querySelector(
        '[data-input-measurement-group="inches"]',
      );
      group.querySelector("[data-width-input]").innerHTML = html;
      group.querySelector("[data-drop-input]").innerHTML =
        '<option value="4">4</option>';
      const result = nativeMeasurements(ctx);
      assert.equal(
        result.constraints.some((item) => item.unit === "in"),
        false,
      );
      assert.equal(result.width, 200);
      assert.equal(result.entry, "single_pair");
      assert.deepEqual(ctx.events, []);
    });
});

test("single-pair capability is withheld for ambiguous active groups and unavailable native fields", async (t) => {
  for (const mutate of [
    (ctx) =>
      ctx.form
        .querySelector('[data-input-measurement-group="cm"]')
        .setAttribute("data-active-input-measurement", ""),
    (ctx) =>
      (ctx.form.querySelector(
        "[data-active-input-measurement] [data-width-input]",
      ).disabled = true),
    (ctx) =>
      (ctx.form.querySelector(
        "[data-active-input-measurement] [data-width-input]",
      ).readOnly = true),
    (ctx) =>
      ctx.form
        .querySelector("[data-active-input-measurement] [data-width-input]")
        .setAttribute("form", "other"),
    (ctx) => {
      const field = ctx.form.querySelector(
        "[data-active-input-measurement] [data-width-input]",
      );
      field.after(field.cloneNode(true));
    },
  ])
    await t.test("cannot claim supported native entry", (t) => {
      const ctx = setup(t);
      mutate(ctx);
      assert.equal(ctx.readProductMeasurements(ctx.form)?.entry, undefined);
      assert.deepEqual(ctx.events, []);
    });
});

test("number attribute discovery follows the same parsing and step grid as native validity", (t) => {
  const ctx = setup(t),
    width = ctx.form.querySelector(
      '[data-input-measurement-group="cm"] [data-width-input]',
    );
  width.min = " +1.25cm";
  width.max = "2.75cm";
  width.step = "0.5cm";
  const result = nativeMeasurements(ctx).constraints.find(
    (item) => item.unit === "cm",
  ).width;
  assert.deepEqual(result, {
    kind: "number",
    min: 1.25,
    max: 2.75,
    step: 0.5,
    stepBase: 1.25,
  });
  for (const value of [1.25, 1.75, 2.25, 2.75]) {
    width.value = String(value);
    assert.equal(width.checkValidity(), true);
  }
  width.value = "2";
  assert.equal(width.validity.stepMismatch, true);
  width.min = "\u00a040";
  assert.equal(
    nativeMeasurements(ctx).constraints.find((item) => item.unit === "cm").width
      .min,
    null,
    "non-ASCII leading space is not a valid native numeric prefix",
  );
});

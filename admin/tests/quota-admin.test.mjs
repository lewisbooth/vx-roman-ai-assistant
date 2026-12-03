import assert from "node:assert/strict";
import { createRequire } from "node:module";
import process from "node:process";
import test from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const compiled = await build({
  stdin: {
    contents: `
      export { default as QuotaPage, loader, action } from './admin/routes/app.quota';
      export { ConversationError } from './admin/conversations/errors.server';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  packages: "external",
  external: ["./shopify.server", "../quota/repository.server"],
});

const settings = {
  revision: 1,
  sessionsPerHour: 200,
  softSpendUsd: 1000,
  hardSpendUsd: 1100,
  sessionSpendUsd: 10,
};
const dashboard = {
  settings,
  sessionsLastHour: 8,
  spendLast24HoursUsd: 12.35,
  unpricedLast24Hours: 0,
};
const endpoint =
  "https://roman.example/app/quota?shop=hd-dev-single.myshopify.com";
function requestForm(values = settings) {
  return new Request(endpoint, {
    method: "POST",
    body: new URLSearchParams(values),
  });
}

function fixture(shop, { updateQuotaSettings, formState = "idle" } = {}) {
  const calls = [];
  const module = { exports: {} };
  function load(name) {
    if (name === "react-router")
      return {
        ...require(name),
        useLoaderData: () => dashboard,
        useFetcher: () => ({ Form: "form", state: formState }),
        useRevalidator: () => ({ state: "idle" }),
      };
    if (name === "./shopify.server")
      return {
        authenticate: {
          async admin(request) {
            calls.push(["authenticate", request]);
            if (shop === null) throw new Response("Sign in", { status: 401 });
            return { session: { shop } };
          },
        },
      };
    if (name === "../quota/repository.server")
      return {
        async readQuotaDashboard() {
          calls.push(["read"]);
          return dashboard;
        },
        async updateQuotaSettings(values) {
          calls.push(["write", values]);
          return updateQuotaSettings?.(module.exports, values);
        },
      };
    return require(name);
  }
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(
    load,
    module,
    module.exports,
  );
  return { ...module.exports, calls };
}

test("each permitted shop may read aggregate usage and submit revised service-wide settings", async () => {
  for (const shop of [
    "hd-dev-single.myshopify.com",
    "hd-dev-multi.myshopify.com",
  ]) {
    const route = fixture(shop);
    const get = new Request(endpoint);
    const post = requestForm({ ...settings, sessionSpendUsd: "8.25" });
    const loaded = await route.loader({ request: get });
    assert.deepEqual(loaded.data, dashboard);
    assert.equal(loaded.init.headers["Cache-Control"], "no-store");
    const saved = await route.action({ request: post });
    assert.equal(saved.data.saved, true);
    assert.equal(saved.init.headers["Cache-Control"], "no-store");
    assert.deepEqual(route.calls, [
      ["authenticate", get],
      ["read"],
      ["authenticate", post],
      ["write", { ...settings, sessionSpendUsd: 8.25 }],
    ]);
  }
});

test("Polaris enables Save and Refresh while idle and marks Save as loading during submission", () => {
  for (const formState of ["idle", "submitting"]) {
    const { QuotaPage } = fixture("hd-dev-single.myshopify.com", { formState });
    const markup = renderToStaticMarkup(createElement(QuotaPage));
    const document = JSDOM.fragment(markup);
    // Polaris treats even loading="false" as true when React renders an attribute.
    assert.equal(document.querySelector("s-button[type=submit]").hasAttribute("loading"), formState === "submitting");
    assert.equal(document.querySelector("s-button[slot=secondary-actions]:last-of-type").hasAttribute("loading"), false);
  }
});

test("a query or form cannot grant access to a signed-out or unauthorized shop", async () => {
  for (const shop of [
    null,
    "other.myshopify.com",
    "hd-dev-single.myshopify.com.example",
  ]) {
    const route = fixture(shop);
    const status = shop === null ? 401 : 403;
    await assert.rejects(
      route.loader({ request: new Request(endpoint) }),
      (error) => error.status === status,
    );
    await assert.rejects(
      route.action({
        request: requestForm({
          ...settings,
          shop: "hd-dev-multi.myshopify.com",
        }),
      }),
      (error) => error.status === status,
    );
    assert.deepEqual(
      route.calls.map(([operation]) => operation),
      ["authenticate", "authenticate"],
    );
  }
});

test("quota form rejects ambiguous or malformed numbers and unsupported requests before writing", async () => {
  const route = fixture("hd-dev-multi.myshopify.com");
  const duplicate = new URLSearchParams(settings);
  duplicate.append("revision", "2");
  for (const request of [
    requestForm(duplicate),
    requestForm({ ...settings, hardSpendUsd: "9.999" }),
    requestForm({ ...settings, softSpendUsd: "1e3" }),
    requestForm({ ...settings, sessionsPerHour: "7.5" }),
    new Request(endpoint, { method: "POST", body: "{}" }),
  ]) {
    const result = await route.action({ request });
    assert.equal(result.init.status, 400);
    assert.equal(result.data.saved, false);
  }
  await assert.rejects(
    route.action({ request: new Request(endpoint, { method: "DELETE" }) }),
    (error) => error.status === 405 && error.headers.get("Allow") === "POST",
  );
  assert.ok(route.calls.every(([operation]) => operation === "authenticate"));
});

test("a stale form returns a conflict to the editor", async () => {
  const route = fixture("hd-dev-single.myshopify.com", {
    updateQuotaSettings({ ConversationError }) {
      throw new ConversationError(409, "Refresh and review the latest limits.");
    },
  });
  const result = await route.action({ request: requestForm() });
  assert.equal(result.init.status, 409);
  assert.deepEqual(result.data, {
    saved: false,
    message: "Refresh and review the latest limits.",
  });
});

test("zero values reach the policy as explicit stops", async () => {
  const route = fixture("hd-dev-multi.myshopify.com");
  const paused = {
    revision: 1,
    sessionsPerHour: 0,
    softSpendUsd: 0,
    hardSpendUsd: 0,
    sessionSpendUsd: 0,
  };
  await route.action({ request: requestForm(paused) });
  assert.deepEqual(route.calls.at(-1), ["write", paused]);
});

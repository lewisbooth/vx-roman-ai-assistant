import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { test } from "node:test";
import { build } from "esbuild";
import { createRomanServer } from "../../dev/serve.mjs";

const bundle = await build({
  entryPoints: ["admin/webhooks/body.server.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { withBoundedWebhookBody } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const webhookUrl = "https://roman.example/webhooks/app/scopes_update";
const maxBytes = 64 * 1024;
const streamBody = (chunks) => new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  },
});
const delivery = (body, headers) => new Request(webhookUrl, {
  method: "POST",
  body,
  headers,
  duplex: "half",
});
const verify = () => assert.fail("rejected intake reached verification");

test("webhook intake passes both declared and streamed raw bodies to verification byte-for-byte", async () => {
  const bytes = Buffer.from(' { "scope": "café" }\r\n');
  const signature = "synthetic-signature";
  const check = async (request) => {
    assert.equal(request.headers.get("x-shopify-hmac-sha256"), signature);
    assert.equal(request.url, webhookUrl);
    assert.deepEqual(Buffer.from(await request.arrayBuffer()), bytes);
    return "verified";
  };
  assert.equal(await withBoundedWebhookBody(delivery(bytes, {
    "Content-Length": String(bytes.length),
    "X-Shopify-Hmac-Sha256": signature,
  }), check), "verified");
  assert.equal(await withBoundedWebhookBody(delivery(
    streamBody([bytes.subarray(0, 15), bytes.subarray(15)]),
    { "X-Shopify-Hmac-Sha256": signature },
  ), check), "verified");
});

test("webhook intake rejects declarations and streams over the byte limit and accepts the boundary", async () => {
  const body = new Uint8Array(maxBytes);
  await assert.rejects(withBoundedWebhookBody(delivery(body, {
    "Content-Length": String(maxBytes + 1),
  }), verify), (error) => error.status === 413);
  await assert.rejects(withBoundedWebhookBody(delivery(
    streamBody([body, new Uint8Array(1)]),
  ), verify), (error) => error.status === 413);
  const length = await withBoundedWebhookBody(delivery(body),
    async (request) => (await request.arrayBuffer()).byteLength);
  assert.equal(length, maxBytes);
});

test("webhook intake releases permits after abort, failure, and successful completion", async () => {
  const controller = new AbortController();
  const pending = delivery(new ReadableStream({}));
  const interrupted = new Request(pending, { signal: controller.signal });
  const work = withBoundedWebhookBody(interrupted, verify);
  controller.abort();
  await assert.rejects(work, (error) => error.status === 400);

  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const active = Array.from({ length: 16 }, () => withBoundedWebhookBody(
    delivery("{}"), () => barrier,
  ));
  try {
    await assert.rejects(withBoundedWebhookBody(delivery("{}"), verify),
      (error) => error.status === 503);
  } finally {
    release();
    await Promise.all(active);
  }
  const failedVerification = new Error("synthetic verification error");
  await assert.rejects(withBoundedWebhookBody(delivery("{}"), async () => {
    throw failedVerification;
  }), failedVerification);
  assert.equal(await withBoundedWebhookBody(delivery("{}"), async () => "verified"), "verified");
});

test("webhook intake refuses an incomplete body when its read deadline expires", async () => {
  let timeout;
  const guard = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("webhook deadline did not fire")), 4_000);
  });
  try {
    await assert.rejects(Promise.race([
      withBoundedWebhookBody(delivery(new ReadableStream({})), verify),
      guard,
    ]), (error) => error.status === 408);
  } finally {
    clearTimeout(timeout);
  }
});

test("production access logs omit request URL, query and caller-supplied headers", async (t) => {
  const logs = [];
  let routed;
  const synthetic = "roman-synthetic-sensitive-marker";
  const build = {
    basename: "/",
    publicPath: "/",
    assetsBuildDirectory: "admin/assets",
    assets: { version: "fixture", routes: {} },
    future: {},
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
    ssr: true,
    entry: { module: { default: () => assert.fail("expected a resource response") } },
    routes: {
      root: { id: "root", path: "/", module: { default: () => null } },
      probe: {
        id: "probe",
        parentId: "root",
        path: "api/test/:id",
        module: { loader: ({ request }) => {
          routed = new URL(request.url);
          return new Response(null, { status: 204 });
        } },
      },
    },
  };
  const app = createRomanServer(build, { accessLog: (record) => logs.push(record) });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/test/${synthetic}?id_token=${synthetic}`,
    { headers: { "X-Request-Id": synthetic } },
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("x-powered-by"), null);
  assert.equal(routed.searchParams.get("id_token"), synthetic);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].route, "shopper-api");
  assert.equal(logs[0].status, 204);
  assert.equal(logs[0].requestId, response.headers.get("x-request-id"));
  assert.ok(!JSON.stringify(logs).includes(synthetic));
});

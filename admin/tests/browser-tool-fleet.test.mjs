import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestConversation, createTestDatabase } from "./helpers/database.mjs";

const shop = "hd-dev-multi.myshopify.com";
const origin = `https://${shop}`;
const previousAppUrl = process.env.SHOPIFY_APP_URL;
const previousPrisma = global.prismaGlobal;
const bundle = await build({
  stdin: {
    contents: `export { requestBrowserTool, claimBrowserTool, submitBrowserToolResult } from "./admin/conversations/browser-tools.server";
      export { createConversation, beginTurn, endConversation, getSnapshot, createToolInvocation, takeBrowserToolDelivery } from "./admin/conversations/repository.server";`,
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, format: "cjs", platform: "node", external: ["@prisma/client"],
});
const code = bundle.outputFiles[0].text;
let fixture;
let database;
let api;
before(async () => {
  fixture = await createTestDatabase();
  database = new PrismaClient({ datasourceUrl: fixture.url });
  global.prismaGlobal = database;
  process.env.SHOPIFY_APP_URL = "https://roman.example.test";
  await database.session.create({
    data: { id: `offline_${shop}`, shop, state: "test", accessToken: "test-install-token", isOnline: false, scope: "write_app_proxy" },
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(createRequire(import.meta.url), module, module.exports);
  api = module.exports;
});
after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
  global.prismaGlobal = previousPrisma;
  if (previousAppUrl === undefined) delete process.env.SHOPIFY_APP_URL;
  else process.env.SHOPIFY_APP_URL = previousAppUrl;
});

const query = "blackout blinds";
const product = {
  id: "gid://shopify/Product/123", title: "Blackout shade", description: "Current details",
  url: origin + "/products/shade", imageUrl: "https://cdn.shopify.com/shade.jpg", priceLabel: "From GBP 10",
};
const result = {
  products: [product], messages: [],
  queries: [{ query, status: "succeeded", productIds: [product.id] }],
};
const executor = () => ({ clientId: randomUUID(), claimToken: randomBytes(32).toString("base64url") });

function onReplica(action, ...args) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["-"], {
      env: { ...process.env, DATABASE_URL: fixture.url },
      windowsHide: true, timeout: 20_000,
    }, (error) => error ? reject(error) : resolve());
    child.stdin.end(code + `
      (${action.toString()})(module.exports, ...${JSON.stringify(args)})
        .catch((error) => { console.error(error); process.exitCode = 1; })
        .finally(() => global.prismaGlobal?.$disconnect());
    `);
  });
}

test("the model owner receives a claimed catalog result submitted on a second Node process", async () => {
  const { conversationId: id } = await createTestConversation(api, shop, origin);
  const { assistantId } = await api.beginTurn(id, { requestId: randomUUID(), text: "Find blackout blinds" });
  const abort = new AbortController();
  const reserved = Promise.withResolvers();
  const owner = api.requestBrowserTool(
    id, assistantId, randomUUID(), "search_products", { queries: [query] }, abort.signal, reserved.resolve,
  );
  try {
    await Promise.race([reserved.promise, owner]);
    const { tools: [tool] } = await api.getSnapshot(id);
    await onReplica(async (replica, id, toolId, claim, result) => {
      const { claimed } = await replica.claimBrowserTool(id, toolId, claim);
      if (!claimed) throw new Error("The independent browser handler did not win its claim");
      await replica.submitBrowserToolResult(id, toolId, claim, result);
      await replica.submitBrowserToolResult(id, toolId, claim, result);
    }, id, tool.id, executor(), result);
    assert.deepEqual(await owner, result);
    const row = await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
    assert.equal(row.deliveryJson, null);
    assert.deepEqual(JSON.parse(row.resultJson), { queries: result.queries });
    assert.equal(await database.toolInvocation.count({ where: { conversationId: id } }), 1);
  } finally {
    abort.abort();
    await owner.catch(() => {});
  }
});

test("replacement runners ignore guide deliveries without a verified catalog source", async () => {
  const { conversationId: id } = await createTestConversation(api, shop, origin);
  const { assistantId } = await api.beginTurn(id, { requestId: randomUUID(), text: "How do I measure?" });
  const productPath = "/products/shade";
  const outcome = {
    status: "found", productPath,
    guides: [{ kind: "measuring", url: origin + "/cdn/shop/files/Shade_Guide.pdf" }],
  };
  for (const verified of [false, true]) {
    const invocation = await api.createToolInvocation(id, assistantId, {
      providerCallId: randomUUID(), name: "get_product_guides", arguments: { productPath },
    });
    await database.toolInvocation.update({
      where: { id: invocation.id },
      data: { status: "complete", catalogSourceVerified: verified, deliveryJson: JSON.stringify(outcome) },
    });
    assert.deepEqual(await api.takeBrowserToolDelivery(id, invocation.id), verified
      ? outcome
      : { error: "The storefront guide lookup needs fresh verification." });
  }
});

test("a remote End preserves uncertainty for a claimed native action and releases its model waiter", async () => {
  const { conversationId: id } = await createTestConversation(api, shop, origin);
  const { assistantId } = await api.beginTurn(id, { requestId: randomUUID(), text: "Clear my cart" });
  const abort = new AbortController();
  const reserved = Promise.withResolvers();
  const owner = api.requestBrowserTool(
    id, assistantId, randomUUID(), "clear_cart", {}, abort.signal, reserved.resolve,
  );
  try {
    await Promise.race([reserved.promise, owner]);
    const { tools: [tool] } = await api.getSnapshot(id);
    assert.deepEqual(await api.claimBrowserTool(id, tool.id, executor()), { claimed: true });
    await onReplica(async (replica, id, toolId, otherClaim) => {
      const { claimed } = await replica.claimBrowserTool(id, toolId, otherClaim);
      if (claimed) throw new Error("Two browsers acquired the native action");
      await replica.endConversation(id);
    }, id, tool.id, executor());
    const outcome = await owner;
    assert.equal(outcome.status, "uncertain");
    const row = await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
    assert.equal(row.status, "failed");
    assert.deepEqual(JSON.parse(row.resultJson), outcome);
    assert.equal(await database.toolInvocation.count({ where: { conversationId: id } }), 1);
  } finally {
    abort.abort();
    await owner.catch(() => {});
  }
});

test("ending the conversation discards undelivered catalog details and keeps the compact receipt", async () => {
  const { conversationId: id } = await createTestConversation(api, shop, origin);
  const { assistantId } = await api.beginTurn(id, { requestId: randomUUID(), text: "Find blackout blinds" });
  const tool = await api.createToolInvocation(id, assistantId, {
    providerCallId: randomUUID(), name: "search_products", arguments: { queries: [query] },
  });
  const claim = executor();
  await api.claimBrowserTool(id, tool.id, claim);
  await api.submitBrowserToolResult(id, tool.id, claim, result);
  await api.endConversation(id);
  const row = await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
  assert.equal(row.deliveryJson, null);
  assert.deepEqual(JSON.parse(row.resultJson), { queries: result.queries });
  assert.equal(row.status, "complete");
});

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";

const secret = "roman-fixture-webhook-secret";
const shop = "hd-dev-single.myshopify.com";
const offlineId = `offline_${shop}`;
const otherShop = "hd-dev-multi.myshopify.com";
const age = (ms) => new Date(Date.now() - ms);
const previousGlobal = global.prismaGlobal;
const previousShopify = Object.fromEntries(
  ["SHOPIFY_API_KEY", "SHOPIFY_API_SECRET", "SHOPIFY_APP_URL"].map((key) => [key, process.env[key]]),
);
let fixture;
let db;
let lifecycle;

before(async () => {
  fixture = await createTestDatabase();
  db = new PrismaClient({ datasourceUrl: fixture.url });
  global.prismaGlobal = db;
  process.env.SHOPIFY_API_KEY = "fixture-key";
  process.env.SHOPIFY_API_SECRET = secret;
  process.env.SHOPIFY_APP_URL = "https://roman.example";
  const bundle = await build({
    stdin: {
      contents: 'export * from "./admin/webhooks/installation.server"; export { storefrontInstallationActive } from "./admin/storefront-installation.server";',
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["@prisma/client", "@shopify/shopify-api"],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports,
  );
  lifecycle = module.exports;
});

after(async () => {
  global.prismaGlobal = previousGlobal;
  for (const [key, value] of Object.entries(previousShopify)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await db?.$disconnect();
  await fixture?.dispose();
});

function webhook(topic, at, payload, { id = randomUUID(), signingSecret = secret } = {}) {
  const body = JSON.stringify(payload);
  return new Request("https://roman.example/webhooks/fixture", {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Hmac-Sha256": createHmac("sha256", signingSecret).update(body).digest("base64"),
      "X-Shopify-Topic": topic,
      "X-Shopify-Shop-Domain": shop,
      "X-Shopify-Api-Version": "2026-07",
      "X-Shopify-Triggered-At": at.toISOString(),
      "X-Shopify-Webhook-Id": id,
    },
  });
}

function uninstall(at, options) {
  return webhook("app/uninstalled", at, { id: 22, myshopify_domain: shop }, options);
}

function scopes(at, current, options) {
  return webhook("app/scopes_update", at, {
    id: 12, shop_id: "gid://shopify/Shop/22", updated_at: at.toISOString(),
    previous: ["write_app_proxy"], current,
  }, options);
}

const install = (domain = shop, accessToken = "fixture-access") => db.session.create({
  data: {
    id: `offline_${domain}`, shop: domain, state: "", isOnline: false,
    accessToken, scope: "write_app_proxy", expires: age(7_200_000),
    refreshToken: "expired-fixture-refresh", refreshTokenExpires: age(3_600_000),
  },
});

test("verifies the matching signed uninstall before revoking only its installation", async () => {
  await install();
  await install(otherShop);
  const revokedAt = age(12_000);
  const id = randomUUID();
  await assert.rejects(
    () => lifecycle.handleInstallationWebhook(uninstall(revokedAt, { signingSecret: "invalid" }), "APP_UNINSTALLED"),
    (error) => error instanceof Response && error.status === 401,
  );
  await assert.rejects(
    () => lifecycle.handleInstallationWebhook(uninstall(revokedAt), "APP_SCOPES_UPDATE"),
    (error) => error instanceof Response && error.status === 400,
  );
  assert.equal(await lifecycle.storefrontInstallationActive(shop), true);
  assert.equal((await lifecycle.handleInstallationWebhook(uninstall(revokedAt, { id }), "APP_UNINSTALLED")).status, 200);
  assert.equal(await db.session.findUnique({ where: { id: offlineId } }), null);
  assert.equal(await lifecycle.storefrontInstallationActive(otherShop), true);

  // An offline refresh already in flight may write a row after uninstall.
  await install(shop, "late-refresh");
  assert.equal(await lifecycle.storefrontInstallationActive(shop), false);
  await lifecycle.recordInstallationAuthorization(shop, "late-refresh", age(15_000));
  assert.equal(await lifecycle.storefrontInstallationActive(shop), false);
  await db.session.update({ where: { id: offlineId }, data: { accessToken: "fresh-install" } });
  await lifecycle.recordInstallationAuthorization(shop, "fresh-install", age(8_000));
  assert.equal(await lifecycle.storefrontInstallationActive(shop), true);
  assert.equal(await lifecycle.storefrontInstallationActive(shop, db, age(16_000)), false);
  assert.equal(await lifecycle.storefrontInstallationActive(shop, db, age(7_000)), true);

  await lifecycle.handleInstallationWebhook(uninstall(revokedAt, { id }), "APP_UNINSTALLED");
  await lifecycle.handleInstallationWebhook(uninstall(age(10_000)), "APP_UNINSTALLED");
  assert.equal((await db.session.findUnique({ where: { id: offlineId } })).accessToken, "fresh-install");
  assert.equal(await lifecycle.storefrontInstallationActive(shop), true);
});

test("a delayed or duplicate scopes delivery cannot restore a removed scope", async () => {
  const removal = age(3_000);
  const id = randomUUID();
  await lifecycle.handleInstallationWebhook(scopes(removal, [], { id }), "APP_SCOPES_UPDATE");
  assert.equal(await lifecycle.storefrontInstallationActive(shop), false);
  // A session writer already in flight is not the source of scope authority.
  await db.session.update({ where: { id: offlineId }, data: { scope: "write_app_proxy" } });
  await lifecycle.handleInstallationWebhook(scopes(removal, [], { id }), "APP_SCOPES_UPDATE");
  await lifecycle.handleInstallationWebhook(scopes(removal, ["write_app_proxy"]), "APP_SCOPES_UPDATE");
  await lifecycle.handleInstallationWebhook(scopes(age(5_000), ["write_app_proxy"]), "APP_SCOPES_UPDATE");
  assert.equal(await lifecycle.storefrontInstallationActive(shop), false);
  assert.equal(await lifecycle.storefrontInstallationActive(otherShop), true);
  await lifecycle.handleInstallationWebhook(scopes(age(1_000), ["write_app_proxy"]), "APP_SCOPES_UPDATE");
  assert.equal(await lifecycle.storefrontInstallationActive(shop), true);
});

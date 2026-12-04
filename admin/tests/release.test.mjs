import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assertCompatibleMigrations } from "../../dev/schema-compatibility.mjs";
import { release, verifyPreparedRelease, verifyShopifyTarget } from "../../dev/shopify-release.mjs";

test("hosted startup requires completed image migrations and permits later additive releases", () => {
  const required = new Set(["initial", "expand"]);
  const complete = (migration_name) => ({ migration_name, finished_at: new Date(), rolled_back_at: null });
  const failed = { migration_name: "expand", finished_at: null, rolled_back_at: null };
  assert.throws(() => assertCompatibleMigrations(required, [complete("initial")]), /migration job/);
  assert.throws(() => assertCompatibleMigrations(required, [complete("initial"), failed]), /incomplete/);
  assert.doesNotThrow(() => assertCompatibleMigrations(required, [
    complete("initial"), { ...failed, rolled_back_at: new Date() }, complete("expand"), complete("later"),
  ]));
});

const origin = "https://roman.corporate.test";
const registration = "1".repeat(32);
const config = { client_id: registration, application_url: origin, auth: { redirect_urls: [origin + "/auth/callback"] } };

test("Shopify publication requires a named config matching both environment identity and callbacks", async () => {
  await assert.rejects(release([]), /named Shopify registration/);
  await assert.rejects(release(["--config", "production"]), /promoted artifacts/);
  await assert.rejects(
    release(["--config", "local", "--version", "candidate", "--prepared", "promotion.json"]),
    /hosted Shopify configuration/,
  );
  await assert.rejects(release(["--config", "local", "--activate"]), /prepared release/);
  await assert.rejects(
    release(["--config", "sit", "--version", "candidate", "--prepared", "promotion.json", "--activate", "--no-release"]),
    /omit --no-release/,
  );
  assert.doesNotThrow(() => verifyShopifyTarget(config, registration, origin));
  assert.throws(() => verifyShopifyTarget(config, "2".repeat(32), origin), /registration/);
  assert.throws(() => verifyShopifyTarget(config, registration, "https://another.test"), /SHOPIFY_APP_URL/);
  assert.throws(() => verifyShopifyTarget({ ...config, auth: { redirect_urls: [] } }, registration, origin), /callback/);
  assert.throws(() => verifyShopifyTarget({ ...config, application_url: "https://example.com" }, registration, "https://example.com"), /SHOPIFY_APP_URL/);
});

test("prepared releases match the approved version, registration, source, storefront and configuration bytes", () => {
  const commit = "a".repeat(40);
  const files = { "assets/roman.bundle.js": "b".repeat(64) };
  const toml = [
    `client_id = "${registration}"`,
    `application_url = "${origin}"`,
    '[access_scopes]',
    'scopes = "write_app_proxy"',
    '[app_proxy]',
    'url = "/api/storefront"',
    '[[webhooks.subscriptions]]',
    'uri = "/webhooks/app/uninstalled"',
    '[auth]',
    `redirect_urls = ["${origin}/auth/callback"]`,
  ].join("\n");
  const hash = (contents) => createHash("sha256").update(contents).digest("hex");
  const target = { config: "sit", version: "candidate", clientId: registration, configSha256: hash(toml) };
  const manifest = {
    sourceCommit: commit, storefrontFiles: files, status: "artifacts-prepared", environment: "sit",
    shopifyConfig: target.config, intendedShopifyVersion: target.version, shopifyRegistration: registration,
    shopifyConfigSha256: target.configSha256,
    imageDigest: "sha256:" + "c".repeat(64),
  };
  assert.doesNotThrow(() => verifyPreparedRelease(manifest, commit, files, target));
  assert.throws(() => verifyPreparedRelease(manifest, commit, files, { ...target, config: "prod" }), /promotion/);
  assert.throws(() => verifyPreparedRelease(manifest, commit, files, { ...target, version: "another" }), /promotion/);
  assert.throws(() => verifyPreparedRelease(manifest, "d".repeat(40), files, target), /revision/);
  assert.throws(() => verifyPreparedRelease(manifest, commit, { ...files, extra: "d".repeat(64) }, target), /exact storefront/);
  assert.throws(() => verifyPreparedRelease(manifest, commit, { "assets/roman.bundle.js": "e".repeat(64) }, target), /exact storefront/);
  assert.throws(() => verifyPreparedRelease({ ...manifest, shopifyConfigSha256: undefined }, commit, files, target), /approved/);
  for (const altered of [
    toml.replace("write_app_proxy", "read_products,write_app_proxy"),
    toml.replace("/api/storefront", "/api/other-storefront"),
    toml.replace("/webhooks/app/uninstalled", "/webhooks/app/alternate"),
  ]) {
    assert.throws(
      () => verifyPreparedRelease(manifest, commit, files, { ...target, configSha256: hash(altered) }),
      /configuration must match the SHA-256 approved/,
    );
  }
});

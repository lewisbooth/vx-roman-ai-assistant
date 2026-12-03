import assert from "node:assert/strict";
import test from "node:test";
import { assertCompatibleMigrations } from "../../dev/schema-compatibility.mjs";
import { release, verifyPreparedStorefront, verifyShopifyTarget } from "../../dev/shopify-release.mjs";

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
  assert.doesNotThrow(() => verifyShopifyTarget(config, registration, origin));
  assert.throws(() => verifyShopifyTarget(config, "2".repeat(32), origin), /registration/);
  assert.throws(() => verifyShopifyTarget(config, registration, "https://another.test"), /SHOPIFY_APP_URL/);
  assert.throws(() => verifyShopifyTarget({ ...config, auth: { redirect_urls: [] } }, registration, origin), /callback/);
  assert.throws(() => verifyShopifyTarget({ ...config, application_url: "https://example.com" }, registration, "https://example.com"), /SHOPIFY_APP_URL/);
});

test("prepared releases match the approved version, registration, source and entire checked-out storefront", () => {
  const commit = "a".repeat(40);
  const files = { "assets/roman.bundle.js": "b".repeat(64) };
  const target = { config: "sit", version: "candidate", clientId: registration };
  const manifest = {
    sourceCommit: commit, storefrontFiles: files, status: "artifacts-prepared", environment: "sit",
    shopifyConfig: target.config, intendedShopifyVersion: target.version, shopifyRegistration: registration,
    imageDigest: "sha256:" + "c".repeat(64),
  };
  assert.doesNotThrow(() => verifyPreparedStorefront(manifest, commit, files, target));
  assert.throws(() => verifyPreparedStorefront(manifest, commit, files, { ...target, config: "prod" }), /promotion/);
  assert.throws(() => verifyPreparedStorefront(manifest, commit, files, { ...target, version: "another" }), /promotion/);
  assert.throws(() => verifyPreparedStorefront(manifest, "d".repeat(40), files, target), /revision/);
  assert.throws(() => verifyPreparedStorefront(manifest, commit, { ...files, extra: "d".repeat(64) }, target), /exact storefront/);
  assert.throws(() => verifyPreparedStorefront(manifest, commit, { "assets/roman.bundle.js": "e".repeat(64) }, target), /exact storefront/);
});

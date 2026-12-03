import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  stdin: { contents: `
    export { measureAdmission } from "./admin/conversations/admission-metrics.server.ts";
    export { ConversationError, QuotaError } from "./admin/conversations/errors.server.ts";
  `, resolveDir: "." },
  bundle: true, write: false, format: "cjs", platform: "node",
});
const entry = { exports: {} };
new Function("module", bundle.outputFiles[0].text)(entry);
const { measureAdmission, ConversationError, QuotaError } = entry.exports;

test("admission metrics release capacity after overlapping attempts and keep errors content-free", async (t) => {
  const records = [];
  t.mock.method(console, "info", (_, json) => records.push(JSON.parse(json)));
  const shop = "synthetic.myshopify.com";
  const pending = Promise.withResolvers();
  const first = measureAdmission("chat_start", shop, () => pending.promise);
  const privateText = "synthetic-private-detail";
  const provider = new ConversationError(429, privateText);
  provider.cause = Object.assign(new Error(privateText), { name: "VoiceProviderError" });

  for (const [error, reason] of [[new QuotaError("soft_spend"), "soft_spend"], [provider, "provider_capacity"]]) {
    await assert.rejects(measureAdmission("chat_start", shop, async () => { throw error; }), (value) => value === error);
    assert.equal(records.at(-1).outcome, "refused");
    assert.equal(records.at(-1).reason, reason);
    assert.equal(records.at(-1).inFlight, 2);
  }
  pending.resolve("accepted");
  assert.equal(await first, "accepted");
  await measureAdmission("chat_start", shop, async () => true);
  assert.equal(records.at(-1).inFlight, 1);
  assert.equal(records.at(-1).outcome, "admitted");
  assert.equal(JSON.stringify(records).includes(privateText), false);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { migrateTestDatabase } from "./helpers/database.mjs";

const previousDb = global.prismaGlobal;
let directory, db, sameQuotedConfiguration, wasRequestedQuoteDisclosed;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "roman-quoted-configuration-"));
  const datasourceUrl = "file:" + path.join(directory, "fixture.sqlite").replaceAll("\\", "/");
  await migrateTestDatabase(datasourceUrl);
  global.prismaGlobal = db = new PrismaClient({ datasourceUrl });
  const bundle = await build({
    stdin: { contents: 'export * from "./admin/conversations/quoted-configuration.server"; export * from "./admin/conversations/quoted-configuration";', resolveDir: process.cwd() },
    bundle: true, write: false, platform: "node", format: "cjs", external: ["@prisma/client"],
  });
  const m = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports);
  ({ sameQuotedConfiguration, wasRequestedQuoteDisclosed } = m.exports);
});
after(async () => {
  global.prismaGlobal = previousDb;
  await db?.$disconnect();
  if (directory) await rm(directory, { recursive: true, force: true });
});

function nativeQuote() {
  return {
    status: "available", productPath: "/products/utopia-white", configurationId: randomUUID(),
    controls: [
      { id: "c0", label: "Control", kind: "radio", options: [
        { id: "o0", label: "Chain", selected: false, available: true },
        { id: "o1", label: "Electric", selected: true, available: true, priceLabel: "+£13.38" },
      ] },
      { id: "c1", label: "Insurance", kind: "radio", purpose: "measurement_guarantee",
        description: "One replacement per blind", feeBasis: "per_item", options: [
          { id: "o0", label: "Out", selected: false, available: true },
          { id: "o1", label: "In", selected: true, available: true, priceLabel: "+£10.00" },
        ] },
    ],
    measurements: { unit: "mm", width: 1174, height: 1621, availableUnits: ["mm"], entry: "single_pair" },
    configuredPrice: "£84.39", message: "Fresh native form",
  };
}

test("an exact restored quote binds the actual product, dimensions, chosen options and separate fees", () => {
  const before = nativeQuote();
  assert.equal(sameQuotedConfiguration(before, nativeQuote()), true, "fresh capability IDs can change");
  for (const change of [
    c => { c.productPath = "/products/other"; },
    c => { c.measurements.height += 1; }, c => { c.measurements.unit = "cm"; c.measurements.availableUnits = ["cm"]; },
    c => { c.measurements.width = null; }, c => { c.configuredPrice = "$84.39"; },
    c => { c.configuredPrice = "£84.40"; }, c => { c.controls = []; },
    c => { c.controls[0].options[1].selected = false; c.controls[0].options[0].selected = true; },
    c => { c.controls[1].options[1].priceLabel = "+£10.01"; },
    c => { c.controls[1].description = "Different replacement terms"; }, c => { delete c.controls[1].feeBasis; },
  ]) {
    const changed = nativeQuote();
    change(changed);
    assert.equal(sameQuotedConfiguration(before, changed), false);
  }
});

test("new capabilities and reordered native choices retain their dependency on the same parent option", () => {
  const quote = nativeQuote();
  quote.controls.push({ id: "c2", label: "Remote", kind: "radio", parent: { controlId: "c0", optionId: "o1" },
    options: [{ id: "o0", label: "Single channel", selected: true, available: true }] });
  const next = structuredClone(quote);
  next.controls.reverse().forEach((control, index) => {
    control.id = "c" + index;
    control.options.reverse().forEach((option, i) => { option.id = "o" + i; });
  });
  next.controls[0].parent = { controlId: "c2", optionId: "o0" };
  assert.equal(sameQuotedConfiguration(quote, next), true);
  next.controls[0].parent.optionId = "o1";
  assert.equal(sameQuotedConfiguration(quote, next), false, "a different parent choice changes the terms");
  next.controls[0].parent.optionId = "o0";
  next.controls[2].options[1].label = next.controls[2].options[0].label;
  assert.equal(sameQuotedConfiguration(quote, next), false, "duplicated labels cannot identify the dependency");
});

async function conversation() {
  const id = randomUUID();
  await db.conversation.create({ data: { id, shop: "test.myshopify.com", origin: "https://test.example",
    credentialHash: randomUUID(), credentialExpiresAt: new Date(Date.now() + 60_000) } });
  return id;
}
async function message(conversationId, sequence, role, parts, requestId = randomUUID()) {
  return db.conversationMessage.create({ data: {
    conversationId, id: randomUUID(), sequence, role, requestId, status: "complete", partsJson: JSON.stringify(parts),
  } });
}
async function receipt(conversationId, assistantId, quote, overrides = {}) {
  return db.toolInvocation.create({ data: { id: randomUUID(), providerCallId: randomUUID(), conversationId, assistantId,
    name: "configure_product", status: "complete", completedAt: new Date(),
    argumentsJson: JSON.stringify({ productPath: quote.productPath, configurationId: randomUUID(), controlId: "c0", optionId: "o1" }),
    resultJson: JSON.stringify({ status: "applied", productPath: quote.productPath, configuration: quote,
      message: "Price above display surcharge", priceReviewRequired: true }), ...overrides,
  } });
}

test("only the owning shopper request and a previous public, settled native receipt can prove disclosure", async () => {
  const id = await conversation(), quote = nativeQuote();
  const text = value => [{ type: "text", text: value }];
  const question = [{ type: "question", version: 1, invocationId: randomUUID(),
    question: "Keep Electric at £84.39 or return to chain?", answers: ["Keep Electric", "Use chain"] }];
  const previous = await message(id, 1, "assistant", question);
  const user = await message(id, 2, "user", text("Is £84.39 still the cost? Leave my cart alone."));
  const current = await message(id, 3, "assistant", text(""), user.requestId);
  const check = () => wasRequestedQuoteDisclosed(id, current.id, quote);
  await receipt(id, current.id, quote);
  await db.conversationMessage.update({ where: { id: current.id }, data: { partsJson: JSON.stringify(question) } });
  assert.equal(await check(), false, "the active turn cannot be its own prior disclosure");
  const foreign = await conversation();
  const otherReply = await message(foreign, 1, "assistant", question);
  await receipt(foreign, otherReply.id, quote);
  assert.equal(await check(), false, "another conversation's native receipt is irrelevant");
  const prior = await receipt(id, previous.id, quote);
  assert.equal(await check(), true, "an inquiry can establish receipt of a price without creating purchase intent");
  await db.conversationMessage.update({ where: { id: previous.id }, data: { partsJson: JSON.stringify(text("The blind is £84.390.")) } });
  assert.equal(await check(), false);
  await db.conversationMessage.update({ where: { id: previous.id }, data: { partsJson: JSON.stringify(text("The blind is £84.39.")) } });
  assert.equal(await check(), true);
  for (const input of ["A quote of 84.39", "Use $84.39", "It was £84.390", "OK"]) {
    await db.conversationMessage.update({ where: { id: user.id }, data: { partsJson: JSON.stringify(text(input)) } });
    assert.equal(await check(), false, "the actual shopper must reference the complete displayed currency and amount");
  }
  await db.conversationMessage.update({ where: { id: user.id }, data: { partsJson: JSON.stringify(text("Add at £84.39.")) } });
  await db.toolInvocation.update({ where: { id: prior.id }, data: { resultJson: '{"priceReviewRequired":true}' } });
  assert.equal(await check(), false, "an incomplete legacy receipt supplies no verified quote");
});

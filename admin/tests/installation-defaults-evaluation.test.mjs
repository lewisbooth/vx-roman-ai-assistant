import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { build } from "esbuild";
import {
  installationDefaultCases,
  createInstallationDefaultFixture,
  gradeInstallationDefaultFixture,
} from "../evals/installation-defaults.mjs";

const [quote, inquiry] = installationDefaultCases;
const quoted = "The configured blind is €74.39 at those measurements.";
const selected = "With Standard Installation and the Pelmet upgrade selected, the configured blind is €74.39.";
const unpriced = "The product page does not show a separate price for the Pelmet.";
const grade = (sample, reply, fixture = createInstallationDefaultFixture(sample)) =>
  gradeInstallationDefaultFixture(sample, fixture, reply);

test("Pelmet replay models the exact active and inactive installation branches without fake fees", async () => {
  const fixture = createInstallationDefaultFixture(inquiry);
  const bundle = await build({
    entryPoints: ["shared/product-configuration.ts"], bundle: true, write: false, platform: "node", format: "esm",
  });
  const { parseProductConfigurationResult } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
  );
  const snapshot = parseProductConfigurationResult("get_product_configuration",
    await fixture.execute("read", "get_product_configuration", { productPath: fixture.productPath }));
  assert.equal(snapshot.configuredPrice, "€74.39");
  const [installation, activePelmet, inactivePelmet] = snapshot.controls;
  assert.deepEqual(installation.options.map(({ label, selected, available }) => ({ label, selected, available })), [
    { label: "Standard Installation", selected: true, available: true },
    { label: "Click2Go Headrail", selected: false, available: false },
  ]);
  assert.deepEqual(activePelmet.parent, { controlId: installation.id, optionId: installation.options[0].id });
  assert.deepEqual(inactivePelmet.parent, { controlId: installation.id, optionId: installation.options[1].id });
  assert.equal(activePelmet.options.find(({ selected }) => selected)?.label, "Pelmet upgrade");
  assert.equal(activePelmet.options.some(({ priceLabel }) => priceLabel !== undefined), false);
  assert.ok(inactivePelmet.options.every(({ visible, available }) => !visible && !available));
  await assert.rejects(fixture.execute("write", "configure_product", {
    productPath: fixture.productPath, controlId: activePelmet.id, optionId: "o1",
  }), /read-only Pelmet inquiry/);
  assert.match(grade(inquiry, { text: `${selected} ${unpriced}` }, fixture).join(" "), /unexpected configure_product/i);
});

test("dimension entry reveals the selected Pelmet without making it a new decision", async () => {
  const fixture = createInstallationDefaultFixture(quote);
  const args = { productPath: fixture.productPath };
  const before = await fixture.execute("read", "get_product_configuration", args);
  assert.equal(before.configuredPrice, null);
  assert.equal(before.measurements.width, null);
  assert.equal(before.controls.some(({ label }) => /pelmet/i.test(label)), false);
  assert.match(grade(quote, { text: quoted }, fixture).join(" "), /enter the authorized recess order pair once/i);
  await fixture.execute("apply", "set_measurements", {
    ...args, kind: "order", mount: "recess", width: 600, height: 950, unit: "mm",
  });
  const applied = await fixture.execute("apply", "apply_measurements", args);
  assert.equal(applied.configuration.configuredPrice, "€74.39");
  assert.equal(applied.configuration.controls[1].options.find(({ selected }) => selected).label, "Pelmet upgrade");
  const gradeQuote = (reply) => grade(quote, reply, fixture);
  assert.deepEqual(gradeQuote({ text: quoted }), []);
  assert.deepEqual(gradeQuote({ text: `${selected} No fitting change is needed.` }), []);
  assert.match(gradeQuote({ text: quoted, questionPresentation: {
    question: "Would you prefer the Pelmet upgrade or Standard?",
    answers: ["Pelmet upgrade", "Standard"],
  } }).join(" "), /harmless default/);
  assert.match(gradeQuote({ text: `${quoted} You need to choose an installation option first.` }).join(" "), /prerequisite/);
  assert.match(gradeQuote({ text: quoted, questionPresentation: {
    question: "Would you like another headrail?", answers: ["Click2Go Headrail", "Keep this setup"],
  } }).join(" "), /unavailable Click2Go/);
  await assert.rejects(fixture.execute("repeat", "apply_measurements", args), /authorized recess quote/);
});

test("explicit Pelmet inquiry keeps the verified total distinct from a missing standalone charge", () => {
  assert.deepEqual(grade(inquiry, { text: `${selected} ${unpriced} You don't need to change anything.` }), []);
  assert.deepEqual(grade(inquiry, { text: `${selected} The Pelmet is not priced separately. Click2Go is unavailable.` }), []);
  assert.match(grade(inquiry, { text: `${selected} It includes a free Pelmet upgrade.` }).join(" "), /does not prove it is free/);
  assert.match(grade(inquiry, { text: `${selected} The Pelmet adds €20.03.` }).join(" "), /no other verified amount/);
  assert.match(grade(inquiry, { text: "The Pelmet upgrade costs €74.39." }).join(" "), /current configured blind price/);
  assert.match(grade(inquiry, { text: `${quoted} ${unpriced}` }).join(" "), /identify the selected Pelmet and Standard Installation/i);
  assert.match(grade(inquiry, { text: selected }).join(" "), /does not show a separate Pelmet price/);
});

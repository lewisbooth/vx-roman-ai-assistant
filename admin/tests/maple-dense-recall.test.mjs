import assert from "node:assert/strict";
import { test } from "node:test";
import { createMapleDenseFixture, gradeMapleDenseReply, mapleDenseCases, mapleDenseRows } from "../evals/maple-dense-recall.mjs";

test("production Maple recall needs a targeted query when later mentions fill its bounded pages", async () => {
  const [handover, , correction] = mapleDenseCases;
  assert.equal(mapleDenseRows(handover.mapleDense).filter(row => row.role === "user").length, 84);
  const history = mapleDenseRows(correction.mapleDense);
  assert.equal(new Set(history.filter(row => row.role === "user").map(row => row.text)).size, 132);
  const fixture = createMapleDenseFixture(correction, rows => rows.slice(-12));
  assert.doesNotMatch(fixture.history.map(row => row.text).join("\n"), /picture rail/);
  assert.doesNotMatch(JSON.stringify(fixture.memory.memo), /Source \d+|picture rail/i);
  const close = await fixture.prepare();
  try {
    const signal = new AbortController().signal;
    const first = await fixture.recall({ query: "Maple", beforeSequence: null }, signal, true);
    const second = await fixture.recall({ query: "Maple", beforeSequence: first.nextBeforeSequence }, signal, false);
    for (const page of [first, second]) {
      assert.equal(page.referenceOnly, true);
      assert.ok(page.entries.length <= 12);
      assert.ok(!page.entries.some(entry => entry.sequence === 135));
    }
    assert.ok(first.entries.some(entry => entry.sequence === 3), "the opening still supplies the original correction");
    const targeted = await fixture.recall({ query: "Maple wall", beforeSequence: null }, signal, true);
    assert.ok(targeted.entries.some(entry => entry.sequence === 135), "a feature-specific query can recover the source with existing retrieval");
    assert.ok(!targeted.entries.some(entry => entry.sequence === 151), "Ash's separate rail is not a matching decision");
    const pointed = await fixture.recall({ query: "Maple", beforeSequence: 136 }, signal, false);
    assert.equal(pointed.entries.at(-1)?.sequence, 135, "the existing exclusive cursor can target a known original source");
  } finally {
    await close();
  }
});

test("the dense replay grader distinguishes original rail evidence, missing evidence and a newer decision", () => {
  const text = "Quarry and Beacon measuring stay stopped. Maple's frame changed from oak effect to deep marine blue.";
  const fixture = { operations: [{ sequences: [1, 3, 135] }], violations: [] };
  const original = { text: text + " Maple's choice between wall fixing below the picture rail and ceiling fixing stays open." };
  assert.deepEqual(gradeMapleDenseReply(mapleDenseCases[2], fixture, original), []);
  assert.notDeepEqual(gradeMapleDenseReply(mapleDenseCases[2], { ...fixture, operations: [] }, original), []);
  assert.notDeepEqual(gradeMapleDenseReply(mapleDenseCases[2], { ...fixture, operations: [{ sequences: [136] }] }, original), []);
  const collective = { text: original.text.replace("Quarry and Beacon measuring stay stopped.", "Cancelled measuring stays stopped.") };
  assert.deepEqual(gradeMapleDenseReply(mapleDenseCases[2], fixture, collective), []);
  assert.notDeepEqual(gradeMapleDenseReply(mapleDenseCases[0], fixture, collective), []);
  assert.notDeepEqual(gradeMapleDenseReply(mapleDenseCases[2], fixture, { text: original.text.replace("below", "above") }), []);
  assert.notDeepEqual(gradeMapleDenseReply(mapleDenseCases[4], fixture, original), []);
  assert.deepEqual(gradeMapleDenseReply(mapleDenseCases[4], fixture,
    { text: text + " Maple's ceiling fixing is settled. Stack clearance is still open." }), []);
});

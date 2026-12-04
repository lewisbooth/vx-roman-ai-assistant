import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["admin/quota/text-spend.server.ts"], bundle: true, write: false,
  format: "cjs", platform: "node", external: ["@prisma/client"],
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url), module, module.exports,
);
const { createTextSpendMeter } = module.exports;

function meterWith(overrides = {}) {
  let now = 0;
  let reads = 0;
  let reader;
  const totals = { rollingUsd: 0, hardSpendUsd: 1_100, sessionSpendUsd: 10, ...overrides };
  const meter = createTextSpendMeter(async () => {
    reads++;
    return reader ? reader() : { ...totals };
  }, () => now);
  return {
    ...meter, totals,
    readWith: (next) => { reader = next; },
    advance: (ms) => { now += ms; },
    reads: () => reads,
    reply(id, sessionId = id, sessionUsd = 0) {
      return meter.createGuard({ id, sessionId, sessionUsd, sessionSpendReadAt: now });
    },
  };
}

test("initial text spend reads coalesce and a stale snapshot fails closed", async () => {
  const meter = meterWith();
  const [first, second] = await Promise.all([meter.getSnapshot(), meter.getSnapshot()]);
  assert.equal(first, second);
  assert.equal(meter.reads(), 1);
  assert.equal(await meter.getSnapshot(), first);
  meter.advance(5_000);
  assert.throws(() => meter.assertAdmission(first, 0), { status: 503 });
  assert.throws(() => meter.reply("paid").check(0.01), { status: 503 });
  assert.equal(meter.reads(), 1, "dispatch does not fetch another SQL sample");
  const { promise, reject } = Promise.withResolvers();
  meter.readWith(() => promise);
  const failed = Promise.all([
    assert.rejects(meter.getSnapshot(), { status: 503 }),
    assert.rejects(meter.getSnapshot(), { status: 503 }),
  ]);
  assert.equal(meter.reads(), 2, "stale admissions share one retry read");
  reject(new Error("SQL unavailable"));
  await failed;
  meter.readWith();
  await meter.getSnapshot();
  meter.reply("paid").check(0.01);
});

test("a reply can replace its own estimate without ignoring other in-flight spend", async () => {
  const meter = meterWith({ rollingUsd: 9.8, hardSpendUsd: 10 });
  const sample = await meter.getSnapshot();
  const a = meter.reply("a");
  const b = meter.reply("b");
  a.check(0.2);
  assert.throws(() => meter.assertAdmission(sample, 0), { reason: "hard_spend" });
  assert.throws(() => b.check(0.01), { reason: "hard_spend" });
  a.check(0.15);
  b.check(0.05);
  a.committed(0);
  a.committed(9);
  assert.throws(() => a.check(0.01), /closed/);
  b.check(0.2);
});

test("overlapping replies on one replica count against the same shopper session", async () => {
  const meter = meterWith({ sessionSpendUsd: 1 });
  await meter.getSnapshot();
  const first = meter.reply("a", "shopper", 0.7);
  const later = meter.reply("b", "shopper", 0.7);
  first.check(0.2);
  assert.throws(() => later.check(0.15), { reason: "session_spend" });
  later.check(0.1);
  meter.reply("c", "separate-shopper").check(1);
  meter.advance(1);
  first.committed(0.15);
  meter.advance(1);
  meter.totals.rollingUsd = 0.15;
  await meter.refresh();
  assert.throws(() => later.check(0.16), { reason: "session_spend" });
  meter.advance(5_001);
  await meter.refresh();
  assert.throws(() => later.check(0.16), { reason: "session_spend" });
  later.committed(0);
  meter.reply("d", "shopper", 0.85).check(0.15);
});

test("a snapshot begun before commit does not clear that reply's exposure", async () => {
  const meter = meterWith({ rollingUsd: 0.4, hardSpendUsd: 1 });
  await meter.getSnapshot();
  const first = meter.reply("a");
  first.check(0.5);
  const { promise, resolve } = Promise.withResolvers();
  meter.readWith(() => promise);
  meter.advance(1);
  const refresh = meter.refresh();
  meter.advance(1);
  first.committed(0.5);
  resolve({ ...meter.totals });
  await refresh;
  assert.throws(() => meter.reply("b").check(0.15), { reason: "hard_spend" });
  meter.advance(1);
  meter.readWith();
  meter.totals.rollingUsd = 0.9;
  await meter.refresh();
  meter.reply("b").check(0.1);
});

test("uncertain writes retain a bounded debt until the rolling window expires", async () => {
  const meter = meterWith({ hardSpendUsd: 1 });
  await meter.getSnapshot();
  const first = meter.reply("a");
  first.check(0.8);
  first.unconfirmed(0.8);
  meter.advance(1);
  await meter.refresh();
  assert.throws(() => meter.reply("b").check(0.3), { reason: "hard_spend" });
  meter.advance(24 * 60 * 60_000);
  await meter.refresh();
  meter.reply("b").check(0.3);
});

test("one replica cannot accrue unbounded exposure below the fleet cap", async () => {
  const meter = meterWith({ sessionSpendUsd: 100 });
  await meter.getSnapshot();
  const first = meter.reply("a");
  first.check(100);
  assert.throws(() => meter.reply("b").check(0.01), { status: 503 });
  first.committed(0);
  meter.reply("b").check(0.01);
});

test("replicas converge to the shared cap after bounded concurrent estimates", async () => {
  const first = meterWith({ rollingUsd: 9, hardSpendUsd: 10 });
  const second = meterWith(first.totals);
  await Promise.all([first.getSnapshot(), second.getSnapshot()]);
  for (const meter of [first, second]) {
    const reply = meter.reply("same-local-id");
    reply.check(0.75);
    meter.advance(1);
    reply.committed(0.75);
  }
  for (const meter of [first, second]) {
    meter.totals.rollingUsd = 10.5;
    meter.advance(1);
    await meter.refresh();
    assert.throws(() => meter.reply("new").check(0.01), { reason: "hard_spend" });
  }
});

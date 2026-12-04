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
const { createTextSpendSnapshotReader } = module.exports;

function snapshotWith(totals = { rollingUsd: 0, hardSpendUsd: 1_100, sessionSpendUsd: 10 }) {
  let now = 0;
  let reads = 0;
  let reader = () => ({ ...totals });
  const meter = createTextSpendSnapshotReader(async () => { reads++; return reader(); }, () => now);
  return {
    ...meter,
    advance: (ms) => { now += ms; },
    readWith: (next) => { reader = next; },
    reads: () => reads,
  };
}

test("initial reads coalesce, stale snapshots fail closed, and admission recovers after SQL returns", async () => {
  const meter = snapshotWith();
  const [first, second] = await Promise.all([meter.getSnapshot(), meter.getSnapshot()]);
  assert.equal(first, second);
  assert.equal(meter.reads(), 1);
  assert.equal(await meter.getSnapshot(), first);
  meter.advance(5_000);
  assert.throws(() => meter.assertAdmission(first, 0), { status: 503 });
  assert.equal(meter.reads(), 1);
  const { promise, reject } = Promise.withResolvers();
  meter.readWith(() => promise);
  const failed = Promise.all([
    assert.rejects(meter.getSnapshot(), { status: 503 }),
    assert.rejects(meter.getSnapshot(), { status: 503 }),
  ]);
  assert.equal(meter.reads(), 2);
  reject(new Error("SQL unavailable"));
  await failed;
  meter.readWith(() => ({ rollingUsd: 0, hardSpendUsd: 1_100, sessionSpendUsd: 10 }));
  meter.assertAdmission(await meter.getSnapshot(), 0);
});

test("each admission uses the current recorded shopper balance without rounding away fractions of a cent", async () => {
  const meter = snapshotWith();
  const sample = await meter.getSnapshot();
  meter.assertAdmission(sample, 9.999_999_999);
  assert.throws(() => meter.assertAdmission(sample, 10), { reason: "session_spend" });
  assert.throws(() => meter.assertAdmission(sample, 10.04), { reason: "session_spend" });
  assert.equal(meter.reads(), 1);
});

test("admission refreshes a nearly expired snapshot before entering a SQL claim", async () => {
  const meter = snapshotWith();
  const first = await meter.getSnapshot();
  meter.advance(3_500);
  meter.readWith(() => { throw new Error("brief SQL failure"); });
  assert.equal(await meter.getSnapshot(), first);
  meter.readWith(() => ({ rollingUsd: 0, hardSpendUsd: 1_100, sessionSpendUsd: 10 }));
  const refreshed = await meter.getSnapshot();
  meter.advance(1_500);
  assert.throws(() => meter.assertAdmission(first, 0), { status: 503 });
  meter.assertAdmission(refreshed, 0);
});

test("two replicas reject new work after refreshing a recorded threshold crossing and reopen after rollover", async () => {
  const totals = { rollingUsd: 9.98, hardSpendUsd: 10, sessionSpendUsd: 10 };
  const replicas = [snapshotWith(totals), snapshotWith(totals)];
  for (const replica of replicas)
    replica.assertAdmission(await replica.getSnapshot(), 0);
  totals.rollingUsd = 10.04;
  for (const replica of replicas) {
    replica.advance(1_500);
    await replica.refresh();
    const current = await replica.getSnapshot();
    assert.throws(() => replica.assertAdmission(current, 0), { reason: "hard_spend" });
  }
  totals.rollingUsd = 9.97;
  for (const replica of replicas) {
    replica.advance(1_500);
    await replica.refresh();
    replica.assertAdmission(await replica.getSnapshot(), 0);
  }
});

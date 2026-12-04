import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";

const bundle = await build({
  entryPoints: ["admin/quota/spend.server.ts"], bundle: true, write: false,
  format: "cjs", platform: "node", external: ["@prisma/client"],
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url), module, module.exports,
);
const { readQuotaSpend, readSessionRecordedSpendUsd, rollingSpendMs } = module.exports;
let fixture, db;
before(async () => {
  fixture = await createTestDatabase();
  db = new PrismaClient({ datasourceUrl: fixture.url });
});
after(async () => {
  await db?.$disconnect();
  await fixture?.dispose();
});

test("quota totals count each priced entry once and age out expired global spend and uncertain exposure", async () => {
  const now = new Date("2030-01-03T15:30:00Z");
  const offset = (ms) => new Date(now.getTime() + ms);
  const sessionId = randomUUID();
  const conversationId = randomUUID();
  const row = (kind, session, createdAt, chargedUsd, reservedUsd, windowEndsAt) => ({
    id: randomUUID(), kind, sessionId: session, conversationId: session === sessionId ? conversationId : randomUUID(),
    createdAt, chargedUsd, reservedUsd, windowEndsAt,
  });
  await db.providerSpendReservation.createMany({ data: [
    row("image", sessionId, offset(-rollingSpendMs), 2, 3, now),
    row("text", sessionId, offset(-rollingSpendMs + 1), 3, 0, offset(1)),
    row("voice", randomUUID(), offset(-500), 4, 5, offset(1)),
    row("model", sessionId, offset(-400), null, 1, offset(1)),
    row("voice", sessionId, offset(-350), null, 0.25, offset(1)),
    row("model", sessionId, offset(-300), null, 0, offset(1)), // unknown historical usage
    row("image", sessionId, offset(-200), null, 9, now),      // expired uncertain exposure
    row("probe", null, offset(1), 60, 60, offset(rollingSpendMs)),
  ] });
  const spend = await readQuotaSpend(db, { now, sessionId });
  assert.deepEqual(spend, {
    rollingUsd: 7, sessionUsd: 5, rollingReservedUsd: 0.25, sessionReservedUsd: 0.25,
    rollingUnpriced: 3, sessionUnpriced: 3,
  });
  assert.deepEqual(await readQuotaSpend(db, { now, conversationId }), spend);
  assert.equal((await readQuotaSpend(db, { now: offset(1), sessionId })).sessionReservedUsd, 0);
  assert.equal(await readSessionRecordedSpendUsd(db, sessionId, now), spend.sessionUsd);
  assert.equal(await readSessionRecordedSpendUsd(db, sessionId, offset(1)), spend.sessionUsd);
  assert.equal(await readSessionRecordedSpendUsd(db, randomUUID(), now), 0);
});

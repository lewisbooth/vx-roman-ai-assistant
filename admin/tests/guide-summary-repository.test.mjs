import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { migrateTestDatabase } from "./helpers/database.mjs";

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  entryPoints: ["admin/guides/summary-repository.server.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
const previousGlobal = global.prismaGlobal;
let directory;
let database;
let secondConnection;
let repository;
let secondRepository;

function loadRepository(client) {
  global.prismaGlobal = client;
  const module = { exports: {} };
  new Function("require", "module", "exports", outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports;
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "roman-guide-summary-"));
  const databaseUrl = `file:${path.join(directory, "test.sqlite").replaceAll("\\", "/")}`;
  await migrateTestDatabase(databaseUrl);
  database = new PrismaClient({ datasourceUrl: databaseUrl });
  secondConnection = new PrismaClient({ datasourceUrl: databaseUrl });
  repository = loadRepository(database);
  secondRepository = loadRepository(secondConnection);
});

beforeEach(async () => {
  await database.guidePdfSource.deleteMany();
  await database.guidePdfSummary.deleteMany();
});

after(async () => {
  await Promise.all([database?.$disconnect(), secondConnection?.$disconnect()]);
  if (directory) await rm(directory, { recursive: true, force: true });
  global.prismaGlobal = previousGlobal;
});

const guideUrl = "https://cdn.shopify.com/s/files/1/123/456/files/guide.pdf?v=1";
const aliasUrl = "https://shop.example.com/cdn/shop/files/guide.pdf?v=4";
const sha256 = "a".repeat(64);
const changedSha = "b".repeat(64);
const formatVersion = 1;
const verifiedAt = new Date("2026-12-01T12:00:00.000Z");
const newerVerification = new Date("2026-12-01T12:05:00.000Z");
const freshnessCutoff = new Date("2026-12-01T11:59:00.000Z");
const lastModified = new Date("2026-11-30T16:05:00.000Z");
const etag = '"file-v1"';
const summary = {
  summaryJson: JSON.stringify({ title: "Roman blinds", steps: ["Use the smallest recess width."] }),
  model: "gpt-6.1-terra",
};

test("recent URL aliases share a completed summary across database connections", async () => {
  await repository.recordGuideRevision({ url: guideUrl, sha256, verifiedAt, lastModified, etag });
  await secondRepository.recordGuideRevision({ url: aliasUrl, sha256, verifiedAt, lastModified, etag });
  const claim = await repository.claimGuideSummary(sha256, formatVersion);
  assert.ok(claim);
  assert.equal((await secondRepository.lookupGuideSummaries([guideUrl, aliasUrl], formatVersion, freshnessCutoff)).size, 0);
  assert.equal(await repository.completeGuideSummary(claim, summary), true);
  const records = await secondRepository.lookupGuideSummaries([guideUrl, aliasUrl, `${guideUrl}0`], formatVersion, freshnessCutoff);
  assert.equal(records.size, 2);
  assert.deepEqual(records.get(guideUrl), records.get(aliasUrl));
  assert.equal(records.get(guideUrl).summaryJson, summary.summaryJson);
  assert.deepEqual(records.get(guideUrl).verifiedAt, verifiedAt);
  assert.ok(records.get(guideUrl).summarizedAt instanceof Date);
  assert.equal(await database.guidePdfSummary.count(), 1);
  const source = await database.guidePdfSource.findUniqueOrThrow({ where: { url: guideUrl } });
  assert.deepEqual(source.lastModified, lastModified);
  assert.equal(source.etag, etag);
  assert.equal((await repository.lookupGuideSummaries([guideUrl], formatVersion, newerVerification)).size, 0);
  assert.equal((await repository.lookupGuideSummaries([guideUrl], formatVersion + 1, freshnessCutoff)).size, 0);
});

test("out-of-order URL verification and failed refresh cannot supersede newer bytes", async () => {
  await repository.recordGuideRevision({ url: guideUrl, sha256, verifiedAt, lastModified, etag });
  const original = await repository.claimGuideSummary(sha256, formatVersion);
  assert.ok(original);
  assert.equal(await repository.completeGuideSummary(original, summary), true);
  await secondRepository.recordGuideRevision({
    url: guideUrl,
    sha256: changedSha,
    verifiedAt: newerVerification,
    lastModified: null,
    etag: null,
  });
  await repository.recordGuideRevision({ url: guideUrl, sha256, verifiedAt, lastModified, etag });
  await repository.forgetGuideRevision(guideUrl, verifiedAt);
  assert.equal((await repository.lookupGuideSummaries([guideUrl], formatVersion, freshnessCutoff)).size, 0);
  assert.equal((await repository.getGuideSummary(sha256, formatVersion)).summaryJson, summary.summaryJson);
  const replacement = await repository.claimGuideSummary(changedSha, formatVersion);
  assert.ok(replacement);
  assert.equal(await repository.completeGuideSummary(replacement, summary), true);
  const records = await repository.lookupGuideSummaries([guideUrl], formatVersion, freshnessCutoff);
  assert.equal(records.get(guideUrl).sha256, changedSha);
  assert.deepEqual(records.get(guideUrl).verifiedAt, newerVerification);
  await repository.forgetGuideRevision(guideUrl, newerVerification);
  assert.equal((await repository.lookupGuideSummaries([guideUrl], formatVersion, freshnessCutoff)).size, 0);
  assert.ok(await repository.getGuideSummary(changedSha, formatVersion));
});

test("concurrent claimers choose one owner and cannot reopen completed work", async () => {
  const claims = await Promise.all([
    repository.claimGuideSummary(sha256, formatVersion),
    secondRepository.claimGuideSummary(sha256, formatVersion),
    repository.claimGuideSummary(sha256, formatVersion),
  ]);
  const winners = claims.filter(Boolean);
  assert.equal(winners.length, 1);
  assert.equal(await secondRepository.completeGuideSummary(winners[0], summary), true);
  assert.equal(await repository.completeGuideSummary(winners[0], { ...summary, summaryJson: "{}" }), false);
  await repository.releaseGuideSummary(winners[0]);
  assert.equal(await secondRepository.claimGuideSummary(sha256, formatVersion), undefined);
  assert.equal((await secondRepository.getGuideSummary(sha256, formatVersion)).summaryJson, summary.summaryJson);
  assert.ok(await repository.claimGuideSummary(sha256, formatVersion + 1));
});

test("an expired or released claim cannot complete or revoke its replacement", async () => {
  const expired = await repository.claimGuideSummary(sha256, formatVersion, 1);
  assert.ok(expired);
  await setTimeout(10);
  const next = await secondRepository.claimGuideSummary(sha256, formatVersion);
  assert.ok(next);
  assert.notEqual(next.token, expired.token);
  assert.equal(await repository.completeGuideSummary(expired, summary), false);
  await repository.releaseGuideSummary(expired);
  assert.equal(await repository.claimGuideSummary(sha256, formatVersion), undefined);
  await secondRepository.releaseGuideSummary(next);
  const current = await repository.claimGuideSummary(sha256, formatVersion);
  assert.ok(current);
  assert.equal(await secondRepository.completeGuideSummary(next, summary), false);
  assert.equal(await repository.completeGuideSummary(current, summary), true);
});

import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestMedia } from "./helpers/blob.mjs";
import { createTestConversation, createTestDatabase, createTestShopperProfile } from "./helpers/database.mjs";
import sharp from "sharp";

// Real SQL transactions and private Blob I/O; only remote image dependencies are
// replaced. The provider stub still must persist a physical receipt first.
const bundle = await build({
  stdin: {
    contents: `export * from './admin/visualizations/repository.server';
      export * from './admin/visualizations/jobs.server';
      export * from './admin/visualizations/auth.server';
      export * from './admin/visualizations/storage.server';
      export { assertPendingAssistant } from './admin/conversations/transaction.server';
      export { authorizeCredential, createConversation, getCurrentContext, getSnapshot } from './admin/conversations/repository.server';
      export { ProductImageError } from './admin/visualizations/product-images.server';
      export { MODEL_PRICES } from './admin/pricing/rates.server';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@azure/identity", "@azure/storage-blob", "@prisma/client", "sharp"],
  plugins: [
    {
      name: "remote-image-boundary",
      setup(builder) {
        // Advisory photo analysis has its own durable lifecycle tests. Keep
        // these generation tests independent of background model requests.
        builder.onLoad({ filter: /visualizations[\\/]analysis\.server\.ts$/ }, () => ({
          contents: `export const kickRoomAnalysis=()=>{};`,
          loader: "ts",
        }));
        builder.onLoad({ filter: /public-https\.server\.ts$/ }, () => ({
          contents: `
            export function isPublicAddress() { return false; }
            export class PublicHttpsResponseError extends Error {}
            export function raceAbort(promise) { return promise; }
            export function requestPinnedHttps() { throw new Error("Unexpected network request."); }
            export async function readPublicHttpsBody(url) {
              if (url.pathname !== "/products/test-roman-blind.js")
                throw new Error("No published catalog evidence for this test path.");
              const image = url.origin + "/cdn/shop/files/blind.jpg";
              return Buffer.from(JSON.stringify({
                handle: "test-roman-blind",
                title: "Test Roman Blind",
                images: [image],
                media: [{media_type: "image", src: image, alt: "ColorizedFullRoom"}],
                variants: [{id: 2, title: "Oak"}],
              }));
            }
          `,
          loader: "ts",
        }));
        builder.onLoad(
          { filter: /visualizations[\\/]product-images\.server\.ts$/ },
          () => ({
            contents: `export class ProductImageError extends Error {
              constructor(readonly code: string, message?: string) { super(message); }
            }
            export const fetchProductReferences = (...args) => global.__romanImageTest.references(...args);`,
            loader: "ts",
          }),
        );
        builder.onLoad(
          { filter: /visualizations[\\/]provider\.server\.ts$/ },
          () => ({
            contents: `export const PRIMARY_IMAGE_MODEL = 'gpt-image-2.6-sunburst';
          export const FALLBACK_IMAGE_MODEL = 'gpt-image-2.5-sunburst';
          export const generateVisualizationAttempt = (...args) => global.__romanImageTest.provider(...args);`,
            loader: "ts",
          }),
        );
      },
    },
  ],
});
const require = createRequire(import.meta.url);
const previousGlobal = global.prismaGlobal;
const previousRemote = global.__romanImageTest;
const names = [
  "SHOPIFY_API_KEY",
  "SHOPIFY_API_SECRET",
  "SHOPIFY_APP_URL",
  "SCOPES",
  "ROMAN_BLOB_CONNECTION_STRING",
  "ROMAN_BLOB_CONTAINER",
  "ROMAN_BLOB_SERVICE_URL",
  "ROMAN_VISUALIZATIONS_ENABLED",
  "ROMAN_VISUALIZATIONS_SHOPS",
  "OPENAI_API_KEY",
];
const previousEnvironment = Object.fromEntries(
  names.map((name) => [name, process.env[name]]),
);
const shop = "hd-dev-single.myshopify.com";
const origin = "https://shopify-single-dev.hdecom.com";
const productPath = "/products/test-roman-blind";
const references = [
  {
    url: `${origin}/cdn/shop/files/blind.jpg`,
    role: "installation",
    alt: "Test blind",
  },
];
let dbFixture, mediaFixture, database, api, rawPhoto, calls;
const load = () => {
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports;
};
const errorStatus = (status) => (error) => error.status === status;
const gate = () => {
  let resolve;
  const promise = new Promise((callback) => {
    resolve = callback;
  });
  return { promise, resolve };
};
function pauseReferences() {
  const preparing = gate(), release = gate();
  const references = global.__romanImageTest.references;
  global.__romanImageTest.references = async (...args) => {
    preparing.resolve();
    await release.promise;
    return references(...args);
  };
  return { preparing: preparing.promise, release: release.resolve };
}
function holdDispatchFence(resource, beforeCommit) {
  const locked = gate(), release = gate();
  const done = database.$transaction(async (tx) => {
    const [lock] = await tx.$queryRaw`
      DECLARE @result INT;
      EXEC @result = sys.sp_getapplock
        @Resource = ${resource}, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
      SELECT @result AS [result];
    `;
    assert.equal(lock.result, 0);
    locked.resolve();
    await release.promise;
    await beforeCommit?.(tx);
  }, { timeout: 10_000 });
  return {
    locked: Promise.race([locked.promise, done.then(() => assert.fail("Expected a held SQL lock"))]),
    release: release.resolve,
    done,
  };
}
async function openImageSpend(conversationId) {
  for (let n = 0; n < 150; n++) {
    const hold = await database.providerSpendReservation.findFirst({
      where: { conversationId, kind: "image", chargedUsd: null },
    });
    if (hold) return hold;
    await pause(10);
  }
  throw new Error("Preview spend was not held before the media fence.");
}
async function settled(jobId) {
  for (let n = 0; n < 300; n++) {
    const job = await database.visualizationJob.findUniqueOrThrow({
      where: { id: jobId },
    });
    if (
      ![
        "awaiting_product",
        "preparing_assets",
        "generating",
        "saving",
      ].includes(job.status)
    ) {
      // Let task-owned cleanup finish before resetting fixture state.
      await pause(25);
      return job;
    }
    await pause(10);
  }
  throw new Error("Image task did not settle");
}
function receipt(input, outcome = "succeeded", temporaryFailure = false) {
  return {
    model: input.model,
    outcome,
    providerRequestId: "provider-test-request",
    httpStatus: outcome === "succeeded" ? 200 : 503,
    errorCode: outcome === "succeeded" ? null : "server_is_overloaded",
    usage:
      outcome === "succeeded"
        ? {
            textInputTokens: 100,
            textCachedInputTokens: 0,
            imageInputTokens: 200,
            imageCachedInputTokens: 0,
            imageOutputTokens: 1000,
          }
        : {
            textInputTokens: null,
            textCachedInputTokens: null,
            imageInputTokens: null,
            imageCachedInputTokens: null,
            imageOutputTokens: null,
          },
    usageValid: true,
    usageEvidenceJson: "{}",
    temporaryFailure,
    retryAfterSeconds: null,
  };
}
async function success(input, options) {
  assert.equal(options.apiKey, "test-main-key", "generation uses the shared server-only OpenAI key");
  calls.push(input);
  const physical = receipt(input);
  await input.onReceipt(physical);
  const bytes = await sharp({
    create: {
      width: input.room.width,
      height: input.room.height,
      channels: 3,
      background: "#d7c3ad",
    },
  })
    .jpeg()
    .toBuffer();
  return {
    receipt: physical,
    image: {
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      width: input.room.width,
      height: input.room.height,
    },
    imageErrorCode: null,
  };
}
async function fixture(pageKind = "navigation") {
  const installation = { id: `offline_${shop}`, shop, state: "test", accessToken: "test-install-token", scope: "write_app_proxy" };
  await database.session.upsert({ where: { id: installation.id }, create: installation, update: {} });
  const owner = await database.galleryOwner.create({
    data: {
      id: randomUUID(),
      shop,
      origin,
      tokenHash: randomBytes(32).toString("hex"),
    },
  });
  const romanProfileId = await createTestShopperProfile(database, shop, origin);
  const conversation = await database.conversation.create({
    data: {
      id: randomUUID(),
      shop,
      origin,
      credentialHash: randomBytes(32).toString("hex"),
      credentialExpiresAt: new Date(Date.now() + 3_600_000),
      galleryOwnerId: owner.id,
      romanProfileId,
      nextSequence: 1,
    },
  });
  await database.conversationMessage.create({
    data: {
      id: randomUUID(),
      conversationId: conversation.id,
      requestId: randomUUID(),
      sequence: 0,
      role: "context",
      status: "complete",
      partsJson: JSON.stringify([
        {
          type: pageKind,
          version: 1,
          ...(pageKind === "navigation"
            ? { invocationId: randomUUID() }
            : { occurredAt: new Date().toISOString() }),
          path: productPath,
          title: "Test Roman Blind",
        },
      ]),
    },
  });
  const upload = {
    requestId: randomUUID(),
    title: "Kitchen",
    consent: true,
    bytes: rawPhoto,
    contentType: "image/jpeg",
  };
  const photo = await api.saveWindow(owner, conversation.id, upload);
  const input = {
    requestId: randomUUID(),
    windowId: photo.id,
    productPath,
  };
  return { owner, conversation, photo, upload, input };
}
async function prepare(fixture, overrides = {}) {
  const job = await api.startVisualization(
    fixture.owner,
    fixture.conversation.id,
    fixture.input,
  );
  const { claim } = await api.claimPreparation(
    fixture.owner.id,
    job.id,
    randomUUID(),
  );
  assert.ok(claim);
  await api.completePreparation(fixture.owner, job.id, claim.token, {
    productPath,
    references,
    ...overrides,
  });
  return job;
}

async function failPreparation(f, input = f.input) {
  const job = await api.startVisualization(f.owner, f.conversation.id, input);
  const { claim } = await api.claimPreparation(f.owner.id, job.id, randomUUID());
  assert.ok(claim);
  const failed = await api.completePreparation(
    f.owner, job.id, claim.token, undefined, "Fixture product images could not be prepared.",
  );
  assert.equal(failed.status, "failed");
  return failed;
}

before(async () => {
  dbFixture = await createTestDatabase();
  const databaseUrl = dbFixture.url;
  database = new PrismaClient({
    datasourceUrl: databaseUrl,
  });
  global.prismaGlobal = database;
  Object.assign(process.env, {
    SHOPIFY_API_KEY: "test-shopify-api-key",
    SHOPIFY_API_SECRET: "test-shopify-api-secret",
    SHOPIFY_APP_URL: "https://roman.example.test",
    SCOPES: "write_app_proxy",
    ROMAN_VISUALIZATIONS_ENABLED: "true",
    ROMAN_VISUALIZATIONS_SHOPS: "",
    OPENAI_API_KEY: "test-main-key",
  });
  rawPhoto = await sharp({
    create: { width: 32, height: 24, channels: 3, background: "#cab79d" },
  })
    .jpeg()
    .toBuffer();
});
beforeEach(async () => {
  await database.providerSpendReservation.deleteMany();
  await database.shopifyInstallationState.deleteMany();
  await database.imageGenerationAttempt.deleteMany();
  await database.visualizationJob.deleteMany();
  await database.windowPhoto.deleteMany();
  await database.conversation.deleteMany();
  await database.galleryOwner.deleteMany();
  await database.session.deleteMany();
  mediaFixture = await createTestMedia();
  Object.assign(process.env, mediaFixture.env);
  process.env.ROMAN_VISUALIZATIONS_ENABLED = "true";
  process.env.ROMAN_VISUALIZATIONS_SHOPS = "";
  calls = [];
  global.__romanImageTest = {
    references: async (refs) =>
      refs.map((ref) => ({
        ...ref,
        image: {
          bytes: rawPhoto,
          width: 32,
          height: 24,
          sha256: createHash("sha256").update(rawPhoto).digest("hex"),
        },
      })),
    provider: success,
  };
  api = load();
  await api.recoverImageJobs();
});
afterEach(async () => {
  await mediaFixture?.dispose();
  mediaFixture = undefined;
});
after(async () => {
  await database?.$disconnect();
  await dbFixture?.dispose();
  global.prismaGlobal = previousGlobal;
  global.__romanImageTest = previousRemote;
  for (const [name, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("preview admission allows 50 active jobs across Galleries and one per Gallery", async () => {
  const first = await fixture();
  const firstJob = await api.startVisualization(first.owner, first.conversation.id, first.input);
  assert.equal(firstJob.status, "awaiting_product");
  await assert.rejects(
    api.startVisualization(first.owner, first.conversation.id, {
      ...first.input,
      requestId: randomUUID(),
    }),
    errorStatus(429),
  );

  for (let index = 1; index < 49; index++) {
    const next = await fixture();
    await api.startVisualization(next.owner, next.conversation.id, next.input);
  }
  const contenders = [await fixture(), await fixture()];
  const outcomes = await Promise.allSettled(
    contenders.map(({ owner, conversation, input }) =>
      api.startVisualization(owner, conversation.id, input),
    ),
  );
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  const [rejection] = outcomes.filter((outcome) => outcome.status === "rejected");
  assert.equal(rejection.reason.status, 429);
  assert.equal(await database.visualizationJob.count({ where: { status: "awaiting_product" } }), 50);
  assert.equal(calls.length, 0);
});

test("spend above the session threshold blocks new Gallery work but not an admitted job's fallback", async () => {
  const f = await fixture();
  global.__romanImageTest.provider = async (input, options) => {
    if (input.model !== "gpt-image-2.6-sunburst") return success(input, options);
    calls.push(input);
    const physical = receipt(input, "failed", true);
    // Retain actual provider usage even when the primary failed before returning an image.
    physical.usage = { ...receipt(input).usage, imageOutputTokens: 1_000_000 };
    await input.onReceipt(physical);
    return { receipt: physical, image: null, imageErrorCode: null };
  };
  const job = await prepare(f);
  const completed = await settled(job.id);
  const notice = "Please come back later to continue using Roman.";
  assert.equal(completed.status, "completed");
  assert.equal(completed.reservedBytes, 0);
  assert.equal(calls.length, 2);
  assert.equal(await database.imageGenerationAttempt.count({ where: { jobId: job.id } }), 2);
  assert.equal((await api.startVisualization(f.owner, f.conversation.id, f.input)).id, job.id);
  assert.equal((await api.saveWindow(f.owner, f.conversation.id, f.upload)).id, f.photo.id);
  const capped = (error) => error.status === 429 && error.message === notice;
  await assert.rejects(api.startVisualization(f.owner, f.conversation.id, { ...f.input, requestId: randomUUID() }), capped);
  await assert.rejects(api.startVisualization(f.owner, f.conversation.id, { retryJobId: job.id, requestId: randomUUID() }), capped);
  await assert.rejects(api.saveWindow(f.owner, f.conversation.id, { ...f.upload, requestId: randomUUID() }), capped);
  assert.equal(await database.visualizationJob.count(), 1);
  assert.equal(await database.windowPhoto.count(), 1);
});

test("storage quota sums account for more than 2 GiB across Galleries", async () => {
  const caller = await fixture();
  const occupied = await fixture();
  const original = await database.windowPhoto.findUniqueOrThrow({ where: { id: occupied.photo.id } });
  // Synthetic accounting rows use large byte totals to reach the service cap
  // without allocating files or making thousands of normally sized uploads.
  const addStoredBytes = (count) => database.windowPhoto.createMany({
    data: Array.from({ length: count }, () => {
      const id = randomUUID();
      return { ...original, id, requestId: id, assetKey: `${id}.jpg`, bytes: 500 * 1024 * 1024 };
    }),
  });

  await addStoredBytes(5);
  await database.$transaction((tx) => api.galleryCapacity(tx, caller.owner, 1));

  await addStoredBytes(36);
  await assert.rejects(
    database.$transaction((tx) => api.galleryCapacity(tx, caller.owner, 1)),
    errorStatus(429),
  );
});

test("saved photo title searches stay case-insensitive without matching another owner's photos", async () => {
  const caller = await fixture();
  await fixture();
  const matches = await database.windowPhoto.findMany({ where: {
    ownerId: caller.owner.id,
    title: { contains: "kitchen" },
  }, select: { id: true } });
  assert.deepEqual(matches, [{ id: caller.photo.id }]);
});

test("window consent, owner isolation, idempotency, rename revisions and End Chat durability", async () => {
  const f = await fixture();
  const other = await fixture();
  await assert.rejects(
    api.saveWindow(f.owner, f.conversation.id, {
      ...f.upload,
      requestId: randomUUID(),
      consent: false,
    }),
    errorStatus(400),
  );
  assert.deepEqual(
    await api.saveWindow(f.owner, f.conversation.id, f.upload),
    f.photo,
  );
  await assert.rejects(
    api.saveWindow(f.owner, f.conversation.id, {
      ...f.upload,
      title: "Changed",
    }),
    errorStatus(409),
  );
  await assert.rejects(
    api.saveWindow(other.owner, f.conversation.id, {
      ...f.upload,
      requestId: randomUUID(),
    }),
    errorStatus(409),
  );
  await assert.rejects(
    api.readGalleryAsset(other.owner.id, "window", f.photo.id),
    errorStatus(404),
  );
  await assert.rejects(
    api.renameWindow(other.owner.id, f.photo.id, "Renamed", 1),
    errorStatus(404),
  );
  await assert.rejects(
    api.renameWindow(f.owner.id, f.photo.id, "Renamed", 2),
    errorStatus(409),
  );
  const renamed = await api.renameWindow(
    f.owner.id,
    f.photo.id,
    "Kitchen window",
    1,
  );
  assert.equal(renamed.revision, 2);
  assert.equal(
    (
      await database.conversationMessage.findMany({
        where: {
          conversationId: f.conversation.id,
          partsJson: { contains: '"kind":"renamed"' },
        },
      })
    ).length,
    1,
  );
  await database.conversation.update({
    where: { id: f.conversation.id },
    data: { status: "ended", selectedWindowPhotoId: null },
  });
  assert.equal(
    (await api.gallerySnapshot(f.owner.id)).windows[0].title,
    "Kitchen window",
  );
  assert.ok(
    (await api.readGalleryAsset(f.owner.id, "window", f.photo.id)).bytes
      .length > 0,
  );
  await assert.rejects(
    api.saveWindow(f.owner, f.conversation.id, {
      ...f.upload,
      requestId: randomUUID(),
    }),
    errorStatus(409),
  );
});

test("the stored JPEG matches its SQL metadata and is not anonymously downloadable", async () => {
  const f = await fixture();
  const stored = await database.windowPhoto.findUniqueOrThrow({ where: { id: f.photo.id } });
  const blob = mediaFixture.container.getBlobClient(stored.assetKey);
  const properties = await blob.getProperties();
  assert.equal(properties.contentType, "image/jpeg");
  assert.equal(properties.contentLength, stored.bytes);
  const { bytes } = await api.readGalleryAsset(f.owner.id, "window", f.photo.id);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), stored.sha256);

  const anonymous = await fetch(blob.url, { signal: AbortSignal.timeout(5000) });
  await anonymous.body?.cancel();
  assert.ok([403, 404].includes(anonymous.status));
});

test("selecting an already uploaded window does not duplicate its chat card", async () => {
  const f = await fixture();
  const countCards = (conversationId) => database.conversationMessage.count({
    where: { conversationId, partsJson: { contains: '"kind":"window"' } },
  });
  const initial = await database.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
  assert.equal(initial.selectedWindowPhotoId, f.photo.id);
  assert.equal(await countCards(f.conversation.id), 1);
  assert.deepEqual(await api.selectWindow(f.owner.id, f.conversation.id, f.photo.id), f.photo);
  assert.deepEqual(await api.selectWindow(f.owner.id, f.conversation.id, f.photo.id), f.photo);
  const selected = await database.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
  assert.equal(await countCards(f.conversation.id), 1);
  assert.equal(selected.revision, initial.revision);
  assert.equal(selected.nextSequence, initial.nextSequence);
  await assert.rejects(api.selectWindow(randomUUID(), f.conversation.id, f.photo.id), errorStatus(404));
  await database.conversation.update({ where: { id: f.conversation.id }, data: { status: "ended" } });
  await assert.rejects(api.selectWindow(f.owner.id, f.conversation.id, f.photo.id), errorStatus(409));
  const next = await database.conversation.create({ data: {
    id: randomUUID(), shop, origin, credentialHash: randomBytes(32).toString("hex"),
    credentialExpiresAt: new Date(Date.now() + 3_600_000), galleryOwnerId: f.owner.id,
  } });
  await api.selectWindow(f.owner.id, next.id, f.photo.id);
  await api.selectWindow(f.owner.id, next.id, f.photo.id);
  assert.equal(await countCards(next.id), 1);
});

test("spoken or typed photo choices require a current unique name and record one effect without a second customer intent", async () => {
  const f = await fixture();
  const duplicate = await api.saveWindow(f.owner, f.conversation.id, {
    ...f.upload, title: f.photo.title.toLowerCase(), requestId: randomUUID(),
  });
  const selectNamed = () => api.selectWindow(f.owner.id, f.conversation.id, f.photo.id, f.photo.title);
  const events = () => database.conversationMessage.findMany({
    where: { conversationId: f.conversation.id, partsJson: { contains: '"kind":"window"' } },
    orderBy: { sequence: "asc" },
  });
  const selected = async () => (await database.conversation.findUniqueOrThrow({
    where: { id: f.conversation.id },
  })).selectedWindowPhotoId;
  await assert.rejects(selectNamed(), /Several saved photos/);
  assert.equal(await selected(), duplicate.id);
  assert.equal((await events()).length, 2);
  await api.renameWindow(f.owner.id, duplicate.id, "Alcove", duplicate.revision);
  await assert.rejects(api.selectWindow(f.owner.id, f.conversation.id, duplicate.id, duplicate.title), /name changed/);
  await selectNamed();
  await selectNamed();
  assert.equal(await selected(), f.photo.id);
  const cards = await events();
  assert.equal(cards.length, 3);
  assert.deepEqual(JSON.parse(cards.at(-1).partsJson), [{
    type: "media", version: 1, kind: "window", windowId: f.photo.id, title: f.photo.title, customerIntent: false,
  }]);
  assert.equal(await database.visualizationJob.count({ where: { conversationId: f.conversation.id } }), 0);
});

test("Gallery renames update the canonical title and one bounded notification without revising other chats", async () => {
  const f = await fixture();
  const other = await database.conversation.create({ data: {
    id: randomUUID(), shop, origin, credentialHash: randomBytes(32).toString("hex"),
    credentialExpiresAt: new Date(Date.now() + 3_600_000), galleryOwnerId: f.owner.id,
    selectedWindowPhotoId: f.photo.id,
  } });
  const first = await api.renameWindow(f.owner.id, f.photo.id, "Kitchen bay", f.photo.revision);
  assert.equal((await api.getCurrentContext(other.id)).current.selectedWindow.title, "Kitchen bay");
  assert.equal((await database.conversation.findUniqueOrThrow({ where: { id: other.id } })).revision, other.revision);
  assert.equal(await database.conversationMessage.count({ where: { conversationId: other.id } }), 0);
  assert.deepEqual(await api.renameWindow(f.owner.id, f.photo.id, first.title, first.revision), first);
  await assert.rejects(api.renameWindow(f.owner.id, f.photo.id, "Breakfast room", first.revision), errorStatus(429));
  await database.$executeRaw`UPDATE [dbo].[WindowPhoto] SET [updatedAt] = DATEADD(second, -3, SYSUTCDATETIME()) WHERE [id] = ${f.photo.id}`;
  const second = await api.renameWindow(f.owner.id, f.photo.id, "Breakfast room", first.revision);
  const notices = await database.conversationMessage.findMany({ where: {
    conversationId: f.conversation.id, partsJson: { contains: '"kind":"renamed"' },
  } });
  assert.equal(notices.length, 1);
  assert.equal(JSON.parse(notices[0].partsJson)[0].title, second.title);
  assert.equal((await api.getCurrentContext(other.id)).current.selectedWindow.title, second.title);
});

test("generation needs an actively selected blind, admission is idempotent, and claims expire atomically", async () => {
  const f = await fixture("page_view");
  await assert.rejects(
    api.startVisualization(f.owner, f.conversation.id, f.input),
    errorStatus(409),
  );
  await database.conversationMessage.updateMany({
    where: { conversationId: f.conversation.id, sequence: 0 },
    data: {
      partsJson: JSON.stringify([
        {
          type: "navigation",
          version: 1,
          invocationId: randomUUID(),
          path: productPath,
          title: "Test Roman Blind",
        },
      ]),
    },
  });
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  assert.equal(
    (await api.startVisualization(f.owner, f.conversation.id, f.input)).id,
    job.id,
  );
  await assert.rejects(api.startVisualization(f.owner, f.conversation.id, {
    ...f.input, targetDescription: "A different opening",
  }), errorStatus(409));
  assert.equal(await database.visualizationJob.count(), 1);
  assert.equal(
    await database.conversationMessage.count({ where: { id: job.id } }),
    1,
  );
  const accepted = await database.conversationMessage.findUniqueOrThrow({where: {id: job.id}});
  assert.deepEqual(JSON.parse(accepted.partsJson), [{
    type: "media", version: 1, kind: "visualization", jobId: job.id, customerIntent: true,
    continuationRequestId: f.input.requestId,
  }], "the accepted card carries the exact idempotent request provenance, unchanged by retries");
  assert.equal(calls.length, 0);
  const firstClient = randomUUID();
  const { claim } = await api.claimPreparation(f.owner.id, job.id, firstClient);
  assert.ok(claim);
  assert.equal(
    (await api.claimPreparation(f.owner.id, job.id, randomUUID())).claim,
    null,
  );
  await database.visualizationJob.update({
    where: { id: job.id },
    data: { claimExpiresAt: new Date(Date.now() - 1) },
  });
  await assert.rejects(
    api.completePreparation(f.owner, job.id, claim.token, {
      productPath,
      references,
    }),
    errorStatus(409),
  );
  assert.equal(calls.length, 0);
});

test("Gallery reads report preparation expiry without sweeping writes and allow a retry at the deadline", async () => {
  const f = await fixture();
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  const { claim } = await api.claimPreparation(f.owner.id, job.id, randomUUID());
  assert.ok(claim);
  await database.visualizationJob.update({
    where: { id: job.id }, data: { deadlineAt: new Date(Date.now() - 1) },
  });

  const gallery = await api.gallerySnapshot(f.owner.id);
  const expired = gallery.visualizations.find(({ id }) => id === job.id);
  assert.equal(expired.status, "failed");
  assert.equal(expired.error, "Product preparation timed out. Please try again.");
  assert.equal((await database.visualizationJob.findUniqueOrThrow({ where: { id: job.id } })).status, "awaiting_product");
  assert.equal((await api.claimPreparation(f.owner.id, job.id, randomUUID())).claim, null);
  assert.equal((await api.completePreparation(f.owner, job.id, claim.token, { productPath, references })).status, "failed");

  const retry = await api.startVisualization(f.owner, f.conversation.id, { requestId: randomUUID(), retryJobId: job.id });
  assert.equal(retry.status, "awaiting_product");
  const original = await database.visualizationJob.findUniqueOrThrow({ where: { id: job.id } });
  assert.equal(original.status, "failed");
  assert.equal(original.reservedBytes, 0);
  assert.equal(calls.length, 0);
});

test("retry admits one new preview for the failed job's blind and opening without changing the current selections", async () => {
  const f = await fixture();
  const targetDescription = "Replace the blind in the left opening.";
  const failed = await failPreparation(f, { ...f.input, targetDescription });
  const otherPhoto = await api.saveWindow(f.owner, f.conversation.id, {
    ...f.upload, requestId: randomUUID(), title: "Alcove",
  });
  const otherProduct = { path: "/products/other-blind", title: "Other Blind" };
  await database.$transaction(async (tx) => {
    const chat = await tx.conversation.update({
      where: { id: f.conversation.id }, data: { nextSequence: { increment: 1 } },
    });
    await tx.conversationMessage.create({ data: {
      id: randomUUID(), requestId: randomUUID(), conversationId: chat.id,
      sequence: chat.nextSequence - 1, status: "complete", role: "context",
      partsJson: JSON.stringify([{
        type: "navigation", version: 1, invocationId: randomUUID(), ...otherProduct,
      }]),
    } });
  });
  const selectedProduct = async () => (await api.getCurrentContext(f.conversation.id)).current.activeProduct;
  assert.deepEqual(await selectedProduct(), otherProduct);

  const input = { requestId: randomUUID(), retryJobId: failed.id };
  const retried = await api.startVisualization(f.owner, f.conversation.id, input);
  assert.notEqual(retried.id, failed.id);
  assert.equal(retried.status, "awaiting_product");
  assert.equal(retried.windowId, f.photo.id);
  assert.equal(retried.productPath, failed.productPath);
  assert.equal(retried.productTitle, failed.productTitle);
  const stored = await database.visualizationJob.findUniqueOrThrow({ where: { id: retried.id } });
  assert.equal(stored.targetDescription, targetDescription);
  assert.equal(stored.conversationId, f.conversation.id);
  assert.equal((await api.ownedJob(f.owner.id, failed.id)).status, "failed");
  assert.equal((await database.conversation.findUniqueOrThrow({
    where: { id: f.conversation.id },
  })).selectedWindowPhotoId, otherPhoto.id);
  assert.deepEqual(await selectedProduct(), otherProduct);

  assert.deepEqual(await api.startVisualization(f.owner, f.conversation.id, input), retried);
  await assert.rejects(api.startVisualization(f.owner, f.conversation.id, {
    requestId: input.requestId, retryJobId: retried.id,
  }), errorStatus(409));
  await assert.rejects(api.startVisualization(f.owner, f.conversation.id, {
    ...f.input, requestId: input.requestId,
  }), errorStatus(409));
  const { claim } = await api.claimPreparation(f.owner.id, retried.id, randomUUID());
  assert.equal(claim?.productPath, failed.productPath);
  assert.equal(await database.visualizationJob.count(), 2);
  assert.equal(await database.conversationMessage.count({ where: { id: retried.id } }), 1);
  assert.equal(calls.length, 0);
});

test("retry requires the original active chat, a failed job, and its live consented upload", async () => {
  const f = await fixture();
  const failed = await failPreparation(f);
  const retry = (owner = f.owner, conversationId = f.conversation.id) =>
    api.startVisualization(owner, conversationId, { requestId: randomUUID(), retryJobId: failed.id });
  const sameOwnerChat = await database.conversation.create({ data: {
    id: randomUUID(), shop, origin, galleryOwnerId: f.owner.id,
    romanProfileId: f.conversation.romanProfileId,
    credentialHash: randomBytes(32).toString("hex"), credentialExpiresAt: f.conversation.credentialExpiresAt,
  } });
  await assert.rejects(retry(f.owner, sameOwnerChat.id), errorStatus(409));
  const unrelated = await fixture();
  await assert.rejects(retry(unrelated.owner, unrelated.conversation.id), errorStatus(409));

  await database.visualizationJob.update({ where: { id: failed.id }, data: { status: "unknown" } });
  await assert.rejects(retry(), errorStatus(409));
  await database.visualizationJob.update({ where: { id: failed.id }, data: { status: "failed" } });
  await database.conversation.update({ where: { id: f.conversation.id }, data: { status: "ended" } });
  await assert.rejects(retry(), errorStatus(409));
  await database.conversation.update({ where: { id: f.conversation.id }, data: { status: "active" } });

  const source = await database.windowPhoto.findUniqueOrThrow({ where: { id: f.photo.id } });
  await database.windowPhoto.update({ where: { id: source.id }, data: { consentVersion: "fixture-unsupported" } });
  await assert.rejects(retry(), errorStatus(409));
  await database.windowPhoto.update({ where: { id: source.id }, data: { consentVersion: source.consentVersion } });
  await api.deleteWindow(f.owner.id, source.id);
  await assert.rejects(retry(), errorStatus(404));
  assert.equal(await database.visualizationJob.count(), 1);
  assert.equal(calls.length, 0);
});

test("uploads and previews replay requests recorded with the retired cleanup choice", async () => {
  const f = await fixture();
  const upload = {...f.upload, requestId: randomUUID()};
  const photo = await api.saveWindow(f.owner, f.conversation.id, upload);
  const saved = await database.windowPhoto.findUniqueOrThrow({where: {id: photo.id}});
  const input = {...f.input, windowId: photo.id};
  const job = await api.startVisualization(f.owner, f.conversation.id, input);

  for (const cleanup of [false, true]) {
    const historicalUploadHash = api.requestHash({
      title: upload.title, cleanup,
      sha256: createHash("sha256").update(upload.bytes).digest("hex"),
      consent: saved.consentVersion,
    });
    await database.windowPhoto.update({where: {id: photo.id}, data: {requestHash: historicalUploadHash}});
    assert.equal((await api.saveWindow(f.owner, f.conversation.id, upload)).id, photo.id);

    const historicalJobHash = api.requestHash({
      windowId: photo.id, productPath: input.productPath, cleanup, targetDescription: null,
    });
    await database.visualizationJob.update({where: {id: job.id}, data: {requestHash: historicalJobHash}});
    assert.equal((await api.startVisualization(f.owner, f.conversation.id, input)).id, job.id);
  }
  await assert.rejects(api.saveWindow(f.owner, f.conversation.id, {...upload, title: "Different room"}), errorStatus(409));
  await assert.rejects(api.startVisualization(f.owner, f.conversation.id, {...input, targetDescription: "Different window"}), errorStatus(409));
  assert.equal(await database.visualizationJob.count(), 1);
  assert.equal(calls.length, 0, "a replay never dispatches another image request");
});

test("independent upload and preview deletion preserve the immutable result and its original until the preview is removed", async () => {
  const f = await fixture();
  const job = await prepare(f);
  const completed = await settled(job.id);
  assert.equal(completed.status, "completed");
  assert.equal(calls.length, 1);
  assert.equal(completed.resultKey, `${job.id}.jpg`);
  assert.equal(completed.reservedBytes, 0);
  const attempts = await database.imageGenerationAttempt.findMany();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "succeeded");
  assert.equal(attempts[0].imageOutputTokens, 1000);
  assert.ok(attempts[0].costUsd > 0);
  assert.equal(attempts[0].costEvidence, "reported");
  assert.ok(JSON.parse(attempts[0].rateSnapshotJson).id);
  const result = await api.readGalleryAsset(f.owner.id, "result", job.id);
  assert.equal(result.bytes.length, completed.resultBytes);
  assert.equal(
    (await api.startVisualization(f.owner, f.conversation.id, f.input)).id,
    job.id,
  );
  assert.equal(
    (await api.completePreparation(f.owner, job.id, "expired-token")).status,
    "completed",
  );
  assert.equal(calls.length, 1);
  const original = await api.readGalleryAsset(f.owner.id, "window", f.photo.id);
  await api.deleteWindow(f.owner.id, f.photo.id);
  const gallery = await api.gallerySnapshot(f.owner.id);
  assert.deepEqual(gallery.liveWindowIds, []);
  assert.deepEqual(gallery.liveVisualizationIds, [job.id]);
  assert.equal(gallery.visualizations[0].resultAvailable, true);
  await assert.rejects(api.readGalleryAsset(f.owner.id, "window", f.photo.id), errorStatus(404));
  await assert.rejects(api.selectWindow(f.owner.id, f.conversation.id, f.photo.id), errorStatus(404));
  await assert.rejects(
    api.startVisualization(f.owner, f.conversation.id, { ...f.input, requestId: randomUUID() }),
    errorStatus(404),
  );
  assert.deepEqual(await api.readGalleryAsset(f.owner.id, "before", job.id), original);
  assert.deepEqual(await api.readGalleryAsset(f.owner.id, "result", job.id), result);
  assert.deepEqual(await api.readAdminAsset(shop, f.conversation.id, "before", job.id), original);
  await assert.rejects(api.readGalleryAsset(randomUUID(), "before", job.id), errorStatus(404));
  assert.equal(
    (await database.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } })).selectedWindowPhotoId,
    null,
  );
  assert.equal(
    (await database.windowPhoto.findUniqueOrThrow({ where: { id: f.photo.id } })).bytes,
    original.bytes.length,
  );

  await api.deleteVisualization(f.owner.id, job.id);
  await assert.rejects(
    api.readGalleryAsset(f.owner.id, "result", job.id),
    errorStatus(404),
  );
  await assert.rejects(api.readGalleryAsset(f.owner.id, "before", job.id), errorStatus(404));
  assert.equal(
    (
      await database.windowPhoto.findUniqueOrThrow({
        where: { id: f.photo.id },
      })
    ).bytes,
    0,
  );
  assert.equal(
    (
      await database.visualizationJob.findUniqueOrThrow({
        where: { id: job.id },
      })
    ).resultBytes,
    0,
  );
  assert.equal(await database.imageGenerationAttempt.count(), 1);
});

test("eligible primary failure keeps one job and two physical receipts, ambiguous connection failures do not retry", async () => {
  const f = await fixture();
  global.__romanImageTest.provider = async (input, options) => {
    if (input.model === "gpt-image-2.6-sunburst") {
      calls.push(input);
      const physical = receipt(input, "unknown", true);
      physical.httpStatus = 500;
      physical.errorCode = "provider_http_500";
      await input.onReceipt(physical);
      return { receipt: physical, image: null, imageErrorCode: null };
    }
    return success(input, options);
  };
  const job = await prepare(f);
  assert.equal((await settled(job.id)).status, "completed");
  assert.deepEqual(
    calls.map((call) => call.model),
    ["gpt-image-2.6-sunburst", "gpt-image-2.5-sunburst"],
  );
  assert.equal(await database.visualizationJob.count(), 1);
  assert.equal(await database.imageGenerationAttempt.count(), 2);
  const attempts = await database.imageGenerationAttempt.findMany({
    where: { jobId: job.id },
    orderBy: { ordinal: "asc" },
  });
  assert.equal(attempts[0].errorCode, "provider_http_500");
  assert.equal(attempts[0].costEvidence, "unknown");
  assert.equal(attempts[0].status, "unknown");
  assert.equal(attempts[1].costEvidence, "reported");
  assert.equal(calls[0].primaryResponseHeadersMs, 45_000);
  assert.equal(calls[0].room.sha256, calls[1].room.sha256);
  assert.notEqual(calls[0].requestId, calls[1].requestId);
  global.__romanImageTest.provider = async (input) => {
    calls.push(input);
    const physical = receipt(input, "unknown", false);
    await input.onReceipt(physical);
    return { receipt: physical, image: null, imageErrorCode: null };
  };
  f.input.requestId = randomUUID();
  const uncertain = await prepare(f);
  assert.equal((await settled(uncertain.id)).status, "unknown");
  assert.equal(calls.length, 3);
});

test("unpriced primary work is accounted for without blocking the admitted job's fallback", async () => {
  const f = await fixture();
  const where = { id: 1 };
  const settings = await database.romanQuotaSettings.findUniqueOrThrow({ where });
  await database.romanQuotaSettings.update({ where, data: { sessionSpendUsd: 2 } });
  try {
    global.__romanImageTest.provider = async (input) => {
      calls.push(input);
      const physical = receipt(input, "unknown", true);
      physical.httpStatus = 500;
      physical.errorCode = "provider_http_500";
      await input.onReceipt(physical);
      return { receipt: physical, image: null, imageErrorCode: null };
    };
    const job = await prepare(f);
    const final = await settled(job.id);
    assert.equal(final.status, "failed");
    assert.match(final.error, /Your preview could not finish/);
    assert.equal(calls.length, 2);
    const accounting = await database.providerSpendReservation.findMany({ where: { id: { in: calls.map(call => call.requestId) } } });
    assert.equal(accounting.length, 2);
    for (const entry of accounting) {
      assert.ok(Number(entry.chargedUsd) > 0);
      assert.equal(Number(entry.chargedUsd), Number(entry.reservedUsd));
    }
    assert.equal(await database.imageGenerationAttempt.count({ where: { jobId: job.id, costEvidence: "unknown" } }), 2);
    await assert.rejects(api.startVisualization(f.owner, f.conversation.id, { ...f.input, requestId: randomUUID() }), { status: 429 });
  } finally {
    await database.romanQuotaSettings.update({ where, data: { sessionSpendUsd: settings.sessionSpendUsd } });
  }
});

test("fallback needs enough time for another paid attempt at dispatch", async () => {
  const f = await fixture();
  global.__romanImageTest.provider = async (input) => {
    calls.push(input);
    const physical = receipt(input, "unknown", true);
    await input.onReceipt(physical);
    await database.visualizationJob.updateMany({
      where: { ownerId: f.owner.id },
      data: { deadlineAt: new Date(Date.now() + 29_000) },
    });
    return { receipt: physical, image: null, imageErrorCode: null };
  };
  const job = await prepare(f);
  assert.equal((await settled(job.id)).status, "failed");
  assert.equal(calls.length, 1);
  assert.equal(await database.imageGenerationAttempt.count(), 1);
});

test("two temporary provider failures end the preview with two unknown billing receipts", async () => {
  const f = await fixture();
  global.__romanImageTest.provider = async (input) => {
    calls.push(input);
    const physical = receipt(input, "unknown", true);
    physical.httpStatus = 500;
    physical.errorCode = "provider_http_500";
    await input.onReceipt(physical);
    return { receipt: physical, image: null, imageErrorCode: null };
  };
  const job = await prepare(f);
  const final = await settled(job.id);
  assert.equal(final.status, "failed");
  assert.match(final.error, /Your preview could not finish/);
  assert.equal(calls.length, 2);
  assert.equal(await database.imageGenerationAttempt.count({
    where: { jobId: job.id, status: "unknown", costEvidence: "unknown" },
  }), 2);
});

test("the fallback timeout releases its job while preserving unknown billing", async (t) => {
  const f = await fixture();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => timeout(ms === 60_000 ? 5 : ms));
  global.__romanImageTest.provider = async (input) => {
    calls.push(input);
    const primary = input.model === "gpt-image-2.6-sunburst";
    const physical = receipt(input, "unknown", primary);
    if (!primary) {
      if (!input.signal.aborted) {
        await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
      }
      physical.errorCode = "provider_cancelled";
      physical.httpStatus = null;
    }
    await input.onReceipt(physical);
    return { receipt: physical, image: null, imageErrorCode: null };
  };
  const job = await prepare(f);
  assert.equal((await settled(job.id)).status, "failed");
  assert.equal(calls.length, 2);
  assert.equal(await database.imageGenerationAttempt.count({
    where: { jobId: job.id, status: "unknown", costEvidence: "unknown" },
  }), 2);
});

test("missing configured pricing rejects dispatch before creating a provider attempt", async () => {
  const f = await fixture();
  const rates = api.MODEL_PRICES.splice(0);
  try {
    const job = await prepare(f);
    assert.equal((await settled(job.id)).status, "failed");
    assert.equal(calls.length, 0);
    assert.equal(await database.imageGenerationAttempt.count(), 0);
  } finally {
    api.MODEL_PRICES.push(...rates);
  }
});

test("an accepted preview can prepare and complete after deleting its upload", async () => {
  const f = await fixture();
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  await api.deleteWindow(f.owner.id, f.photo.id);
  const pending = await api.ownedJob(f.owner.id, job.id);
  assert.equal(pending.status, "awaiting_product");
  assert.equal(pending.deletedAt, null);
  const before = await api.readGalleryAsset(f.owner.id, "before", job.id);
  const { claim } = await api.claimPreparation(f.owner.id, job.id, randomUUID());
  assert.ok(claim);
  await api.completePreparation(f.owner, job.id, claim.token, { productPath, references });
  assert.equal((await settled(job.id)).status, "completed");
  assert.deepEqual(await api.readGalleryAsset(f.owner.id, "before", job.id), before);
  assert.equal(calls.length, 1);
});

test("deleting the preview while the provider is running cannot publish late pixels or release in-flight capacity", async () => {
  const f = await fixture();
  const dispatched = gate(),
    release = gate();
  global.__romanImageTest.provider = async (input, options) => {
    const result = await success(input, options);
    dispatched.resolve();
    await release.promise;
    return result;
  };
  const job = await prepare(f);
  await dispatched.promise;
  await api.deleteVisualization(f.owner.id, job.id);
  const deleted = await database.visualizationJob.findUniqueOrThrow({
    where: { id: job.id },
  });
  assert.equal(deleted.status, "generating");
  assert.ok(deleted.reservedBytes > 0);
  await assert.rejects(
    api.readGalleryAsset(f.owner.id, "before", job.id),
    errorStatus(404),
  );
  release.resolve();
  const cancelled = await settled(job.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.reservedBytes, 0);
  assert.equal(cancelled.resultKey, null);
  assert.equal(
    (await database.imageGenerationAttempt.findFirstOrThrow()).status,
    "succeeded",
  );
  assert.equal(
    (await api.gallerySnapshot(f.owner.id)).visualizations.length,
    0,
  );
  assert.deepEqual((await api.gallerySnapshot(f.owner.id)).liveWindowIds, [f.photo.id]);
});

test("a gallery with over 500 historical attempts always includes retained comparisons in its bounded inventory", async () => {
  const f = await fixture();
  const active = await api.startVisualization(f.owner, f.conversation.id, f.input);
  const base = await database.visualizationJob.findUniqueOrThrow({ where: { id: active.id } });
  const complete = randomUUID();
  const old = new Date(base.createdAt.getTime() - 60_000);
  await database.visualizationJob.create({ data: {
    ...base, id: complete, requestId: complete, createdAt: old, status: "completed", resultKey: "completed.jpg", reservedBytes: 0,
  } });
  await database.visualizationJob.createMany({ data: Array.from({ length: 501 }, (_, index) => {
    const id = randomUUID();
    return { ...base, id, requestId: id, createdAt: new Date(base.createdAt.getTime() + index + 1),
      status: index % 2 ? "failed" : "unknown", reservedBytes: 0 };
  }) });
  const snapshot = await api.gallerySnapshot(f.owner.id);
  assert.equal(snapshot.visualizationInventoryComplete, false);
  assert.equal(snapshot.liveVisualizationIds.length, 500);
  assert.ok(snapshot.liveVisualizationIds.includes(active.id));
  assert.ok(snapshot.liveVisualizationIds.includes(complete));
  assert.equal(snapshot.visualizations.length, 24);
});

test("selected-product previews include older results and exclude other owners, products and unavailable images", async () => {
  const f = await fixture();
  const base = await api.startVisualization(f.owner, f.conversation.id, f.input);
  const original = await database.visualizationJob.findUniqueOrThrow({ where: { id: base.id } });
  const clone = (overrides = {}) => {
    const id = randomUUID();
    return database.visualizationJob.create({ data: {
      ...original, id, requestId: id, status: "completed", resultKey: `${id}.jpg`,
      createdAt: new Date(), ...overrides,
    } });
  };
  const older = await clone({ createdAt: new Date(Date.now() - 2 * 86_400_000) });
  await clone({ createdAt: new Date(Date.now() - 91 * 86_400_000) });
  for (let i = 0; i < 25; i++) await clone({ productPath: "/products/another-blind" });
  const newer = await clone();
  await clone({ deletedAt: new Date() });
  await clone({ status: "generating" });
  await clone({ resultKey: null });
  const otherOwner = await fixture();
  await database.visualizationJob.update({ where: { id: base.id }, data: { status: "failed" } });
  await database.visualizationJob.create({ data: {
    ...original, id: randomUUID(), ownerId: otherOwner.owner.id,
    windowId: otherOwner.photo.id, conversationId: otherOwner.conversation.id,
    requestId: randomUUID(), status: "completed", resultKey: "other-owner.jpg",
  } });
  const firstPage = await api.gallerySnapshot(f.owner.id);
  assert.ok(!firstPage.visualizations.some((job) => job.id === older.id));
  const selected = await api.productVisualizations(f.owner.id, productPath);
  assert.equal(selected.productPath, productPath);
  assert.deepEqual(selected.visualizations.map((job) => job.id), [newer.id, older.id]);
  assert.ok(selected.visualizations.every((job) => job.resultAvailable));
  assert.ok(!JSON.stringify(selected).includes("resultKey"));
  for (const invalid of [null, "https://other.example/products/test-roman-blind", "/products/test-roman-blind?x=1", "/products/" + "a".repeat(256)])
    await assert.rejects(api.productVisualizations(f.owner.id, invalid), errorStatus(400));
  await api.deleteWindow(f.owner.id, f.photo.id);
  assert.deepEqual(
    (await api.productVisualizations(f.owner.id, productPath)).visualizations.map((job) => job.id),
    [newer.id, older.id],
  );
  await api.deleteVisualization(f.owner.id, newer.id);
  assert.deepEqual(
    (await api.productVisualizations(f.owner.id, productPath)).visualizations.map((job) => job.id),
    [older.id],
  );
  assert.ok((await api.readGalleryAsset(f.owner.id, "before", older.id)).bytes.length > 0);
  assert.equal(calls.length, 0);
});

test("storage failure after a known successful receipt remains failed with the provider cost intact", async () => {
  const f = await fixture();
  const connectionString = mediaFixture.env.ROMAN_BLOB_CONNECTION_STRING;
  const unauthorized = connectionString.replace(/AccountKey=[^;]+/, "AccountKey=cm9tYW4tdGVzdC1iYWQta2V5");
  global.__romanImageTest.provider = async (input, options) => {
    const result = await success(input, options);
    process.env.ROMAN_BLOB_CONNECTION_STRING = unauthorized;
    return result;
  };
  const job = await prepare(f);
  try {
    const failed = await settled(job.id);
    assert.equal(failed.status, "failed");
    const attempt = await database.imageGenerationAttempt.findFirstOrThrow();
    assert.equal(attempt.status, "succeeded");
    assert.ok(attempt.costUsd > 0);
    assert.equal(calls.length, 1);
  } finally {
    process.env.ROMAN_BLOB_CONNECTION_STRING = connectionString;
    await api.cleanupDeletedMedia();
  }
});

test("two preview workers consume one preparation and preserve a healthy dispatch during maintenance", async () => {
  const f = await fixture();
  const peer = load();
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  const { claim } = await api.claimPreparation(f.owner.id, job.id, randomUUID());
  const dispatched = gate(), release = gate();
  global.__romanImageTest.provider = async (...args) => {
    dispatched.resolve();
    await release.promise;
    return success(...args);
  };
  try {
    const prepare = (worker) => worker.completePreparation(f.owner, job.id, claim.token, { productPath, references });
    await Promise.all([prepare(api), prepare(peer)]);
    await dispatched.promise;
    await Promise.all([api.recoverImageJobs(), peer.recoverImageJobs()]);
    assert.equal((await database.visualizationJob.findUniqueOrThrow({ where: { id: job.id } })).status, "generating");
    const attempts = await database.imageGenerationAttempt.findMany({ where: { jobId: job.id } });
    assert.deepEqual(attempts.map(({ status }) => status), ["dispatched"]);
  } finally {
    release.resolve();
  }
  assert.equal((await settled(job.id)).status, "completed");
  assert.equal(calls.length, 1);
});

test("a late provider success preserves its usage after another replica expires the job", async () => {
  const f = await fixture();
  const peer = load();
  const dispatched = gate(), release = gate(), returned = gate();
  global.__romanImageTest.provider = async (...args) => {
    dispatched.resolve();
    await release.promise;
    try {
      return await success(...args);
    } finally {
      returned.resolve();
    }
  };
  const job = await prepare(f);
  try {
    await dispatched.promise;
    await database.visualizationJob.update({
      where: { id: job.id },
      data: { deadlineAt: new Date(Date.now() - 120_000) },
    });
    await peer.recoverImageJobs();
    const interrupted = await database.imageGenerationAttempt.findFirstOrThrow({ where: { jobId: job.id } });
    assert.equal(interrupted.status, "unknown");
    release.resolve();
    await returned.promise;
    const settledJob = await settled(job.id);
    assert.equal(settledJob.status, "unknown");
    assert.equal(settledJob.resultKey, null);
    const charged = await database.imageGenerationAttempt.findUniqueOrThrow({ where: { id: interrupted.id } });
    assert.equal(charged.status, "succeeded");
    assert.ok(charged.costUsd > 0);
    assert.equal(calls.length, 1);
  } finally {
    release.resolve();
  }
});

test("overdue work is reclaimed once across replicas, retaining receipts without regenerating", async () => {
  const f = await fixture();
  const expired = new Date(Date.now() - 120_000);
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  const key = `${job.id}.jpg`;
  await api.writeAsset(rawPhoto, key);
  await database.visualizationJob.update({
    where: { id: job.id },
    data: { status: "saving", resultKey: key, resultBytes: rawPhoto.length, deadlineAt: expired },
  });
  await database.imageGenerationAttempt.create({
    data: {
      id: randomUUID(),
      jobId: job.id,
      conversationId: f.conversation.id,
      ordinal: 1,
      model: "gpt-image-2.5-sunburst",
      status: "dispatched",
      rateSnapshotJson: "null",
    },
  });
  const pendingId = randomUUID();
  await api.writeAsset(rawPhoto, `${pendingId}.jpg`);
  await database.windowPhoto.create({
    data: {
      id: pendingId,
      ownerId: f.owner.id,
      conversationId: f.conversation.id,
      requestId: randomUUID(),
      requestHash: "test-hash",
      title: "Interrupted upload",
      uploadLeaseExpiresAt: expired,
      assetKey: `${pendingId}.jpg`,
      sha256: "test-sha",
      width: 32,
      height: 24,
      bytes: rawPhoto.length,
      consentVersion: "roman-window-photo-v1",
      consentAt: new Date(),
    },
  });
  const preparation = await fixture();
  const preparing = await api.startVisualization(
    preparation.owner,
    preparation.conversation.id,
    preparation.input,
  );
  await database.visualizationJob.update({
    where: { id: preparing.id },
    data: { status: "preparing_assets", deadlineAt: expired },
  });
  await Promise.all([api.recoverImageJobs(), load().recoverImageJobs()]);
  const recovered = await database.visualizationJob.findUniqueOrThrow({
    where: { id: job.id },
  });
  assert.equal(recovered.status, "unknown");
  assert.equal(recovered.reservedBytes, 0);
  assert.equal(recovered.resultBytes, 0);
  assert.equal(
    (await database.imageGenerationAttempt.findFirstOrThrow()).status,
    "unknown",
  );
  const upload = await database.windowPhoto.findUniqueOrThrow({
    where: { id: pendingId },
  });
  assert.ok(upload.deletedAt);
  assert.equal(upload.uploadStatus, "failed");
  assert.equal(upload.bytes, 0);
  const interruptedPreparation =
    await database.visualizationJob.findUniqueOrThrow({
      where: { id: preparing.id },
    });
  assert.equal(interruptedPreparation.status, "failed");
  assert.equal(interruptedPreparation.reservedBytes, 0);
  assert.equal(calls.length, 0);
  await assert.rejects(api.readAsset(key), { statusCode: 404 });
});

test("a second worker preserves a healthy upload and fences a late Blob writer after expiry", async (t) => {
  const f = await fixture();
  const peer = load();
  const upload = { ...f.upload, requestId: randomUUID() };
  const entered = gate();
  const release = gate();
  const prototype = require("@azure/storage-blob").BlockBlobClient.prototype;
  const write = prototype.upload;
  t.mock.method(prototype, "upload", async function (...args) {
    entered.resolve();
    await release.promise;
    return write.apply(this, args);
  });
  const saving = api.saveWindow(f.owner, f.conversation.id, upload);
  try {
    await Promise.race([entered.promise, saving.then(() => assert.fail("Expected a pending upload"))]);
    const where = { ownerId_requestId: { ownerId: f.owner.id, requestId: upload.requestId } };
    const pending = await database.windowPhoto.findUniqueOrThrow({ where });
    await peer.recoverImageJobs();
    assert.equal((await peer.uploadStatus(f.owner.id, upload.requestId)).status, "saving");
    await assert.rejects(peer.saveWindow(f.owner, f.conversation.id, upload), errorStatus(409));
    await database.windowPhoto.update({ where, data: { uploadLeaseExpiresAt: new Date(0) } });
    await peer.expireSavingUploads();
    await peer.cleanupDeletedMedia();
    assert.equal((await database.windowPhoto.findUniqueOrThrow({ where })).bytes, 0);
    release.resolve();
    await assert.rejects(saving, errorStatus(404));
    assert.equal((await peer.uploadStatus(f.owner.id, upload.requestId)).status, "failed");
    assert.equal((await database.windowPhoto.findUniqueOrThrow({ where })).bytes, 0);
    assert.equal(await mediaFixture.container.getBlobClient(pending.assetKey).exists(), false);
  } finally {
    release.resolve();
    await saving.catch(() => {});
  }
});

test("an advisor without the pending reply cannot change selection, rename a photo or reserve a preview", async () => {
  const f = await fixture();
  const requestId = randomUUID();
  const assistant = await database.conversationMessage.create({
    data: { id: randomUUID(), conversationId: f.conversation.id, requestId,
      sequence: 10, role: "assistant", status: "pending", partsJson: "[]" },
  });
  await database.conversation.update({ where: { id: f.conversation.id }, data: {
    pendingRequestId: requestId, pendingTurnExpiresAt: new Date(Date.now() + 60_000),
    selectedWindowPhotoId: null,
  } });
  const staleId = randomUUID();
  const stale = (tx) => api.assertPendingAssistant(tx, f.conversation.id, staleId);
  await assert.rejects(api.selectWindow(f.owner.id, f.conversation.id, f.photo.id, f.photo.title, stale), /no longer pending/);
  await assert.rejects(api.renameWindow(f.owner.id, f.photo.id, "Stale rename", f.photo.revision, { conversationId: f.conversation.id, assertOwner: stale }), /no longer pending/);
  await assert.rejects(api.startVisualization(f.owner, f.conversation.id, f.input, stale), /no longer pending/);
  const current = await database.conversation.findUniqueOrThrow({ where: { id: f.conversation.id } });
  assert.equal(current.selectedWindowPhotoId, null);
  assert.equal(await database.visualizationJob.count({ where: { conversationId: f.conversation.id } }), 0);
  const pending = (tx) => api.assertPendingAssistant(tx, f.conversation.id, assistant.id);
  assert.equal((await api.renameWindow(f.owner.id, f.photo.id, "Current rename", f.photo.revision, { conversationId: f.conversation.id, assertOwner: pending })).revision, f.photo.revision + 1);
});

test("an expired private write deadline prevents dispatch to Blob Storage", async () => {
  const key = `${randomUUID()}.jpg`;
  await assert.rejects(api.writeAsset(rawPhoto, key, new Date(0)), /write deadline expired/);
  assert.equal(await mediaFixture.container.getBlobClient(key).exists(), false);
});

test("failed physical cleanup keeps bytes charged until a bounded retry removes the blob", async () => {
  const f = await fixture();
  const stored = await database.windowPhoto.findUniqueOrThrow({
    where: { id: f.photo.id },
  });
  const blob = mediaFixture.container.getBlobClient(stored.assetKey);
  const lease = blob.getBlobLeaseClient();
  await lease.acquireLease(-1);
  try {
    await api.deleteWindow(f.owner.id, f.photo.id);
    assert.equal(
      (
        await database.windowPhoto.findUniqueOrThrow({
          where: { id: f.photo.id },
        })
      ).bytes,
      stored.bytes,
    );
    assert.equal(await blob.exists(), true);
    await database.windowPhoto.update({
      where: { id: f.photo.id },
      data: { bytes: 500 * 1024 * 1024 },
    });
    await assert.rejects(
      database.$transaction((tx) => api.galleryCapacity(tx, f.owner, 1)),
      errorStatus(429),
    );
  } finally {
    await lease.releaseLease();
  }
  await api.cleanupDeletedMedia();
  assert.equal(await blob.exists(), true, "a failed deletion is deferred even after the cause clears");
  await database.windowPhoto.update({
    where: { id: f.photo.id },
    data: { mediaCleanupAfter: new Date(0) },
  });
  await api.cleanupDeletedMedia();
  assert.equal(await blob.exists(), false);
  assert.equal(
    (
      await database.windowPhoto.findUniqueOrThrow({
        where: { id: f.photo.id },
      })
    ).bytes,
    0,
  );
  await database.$transaction((tx) => api.galleryCapacity(tx, f.owner, 1));
});

test("twenty undeletable originals cannot starve later deletion across workers", async () => {
  const f = await fixture();
  const original = await database.windowPhoto.findUniqueOrThrow({ where: { id: f.photo.id } });
  const bytes = await mediaFixture.container.getBlockBlobClient(original.assetKey).downloadToBuffer();
  const leases = [];
  try {
    const blocked = [];
    for (let index = 0; index < 20; index++) {
      const id = randomUUID();
      const assetKey = id + ".jpg";
      const blob = mediaFixture.container.getBlockBlobClient(assetKey);
      await blob.upload(bytes, bytes.length, { blobHTTPHeaders: { blobContentType: "image/jpeg" } });
      const lease = blob.getBlobLeaseClient();
      await lease.acquireLease(-1);
      leases.push(lease);
      blocked.push({ ...original, id, assetKey, requestId: id, deletedAt: new Date(0) });
    }
    await database.windowPhoto.createMany({ data: blocked });
    await database.windowPhoto.update({ where: { id: original.id }, data: { deletedAt: new Date() } });
    const peer = load();
    await Promise.all([api.cleanupDeletedMedia(), peer.cleanupDeletedMedia()]);
    assert.equal(await database.windowPhoto.count({
      where: { id: { in: blocked.map(({ id }) => id) }, mediaCleanupAfter: { not: null }, bytes: original.bytes },
    }), 20);
    await peer.cleanupDeletedMedia();
    assert.equal(await mediaFixture.container.getBlockBlobClient(original.assetKey).exists(), false);
    assert.equal((await database.windowPhoto.findUniqueOrThrow({ where: { id: original.id } })).bytes, 0);
  } finally {
    await Promise.all(leases.map((lease) => lease.releaseLease()));
  }
});

test("erasing one Gallery removes all its media while keeping metadata and cost receipts", async () => {
  const f = await fixture();
  const other = await fixture();
  const stored = await database.windowPhoto.findUniqueOrThrow({ where: { id: f.photo.id } });
  const retainedOriginal = (await api.readGalleryAsset(f.owner.id, "window", f.photo.id)).bytes;
  const anotherChat = await database.conversation.create({ data: {
    id: randomUUID(), shop, origin, galleryOwnerId: f.owner.id,
    credentialHash: randomBytes(32).toString("hex"),
    credentialExpiresAt: new Date(Date.now() + 3_600_000),
    romanProfileId: f.conversation.romanProfileId,
  } });
  const separateUpload = await api.saveWindow(f.owner, anotherChat.id, {
    ...f.upload, requestId: randomUUID(), title: "Second upload",
  });
  const completed = await settled((await prepare(f)).id);
  const attempts = await database.imageGenerationAttempt.findMany({ where: { jobId: completed.id } });
  await api.deleteWindow(f.owner.id, f.photo.id);
  assert.deepEqual((await api.readGalleryAsset(f.owner.id, "before", completed.id)).bytes, retainedOriginal);
  const awaiting = await api.startVisualization(f.owner, f.conversation.id, {
    ...f.input, requestId: randomUUID(), windowId: separateUpload.id,
  });
  await database.windowPhoto.update({
    where: { id: separateUpload.id }, data: { analysisStatus: "completed", analysisJson: "{}" },
  });

  assert.deepEqual(await api.inspectGalleryMediaErasure(f.owner.id), { uploads: 2, previews: 2 });
  assert.deepEqual(await api.eraseGalleryMedia(f.owner.id), { uploads: 0, previews: 0 });
  assert.deepEqual(await api.eraseGalleryMedia(f.owner.id), { uploads: 0, previews: 0 });
  await assert.rejects(api.eraseGalleryMedia(randomUUID()), errorStatus(404));
  assert.ok((await database.galleryOwner.findUniqueOrThrow({ where: { id: f.owner.id } })).revokedAt);
  await assert.rejects(
    api.saveWindow(f.owner, f.conversation.id, { ...f.upload, requestId: randomUUID() }),
    errorStatus(409),
    "a request that already authenticated cannot save into the revoked Gallery",
  );
  const snapshots = await api.gallerySnapshot(f.owner.id);
  assert.deepEqual([snapshots.liveWindowIds, snapshots.liveVisualizationIds], [[], []]);
  await assert.rejects(api.readGalleryAsset(f.owner.id, "before", completed.id), errorStatus(404));
  await assert.rejects(api.readGalleryAsset(f.owner.id, "result", completed.id), errorStatus(404));
  assert.equal(await mediaFixture.container.getBlockBlobClient(stored.assetKey).exists(), false);
  assert.equal(await mediaFixture.container.getBlockBlobClient(completed.resultKey).exists(), false);
  const erasedPhoto = await database.windowPhoto.findUniqueOrThrow({ where: { id: separateUpload.id } });
  assert.equal(erasedPhoto.title, "Second upload");
  assert.equal(erasedPhoto.analysisJson, null);
  assert.equal(erasedPhoto.bytes, 0);
  assert.ok(erasedPhoto.deletedAt);
  assert.equal((await database.conversation.findUniqueOrThrow({ where: { id: anotherChat.id } })).selectedWindowPhotoId, null);
  const erasedJob = await database.visualizationJob.findUniqueOrThrow({ where: { id: completed.id } });
  assert.equal(erasedJob.status, "completed");
  assert.equal(erasedJob.resultKey, null);
  assert.ok(erasedJob.deletedAt);
  assert.equal((await database.visualizationJob.findUniqueOrThrow({ where: { id: awaiting.id } })).status, "cancelled");
  assert.deepEqual(await database.imageGenerationAttempt.findMany({ where: { jobId: completed.id } }), attempts);
  assert.ok((await api.readGalleryAsset(other.owner.id, "window", other.photo.id)).bytes.length);
});

test("Gallery erasure fences an in-flight preview but keeps the paid attempt receipt", async () => {
  const f = await fixture();
  const dispatched = gate(), release = gate();
  global.__romanImageTest.provider = async (input, options) => {
    dispatched.resolve();
    await release.promise;
    return success(input, options);
  };
  const job = await prepare(f);
  try {
    await dispatched.promise;
    assert.deepEqual(await api.eraseGalleryMedia(f.owner.id), { uploads: 0, previews: 1 });
    await assert.rejects(api.readGalleryAsset(f.owner.id, "before", job.id), errorStatus(404));
    release.resolve();
    assert.equal((await settled(job.id)).status, "cancelled");
    assert.equal(await mediaFixture.container.getBlobClient(job.id + ".jpg").exists(), false);
    assert.ok((await database.imageGenerationAttempt.findFirstOrThrow()).costUsd > 0);
    assert.deepEqual(await api.inspectGalleryMediaErasure(f.owner.id), { uploads: 0, previews: 0 });
  } finally {
    release.resolve();
    await settled(job.id);
  }
});

test("Gallery erasure waits for an in-flight upload key and never publishes it", async (t) => {
  const f = await fixture();
  const upload = { ...f.upload, requestId: randomUUID() };
  const entered = gate(), release = gate();
  const prototype = require("@azure/storage-blob").BlockBlobClient.prototype;
  const write = prototype.upload;
  t.mock.method(prototype, "upload", async function (...args) {
    entered.resolve();
    await release.promise;
    return write.apply(this, args);
  });
  const saving = api.saveWindow(f.owner, f.conversation.id, upload);
  try {
    await Promise.race([entered.promise, saving.then(() => assert.fail("Expected a pending upload"))]);
    const where = { ownerId_requestId: { ownerId: f.owner.id, requestId: upload.requestId } };
    const pending = await database.windowPhoto.findUniqueOrThrow({ where });
    assert.deepEqual(await api.eraseGalleryMedia(f.owner.id), { uploads: 1, previews: 0 });
    assert.equal((await api.uploadStatus(f.owner.id, upload.requestId)).status, "failed");
    release.resolve();
    await assert.rejects(saving, errorStatus(404));
    assert.equal(await mediaFixture.container.getBlobClient(pending.assetKey).exists(), false);
    assert.deepEqual(await api.inspectGalleryMediaErasure(f.owner.id), { uploads: 0, previews: 0 });
  } finally {
    release.resolve();
    await saving.catch(() => {});
  }
});

test("recoverable preparation adopts the current prompt and filters detail references before download", async () => {
  const f = await fixture();
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  await database.visualizationJob.update({
    where: { id: job.id },
    data: {
      promptVersion: "roman-v1",
      targetDescription: "Left opening",
      productJson: JSON.stringify({ configurationSummary: "Lining: Blockout" }),
    },
  });
  const { claim } = await api.claimPreparation(f.owner.id, job.id, randomUUID());
  await assert.rejects(
    api.completePreparation(f.owner, job.id, claim.token, {
      productPath,
      productTitle: "Product\nInjected title",
      references,
    }),
    errorStatus(400),
  );
  await api.completePreparation(f.owner, job.id, claim.token, {
    productPath,
    productTitle: "Test Roman Blind — Oak",
    references: [
      { url: `${origin}/cdn/shop/files/detail.jpg`, role: "detail", alt: "" },
      ...references,
      { url: `${origin}/cdn/shop/files/PID-1_CID-2_P2.jpg`, role: "unknown", alt: "" },
    ],
  });
  const stored = await settled(job.id);
  assert.equal(stored.status, "completed");
  assert.equal(stored.promptVersion, "v37");
  assert.equal(stored.targetDescription, "Left opening");
  assert.equal(stored.productTitle, job.productTitle);
  assert.equal(calls[0].productTitle, "Test Roman Blind — Oak");
  assert.equal(Object.hasOwn(calls[0], "targetDescription"), false);
  assert.equal(Object.hasOwn(calls[0], "configurationSummary"), false);
  assert.deepEqual(calls[0].references.map(({ url }) => url), [references[0].url]);
});

test("detail-only preparations release the reservation without downloading or dispatching", async () => {
  const f = await fixture();
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  const { claim } = await api.claimPreparation(f.owner.id, job.id, randomUUID());
  global.__romanImageTest.references = async () => assert.fail("Unexpected download");
  await api.completePreparation(f.owner, job.id, claim.token, {
    productPath,
    references: [{ ...references[0], role: "detail" }],
  });
  const stored = await settled(job.id);
  assert.equal(stored.status, "failed");
  assert.match(stored.error, /no usable product image/);
  assert.equal(stored.reservedBytes, 0);
  assert.deepEqual(JSON.parse(stored.referencesJson), []);
  assert.equal(await database.imageGenerationAttempt.count(), 0);
});

test("a product reference failure gives a safe diagnostic and finishes before provider dispatch", async (t) => {
  const f = await fixture();
  const warning = t.mock.method(console, "warn", () => {});
  global.__romanImageTest.references = async () => {
    throw new api.ProductImageError("http_502", "private reference URL");
  };
  const job = await prepare(f);
  const stored = await settled(job.id);
  assert.equal(stored.status, "failed");
  assert.equal(stored.error, "The product images could not be prepared. Please try again.");
  assert.equal(stored.reservedBytes, 0);
  assert.equal(await database.imageGenerationAttempt.count(), 0);
  assert.equal(warning.mock.calls.length, 1);
  const [message, { elapsedMs, stageElapsedMs, ...fields }] = warning.mock.calls[0].arguments;
  assert.equal(message, "[Roman] Visualization job failed.");
  assert.deepEqual(fields, {
    jobId: job.id, stage: "prepare_references", committedAttempts: 0,
    providerAttempted: false, code: "http_502",
  });
  assert.ok(elapsedMs >= stageElapsedMs && stageElapsedMs >= 0);
});

for (const [resource, stage, lockClass] of [
  ["RomanGalleryCapacity", "dispatch_gallery_lock", "RomanGalleryCapacity"],
  [`RomanShopInstallation:${shop}`, "dispatch_installation_lock", "RomanShopInstallation"],
]) test(`a blocked ${lockClass} fence releases preview spend without starting provider work`, { timeout: 15_000 }, async (t) => {
  const f = await fixture();
  const preparation = pauseReferences();
  const diagnosed = gate();
  const warning = t.mock.method(console, "warn", (message) => {
    if (message === "[Roman] Visualization job failed.") diagnosed.resolve();
  });
  const job = await prepare(f);
  let fence;
  try {
    await preparation.preparing;
    fence = holdDispatchFence(resource);
    await fence.locked;
    preparation.release();
    const hold = await openImageSpend(f.conversation.id);
    assert.ok(Number(hold.reservedUsd) > 0);
    await Promise.race([
      diagnosed.promise,
      pause(7_000, null, { ref: false }).then(() => assert.fail("No preview lock failure was logged")),
    ]);
    fence.release();
    await fence.done;
    const stored = await settled(job.id);
    assert.equal(stored.status, "failed");
    assert.equal(stored.startedAt, null);
    assert.equal(stored.reservedBytes, 0);
    assert.equal(await database.imageGenerationAttempt.count(), 0);
    assert.equal((await database.providerSpendReservation.findUniqueOrThrow({ where: { id: hold.id } })).chargedUsd?.toString(), "0");
    assert.equal(calls.length, 0);
    const [message, fields] = warning.mock.calls[0].arguments;
    assert.equal(message, "[Roman] Visualization job failed.");
    assert.equal(fields.jobId, job.id);
    assert.equal(fields.stage, stage);
    assert.equal(fields.lockClass, lockClass);
    assert.equal(fields.lockResult, -1);
    assert.equal(fields.committedAttempts, 0);
    assert.equal(fields.providerAttempted, false);
    assert.ok(fields.stageElapsedMs >= fields.lockElapsedMs && fields.lockElapsedMs >= 2_000);
    assert.equal(JSON.stringify(fields).includes(shop), false);
  } finally {
    preparation.release();
    fence?.release();
    await fence?.done.catch(() => {});
    await settled(job.id);
  }
});

for (const [event, resource, expectedStatus] of [
  ["uninstall", `RomanShopInstallation:${shop}`, "failed"],
  ["deletion", "RomanGalleryCapacity", "cancelled"],
]) test(`${event} during the preview budget-to-dispatch handoff releases unsent spend`, { timeout: 10_000 }, async () => {
  const f = await fixture();
  const preparation = pauseReferences();
  const job = await prepare(f);
  let fence;
  try {
    await preparation.preparing;
    fence = holdDispatchFence(resource, (tx) => event === "uninstall"
      ? tx.shopifyInstallationState.create({ data: { shop, uninstalledAt: new Date() } })
      : tx.visualizationJob.update({ where: { id: job.id }, data: { deletedAt: new Date() } }));
    await fence.locked;
    preparation.release();
    const hold = await openImageSpend(f.conversation.id);
    assert.equal(await database.imageGenerationAttempt.count(), 0);
    fence.release();
    await fence.done;
    const failed = await settled(job.id);
    assert.equal(failed.status, expectedStatus);
    assert.equal(failed.error, event === "uninstall" ? "Your preview could not finish." : null);
    assert.equal(failed.startedAt, null);
    assert.equal(calls.length, 0);
    assert.equal(await database.imageGenerationAttempt.count(), 0);
    assert.equal((await database.providerSpendReservation.findUniqueOrThrow({ where: { id: hold.id } })).chargedUsd?.toString(), "0");
  } finally {
    preparation.release();
    fence?.release();
    await fence?.done.catch(() => {});
    await settled(job.id);
  }
});

test("a lost preview dispatch commit acknowledgement cannot start the provider", async () => {
  const f = await fixture();
  let committed;
  const transact = async (...args) => {
    const result = await database.$transaction(...args);
    if (result?.conversationId === f.conversation.id && result.status === "dispatched" && result.ordinal === 1) {
      assert.equal(committed, undefined);
      committed = result;
      throw new Error("Fixture lost the dispatch commit acknowledgement");
    }
    return result;
  };
  global.prismaGlobal = new Proxy(database, {
    get(target, property) {
      if (property === "$transaction") return transact;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try { api = load(); } finally { global.prismaGlobal = database; }
  const job = await prepare(f);
  assert.equal((await settled(job.id)).status, "failed");
  assert.ok(committed);
  assert.equal(committed.jobId, job.id);
  const receipt = await database.imageGenerationAttempt.findUniqueOrThrow({ where: { id: committed.id } });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.errorCode, "dispatch_not_started");
  assert.equal(await database.imageGenerationAttempt.count(), 1);
  assert.equal((await database.providerSpendReservation.findUniqueOrThrow({ where: { id: committed.id } })).chargedUsd?.toString(), "0");
  assert.equal(calls.length, 0);
});

test("admin can inspect a same-owner photo explicitly reused in another chat", async () => {
  const f = await fixture();
  const next = await database.conversation.create({
    data: {
      id: randomUUID(),
      shop,
      origin,
      credentialHash: randomBytes(32).toString("hex"),
      credentialExpiresAt: new Date(Date.now() + 3_600_000),
      galleryOwnerId: f.owner.id,
    },
  });
  await assert.rejects(
    api.readAdminAsset(shop, next.id, "window", f.photo.id),
    errorStatus(404),
  );
  await api.selectWindow(f.owner.id, next.id, f.photo.id);
  assert.ok(
    (await api.readAdminAsset(shop, next.id, "window", f.photo.id)).bytes
      .length > 0,
  );
  const other = await fixture();
  await assert.rejects(
    api.readAdminAsset(shop, other.conversation.id, "window", f.photo.id),
    errorStatus(404),
  );
  await assert.rejects(
    api.readAdminAsset(
      "different.myshopify.com",
      next.id,
      "window",
      f.photo.id,
    ),
    errorStatus(404),
  );
  await api.deleteWindow(f.owner.id, f.photo.id);
  await assert.rejects(
    api.readAdminAsset(shop, next.id, "window", f.photo.id),
    errorStatus(404),
  );
});

test("gallery bearer is scoped to installed shop, exact origin and revocation", async () => {
  await database.session.create({
    data: {
      id: `offline_${shop}`,
      shop,
      state: "test",
      accessToken: "test-install-token",
      scope: "read_products, write_app_proxy ",
    },
  });
  const credential = await api.createGalleryOwner(shop, origin);
  const request = new Request(
    `https://roman.example.test/api/gallery/${credential.ownerId}`,
    {
      headers: {
        Origin: origin,
        Authorization: `Bearer ${credential.token}`,
      },
    },
  );
  assert.deepEqual(await api.authenticateGallery(request, credential.ownerId), {
    id: credential.ownerId,
    shop,
    origin,
  });
  await assert.rejects(
    api.authenticateGallery(
      new Request(request.url, { headers: { Origin: origin } }),
      credential.ownerId,
    ),
    errorStatus(401),
  );
  assert.equal(
    (
      await api.authorizeGallery(
        credential.ownerId,
        credential.token,
        origin,
        shop,
      )
    ).id,
    credential.ownerId,
  );
  await assert.rejects(
    api.authorizeGallery(
      credential.ownerId,
      credential.token,
      "https://untrusted.example",
      shop,
    ),
    errorStatus(401),
  );
  await assert.rejects(
    api.authorizeGallery(
      credential.ownerId,
      credential.token,
      origin,
      "different.myshopify.com",
    ),
    errorStatus(401),
  );
  await database.session.create({
    data: { id: `legacy_${shop}`, shop, state: "test", accessToken: "old-token", scope: "write_app_proxy" },
  });
  await database.session.update({ where: { id: `offline_${shop}` }, data: { scope: "read_products" } });
  await assert.rejects(api.authorizeGallery(credential.ownerId, credential.token, origin, shop), errorStatus(401));
  await database.session.update({ where: { id: `offline_${shop}` }, data: { scope: "write_app_proxy" } });
  await database.galleryOwner.update({
    where: { id: credential.ownerId },
    data: { revokedAt: new Date() },
  });
  await assert.rejects(
    api.authorizeGallery(credential.ownerId, credential.token, origin, shop),
    errorStatus(401),
  );
});

test("bootstrap creates a linked chat and its empty snapshot from the same write", async () => {
  const { ownerId } = await api.createGalleryOwner(shop, origin);
  const created = await createTestConversation(api, shop, origin, ownerId);
  const stored = await database.conversation.findUniqueOrThrow({
    where: { id: created.conversationId },
  });
  assert.equal(stored.galleryOwnerId, ownerId);
  assert.equal(created.conversation.current.galleryEnabled, true);
  assert.equal(created.conversation.current.selectedWindow, null);
  assert.equal(created.conversation.current.hasCustomerReply, false);
  assert.deepEqual(created.conversation, await api.getSnapshot(stored.id));
});

test("Gallery credentials expire without extending the owner or deleting its records", async () => {
  await database.session.create({
    data: { id: `offline_${shop}`, shop, state: "test", accessToken: "test-install-token", scope: "write_app_proxy" },
  });
  const credential = await api.createGalleryOwner(shop, origin);
  const stale = new Date(Date.now() - 90 * 86_400_000 - 60_000);
  await database.galleryOwner.update({
    where: { id: credential.ownerId }, data: { createdAt: stale, lastSeenAt: new Date() },
  });
  const request = (token) => new Request(`https://roman.example.test/api/gallery/${credential.ownerId}`, {
    headers: { Origin: origin, Authorization: `Bearer ${token}` },
  });
  await assert.rejects(api.authenticateGallery(request(credential.token), credential.ownerId), errorStatus(410));
  await assert.rejects(api.authenticateGallery(request("0".repeat(43)), credential.ownerId), errorStatus(401));
  const owner = await database.galleryOwner.findUniqueOrThrow({ where: { id: credential.ownerId } });
  assert.equal(owner.createdAt.getTime(), stale.getTime());
  assert.equal(owner.revokedAt, null);
});

test("first gallery links publish exactly one revision, including racing and repeated links", async () => {
  await database.session.create({
    data: {
      id: `offline_${shop}`,
      shop,
      state: "test",
      accessToken: "test-install-token",
      scope: "write_app_proxy",
    },
  });
  const a = await api.createGalleryOwner(shop, origin);
  const b = await api.createGalleryOwner(shop, origin);
  const ownerA = await api.authorizeGallery(a.ownerId, a.token, origin, shop);
  const ownerB = await api.authorizeGallery(b.ownerId, b.token, origin, shop);
  const created = await createTestConversation(api, shop, origin);
  const stale = await api.authorizeCredential(created.conversationId, created.token);
  const id = created.conversationId;

  assert.deepEqual(await Promise.all([
    api.linkAuthorizedGalleryConversation(ownerA, stale),
    api.linkAuthorizedGalleryConversation(ownerA, stale),
  ]), [id, id]);
  const marker = new Date("2000-01-01T00:00:00Z");
  await database.conversation.update({ where: { id }, data: { updatedAt: marker } });
  assert.equal(await api.linkGalleryConversation(ownerA, id, created.token), id);
  const linked = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(linked.revision, created.conversation.revision + 1);
  assert.equal(linked.galleryOwnerId, a.ownerId);
  assert.deepEqual(linked.updatedAt, marker);
  await assert.rejects(api.linkAuthorizedGalleryConversation(ownerB, stale), errorStatus(409));
  await assert.rejects(api.linkGalleryConversation(ownerA, id, "A".repeat(43)), errorStatus(401));
  await database.conversation.update({ where: { id }, data: { status: "ended" } });
  await assert.rejects(api.linkGalleryConversation(ownerA, id, created.token), errorStatus(409));
});

test("gallery bootstrap shares the last of 100 slots across two clients and allows resuming at capacity", async (t) => {
  const limitedShop = "hd-dev-multi.myshopify.com";
  const limitedOrigin = `https://${limitedShop}`;
  const secondDb = new PrismaClient({ datasourceUrl: dbFixture.url });
  t.after(() => secondDb.$disconnect());
  let second;
  try {
    global.prismaGlobal = secondDb;
    second = load();
  } finally {
    global.prismaGlobal = database;
  }
  const seeds = Array.from({ length: 99 }, () => ({
    id: randomUUID(), shop: limitedShop, origin: limitedOrigin, tokenHash: randomBytes(32).toString("hex"),
  }));
  await database.galleryOwner.createMany({ data: seeds });
  const results = await Promise.allSettled([api, second].map(node => node.createGalleryOwner(limitedShop, limitedOrigin)));
  const accepted = results.filter(result => result.status === "fulfilled");
  const refused = results.filter(result => result.status === "rejected");
  assert.equal(accepted.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.status, 429);
  assert.equal(refused[0].reason.message, "Too many new galleries. Please try again later.");
  assert.equal(await database.galleryOwner.count({ where: { shop: limitedShop } }), 100);
  await secondDb.session.create({ data: {
    id: `offline_${limitedShop}`, shop: limitedShop, state: "test", accessToken: "test", scope: "write_app_proxy",
  } });
  const credential = accepted[0].value;
  assert.equal((await second.authorizeGallery(credential.ownerId, credential.token, limitedOrigin, limitedShop)).id, credential.ownerId);
  await api.createGalleryOwner(shop, origin);
  await secondDb.$executeRaw`UPDATE [dbo].[GalleryOwner] SET [createdAt] = DATEADD(minute, -10, SYSUTCDATETIME()) WHERE [id] = ${seeds[0].id}`;
  await api.createGalleryOwner(limitedShop, limitedOrigin);
  await assert.rejects(second.createGalleryOwner(limitedShop, limitedOrigin), errorStatus(429));
  assert.equal(await database.galleryOwner.count({ where: { shop: limitedShop } }), 101);
});

test("invalid customer window names are validation errors before persistence", async () => {
  const f = await fixture();
  for (const title of ["", " ", "x".repeat(101), "name\nline", null, 5]) {
    await assert.rejects(
      api.saveWindow(f.owner, f.conversation.id, {
        ...f.upload,
        requestId: randomUUID(),
        title,
      }),
      errorStatus(400),
    );
    await assert.rejects(
      api.renameWindow(f.owner.id, f.photo.id, title, 1),
      errorStatus(400),
    );
  }
  assert.equal(await database.windowPhoto.count(), 1);
});

test("disabled global or shop feature blocks claims, preparations and pre-dispatch", async () => {
  const f = await fixture();
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  process.env.ROMAN_VISUALIZATIONS_ENABLED = "false";
  await assert.rejects(
    api.claimPreparation(f.owner.id, job.id, randomUUID()),
    errorStatus(503),
  );
  process.env.ROMAN_VISUALIZATIONS_ENABLED = "true";
  const { claim } = await api.claimPreparation(
    f.owner.id,
    job.id,
    randomUUID(),
  );
  process.env.ROMAN_VISUALIZATIONS_SHOPS = "different.myshopify.com";
  await assert.rejects(
    api.claimPreparation(f.owner.id, job.id, randomUUID()),
    errorStatus(503),
  );
  await assert.rejects(
    api.completePreparation(f.owner, job.id, claim.token, {
      productPath,
      references,
    }),
    errorStatus(503),
  );
  assert.equal(
    (
      await database.visualizationJob.findUniqueOrThrow({
        where: { id: job.id },
      })
    ).status,
    "awaiting_product",
  );
  process.env.ROMAN_VISUALIZATIONS_SHOPS = "";
  const realReferences = global.__romanImageTest.references;
  global.__romanImageTest.references = async (...args) => {
    const result = await realReferences(...args);
    process.env.ROMAN_VISUALIZATIONS_ENABLED = "false";
    return result;
  };
  await api.completePreparation(f.owner, job.id, claim.token, {
    productPath,
    references,
  });
  assert.equal((await settled(job.id)).status, "failed");
  assert.equal(calls.length, 0);
  assert.equal(await database.imageGenerationAttempt.count(), 0);
  assert.ok(
    (await api.readGalleryAsset(f.owner.id, "window", f.photo.id)).bytes
      .length > 0,
  );
});

test("disabling the feature allows an already dispatched receipt and result to settle", async () => {
  const f = await fixture();
  const dispatched = gate(),
    release = gate();
  global.__romanImageTest.provider = async (input, options) => {
    const result = await success(input, options);
    dispatched.resolve();
    await release.promise;
    return result;
  };
  const job = await prepare(f);
  await dispatched.promise;
  process.env.ROMAN_VISUALIZATIONS_ENABLED = "false";
  release.resolve();
  assert.equal((await settled(job.id)).status, "completed");
  assert.equal(calls.length, 1);
  assert.equal(
    (await database.imageGenerationAttempt.findFirstOrThrow()).status,
    "succeeded",
  );
});

test("disabling the shop after primary rejection prevents a fallback dispatch", async () => {
  const f = await fixture();
  global.__romanImageTest.provider = async (input) => {
    calls.push(input);
    const physical = receipt(input, "failed", true);
    await input.onReceipt(physical);
    process.env.ROMAN_VISUALIZATIONS_SHOPS = "different.myshopify.com";
    return { receipt: physical, image: null, imageErrorCode: null };
  };
  const job = await prepare(f);
  assert.equal((await settled(job.id)).status, "failed");
  assert.equal(calls.length, 1);
  assert.equal(await database.imageGenerationAttempt.count(), 1);
});

test("saved photos with visualization-only v1 consent remain eligible without analysis backfill", async () => {
  const f = await fixture();
  await database.windowPhoto.update({ where: { id: f.photo.id }, data: {
    consentVersion: "roman-window-photo-v1", analysisStatus: null, analysisVersion: null, analysisQueuedAt: null,
  } });
  const job = await api.startVisualization(f.owner, f.conversation.id, f.input);
  assert.equal(job.status, "awaiting_product");
  assert.equal((await database.windowPhoto.findUniqueOrThrow({ where: { id: f.photo.id } })).analysisStatus, null);
});


test("historical failures leave room for 500 retained previews while still counting toward hourly admission", async () => {
  const f = await fixture();
  const failed = await failPreparation(f);
  const base = await database.visualizationJob.findUniqueOrThrow({ where: { id: failed.id } });
  const old = new Date(Date.now() - 86_400_000);
  const rows = Array.from({ length: 500 }, (_, index) => {
    const id = randomUUID();
    return { ...base, id, requestId: id, createdAt: old,
      status: index === 0 ? "unknown" : "completed", resultKey: index === 0 ? null : `${id}.jpg` };
  });
  await database.visualizationJob.createMany({ data: rows });
  const start = () => api.startVisualization(f.owner, f.conversation.id, { ...f.input, requestId: randomUUID() });
  const last = await start();
  assert.equal(last.status, "awaiting_product");
  await database.visualizationJob.update({ where: { id: last.id }, data: {
    status: "completed", resultKey: `${last.id}.jpg`, reservedBytes: 0,
  } });
  await assert.rejects(start(), errorStatus(429));
  await database.visualizationJob.update({ where: { id: last.id }, data: { status: "failed", resultKey: null } });
  await database.visualizationJob.createMany({ data: Array.from({ length: 8 }, () => {
    const id = randomUUID();
    return { ...base, id, requestId: id };
  }) });
  await assert.rejects(start(), errorStatus(429));
  assert.equal(calls.length, 0);
});

test("only a retained preview can serve a deleted original shared with failed and unknown jobs", async () => {
  const f = await fixture();
  const completed = await prepare(f);
  assert.equal((await settled(completed.id)).status, "completed");
  const failed = await failPreparation(f, { ...f.input, requestId: randomUUID() });
  global.__romanImageTest.provider = async (input) => {
    calls.push(input);
    const physical = receipt(input, "unknown", false);
    await input.onReceipt(physical);
    return { receipt: physical, image: null, imageErrorCode: null };
  };
  f.input.requestId = randomUUID();
  const uncertain = await prepare(f);
  assert.equal((await settled(uncertain.id)).status, "unknown");
  const original = await api.readGalleryAsset(f.owner.id, "before", failed.id);
  await api.deleteWindow(f.owner.id, f.photo.id);
  assert.deepEqual(await api.readGalleryAsset(f.owner.id, "before", completed.id), original);
  for (const id of [failed.id, uncertain.id])
    await assert.rejects(api.readGalleryAsset(f.owner.id, "before", id), errorStatus(404));
  await api.deleteVisualization(f.owner.id, completed.id);
  const removed = await database.windowPhoto.findUniqueOrThrow({ where: { id: f.photo.id } });
  assert.equal(removed.bytes, 0);
  assert.equal(await mediaFixture.container.getBlobClient(removed.assetKey).exists(), false);
  assert.equal((await api.ownedJob(f.owner.id, failed.id)).status, "failed");
  assert.equal((await api.ownedJob(f.owner.id, uncertain.id)).status, "unknown");
  assert.equal(await database.imageGenerationAttempt.count({ where: { jobId: uncertain.id, status: "unknown" } }), 1);
  assert.equal(calls.length, 2);
});

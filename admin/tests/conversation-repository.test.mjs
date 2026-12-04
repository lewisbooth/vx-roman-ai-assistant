import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, beforeEach, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { metadataOnlyMediaEnv } from "./helpers/blob.mjs";
import { createTestConversation, createTestDatabase } from "./helpers/database.mjs";

const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export * from "./admin/conversations/repository.server.ts";
      export { getHistoryPage } from "./admin/conversations/transcript.server.ts";
      export {executeManualMeasurementTool, executeMeasurementTool, getMeasurementDraft} from "./admin/measurements/service.server.ts";
      export {saveLibraryDiscovery, bindLibrarySource, clearLibrarySession, readLibraryGuides} from "./admin/guides/library.server.ts";
      export {latestProductPage} from "./admin/guides/product-page.server.ts";
      export {PRIMARY_TEXT_MODEL} from "./admin/conversations/availability.server.ts";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
const shop = "hd-dev-multi.myshopify.com";
const origin = `https://${shop}`;
let fixture;
let database;
let repository;
const queries = [];
const queryDetails = [];
const previousAppUrl = process.env.SHOPIFY_APP_URL;
const previousGlobal = global.prismaGlobal;

function loadRepository() {
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports;
}

async function captureProbeQueries(run) {
  // A dedicated client excludes delayed logs from fixture transactions. The
  // end marker drains the engine's FIFO SQL-log queue, whose delivery can lag
  // Prisma's query promise. No application query or transaction log is filtered.
  const probeDatabase = new PrismaClient({
    datasourceUrl: fixture.url,
    log: [{ emit: "event", level: "query" }],
  });
  const probeQueries = [];
  const marker = `SELECT 1 /* probe-end-${randomUUID()} */`;
  let resolveMarker;
  const markerObserved = new Promise((resolve) => {
    resolveMarker = resolve;
  });
  probeDatabase.$on("query", ({ query }) => {
    if (query.includes(marker)) resolveMarker();
    else probeQueries.push(query);
  });
  let timeout;
  try {
    await probeDatabase.$connect();
    const previousDatabase = global.prismaGlobal;
    let probeRepository;
    try {
      global.prismaGlobal = probeDatabase;
      probeRepository = loadRepository();
    } finally {
      global.prismaGlobal = previousDatabase;
    }
    await run(probeRepository);
    await Promise.race([
      Promise.all([probeDatabase.$queryRawUnsafe(marker), markerObserved]),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Prisma query-log end marker was not delivered")),
          5_000,
        );
      }),
    ]);
    return probeQueries;
  } finally {
    clearTimeout(timeout);
    await probeDatabase.$disconnect();
  }
}

before(async () => {
  fixture = await createTestDatabase();
  const databaseUrl = fixture.url;
  database = new PrismaClient({
    datasourceUrl: databaseUrl,
    log: [{ emit: "event", level: "query" }],
  });
  database.$on("query", ({ query, params }) => {
    queries.push(query);
    // Bulk write parameter logs may be truncated by Prisma. These small read
    // parameters are the evidence for actual SQL bounds, not in-memory take.
    if (/^SELECT/.test(query) && /FROM .*VoiceTranscript/.test(query))
      queryDetails.push({ query, params: JSON.parse(params) });
  });
  global.prismaGlobal = database;
  process.env.SHOPIFY_APP_URL = "https://roman.example.test";
  repository = loadRepository();
});

beforeEach(async () => {
  await database.conversation.deleteMany();
  await database.session.deleteMany();
  await database.session.create({
    data: {
      id: `offline_${shop}`,
      shop,
      state: "test",
      isOnline: false,
      accessToken: "test-install-token",
      scope: "write_app_proxy",
    },
  });
});

after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
  global.prismaGlobal = previousGlobal;
  if (previousAppUrl === undefined) delete process.env.SHOPIFY_APP_URL;
  else process.env.SHOPIFY_APP_URL = previousAppUrl;
});

test("simultaneous chat starts share one admission scoped to the shop and origin", async () => {
  const sessionToken = randomBytes(32).toString("base64url");
  const [first, second] = await Promise.all(Array.from({ length: 2 }, () =>
    repository.createConversation(shop, origin, sessionToken)));
  assert.notEqual(first.conversationId, second.conversationId);
  const authorized = await repository.authorizeCredential(first.conversationId, first.token);
  const other = await repository.authorizeCredential(second.conversationId, second.token);
  assert.ok(authorized.romanProfileId);
  assert.equal(other.romanProfileId, authorized.romanProfileId);
  const otherShop = "hd-dev-single.myshopify.com";
  await assert.rejects(repository.createConversation(otherShop, `https://${otherShop}`, sessionToken), { status: 401 });
  await assert.rejects(repository.createConversation(shop, "https://another.example", sessionToken), { status: 401 });
  await assert.rejects(repository.createConversation(shop, origin), { status: 401 });
  assert.equal(await database.conversation.count(), 2);
  assert.equal(await database.romanSession.count({ where: { profileId: authorized.romanProfileId } }), 1);
});

test("a start request replays its bearer and does not consume the browser's independent chat allowance", async () => {
  const sessionToken = randomBytes(32).toString("base64url");
  const requestId = randomUUID();
  const create = () => repository.createConversation(shop, origin, sessionToken, undefined, requestId);
  const [first, replay] = await Promise.all([create(), create()]);
  assert.equal(replay.conversationId, first.conversationId);
  assert.equal(replay.token, first.token);
  for (let index = 1; index < 12; index++)
    await repository.createConversation(shop, origin, sessionToken);
  await assert.rejects(repository.createConversation(shop, origin, sessionToken), { status: 429 });
  assert.equal((await create()).token, first.token);
  assert.equal(await database.conversation.count(), 12);
  assert.ok((await createTestConversation(repository, shop, origin)).conversationId);
});

test("historic chats without a shopper profile remain readable and cannot admit a new turn", async () => {
  const legacy = await database.conversation.create({ data: {
    id: randomUUID(), shop, origin, credentialHash: randomBytes(32).toString("hex"),
    credentialExpiresAt: new Date(Date.now() + 86_400_000),
  } });
  const admissions = await database.romanSession.count();
  const profiles = await database.romanProfile.count();
  assert.equal((await repository.getSnapshot(legacy.id)).id, legacy.id);
  await assert.rejects(repository.beginTurn(legacy.id, { requestId: randomUUID(), text: "A fixture turn." }), { status: 410 });
  assert.equal(await database.romanSession.count(), admissions);
  assert.equal(await database.romanProfile.count(), profiles);
  assert.equal(await database.conversationMessage.count({ where: { conversationId: legacy.id } }), 0);
  assert.equal((await database.conversation.findUniqueOrThrow({ where: { id: legacy.id } })).romanProfileId, null);
});

test("healthy version probes do not write or read transcript contents at the caption bound", async () => {
  let id;
  const probeQueries = await captureProbeQueries(async (probeRepository) => {
    // Create the live-session fixture after this repository instance starts.
    ({ conversationId: id } = await createTestConversation(repository, shop, origin));
    const voiceId = randomUUID();
    await database.voiceSession.create({
      data: {
        id: voiceId,
        conversationId: id,
        clientId: randomUUID(),
        status: "active",
        leaseExpiresAt: new Date(Date.now() + 45_000),
      },
    });
    await database.conversationMessage.createMany({
      data: Array.from({ length: 20 }, (_, sequence) => ({
        id: randomUUID(),
        conversationId: id,
        requestId: randomUUID(),
        sequence,
        role: "assistant",
        status: "complete",
        partsJson: '[{"type":"text","text":"**Synthetic** reply."}]',
      })),
    });
    await database.voiceTranscript.createMany({
      data: Array.from({ length: 1100 }, (_, index) => ({
        id: randomUUID(),
        voiceId,
        conversationId: id,
        providerEventId: `fixture-${index}`,
        sequence: index + 20,
        role: "assistant",
        text: "Synthetic caption. ",
        startMs: index * 100,
        endMs: index * 100 + 90,
      })),
    });
    for (let index = 0; index < 20; index++)
      assert.equal((await probeRepository.getConversationReadHead(id, true)).revision, 0);
  });
  assert.equal(
    probeQueries.length,
    60,
    "each read uses three bounded metadata selects",
  );
  assert.ok(
    probeQueries.every((query) => /^SELECT\b/.test(query)),
    probeQueries.join("\n"),
  );
  assert.ok(
    probeQueries.every(
      (query) => !/VoiceTranscript|ToolInvocation|partsJson|\[text\]/.test(query),
    ),
  );
  const recoveryQueries = await captureProbeQueries((probeRepository) =>
    probeRepository.failPending(id),
  );
  assert.equal(recoveryQueries.length, 1, recoveryQueries.join("\n"));
  assert.match(recoveryQueries[0], /^SELECT\b/);
});

test("version probes recover stale replies and voices once, then remain read-only", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const started = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Hello",
  });
  const old = new Date(0);
  await database.conversation.update({
    where: { id },
    data: { pendingTurnExpiresAt: old },
  });
  await database.voiceSession.create({
    data: {
      id: randomUUID(),
      conversationId: id,
      clientId: randomUUID(),
      createdAt: old,
      leaseExpiresAt: old,
    },
  });
  assert.equal(
    (await repository.getConversationReadHead(id, true)).revision,
    started.snapshot.revision + 2,
  );
  const recovered = await repository.getSnapshot(id);
  assert.equal(recovered.busy, false);
  assert.equal(recovered.voice.status, "failed");
  assert.equal(recovered.messages[1].status, "failed");
  const probeQueries = await captureProbeQueries(async (probeRepository) => {
    assert.equal(
      (await probeRepository.getConversationReadHead(id, true)).revision,
      recovered.revision,
    );
  });
  assert.equal(probeQueries.length, 3, probeQueries.join("\n"));
  assert.ok(
    probeQueries.every((query) => /^SELECT\b/.test(query)),
    probeQueries.join("\n"),
  );
  await assert.rejects(repository.getConversationReadHead(randomUUID(), true), {
    status: 404,
  });
});

test("accepted visualization outcomes retain historical order and storage without becoming another customer request", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const jobId = randomUUID(), windowId = randomUUID();
  const accepted = {type: "media", version: 1, kind: "visualization", jobId, customerIntent: true};
  const window = {type: "media", version: 1, kind: "window", windowId, title: "Study window", customerIntent: true};
  const progress = {type: "media", version: 1, kind: "outcome", jobId, status: "generating"};
  const records = [
    {role: "user", parts: [{type: "text", text: "Choose a blind for Study window, then visualize it."}]},
    {role: "context", parts: [window]},
    {role: "context", parts: [accepted]},
    {role: "user", parts: [{type: "text", text: "I'd like the different linen blind."}]},
    {role: "context", parts: [progress]},
  ];
  await database.conversationMessage.createMany({data: records.map(({role, parts}, sequence) => ({
    id: randomUUID(), requestId: randomUUID(), conversationId: id, sequence,
    role, status: "complete", partsJson: JSON.stringify(parts), completedAt: new Date(),
  }))});
  await database.conversation.update({where: {id}, data: {nextSequence: records.length}});
  const stored = await database.conversationMessage.findMany({where: {conversationId: id}, orderBy: {sequence: "asc"}});
  const history = await repository.getModelHistory(id);
  const outcomeIndex = history.findIndex(({text}) => text.startsWith("Application media outcome:"));
  const outcome = history[outcomeIndex];
  assert.match(outcome.text, /visualization request already accepted \(not a new request\)/);
  assert.deepEqual(JSON.parse(outcome.text.slice(outcome.text.indexOf("{"))), accepted);
  assert.equal(outcome.sequence, 2);
  assert.equal(outcome.endSequence, 2);
  assert.ok(outcomeIndex < history.findIndex(({text}) => text === records[3].parts[0].text));
  for (const [sequence, part] of [[1, window], [4, progress]]) {
    const projected = history.find((item) => item.sequence === sequence);
    assert.ok(projected.text.startsWith("Application media event:"));
    assert.deepEqual(JSON.parse(projected.text.slice(projected.text.indexOf("{"))), part);
  }
  assert.deepEqual(await database.conversationMessage.findMany({where: {conversationId: id}, orderBy: {sequence: "asc"}}), stored);
  assert.equal((await database.conversation.findUnique({where: {id}})).nextSequence, records.length);
});

test("saved photos stay current outside loaded history and terminal photo widgets commit atomically", async () => {
  const envKeys = [
    "ROMAN_VISUALIZATIONS_ENABLED",
    "ROMAN_VISUALIZATIONS_SHOPS",
    "OPENAI_API_KEY",
    ...Object.keys(metadataOnlyMediaEnv),
  ];
  const prior = envKeys.map((key) => process.env[key]);
  process.env.ROMAN_VISUALIZATIONS_ENABLED = "true";
  process.env.ROMAN_VISUALIZATIONS_SHOPS = shop;
  process.env.OPENAI_API_KEY = "synthetic-unused";
  Object.assign(process.env, metadataOnlyMediaEnv);
  const id = (await createTestConversation(repository, shop, origin)).conversationId;
  const ownerId = randomUUID(),
    photoId = randomUUID();
  try {
    await database.galleryOwner.create({
      data: { id: ownerId, shop, origin, tokenHash: "1".repeat(64) },
    });
    await database.conversation.update({
      where: { id },
      data: {
        galleryOwnerId: ownerId,
        selectedWindowPhotoId: photoId,
        nextSequence: 300,
      },
    });
    await database.windowPhoto.create({
      data: {
        id: photoId,
        ownerId,
        conversationId: id,
        requestId: randomUUID(),
        requestHash: "synthetic",
        title: "Kitchen window",
        assetKey: "private-source-never-public.jpg",
        sha256: "synthetic",
        width: 1000,
        height: 800,
        bytes: 100,
        consentVersion: "roman-window-photo-v1",
        consentAt: new Date(),
        uploadStatus: "ready",
      },
    });
    await database.conversationMessage.createMany({
      data: Array.from({ length: 300 }, (_, sequence) => ({
        id: randomUUID(),
        requestId: randomUUID(),
        conversationId: id,
        sequence,
        role: "context",
        status: "complete",
        partsJson: JSON.stringify(
          sequence === 0
            ? [
                {
                  type: "media",
                  version: 1,
                  kind: "window",
                  windowId: photoId,
                  title: "Old title",
                  customerIntent: true,
                },
              ]
            : [],
        ),
        completedAt: new Date(),
      })),
    });
    const snapshot = await repository.getSnapshot(id);
    assert.ok(snapshot.history.start > 0);
    assert.equal(snapshot.current.selectedWindow.title, "Kitchen window");
    assert.equal(snapshot.current.galleryEnabled, true);
    assert.equal(snapshot.current.hasCustomerReply, true);
    assert.ok(
      !JSON.stringify(snapshot).includes("private-source-never-public"),
    );
    process.env.ROMAN_VISUALIZATIONS_SHOPS = "another.myshopify.com";
    const outsidePilot = await repository.getSnapshot(id);
    assert.equal(outsidePilot.current.galleryEnabled, false);
    assert.equal(outsidePilot.current.selectedWindow.id, photoId);
    assert.equal(outsidePilot.current.hasCustomerReply, true);
    process.env.ROMAN_VISUALIZATIONS_SHOPS = shop;
    const turn = await repository.beginTurn(id, {
      requestId: randomUUID(),
      text: "Show this window.",
    });
    assert.equal(turn.snapshot.current.galleryEnabled, true);
    assert.equal(turn.snapshot.current.selectedWindow.id, photoId);
    const application = turn.history.find(
      (item) => item.source === "application_state",
    );
    assert.match(application.text, /Kitchen window/);
    assert.ok(!application.text.includes("private-source-never-public"));
    const question = {
      callId: "answer-with-window",
      question: "Would you like a preview?",
      answers: ["Visualize this blind"],
    };
    const result = {
      status: "complete",
      text: "Your saved window.",
      photoPresentation: {
        callId: question.callId,
        kind: "windows",
        windowIds: [photoId],
      },
    };
    await assert.rejects(
      repository.finishTurn(id, turn.assistantId, {
        ...result, questionPresentation: question,
      }),
      { status: 400 },
    );
    await assert.rejects(
      repository.finishTurn(id, turn.assistantId, {
        ...result,
        photoPresentation: {
          ...result.photoPresentation,
          windowIds: [randomUUID()],
        },
        memoryUpdate: {
          set: [{ key: "changed", text: "Must not persist" }],
          forget: [],
        },
      }),
      { status: 400 },
    );
    assert.equal(
      (await database.conversation.findUniqueOrThrow({ where: { id } }))
        .memoJson,
      "{}",
    );
    assert.equal(
      (
        await database.conversationMessage.findUniqueOrThrow({
          where: { id: turn.assistantId },
        })
      ).status,
      "pending",
    );
    await database.windowPhoto.update({
      where: { id: photoId },
      data: { deletedAt: new Date() },
    });
    await assert.rejects(repository.finishTurn(id, turn.assistantId, result), {
      status: 400,
    });
    assert.equal(
      await database.toolInvocation.count({
        where: { conversationId: id, name: "show_windows" },
      }),
      0,
    );
    await database.windowPhoto.update({
      where: { id: photoId },
      data: { deletedAt: null },
    });
    assert.equal(
      await repository.finishTurn(id, turn.assistantId, result),
      true,
    );
    const completed = await repository.getSnapshot(id);
    const reply = completed.messages.find(
      (message) => message.id === turn.assistantId,
    );
    assert.deepEqual(
      reply.parts.filter((part) => part.type === "media"),
      [{ type: "media", version: 1, kind: "windows", windowIds: [photoId] }],
    );
    assert.equal(reply.parts.some((part) => part.type === "question"), false);
    const receipts = await database.toolInvocation.findMany({
      where: { conversationId: id, assistantId: turn.assistantId },
    });
    assert.equal(
      new Set(receipts.map((receipt) => receipt.providerCallId)).size,
      1,
    );
    const clarificationTurn = await repository.beginTurn(id, {
      requestId: randomUUID(), text: "Could I have swapped the width and height?",
    });
    const clarificationResult = {
      status: "complete",
      text: "I’m comparing this window’s overall shape.",
      photoPresentation: {...result.photoPresentation, callId: "reference-clarification", purpose: "reference"},
      questionPresentation: {
        callId: "reference-clarification",
        question: "Could the width and height labels be swapped?",
        answers: ["My measurements are correct", "Swap width and height"],
      },
    };
    for (const invalid of [
      {...clarificationResult, photoPresentation: {...clarificationResult.photoPresentation, purpose: "selection"}},
      {...clarificationResult, photoPresentation: {...clarificationResult.photoPresentation, purpose: "preview"}},
      {...clarificationResult, photoPresentation: {callId: "reference-clarification", kind: "upload", suggestedTitle: null}},
      {...clarificationResult, questionPresentation: {...clarificationResult.questionPresentation, callId: "another-call"}},
      {...clarificationResult, resumeQuestionId: randomUUID()},
    ]) {
      await assert.rejects(repository.finishTurn(id, clarificationTurn.assistantId, invalid), {status: 400});
      assert.equal(await database.toolInvocation.count({where: {assistantId: clarificationTurn.assistantId}}), 0);
      assert.equal((await database.conversationMessage.findUniqueOrThrow({where: {id: clarificationTurn.assistantId}})).status, "pending");
    }
    assert.equal(await repository.finishTurn(id, clarificationTurn.assistantId, clarificationResult), true);
    const clarified = await repository.getSnapshot(id);
    const referenceReply = clarified.messages.find((message) => message.id === clarificationTurn.assistantId);
    const referenceQuestion = referenceReply.parts.find((part) => part.type === "question");
    assert.deepEqual(referenceQuestion.answers, clarificationResult.questionPresentation.answers);
    assert.equal(referenceQuestion.question, clarificationResult.questionPresentation.question);
    assert.equal(referenceReply.parts.find((part) => part.type === "media").purpose, "reference");
    assert.deepEqual(clarified.current.pendingQuestion, referenceQuestion);
    assert.deepEqual((await repository.getCurrentContext(id)).current.pendingQuestion, referenceQuestion);
    const referenceHistory = await repository.getHistoryPage(id, clarified.history.end);
    assert.deepEqual(referenceHistory.history.entries.find((entry) => entry.message.id === clarificationTurn.assistantId).message.parts, referenceReply.parts);
    process.env.ROMAN_VISUALIZATIONS_ENABLED = "false";
    const disabled = await repository.getSnapshot(id);
    assert.equal(disabled.current.galleryEnabled, false);
    assert.equal(disabled.current.hasCustomerReply, true);
    assert.equal(disabled.current.selectedWindow.id, photoId);
  } finally {
    await database.windowPhoto.deleteMany({ where: { ownerId } });
    await database.conversation.update({
      where: { id },
      data: { galleryOwnerId: null, selectedWindowPhotoId: null },
    });
    await database.galleryOwner.deleteMany({ where: { id: ownerId } });
    envKeys.forEach((key, index) => {
      if (prior[index] === undefined) delete process.env[key];
      else process.env[key] = prior[index];
    });
  }
});

test("recovery advances the version without clearing a different current request", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const old = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Earlier question",
  });
  await database.conversationMessage.updateMany({
    where: { id: old.assistantId },
    data: { createdAt: new Date(0) },
  });
  const currentRequest = randomUUID();
  await database.conversation.update({
    where: { id },
    data: { pendingRequestId: currentRequest },
  });
  assert.equal(
    (await repository.getConversationReadHead(id, true)).revision,
    old.snapshot.revision + 1,
  );
  assert.equal(
    (await database.conversation.findUnique({ where: { id } }))
      .pendingRequestId,
    currentRequest,
  );
  assert.equal((await repository.getSnapshot(id)).messages[1].status, "failed");
});

const cartFixture = {
  currency: "GBP",
  itemCount: 1,
  totalPriceMinorUnits: 1000,
  items: [
    {
      lineKey: "123:abc",
      title: "Configured shade",
      variantId: 123,
      quantity: 1,
      linePriceMinorUnits: 1000,
    },
  ],
};

async function cartInvocation(name = "clear_cart", args = {}, voice = false) {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const voiceId = voice ? randomUUID() : undefined;
  if (voiceId)
    await database.voiceSession.create({
      data: {
        id: voiceId,
        conversationId: id,
        clientId: randomUUID(),
        status: "active",
        leaseExpiresAt: new Date(Date.now() + 45000),
      },
    });
  const turn = await repository.beginTurn(
    id,
    {
      requestId: randomUUID(),
      text: voiceId ? "" : "Please change my cart.",
    },
    voiceId,
  );
  const tool = await repository.createToolInvocation(id, turn.assistantId, {
    providerCallId: randomUUID(),
    name,
    arguments: args,
  });
  return { id, turn, tool };
}

test("cart reads persist only sanitized results and remain available to future text and voice history", async () => {
  const { id, turn, tool } = await cartInvocation("get_cart");
  const claim = executor();
  await assert.rejects(
    repository.claimToolInvocation(id, tool.id, { ...claim, confirmed: true }),
    { status: 400 },
  );
  await repository.claimToolInvocation(id, tool.id, claim);
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, claim, {
      productIds: [],
      outcome: { ...cartFixture, token: "PRIVATE_TOKEN" },
    }),
  );
  const result = { productIds: [], outcome: cartFixture };
  await repository.completeToolInvocation(id, tool.id, claim, result);
  const before = await repository.getSnapshot(id);
  await repository.completeToolInvocation(id, tool.id, claim, result);
  assert.deepEqual(await repository.getSnapshot(id), before);
  await repository.finishTurn(id, turn.assistantId, {
    text: "",
    status: "failed",
  });
  const history = JSON.stringify(await repository.getModelHistory(id));
  assert.match(history, /Storefront action/);
  assert.match(history, /123:abc/);
  assert.doesNotMatch(history, /PRIVATE_TOKEN/);
  const stored = await database.toolInvocation.findUnique({
    where: { id: tool.id },
  });
  assert.deepEqual(JSON.parse(stored.resultJson), cartFixture);
  assert.equal(stored.confirmedAt, null);
});

test("quantity changes and clearing execute through ordinary owned claims in text and voice", async () => {
  for (const [name, args] of [
    ["set_cart_quantity", { lineKey: "123:abc", quantity: 2 }],
    ["clear_cart", {}],
  ]) for (const voice of [false, true]) {
    const { id, tool } = await cartInvocation(name, args, voice);
    const claim = executor();
    for (const confirmed of [true, false])
      await assert.rejects(
        repository.claimToolInvocation(id, tool.id, { ...claim, confirmed }),
        { status: 400 },
      );
    assert.deepEqual(await repository.claimToolInvocation(id, tool.id, claim), {
      claimed: true,
    });
    assert.deepEqual(await repository.claimToolInvocation(id, tool.id, claim), {
      claimed: true,
    });
    assert.deepEqual(await repository.claimToolInvocation(id, tool.id, executor()), {
      claimed: false,
    });
    const result = {
      productIds: [],
      outcome: {
        status: "updated",
        message: "Cart updated.",
        cart: name === "clear_cart"
          ? { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] }
          : {
              ...cartFixture,
              itemCount: 2,
              totalPriceMinorUnits: 2000,
              items: [{ ...cartFixture.items[0], quantity: 2, linePriceMinorUnits: 2000 }],
            },
      },
    };
    await assert.rejects(repository.completeToolInvocation(id, tool.id, executor(), result), {
      status: 401,
    });
    await repository.completeToolInvocation(id, tool.id, claim, result);
    const before = await repository.getSnapshot(id);
    await repository.completeToolInvocation(id, tool.id, claim, result);
    assert.deepEqual(await repository.getSnapshot(id), before);
    const stored = await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
    assert.equal(stored.status, "complete");
    assert.equal(stored.confirmedAt, null);
  }
});

test("requested removals need no second approval and remain bound to the claimed executor in text and voice", async () => {
  for (const voice of [false, true]) {
    const {id, tool} = await cartInvocation("remove_from_cart", { lineKeys: ["123:abc", "456:def"] }, voice);
    const claim = executor();
    for (const confirmed of [true, false])
      await assert.rejects(repository.claimToolInvocation(id, tool.id, {...claim, confirmed}), {status: 400});
    assert.equal((await repository.claimToolInvocation(id, tool.id, claim)).claimed, true);
    assert.equal((await database.toolInvocation.findUnique({where: {id: tool.id}})).confirmedAt, null);
    const result = {productIds: [], outcome: {status: "updated", message: "Removed.", cart: {currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: []}}};
    await assert.rejects(repository.completeToolInvocation(id, tool.id, executor(), result), {status: 401});
    await repository.completeToolInvocation(id, tool.id, claim, result);
    const before = await repository.getSnapshot(id);
    await repository.completeToolInvocation(id, tool.id, claim, result);
    assert.deepEqual(await repository.getSnapshot(id), before);
    assert.equal((await repository.claimToolInvocation(id, tool.id, claim)).claimed, false);
  }
});

test("native add quantities persist while older pending additions remain readable as one product", async () => {
  const productPath = "/products/shade";
  const current = await cartInvocation("add_to_cart", { productPath, quantity: 3 });
  assert.deepEqual(current.tool.arguments, { productPath, quantity: 3 });
  const stored = await database.toolInvocation.findUniqueOrThrow({ where: { id: current.tool.id } });
  assert.deepEqual(JSON.parse(stored.argumentsJson), { productPath, quantity: 3 });
  assert.deepEqual((await loadRepository().getSnapshot(current.id)).tools[0].arguments, { productPath, quantity: 3 });

  const historical = await cartInvocation("add_to_cart", { productPath });
  await database.toolInvocation.update({
    where: { id: historical.tool.id },
    data: { argumentsJson: JSON.stringify({ productPath }) },
  });
  const reloaded = loadRepository();
  assert.deepEqual((await reloaded.getSnapshot(historical.id)).tools[0].arguments, { productPath, quantity: 1 });
  const claim = executor();
  assert.deepEqual(await repository.claimToolInvocation(historical.id, historical.tool.id, claim), { claimed: true });
  await repository.completeToolInvocation(historical.id, historical.tool.id, claim, {
    productIds: [],
    outcome: { status: "added", message: "One product added.", quantityAdded: 1, addedProduct: { productPath, title: "Shade" } },
  });
  assert.equal((await database.toolInvocation.findUniqueOrThrow({ where: { id: historical.tool.id } })).status, "complete");
});

test("cart additions need no approval but remain bound to their executor and uncertain outcomes never replay", async () => {
  const { id, turn, tool } = await cartInvocation("add_to_cart", {
    productPath: "/products/shade",
  });
  const claim = executor();
  for (const confirmed of [true, false])
    await assert.rejects(
      repository.claimToolInvocation(id, tool.id, { ...claim, confirmed }),
      { status: 400 },
    );
  await repository.claimToolInvocation(id, tool.id, claim);
  assert.equal(
    (await database.toolInvocation.findUnique({ where: { id: tool.id } }))
      .confirmedAt,
    null,
  );
  await assert.rejects(
    repository.claimToolInvocation(id, tool.id, { ...claim, confirmed: false }),
    { status: 400 },
  );
  assert.deepEqual(
    await repository.claimToolInvocation(id, tool.id, executor()),
    { claimed: false },
  );
  const result = {
    productIds: [],
    outcome: {
      status: "handed_off",
      message: "The theme may still complete this request.",
    },
  };
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, executor(), result),
    { status: 401 },
  );
  await repository.completeToolInvocation(id, tool.id, claim, result);
  await repository.completeToolInvocation(id, tool.id, claim, result);
  const stored = await database.toolInvocation.findUnique({
    where: { id: tool.id },
  });
  assert.equal(stored.status, "failed");
  assert.equal(JSON.parse(stored.resultJson).status, "handed_off");
  await assert.rejects(
    repository.createToolInvocation(id, turn.assistantId, {
      providerCallId: stored.providerCallId,
      name: stored.name,
      arguments: JSON.parse(stored.argumentsJson),
    }),
    { status: 409 },
  );
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, claim, {
      productIds: [],
      outcome: { status: "added", message: "Late result", quantityAdded: 1 },
    }),
    { status: 409 },
  );
});

test("confirmed additions persist once before the model reply, survive failure and reload, and retain actual dimensions", async () => {
  for (const voice of [false, true]) {
    const product = {
      productPath: "/en-gb/products/shade",
      title: "Configured shade",
      ...(voice
        ? {}
        : { measurements: { width: 18.125, height: 36.5, unit: "in" } }),
    };
    const { id, turn, tool } = await cartInvocation(
      "add_to_cart",
      { productPath: product.productPath },
      voice,
    );
    const claim = executor();
    await repository.claimToolInvocation(id, tool.id, claim);
    const before = await repository.getSnapshot(id);
    const result = {
      productIds: [],
      outcome: {
        status: "added",
        message: "The theme confirmed this addition.",
        addedProduct: product,
      },
    };
    await assert.rejects(
      repository.completeToolInvocation(id, tool.id, claim, {
        ...result,
        outcome: {
          ...result.outcome,
          addedProduct: { ...product, productPath: "/products/other" },
        },
      }),
      { status: 400 },
    );
    assert.deepEqual(await repository.getSnapshot(id), before);
    await repository.completeToolInvocation(id, tool.id, claim, result);
    const completed = await repository.getSnapshot(id);
    const notifications = completed.messages.filter((message) =>
      message.parts.some((part) => part.type === "cart_added"),
    );
    assert.equal(
      completed.busy,
      true,
      "the durable addition does not await the assistant reply",
    );
    assert.equal(completed.revision, before.revision + 1);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].role, "context");
    assert.equal(notifications[0].status, "complete");
    assert.deepEqual(notifications[0].parts, [
      { type: "cart_added", version: 1, invocationId: tool.id, product },
    ]);
    await repository.completeToolInvocation(id, tool.id, claim, result);
    assert.deepEqual(
      await repository.getSnapshot(id),
      completed,
      "a result retry cannot append another notification",
    );
    await repository.finishTurn(id, turn.assistantId, {
      text: "",
      status: "failed",
    });
    await repository.endConversation(id);
    const reloaded = await loadRepository().getSnapshot(id);
    assert.deepEqual(
      reloaded.messages.filter((message) =>
        message.parts.some((part) => part.type === "cart_added"),
      ),
      notifications,
    );
    const history = await repository.getModelHistory(id);
    const actionHistory = history.filter((message) =>
      message.text.includes("Storefront action"),
    );
    assert.equal(actionHistory.length, 1);
    assert.match(actionHistory[0].text, /"addedProduct"/);
    assert.equal(
      history.some((message) => message.text.includes('"type":"cart_added"')),
      false,
      "the display notification does not duplicate the action in model context",
    );
  }
});

test("confirmed sample additions persist as distinct notifications and bind the verified PDP", async () => {
  const sample = {
    productPath: "/products/shade",
    title: "BiFold Matte Black Venetian - 16mm Slat",
  };
  const { id, turn, tool } = await cartInvocation("add_sample_to_cart", {
    productPath: sample.productPath,
  });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const result = {
    productIds: [],
    outcome: {
      status: "added",
      message: "The theme confirmed the sample addition.",
      addedSample: sample,
    },
  };
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, claim, {
      ...result,
      outcome: {
        ...result.outcome,
        addedSample: { ...sample, productPath: "/products/other" },
      },
    }),
    { status: 400 },
  );
  await repository.completeToolInvocation(id, tool.id, claim, result);
  const completed = await repository.getSnapshot(id);
  const notifications = completed.messages.filter((message) =>
    message.parts.some((part) => part.type === "cart_sample_added"),
  );
  assert.deepEqual(notifications[0]?.parts, [
    { type: "cart_sample_added", version: 1, invocationId: tool.id, sample },
  ]);
  assert.equal(
    completed.messages.some((message) =>
      message.parts.some((part) => part.type === "cart_added"),
    ),
    false,
  );
  await repository.completeToolInvocation(id, tool.id, claim, result);
  assert.equal(
    (await repository.getSnapshot(id)).messages.filter((message) =>
      message.parts.some((part) => part.type === "cart_sample_added"),
    ).length,
    1,
  );
  await repository.finishTurn(id, turn.assistantId, {
    text: "",
    status: "failed",
  });
  const history = await repository.getModelHistory(id);
  assert.equal(
    history.some((message) =>
      message.text.includes('"type":"cart_sample_added"'),
    ),
    false,
  );
  assert.match(
    history.find((message) =>
      message.text.includes("Storefront action"),
    )?.text ?? "",
    /"addedSample"/,
  );
});

test("configuration hierarchy, guarantee terms and prices survive claimed results, persistence and model history", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Review this product's configuration.",
  });
  const current = {
    status: "available",
    productPath: "/products/shade",
    configurationId: randomUUID(),
    controls: [
      {
        id: "c0",
        label: "Control type",
        kind: "radio",
        options: [
          { id: "o0", label: "Motorized", selected: true, available: true },
        ],
      },
      {
        id: "c1",
        label: "Remote control",
        kind: "radio",
        parent: { controlId: "c0", optionId: "o0" },
        options: [
          { id: "o0", label: "No Remote", selected: true, available: true },
          {
            id: "o1",
            label: "14 Channel Remote",
            selected: false,
            available: true,
            priceLabel: "+ £19.95",
          },
        ],
      },
      {
        id: "c2",
        label: "Guarantee a Perfect Fit",
        kind: "radio",
        purpose: "measurement_guarantee",
        description:
          "If your blind doesn’t fit, you can order a replacement of the same blind for no additional charge, unless your new measurements are larger.",
        options: [
          {
            id: "o0",
            label: "Don’t insure measurements",
            selected: true,
            available: true,
          },
          {
            id: "o1",
            label: "Insure measurements",
            selected: false,
            available: true,
            priceLabel: "+£12.00",
          },
        ],
      },
    ],
    measurements: { unit: "cm", width: 40, height: 50, availableUnits: ["cm"] },
    configuredPrice: "£65.89",
    message: "Current product choices and displayed quote.",
  };
  const historical = structuredClone(current);
  historical.configurationId = randomUUID();
  historical.controls.pop();
  delete historical.configuredPrice;
  delete historical.controls[1].parent;
  delete historical.controls[1].options[1].priceLabel;
  for (const outcome of [current, historical]) {
    const tool = await repository.createToolInvocation(id, turn.assistantId, {
      providerCallId: randomUUID(),
      name: "get_product_configuration",
      arguments: { productPath: outcome.productPath },
    });
    const claim = executor();
    assert.equal(
      (await repository.claimToolInvocation(id, tool.id, claim)).claimed,
      true,
    );
    await repository.completeToolInvocation(id, tool.id, claim, {
      productIds: [],
      outcome,
    });
    const persisted = await database.toolInvocation.findUniqueOrThrow({
      where: { id: tool.id },
    });
    assert.equal(persisted.status, "complete");
    assert.deepEqual(JSON.parse(persisted.resultJson), outcome);
  }
  await repository.finishTurn(id, turn.assistantId, {
    status: "complete",
    text: "Here is the current configuration.",
  });
  const history = await loadRepository().getModelHistory(id);
  const outcomes = history
    .filter((message) =>
      message.text.startsWith("Storefront action"),
    )
    .map(
      (message) =>
        JSON.parse(message.text.slice(message.text.indexOf("{"))).outcome,
    );
  assert.deepEqual(outcomes, [current, historical]);
  assert.equal(outcomes[0].configuredPrice, "£65.89");
  assert.equal(outcomes[0].controls[2].options[1].priceLabel, "+£12.00");
  assert.equal(Object.hasOwn(outcomes[1], "configuredPrice"), false);
  assert.equal(Object.hasOwn(outcomes[1].controls[1], "parent"), false);
  assert.equal(
    outcomes[1].controls.some((control) => control.purpose),
    false,
  );
});

test("cart completion and its inline addition commit atomically", async () => {
  const { id, tool } = await cartInvocation("add_to_cart", {
    productPath: "/products/shade",
  });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const before = await repository.getSnapshot(id);
  const result = {
    productIds: [],
    outcome: {
      status: "added",
      message: "Added.",
      addedProduct: { productPath: "/products/shade", title: "Shade" },
    },
  };
  await database.$executeRawUnsafe(`ALTER TABLE dbo.ConversationMessage WITH NOCHECK ADD CONSTRAINT reject_add_event CHECK ([role] <> 'context')`);
  try {
    await assert.rejects(
      repository.completeToolInvocation(id, tool.id, claim, result),
    );
    assert.deepEqual(await repository.getSnapshot(id), before);
    const pending = await database.toolInvocation.findUnique({
      where: { id: tool.id },
    });
    assert.equal(pending.status, "running");
    assert.equal(pending.resultJson, null);
  } finally {
    await database.$executeRawUnsafe("ALTER TABLE dbo.ConversationMessage DROP CONSTRAINT reject_add_event");
  }
  await repository.completeToolInvocation(id, tool.id, claim, result);
  assert.equal(
    (await repository.getSnapshot(id)).messages.filter((message) =>
      message.parts.some((part) => part.type === "cart_added"),
    ).length,
    1,
  );
});

test("unconfirmed outcomes and historical additions without metadata never fabricate inline additions", async () => {
  for (const status of [
    "handed_off",
    "uncertain",
    "cancelled",
    "needs_configuration",
    "added",
  ]) {
    const { id, tool } = await cartInvocation("add_to_cart", {
      productPath: "/products/shade",
    });
    const claim = executor();
    await repository.claimToolInvocation(id, tool.id, claim);
    await repository.completeToolInvocation(id, tool.id, claim, {
      productIds: [],
      outcome: { status, message: "Theme outcome." },
    });
    const snapshot = await repository.getSnapshot(id);
    assert.equal(
      snapshot.messages.some((message) =>
        message.parts.some((part) => part.type === "cart_added"),
      ),
      false,
      status,
    );
  }
});

test("timeout, End and restart preserve claimed cart uncertainty and unclaimed cancellation", async () => {
  for (const name of ["clear_cart", "add_to_cart"])
    for (const cleanup of ["timeout", "end", "restart"])
      for (const claimed of [false, true]) {
        const { id, tool } = await cartInvocation(
          name,
          name === "add_to_cart" ? { productPath: "/products/shade" } : {},
        );
        if (claimed)
          await repository.claimToolInvocation(id, tool.id, executor());
        if (cleanup === "timeout")
          await repository.failToolInvocation(id, tool.id, "Timed out.");
        if (cleanup === "end") await repository.endConversation(id);
        if (cleanup === "restart") {
          await database.conversation.update({
            where: { id },
            data: { pendingTurnExpiresAt: new Date(0) },
          });
          await repository.failPending(id);
        }
        const stored = await database.toolInvocation.findUnique({
          where: { id: tool.id },
        });
        assert.equal(
          JSON.parse(stored.resultJson).status,
          claimed ? "uncertain" : "cancelled",
          `${name}/${cleanup}/${claimed}`,
        );
      }
});

async function measurementTurn(text = "Enter these dimensions for my blind.") {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const { assistantId } = await repository.beginTurn(id, {
    requestId: randomUUID(), text,
  });
  return { id, assistantId };
}

test("combined measurement readings save exactly and publish one idempotent browser action", async () => {
  const { id, assistantId } = await measurementTurn();
  const productPath = "/products/shade";
  const readings = { width: 300.2, height: 400.7, unit: "mm", mount: "recess" };
  const input = {
    providerCallId: "save-and-apply",
    name: "apply_measurements",
    arguments: { productPath, readings },
  };
  const before = await repository.getSnapshot(id);
  const tool = await repository.createToolInvocation(id, assistantId, input);
  const draft = await repository.getMeasurementDraft(id, productPath);
  assert.deepEqual(draft, { productPath, ...readings, kind: "order", updatedAt: draft.updatedAt });
  assert.equal(tool.name, "apply_measurements");
  assert.deepEqual(tool.arguments, { productPath, draft });
  const reserved = await repository.getSnapshot(id);
  assert.equal(reserved.revision, before.revision + 1);
  assert.deepEqual(reserved.tools, [tool]);
  assert.equal(await database.toolInvocation.count({ where: { conversationId: id } }), 1);

  assert.deepEqual(await repository.createToolInvocation(id, assistantId, input), tool);
  await assert.rejects(repository.createToolInvocation(id, assistantId, {
    ...input,
    arguments: { productPath, readings: { ...readings, width: 301.2 } },
  }), { status: 400, message: /different arguments/ });
  assert.deepEqual(await repository.getMeasurementDraft(id, productPath), draft);
  assert.deepEqual(await repository.getSnapshot(id), reserved);

  const corrected = await repository.executeManualMeasurementTool(id, randomUUID(), "set_measurements", {
    ...readings, productPath, kind: "order", height: 420.3,
  });
  assert.notEqual(corrected.draft.updatedAt, draft.updatedAt);
  assert.deepEqual(await repository.createToolInvocation(id, assistantId, input), tool,
    "a transport retry must not replace a subsequent edit");
  await assert.rejects(repository.claimToolInvocation(id, tool.id, executor()), {
    status: 409, message: /saved measurements changed/,
  });
  assert.deepEqual(await repository.getMeasurementDraft(id, productPath), corrected.draft);
  assert.deepEqual((await repository.getSnapshot(id)).tools, [tool]);
});

test("combined measurement writes roll back if the browser command cannot be created", async () => {
  const { id, assistantId } = await measurementTurn();
  const productPath = "/products/shade";
  const original = await repository.executeManualMeasurementTool(id, randomUUID(), "set_measurements", {
    productPath, width: 30, height: 40, unit: "cm", kind: "order", mount: "exact",
  });
  const before = await repository.getSnapshot(id);
  const input = {
    providerCallId: "rollback-apply",
    name: "apply_measurements",
    arguments: { productPath, readings: { width: 32, height: 44, unit: "cm", mount: "exact" } },
  };
  await database.$executeRawUnsafe(`ALTER TABLE dbo.ToolInvocation WITH NOCHECK ADD CONSTRAINT reject_apply_measurements CHECK ([name] <> 'apply_measurements')`);
  try {
    await assert.rejects(repository.createToolInvocation(id, assistantId, input));
    assert.deepEqual(await repository.getMeasurementDraft(id, productPath), original.draft);
    assert.deepEqual(await repository.getSnapshot(id), before);
  } finally {
    await database.$executeRawUnsafe("ALTER TABLE dbo.ToolInvocation DROP CONSTRAINT reject_apply_measurements");
  }
  const tool = await repository.createToolInvocation(id, assistantId, input);
  assert.equal(tool.arguments.draft.width, 32);
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, executor()), { claimed: true });
});

test("apply rejects missing, window-only, or invalid dimensions and does not rewrite a saved order", async () => {
  const { id, assistantId } = await measurementTurn("Save these notes for now.");
  const productPath = "/products/shade";
  const readings = { width: 30, height: 40, unit: "cm", mount: "unknown" };
  const apply = (value) => repository.createToolInvocation(id, assistantId, {
    providerCallId: "apply-saved",
    name: "apply_measurements",
    arguments: { productPath, readings: value },
  });
  const empty = await repository.getSnapshot(id);
  await assert.rejects(apply(null), { status: 409 });
  assert.equal(await repository.getMeasurementDraft(id, productPath), null);
  assert.deepEqual(await repository.getSnapshot(id), empty);

  const save = (kind) => repository.executeMeasurementTool(id, assistantId, `save-${kind}`, "set_measurements", {
    productPath, ...readings, kind,
  });
  const window = await save("window");
  const withWindow = await repository.getSnapshot(id);
  assert.deepEqual(withWindow.tools, [], "save-only must not start a browser operation");
  await assert.rejects(apply(null), { status: 409 });
  await assert.rejects(apply({ ...readings, width: -1 }), { status: 400 });
  assert.deepEqual(await repository.getMeasurementDraft(id, productPath), window.draft);
  assert.deepEqual(await repository.getSnapshot(id), withWindow);

  const order = await save("order");
  assert.deepEqual((await repository.getSnapshot(id)).tools, [],
    "a draft explicitly saved without application still does not open the product form");
  const tool = await apply(null);
  assert.deepEqual(tool.arguments, { productPath, draft: order.draft });
  assert.deepEqual(await repository.getMeasurementDraft(id, productPath), order.draft);
});

test("measurement application uses an ordinary claim bound to the exact order draft and result fingerprint", async () => {
  const draft = {
    productPath: "/products/shade",
    width: 300,
    height: 400,
    unit: "mm",
    kind: "order",
    mount: "recess",
    updatedAt: new Date().toISOString(),
  };
  const { id, tool } = await cartInvocation("apply_measurements", {
    productPath: draft.productPath,
    draft,
  });
  const { updatedAt, ...values } = draft;
  await database.measurementDraft.create({
    data: { conversationId: id, ...values, updatedAt: new Date(updatedAt) },
  });
  const claim = executor();
  for (const confirmed of [true, false])
    await assert.rejects(
      repository.claimToolInvocation(id, tool.id, { ...claim, confirmed }),
      { status: 400 },
    );
  await database.measurementDraft.update({
    where: {
      conversationId_productPath: {
        conversationId: id,
        productPath: draft.productPath,
      },
    },
    data: { width: 350 },
  });
  await assert.rejects(repository.claimToolInvocation(id, tool.id, claim), {
    status: 409,
  });
  await database.measurementDraft.update({
    where: {
      conversationId_productPath: {
        conversationId: id,
        productPath: draft.productPath,
      },
    },
    data: { width: 300 },
  });
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, claim), {
    claimed: true,
  });
  assert.equal(
    (
      await database.toolInvocation.findUniqueOrThrow({
        where: { id: tool.id },
      })
    ).confirmedAt,
    null,
  );
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, claim), {
    claimed: true,
  });
  const outcome = {
    status: "applied",
    productPath: draft.productPath,
    draftUpdatedAt: updatedAt,
    message: "Exact dimensions were filled; review the form.",
  };
  await database.measurementDraft.update({
    where: {
      conversationId_productPath: {
        conversationId: id,
        productPath: draft.productPath,
      },
    },
    data: { updatedAt: new Date(Date.parse(updatedAt) + 1) },
  });
  await assert.rejects(repository.claimToolInvocation(id, tool.id, claim), {
    status: 409,
  });
  assert.deepEqual(
    await repository.claimToolInvocation(id, tool.id, executor()),
    { claimed: false },
  );
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, claim, {
      productIds: [],
      outcome: { ...outcome, draftUpdatedAt: new Date(0).toISOString() },
    }),
    { status: 400 },
  );
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [],
    outcome,
  });
  const savedRevision = (await repository.getSnapshot(id)).revision;
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [],
    outcome,
  });
  assert.equal(
    (await repository.getSnapshot(id)).revision,
    savedRevision,
    "lost result responses retry without rechecking a later draft or repeating execution",
  );
  assert.deepEqual(
    JSON.parse(
      (await database.toolInvocation.findUnique({ where: { id: tool.id } }))
        .resultJson,
    ),
    outcome,
  );
});

test("rejected native dimensions remain a precise durable result without a cart event or changed draft", async () => {
  const draft = {
    productPath: "/products/shade",
    width: 70,
    height: 35,
    unit: "cm",
    kind: "order",
    mount: "recess",
    updatedAt: new Date().toISOString(),
  };
  const { id, tool } = await cartInvocation("apply_measurements", {
    productPath: draft.productPath,
    draft,
  });
  const { updatedAt, ...values } = draft;
  await database.measurementDraft.create({
    data: { conversationId: id, ...values, updatedAt: new Date(updatedAt) },
  });
  const claim = executor();
  assert.equal(
    (await repository.claimToolInvocation(id, tool.id, claim)).claimed,
    true,
  );
  const outcome = {
    status: "invalid_measurements",
    productPath: draft.productPath,
    draftUpdatedAt: updatedAt,
    message:
      "Drop 35 cm is below this product's minimum of 40 cm. No dimensions were entered.",
  };
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [],
    outcome,
  });
  const saved = await database.toolInvocation.findUniqueOrThrow({
    where: { id: tool.id },
  });
  assert.equal(
    saved.status,
    "complete",
    "the tool completed with a known rejection, not an unknown mutation",
  );
  assert.deepEqual(JSON.parse(saved.resultJson), outcome);
  const measurement = await database.measurementDraft.findFirstOrThrow({
    where: { conversationId: id },
  });
  assert.equal(measurement.width, 70);
  assert.equal(measurement.height, 35);
  assert.equal(measurement.updatedAt.toISOString(), updatedAt);
  const snapshot = await repository.getSnapshot(id);
  assert.equal(
    snapshot.messages.some((row) =>
      row.parts.some((part) => part.type === "cart_added"),
    ),
    false,
  );
  assert.equal(
    (await repository.claimToolInvocation(id, tool.id, executor())).claimed,
    false,
  );
});

test("interrupted measurement applications retain claim uncertainty without cart confirmation and never replay", async () => {
  for (const cleanup of ["timeout", "end", "restart", "browser-error"]) {
    for (const claimed of [false, true]) {
      if (cleanup === "browser-error" && !claimed) continue;
      const draft = {
        productPath: "/products/shade",
        width: 300,
        height: 300,
        unit: "mm",
        kind: "order",
        mount: "recess",
        updatedAt: new Date().toISOString(),
      };
      const { id, turn, tool } = await cartInvocation("apply_measurements", {
        productPath: draft.productPath,
        draft,
      });
      const { updatedAt, ...values } = draft;
      await database.measurementDraft.create({
        data: { conversationId: id, ...values, updatedAt: new Date(updatedAt) },
      });
      const claim = executor();
      if (claimed) await repository.claimToolInvocation(id, tool.id, claim);
      if (cleanup === "timeout")
        await repository.failToolInvocation(id, tool.id, "Timed out.");
      if (cleanup === "end") await repository.endConversation(id);
      if (cleanup === "restart") {
        await database.conversation.update({
          where: { id },
          data: { pendingTurnExpiresAt: new Date(0) },
        });
        await repository.failPending(id);
      }
      if (cleanup === "browser-error")
        await repository.completeToolInvocation(id, tool.id, claim, {
          productIds: [],
          error: "The page disappeared before the result was returned.",
        });
      const stored = await database.toolInvocation.findUniqueOrThrow({
        where: { id: tool.id },
      });
      const outcome = JSON.parse(stored.resultJson);
      assert.equal(stored.confirmedAt, null);
      assert.equal(stored.status, "failed");
      assert.equal(
        outcome.status,
        claimed ? "uncertain" : "cancelled",
        `${cleanup}/${claimed}`,
      );
      assert.equal(outcome.productPath, draft.productPath);
      assert.equal(outcome.draftUpdatedAt, draft.updatedAt);
      if (!claimed) assert.match(outcome.message, /did not start/);
      if (cleanup !== "end")
        assert.deepEqual(
          await repository.claimToolInvocation(id, tool.id, claim),
          {
            claimed: false,
          },
        );
      await assert.rejects(
        repository.createToolInvocation(id, turn.assistantId, {
          providerCallId: stored.providerCallId,
          name: stored.name,
          arguments: JSON.parse(stored.argumentsJson),
        }),
        { status: 409 },
      );
      if (claimed)
        await assert.rejects(
          repository.completeToolInvocation(id, tool.id, claim, {
            productIds: [],
            outcome: {
              status: "applied",
              productPath: draft.productPath,
              draftUpdatedAt: updatedAt,
              message: "A late result must not overwrite uncertainty.",
            },
          }),
          { status: 409 },
        );
    }
  }
});

test("credentials are hashed, scoped to their conversation, and expire", async () => {
  const first = await createTestConversation(repository, shop, origin);
  const second = await createTestConversation(repository, shop, origin);
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(
    first.apiBaseUrl,
    "https://roman.example.test/api/conversations",
  );
  assert.deepEqual(first.conversation, {
    id: first.conversationId,
    status: "active",
    revision: 0,
    messages: [],
    busy: false,
    tools: [],
    current: { activeProduct: null, hasCustomerReply: false, pendingQuestion: null },
    history: { start: 0, end: 0, before: null, entries: [] },
    historyUpdates: [],
  });
  const row = await database.conversation.findUniqueOrThrow({
    where: { id: first.conversationId },
  });
  assert.match(row.credentialHash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(row).includes(first.token));
  assert.equal(
    (await repository.authorizeCredential(first.conversationId, first.token))
      .shop,
    shop,
  );
  await assert.rejects(
    repository.authorizeCredential(first.conversationId, second.token),
    { status: 401 },
  );
  await database.conversation.update({
    where: { id: first.conversationId },
    data: { credentialExpiresAt: new Date(0) },
  });
  await assert.rejects(
    repository.authorizeCredential(first.conversationId, first.token),
    { status: 401 },
  );
});

test("valid activity renews a near-expiry credential without reviving expired or invalid tokens", async () => {
  const first = await createTestConversation(repository, shop, origin);
  const nearExpiry = new Date(Date.now() + 60_000);
  await database.conversation.update({where:{id:first.conversationId},data:{credentialExpiresAt:nearExpiry}});
  await assert.rejects(repository.authorizeCredential(first.conversationId, "invalid"), {status:401});
  assert.equal((await database.conversation.findUniqueOrThrow({where:{id:first.conversationId}})).credentialExpiresAt.getTime(), nearExpiry.getTime());
  const renewed = await repository.authorizeCredential(first.conversationId, first.token);
  assert.ok(new Date(renewed.credentialExpiresAt ?? renewed.expiresAt).getTime() > Date.now() + 6 * 86400_000);
});

test("active chat renewal stops at the absolute content-retention boundary", async () => {
  const { conversationId: id, token } = await createTestConversation(repository, shop, origin);
  const now = Date.now();
  const retentionMs = 90 * 86_400_000;
  const createdAt = new Date(now - retentionMs + 3_600_000);
  await database.conversation.update({
    where: { id },
    data: { createdAt, credentialExpiresAt: new Date(now + 60_000) },
  });
  const authorized = await repository.authorizeCredential(id, token);
  assert.equal(authorized.expiresAt.getTime(), createdAt.getTime() + retentionMs);
  await database.conversation.update({
    where: { id }, data: { createdAt: new Date(now - retentionMs - 60_000) },
  });
  await assert.rejects(repository.authorizeCredential(id, token), { status: 401 });
});

test("an ended chat preserves a short read window and does not renew", async () => {
  const { conversationId: id, token } = await createTestConversation(repository, shop, origin);
  const start = Date.now();
  await repository.endConversation(id);
  const { status, expiresAt } = await repository.authorizeCredential(id, token);
  assert.equal(status, "ended");
  assert.ok(expiresAt.getTime() >= start + 15 * 60_000);
  assert.ok(expiresAt.getTime() <= Date.now() + 15 * 60_000);
  await repository.endConversation(id);
  assert.equal((await repository.authorizeCredential(id, token)).expiresAt.getTime(), expiresAt.getTime());
  await database.conversation.update({
    where: { id }, data: { credentialExpiresAt: new Date(start - 1) },
  });
  await assert.rejects(repository.authorizeCredential(id, token), { status: 401 });
});

test("private window and layer notes and a model-owned checkpoint commit with the reply and survive reload", async () => {
  const {conversationId:id}=await createTestConversation(repository, shop,origin);
  const turn=await repository.beginTurn(id,{requestId:randomUUID(),text:"A blind and curtains for the kitchen, then the bedroom"});
  const contextCheckpoint={model:"gpt-6-luna",throughSequence:turn.memory.throughSequence,input:[
    {type:"compaction",encrypted_content:"opaque-fixture"},
    {role:"assistant",content:"Let's start with the kitchen blind."},
  ]};
  await repository.finishTurn(id,turn.assistantId,{
    status:"complete",text:"Let's start with the kitchen blind.",model:"gpt-6-luna-snapshot",requestedModel:"gpt-6-luna",
    memoryUpdate:{set:[
      {key:"kitchen",text:"Blind first, curtain layer pending; visualize both together when available. Customer prefers green."},
      {key:"bedroom",text:"Return here after kitchen. No measurements yet."},
    ],forget:[]},contextCheckpoint,
  });
  const reloaded=loadRepository();
  const next=await reloaded.beginTurn(id,{requestId:randomUUID(),text:"Actually blue for the kitchen"});
  assert.match(next.memory.memo.kitchen,/curtain layer pending/);
  assert.match(next.memory.memo.bedroom,/Return here/);
  assert.deepEqual(next.memory.checkpoints,[contextCheckpoint]);
  assert.equal(typeof next.memory.recall,"function");
  assert.ok(next.history.some(item=>item.source==="memory"&&item.text.includes("bedroom")));
  await repository.finishTurn(id,next.assistantId,{
    status:"complete",text:"Blue for the kitchen.",memoryUpdate:{set:[{key:"kitchen",text:"Blue replaces green. Blind first; curtain pending."}],forget:[]},
  });
  const state=await reloaded.getSnapshot(id);
  assert.ok(!JSON.stringify(state).includes("curtain pending"));
  assert.ok(!JSON.stringify(state).includes("opaque-fixture"));
  assert.ok(!JSON.stringify(state).includes("memoJson"));
  const row=await database.conversation.findUniqueOrThrow({where:{id}});
  assert.equal(JSON.parse(row.memoJson).bedroom,"Return here after kitchen. No measurements yet.");
  const voice=await reloaded.getModelHistory(id);
  assert.ok(voice.some(item=>item.source==="memory"&&item.text.includes("Blue replaces green")));
});

test("reviewed memo checkpoints commit atomically and retire legacy provider state without covering later captions", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Kitchen blind first, then curtains" });
  await database.conversationContext.create({ data: {
    conversationId: id, model: repository.PRIMARY_TEXT_MODEL, throughSequence: 0,
    inputJson: JSON.stringify([{ type: "compaction", encrypted_content: "legacy-private-context" }]),
  } });
  // Work arriving during generation must remain outside the reviewed frontier.
  await database.conversationMessage.create({ data: {
    id: randomUUID(), conversationId: id, requestId: randomUUID(), sequence: 2,
    role: "user", status: "complete", partsJson: JSON.stringify([{ type: "text", text: "Later correction: blue" }]),
  } });
  await database.conversation.update({ where: { id }, data: { nextSequence: 3 } });
  await repository.finishTurn(id, turn.assistantId, {
    status: "complete", text: "Let's measure the blind.", memoCheckpoint: turn.memory.throughSequence,
    memoryUpdate: { set: [{ key: "kitchen", text: "Blind first; return to curtain. Source 0." }], forget: [] },
  });
  const saved = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(saved.memoThroughSequence, 1);
  assert.equal(await database.conversationContext.count({ where: { conversationId: id } }), 0);
  const next = await repository.beginTurn(id, { requestId: randomUUID(), text: "Continue" });
  assert.equal(next.memory.memoThroughSequence, 1);
  assert.ok(next.history.some(item => item.text.includes("Later correction: blue")));
  assert.match(next.memory.memo.kitchen, /return to curtain/);
  await repository.finishTurn(id, next.assistantId, {
    status: "complete", text: "Next step", memoCheckpoint: next.memory.throughSequence,
  });
  assert.equal((await database.conversation.findUniqueOrThrow({ where: { id } })).memoThroughSequence, next.memory.throughSequence,
    "reviewed-with-no-change advances the checkpoint without replacing notes");
});

test("invalid or unsuccessful completions cannot advance the reviewed memo frontier", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Measure the kitchen" });
  await assert.rejects(repository.finishTurn(id, turn.assistantId, {
    status: "complete", text: "Wrong cursor", memoCheckpoint: turn.memory.throughSequence + 1,
    memoryUpdate: { set: [{ key: "bad", text: "Must not commit" }], forget: [] },
  }), /reviewed memory checkpoint/);
  let row = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(row.memoThroughSequence, -1);
  assert.equal(row.memoJson, "{}");
  await repository.finishTurn(id, turn.assistantId, { status: "failed", text: "", memoCheckpoint: turn.memory.throughSequence });
  await repository.finishTurn(id, turn.assistantId, { status: "complete", text: "Late", memoCheckpoint: turn.memory.throughSequence });
  row = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(row.memoThroughSequence, -1);
  const cancelled = await repository.beginTurn(id, { requestId: randomUUID(), text: "Continue" });
  await database.conversationMessage.update({ where: { id: cancelled.assistantId }, data: { role: "context" } });
  await repository.finishTurn(id, cancelled.assistantId, {
    status: "cancelled", text: "", memoCheckpoint: cancelled.memory.throughSequence,
    memoryUpdate: { set: [{ key: "cancelled", text: "Must not persist" }], forget: [] },
  });
  row = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(row.memoThroughSequence, -1, "silently retired voice rows are not reviewed answers");
  assert.equal(row.memoJson, "{}");
});

test("all confirmed native receipts after the memo checkpoint survive unsuccessful replies", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const stamp = new Date().toISOString();
  const owners = Array.from({ length: 10 }, (_, index) => ({
    id: randomUUID(), conversationId: id, requestId: randomUUID(), sequence: index + 2,
    role: "assistant", status: "failed", partsJson: "[]",
  }));
  await database.conversationMessage.createMany({ data: owners });
  await database.toolInvocation.createMany({ data: owners.map((owner, index) => ({
    id: randomUUID(), providerCallId: randomUUID(), conversationId: id, assistantId: owner.id,
    name: "apply_measurements", status: "complete", completedAt: new Date(),
    argumentsJson: JSON.stringify({ productPath: "/products/synthetic", draft: {
      productPath: "/products/synthetic", width: 100 + index, height: 180, unit: "cm", kind: "order", mount: "recess", updatedAt: stamp,
    } }),
    resultJson: JSON.stringify({ status: "applied", productPath: "/products/synthetic", draftUpdatedAt: stamp, message: `Confirmed entry ${index}` }),
  })) });
  await database.conversation.update({ where: { id }, data: { nextSequence: 12, memoThroughSequence: 1 } });
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "What was completed?" });
  const receipts = turn.history.filter(item => item.text.startsWith("Storefront action:"));
  assert.equal(receipts.length, 10, "an eight-result convenience cap must not hide unreviewed effects");
  for (let index = 0; index < 10; index++)
    assert.ok(receipts.some(item => item.text.includes(`Confirmed entry ${index}`)));
});

test("long reviewed conversations retain bounded complete exchanges and retrieve original history on demand", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const messages = Array.from({ length: 40 }, (_, sequence) => ({
    id: randomUUID(), conversationId: id, requestId: `history-${sequence}`,
    sequence, role: sequence % 2 ? "assistant" : "user", status: "complete",
    partsJson: JSON.stringify([{ type: "text", text: `original-${sequence} ${"detail ".repeat(700)}` }]),
  }));
  await database.conversationMessage.createMany({ data: messages });
  await database.conversation.update({ where: { id }, data: {
    nextSequence: 40, memoThroughSequence: 39,
    memoJson: JSON.stringify({ kitchen: "Blinds completed; curtains pending. Source 1." }),
  } });
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Return to the curtains" });
  assert.equal(turn.history[0].source, "history_boundary");
  assert.ok(!turn.history.some(item => item.text.startsWith("original-0 ")));
  assert.ok(turn.history.some(item => item.text === "Return to the curtains"));
  assert.ok(turn.history.filter(item => item.sequence <= 39)
    .reduce((bytes, item) => bytes + Buffer.byteLength(item.text) + 32, 0) <= 32000);
  for (let sequence = 0; sequence < 40; sequence += 2) {
    assert.equal(turn.history.some(item => item.sequence === sequence), turn.history.some(item => item.sequence === sequence + 1));
  }
  const recalled = await turn.memory.recall({ query: "original-0", beforeSequence: null }, new AbortController().signal);
  assert.ok(recalled.entries.some(item => item.source === "message:0"));
  assert.equal(await database.conversationMessage.count({ where: { conversationId: id } }), 42);
  assert.deepEqual(await turn.memory.historyForModel("another-model"), turn.history);
});

test("invalid, failed and late replies cannot partially change memory or context", async () => {
  const {conversationId:id}=await createTestConversation(repository, shop,origin);
  const turn=await repository.beginTurn(id,{requestId:randomUUID(),text:"Measure the kitchen"});
  const patch={set:[{key:"kitchen",text:"Unfinished measuring task"}],forget:[]};
  await assert.rejects(repository.finishTurn(id,turn.assistantId,{
    status:"complete",text:"A response",memoryUpdate:patch,
    contextCheckpoint:{model:"foreign-model",throughSequence:1,input:[{type:"compaction",encrypted_content:"invalid-owner"}]},
    model:"gpt-6-luna",
  }),/checkpoint owner/);
  assert.equal((await database.conversation.findUniqueOrThrow({where:{id}})).memoJson,"{}");
  assert.equal((await database.conversationMessage.findUniqueOrThrow({where:{id:turn.assistantId}})).status,"pending");
  await assert.rejects(repository.finishTurn(id,turn.assistantId,{
    status:"complete",text:"A response",memoryUpdate:patch,
    questionPresentation:{callId:randomUUID(),question:"Pick one",answers:["Same","Same"]},
  }));
  assert.equal((await database.conversation.findUniqueOrThrow({where:{id}})).memoJson,"{}");
  await repository.finishTurn(id,turn.assistantId,{status:"failed",text:"",memoryUpdate:patch});
  await repository.finishTurn(id,turn.assistantId,{status:"complete",text:"Late",memoryUpdate:patch});
  assert.equal((await database.conversation.findUniqueOrThrow({where:{id}})).memoJson,"{}");
  assert.equal(await database.conversationContext.count(),0);
});

test("older evidence recall is conversation-scoped, bounded and cancellable", async () => {
  const first=await createTestConversation(repository, shop,origin);
  const second=await createTestConversation(repository, shop,origin);
  for (const [id,text] of [[first.conversationId,"Kitchen curtain must be blue"],[second.conversationId,"Kitchen curtain secret from another customer"]]) {
    const turn=await repository.beginTurn(id,{requestId:randomUUID(),text});
    await repository.finishTurn(id,turn.assistantId,{status:"complete",text:"Noted"});
  }
  const request=await repository.beginTurn(first.conversationId,{requestId:randomUUID(),text:"What do you recall about my Kitchen curtain?"});
  const result=await request.memory.recall({query:"Kitchen curtain",beforeSequence:null},new AbortController().signal);
  assert.equal(result.referenceOnly,true);
  assert.match(JSON.stringify(result.entries),/must be blue/);
  assert.doesNotMatch(JSON.stringify(result.entries),/What do you recall/);
  assert.ok(!JSON.stringify(result).includes("another customer"));
  assert.equal(result.nextBeforeSequence,0);
  const older=await request.memory.recall({query:"",beforeSequence:0},new AbortController().signal);
  assert.deepEqual(older.entries,[]);
  await assert.rejects(request.memory.recall({query:"",beforeSequence:null},AbortSignal.abort()));
});

test("scope revocation and uninstall deny credentials while retaining the conversation", async () => {
  const credential = await createTestConversation(repository, shop, origin);
  await database.session.update({
    where: { id: `offline_${shop}` },
    data: { scope: "" },
  });
  await assert.rejects(
    repository.authorizeCredential(credential.conversationId, credential.token),
    { status: 401 },
  );
  await database.session.update({
    where: { id: `offline_${shop}` },
    data: { scope: "write_app_proxy" },
  });
  assert.ok(
    await repository.authorizeCredential(
      credential.conversationId,
      credential.token,
    ),
  );
  await database.session.deleteMany();
  await assert.rejects(
    repository.authorizeCredential(credential.conversationId, credential.token),
    { status: 401 },
  );
  assert.equal(await database.conversation.count(), 1);
});

test("authorization reads the bearer and fresh offline installation in one query", async () => {
  const { conversationId, token } = await createTestConversation(repository, shop, origin);
  const offlineId = `offline_${shop}`;
  await database.session.update({
    where: { id: offlineId },
    data: { scope: "read_products, write_app_proxy " },
  });
  await database.session.create({
    data: {
      id: `online_${shop}`,
      shop,
      state: "test",
      isOnline: true,
      accessToken: "online-fixture",
      scope: "write_app_proxy",
    },
  });
  const probes = await captureProbeQueries(async (repo) => {
    const authorization = await repo.authorizeCredential(conversationId, token);
    assert.equal(authorization.id, conversationId);
    assert.equal(authorization.shop, shop);
    assert.deepEqual(Object.keys(authorization).sort(),
      ["expiresAt", "galleryOwnerId", "id", "origin", "romanProfileId", "shop", "status"]);
  });
  assert.equal(probes.length, 1);
  await database.session.update({
    where: { id: offlineId },
    data: { accessToken: "" },
  });
  await assert.rejects(repository.authorizeCredential(conversationId, token), { status: 401 });
  await database.session.delete({ where: { id: offlineId } });
  await assert.rejects(repository.authorizeCredential(conversationId, token), { status: 401 });
});

test("authorization uses the canonical offline installation when duplicate rows exist", async () => {
  const { conversationId, token } = await createTestConversation(repository, shop, origin);
  await database.session.create({
    data: {
      id: `legacy_${shop}`,
      shop,
      state: "test",
      isOnline: false,
      accessToken: "legacy-test-install-token",
      scope: "read_products",
    },
  });
  const probes = await captureProbeQueries(async (repo) => {
    assert.equal((await repo.authorizeCredential(conversationId, token)).id, conversationId);
  });
  assert.equal(probes.length, 1);

  await database.session.update({
    where: { id: `legacy_${shop}` },
    data: { scope: "write_app_proxy" },
  });
  await database.session.delete({ where: { id: `offline_${shop}` } });
  await assert.rejects(repository.authorizeCredential(conversationId, token), { status: 401 });
});

test("turns persist ordered public messages and deduplicate the exact request", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const input = {
    requestId: randomUUID(),
    text: "Which blind fits a sunny room?",
  };
  const started = await repository.beginTurn(id, input);
  assert.equal(started.snapshot.busy, true);
  assert.equal(started.snapshot.messages[0].requestId, input.requestId);
  assert.notEqual(started.snapshot.messages[0].id, input.requestId);
  assert.equal(started.snapshot.messages[1].requestId, undefined);
  assert.deepEqual(started.history, [{ role: "user", text: input.text, sequence: 0, endSequence: 0 }]);
  assert.deepEqual(
    started.snapshot.messages.map(({ role, status }) => [role, status]),
    [
      ["user", "complete"],
      ["assistant", "pending"],
    ],
  );
  assert.equal((await repository.beginTurn(id, input)).assistantId, null);
  await assert.rejects(
    repository.beginTurn(id, { ...input, text: "Changed message" }),
    { status: 400 },
  );
  await assert.rejects(
    repository.beginTurn(id, {
      requestId: randomUUID(),
      text: "Second message",
    }),
    { status: 409 },
  );
  await repository.finishTurn(id, started.assistantId, {
    text: "Consider light filtering.",
    status: "complete",
    model: "test-model",
    serviceTier: "priority",
  });
  const persisted = await loadRepository().getSnapshot(id);
  assert.equal(persisted.busy, false);
  assert.equal(persisted.messages[0].requestId, input.requestId);
  assert.equal(persisted.messages[1].id, started.assistantId);
  assert.equal(
    persisted.messages[1].parts[0].text,
    "Consider light filtering.",
  );
  assert.deepEqual(Object.keys(persisted.messages[1]).sort(), [
    "createdAt",
    "endSequence",
    "id",
    "parts",
    "role",
    "sequence",
    "sourceEndSequence",
    "sourceSequence",
    "status",
  ]);
  const next = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "What about glare?",
  });
  assert.deepEqual(
    next.history.map(({ role }) => role),
    ["user", "assistant", "user"],
  );
});

test("a finished reply delta projects the exact terminal row and retains authoritative current state", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const oldProduct = { path: "/products/earlier-blind", title: "Earlier blind" };
  const history = [
    { role: "context", parts: [{ type: "navigation", version: 1, invocationId: randomUUID(), ...oldProduct }] },
    ...Array.from({ length: 264 }, (_, index) => ({
      role: index % 2 ? "assistant" : "user",
      parts: [{ type: "text", text: "Earlier text" }],
    })),
  ];
  await database.conversationMessage.createMany({
    data: history.map(({ role, parts }, sequence) => ({
      id: randomUUID(), requestId: randomUUID(), conversationId: id,
      sequence, role, partsJson: JSON.stringify(parts), status: "complete",
    })),
  });
  await database.conversation.update({
    where: { id }, data: { nextSequence: history.length, revision: 10 },
  });
  const input = { requestId: randomUUID(), text: "What now?" };
  const { snapshot: admitted, assistantId } = await repository.beginTurn(id, input);
  const expected = { revision: admitted.revision, assistantId, requestId: input.requestId };
  assert.equal(await repository.getFinishedTurn(id, expected), undefined, "pending is not terminal");
  await repository.finishTurn(id, assistantId, {
    status: "complete", text: "Both could work.",
    questionPresentation: { callId: "ordinary-question", question: "Which finish?", answers: ["Wood", "Fabric"] },
  });

  const delta = await repository.getFinishedTurn(id, expected);
  const full = await repository.getSnapshot(id);
  const terminal = full.history.entries.at(-1);
  assert.ok(full.history.entries.length > 1);
  assert.deepEqual(delta, {
    id, kind: "turnFinished", assistantId, requestId: input.requestId,
    fromRevision: expected.revision, revision: full.revision, streamRevision: 0,
    history: { start: terminal.sequence, end: terminal.sequence + 1, before: terminal.sequence, entries: [terminal] },
    current: full.current,
  });
  assert.deepEqual(delta.current.activeProduct, oldProduct);
  assert.equal(delta.current.pendingQuestion.question, "Which finish?");
  assert.equal(await repository.getFinishedTurn(id, { ...expected, revision: expected.revision - 1 }), undefined);
  assert.equal(await repository.getFinishedTurn(id, { ...expected, assistantId: randomUUID() }), undefined);
  assert.equal(await repository.getFinishedTurn(id, { ...expected, requestId: randomUUID() }), undefined);
  const { conversationId: other } = await createTestConversation(repository, shop, origin);
  assert.equal(await repository.getFinishedTurn(other, expected), undefined);
  await repository.appendJourney(id, pageView({ path: "/products/other" }));
  assert.equal(await repository.getFinishedTurn(id, expected), undefined, "new durable rows require a snapshot");
});

test("a compact reply includes its question but not its private measurement lookups", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const productPath = "/products/window-blind";
  await repository.executeManualMeasurementTool(id, randomUUID(), "set_measurements", {
    productPath, width: 465, height: 847, unit: "mm", kind: "window", mount: "unknown",
  });
  const before = await repository.getSnapshot(id);
  const requestId = randomUUID();
  const { accepted, prepare } = await repository.beginTurn(
    id, { requestId, text: "Do you have my measurements?" }, undefined, undefined, undefined, undefined, before.revision,
  );
  assert.equal(accepted.kind, "turnAccepted");
  const { assistantId, revision } = accepted;
  await prepare();
  const found = await repository.executeMeasurementTool(id, assistantId, "read-saved", "get_measurements", { productPath });
  const missing = await repository.executeMeasurementTool(
    id, assistantId, "read-missing", "get_measurements", { productPath: "/products/other-blind" },
  );
  assert.equal(found.status, "found");
  assert.equal(missing.status, "not_found");
  const pending = await repository.getSnapshot(id);
  assert.equal(pending.revision, revision);
  assert.deepEqual(pending.tools, []);

  await repository.finishTurn(id, assistantId, {
    status: "complete", text: "I have the first window's size.",
    questionPresentation: { callId: "sizes-question", question: "Which window next?", answers: ["Front", "Back"] },
  });
  const delta = await repository.getFinishedTurn(id, { revision, assistantId, requestId });
  const full = await repository.getSnapshot(id);
  assert.equal(delta.kind, "turnFinished");
  assert.equal(delta.revision, revision + 1);
  assert.deepEqual(delta.history.entries, full.history.entries.slice(-1));
  assert.deepEqual(delta.current, full.current);
  assert.equal(delta.current.pendingQuestion.question, "Which window next?");
  assert.deepEqual(full.tools, []);
  const receipts = await database.toolInvocation.findMany({
    where: { assistantId, name: "get_measurements", status: "complete" },
    orderBy: { providerCallId: "asc" },
  });
  assert.deepEqual(receipts.map(({ resultJson }) => JSON.parse(resultJson)), [missing, found]);
});

test("a finished reply delta follows linked Gallery state without a selected photo", async () => {
  const owner = await database.galleryOwner.create({
    data: { id: randomUUID(), shop, origin, tokenHash: randomUUID() },
  });
  const { conversationId: id } = await createTestConversation(repository, shop, origin, owner.id);
  const requestId = randomUUID();
  const { snapshot: admitted, assistantId } = await repository.beginTurn(id, { requestId, text: "A plain question." });
  await repository.finishTurn(id, assistantId, { status: "complete", text: "An ordinary answer." });
  const expected = { revision: admitted.revision, assistantId, requestId };
  const linked = await repository.getFinishedTurn(id, expected);
  assert.equal(linked.current.selectedWindow, null);
  assert.equal(typeof linked.current.galleryEnabled, "boolean");
  assert.deepEqual(linked.current, (await repository.getSnapshot(id)).current);

  // An external revocation need not change the conversation revision.
  await database.galleryOwner.update({ where: { id: owner.id }, data: { revokedAt: new Date() } });
  const revoked = await repository.getFinishedTurn(id, expected);
  assert.equal(revoked.revision, linked.revision);
  assert.equal(revoked.current.galleryEnabled, undefined);
  assert.deepEqual(revoked.current, (await repository.getSnapshot(id)).current);
});

test("a finished reply delta declines selected photos, voice, tools and failed replies", async () => {
  for (const scenario of ["selected photo", "voice", "tool", "measurement write", "failed measurement lookup", "navigation", "failed"]) {
    const { conversationId: id } = await createTestConversation(repository, shop, origin);
    const requestId = randomUUID();
    const { snapshot: admitted, assistantId } = await repository.beginTurn(id, { requestId, text: "A plain question." });
    await repository.finishTurn(id, assistantId, {
      ...(scenario === "failed"
        ? { status: "failed", text: "", error: "Failed." }
        : { status: "complete", text: "A short answer." }),
      ...(scenario === "navigation" ? { questionPresentation: {
        callId: "question-with-navigation", question: "Which finish?", answers: ["Wood", "Fabric"],
        navigationActions: [{ label: "View Cart", view: "cart" }],
      } } : {}),
    });
    // These fixtures keep the same revision deliberately, so the specific
    // scope guards prove they fall back without relying on a version mismatch.
    if (scenario === "selected photo") {
      const owner = await database.galleryOwner.create({
        data: { id: randomUUID(), shop, origin, tokenHash: randomUUID() },
      });
      await database.conversation.update({
        where: { id }, data: { galleryOwnerId: owner.id, selectedWindowPhotoId: randomUUID() },
      });
    }
    if (scenario === "voice") await database.voiceSession.create({
      data: {
        id: randomUUID(), conversationId: id, clientId: randomUUID(),
        status: "closed", leaseExpiresAt: new Date(), closedAt: new Date(),
      },
    });
    if (scenario === "tool" || scenario === "measurement write" || scenario === "failed measurement lookup") await database.toolInvocation.create({
      data: {
        id: randomUUID(), conversationId: id, assistantId,
        providerCallId: "another-tool", argumentsJson: "{}",
        name: scenario === "tool" ? "get_store_support" : scenario === "measurement write" ? "set_measurements" : "get_measurements",
        status: scenario === "failed measurement lookup" ? "failed" : "complete",
      },
    });
    assert.equal(await repository.getFinishedTurn(id, { revision: admitted.revision, assistantId, requestId }), undefined, scenario);
  }
});

test("plain text claims commit before constructing the model and public snapshots", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const queries = await captureProbeQueries(async (probeRepository) => {
    const started = await probeRepository.beginTurn(id, { requestId: randomUUID(), text: "Help me measure." });
    assert.equal(started.snapshot.busy, true);
    assert.equal(started.history[0].text, "Help me measure.");
  });
  const commit = queries.findIndex((query) => /^COMMIT\b/.test(query));
  const evidence = queries.findIndex((query) => /FORCESEEK .*ConversationMessage_conversationId_evidenceNavigation_sequence_idx/i.test(query));
  assert.ok(commit >= 0 && evidence > commit, queries.join("\n"));
});

test("post-claim preparation rechecks the revision if the storefront page changes", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const phases = [];
  const path = "/products/boundary-check";
  const started = await repository.beginTurn(
    id, { requestId: randomUUID(), text: "Help me measure this blind." }, undefined, undefined, undefined,
    async (operation, phase) => {
      phases.push(phase);
      const result = await operation();
      if (phase === "admission") await repository.appendJourney(id, pageView({ path }));
      return result;
    },
  );
  assert.deepEqual(phases, ["admission", "continuation"]);
  assert.equal(started.guidePage.productPath, path);
  assert.equal(started.snapshot.busy, true);
  assert.equal(await database.conversationMessage.count({
    where: { conversationId: id, role: "assistant", status: "pending" },
  }), 1);
});

test("failed preparation closes the exact accepted reply without replaying the input", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  await database.conversation.update({ where: { id }, data: { memoJson: "unreadable" } });
  const requestId = randomUUID();
  await assert.rejects(repository.beginTurn(id, { requestId, text: "Help me measure." }), SyntaxError);
  const snapshot = await repository.getSnapshot(id);
  assert.equal(snapshot.busy, false);
  assert.deepEqual(snapshot.messages.map(({ role, status }) => [role, status]), [
    ["user", "complete"], ["assistant", "failed"],
  ]);
  const conversation = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(conversation.pendingRequestId, null);
  assert.equal(conversation.turnCount, 1);
});

test("simultaneous retries of one message keep one durable pending owner", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const input = { requestId: randomUUID(), text: "Help me measure." };
  const results = await Promise.all([
    repository.beginTurn(id, input),
    repository.beginTurn(id, input),
  ]);
  const claimed = results.find((result) => result.assistantId);
  assert.ok(claimed);
  assert.equal(results.filter((result) => result.assistantId === null).length, 1);
  assert.ok(results.every((result) => result.snapshot.busy));
  const conversation = await database.conversation.findUniqueOrThrow({
    where: { id },
    include: { messages: { orderBy: { sequence: "asc" } } },
  });
  assert.equal(conversation.pendingRequestId, input.requestId);
  assert.equal(conversation.turnCount, 1);
  assert.deepEqual(conversation.messages.map(({ role, id }) => [role, id]), [
    ["user", claimed.snapshot.messages[0].id],
    ["assistant", claimed.assistantId],
  ]);
});

test("simultaneous turns cannot create two pending replies", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const results = await Promise.allSettled([
    repository.beginTurn(id, { requestId: randomUUID(), text: "First" }),
    repository.beginTurn(id, { requestId: randomUUID(), text: "Second" }),
  ]);
  assert.equal(
    results.filter(({ status }) => status === "fulfilled").length,
    1,
  );
  const rejected = results.find(({ status }) => status === "rejected");
  assert.equal(rejected.reason.status, 409);
  assert.equal(
    await database.conversationMessage.count({
      where: { conversationId: id, status: "pending" },
    }),
    1,
  );
  assert.equal(
    await database.conversationMessage.count({ where: { conversationId: id } }),
    2,
  );
});

test("a second server respects a live turn, recovers its expired lease and fences the old publisher", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const input = { requestId: randomUUID(), text: "Old question" };
  const started = await repository.beginTurn(id, input);
  const peer = loadRepository();
  await peer.failPending(id);
  assert.equal((await peer.getSnapshot(id)).busy, true);
  assert.equal((await peer.beginTurn(id, input)).assistantId, null);
  assert.equal((await peer.replayTextTurn(id, input)).busy, true);
  await assert.rejects(peer.replayTextTurn(id, { ...input, text: "Different payload" }), { status: 400 });
  assert.equal(await peer.replayTextTurn(id, { requestId: randomUUID(), text: "Fresh" }), null);
  assert.equal(await database.conversationMessage.count({ where: { conversationId: id } }), 2);
  await assert.rejects(peer.beginTurn(id, { requestId: randomUUID(), text: "Overlap" }), /still replying/);
  assert.equal(await repository.renewTurnLease(id, input.requestId), true);
  await database.conversation.update({
    where: { id },
    data: { pendingTurnExpiresAt: new Date(0) },
  });
  assert.equal(await repository.renewTurnLease(id, input.requestId), false);
  assert.equal(await repository.finishTurn(id, started.assistantId, {
    text: "A late reply",
    status: "complete",
  }), false);
  await peer.failPending(id);
  const recovered = await repository.getSnapshot(id);
  assert.equal(recovered.busy, false);
  assert.equal(recovered.messages[1].status, "failed");
  assert.equal(recovered.messages[1].parts[0].text, "");
  const next = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "New question",
  });
  assert.deepEqual(next.history, [
    { role: "user", text: "Old question", sequence: 0, endSequence: 0 },
    { role: "user", text: "New question", sequence: 2, endSequence: 2 },
  ]);
});

test("failed replies release the conversation and long chats retain idempotency without a turn cutoff", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const firstInput = { requestId: randomUUID(), text: "A question" };
  const started = await repository.beginTurn(id, firstInput);
  await repository.finishTurn(id, started.assistantId, {
    text: "Partial",
    status: "failed",
    error: "Please try again.",
  });
  assert.equal((await repository.getSnapshot(id)).busy, false);
  await database.conversation.update({
    where: { id },
    data: { turnCount: 1000 },
  });
  const reloaded = loadRepository();
  assert.equal((await reloaded.beginTurn(id, firstInput)).assistantId, null);
  const next = await reloaded.beginTurn(id, {
      requestId: randomUUID(),
      text: "Another question",
    });
  assert.ok(next.assistantId);
  assert.equal((await database.conversation.findUniqueOrThrow({where: {id}})).turnCount, 1001);
  await assert.rejects(reloaded.beginTurn(id, {requestId: randomUUID(), text: "Overlapping turn"}), {status: 409});
});

test("conversation creation permits a shop with 100 recent chats", async () => {
  const first = await createTestConversation(repository, shop, origin);
  const row = await database.conversation.findUniqueOrThrow({
    where: { id: first.conversationId },
  });
  await database.conversation.createMany({
    data: Array.from({ length: 99 }, () => ({
      ...row,
      id: randomUUID(),
      credentialHash: randomUUID(),
    })),
  });
  const next = await createTestConversation(repository, shop, origin);
  assert.notEqual(next.conversationId, first.conversationId);
  assert.equal(await database.conversation.count({ where: { shop } }), 101);
});

function pageView(overrides = {}) {
  return {
    requestId: randomUUID(),
    title: "  Blackout blinds  ",
    path: "/collections/blackout-blinds",
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

function executor() {
  return {
    clientId: randomUUID(),
    claimToken: randomBytes(32).toString("base64url"),
  };
}

async function pendingLookup(id) {
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Find blackout blinds",
  });
  const input = {
    providerCallId: randomUUID(),
    name: "search_products",
    arguments: { queries: ["blackout blinds"] },
  };
  const tool = await repository.createToolInvocation(
    id,
    turn.assistantId,
    input,
  );
  return { turn, tool, input };
}

test("journey and turns share one durable order with idempotent revisions and untrusted model context", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const page = pageView();
  const { snapshot: first, observation } = await repository.appendJourney(id, page);
  assert.equal(observation.path, page.path);
  assert.equal(first.revision, 1);
  assert.equal(first.messages[0].role, "context");
  assert.equal(first.messages[0].parts[0].title, "Blackout blinds");
  assert.deepEqual(await repository.appendJourney(id, page), { snapshot: first, observation: null });
  await assert.rejects(
    repository.appendJourney(id, { ...page, path: "/cart" }),
    { status: 400 },
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "What fits?",
  });
  assert.equal(turn.origin, origin);
  assert.equal(turn.history.at(-1).source, "application_state");
  assert.match(turn.history.at(-1).text, /\/collections\/blackout-blinds/);
  assert.equal(turn.history.filter((row) => row.text.includes("/collections/blackout-blinds")).length, 1);
  const { snapshot: nextPage } = await repository.appendJourney(
    id,
    pageView({ path: "/products/blind" }),
  );
  assert.equal(nextPage.busy, true);
  assert.equal(nextPage.revision, 3);
  await repository.finishTurn(id, turn.assistantId, {
    text: "Measure first.",
    status: "complete",
  });
  const final = await repository.getSnapshot(id);
  assert.equal(final.revision, 4);
  assert.deepEqual(
    final.messages.map((row) => row.role),
    ["context", "user", "assistant", "context"],
  );
  const rows = await database.conversationMessage.findMany({
    where: { conversationId: id },
    orderBy: { sequence: "asc" },
  });
  assert.deepEqual(
    rows.map((row) => row.sequence),
    [0, 1, 2, 3],
  );
});

test("journey rejects sensitive URLs and timestamps and stops growing once chat history is full", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  for (const path of [
    "https://other.test/",
    "//other.test/",
    "/cart?token=secret",
    "/cart#secret",
    "/account",
    "/en/account/orders",
    "/checkouts/secret",
    "/checkout",
    "/challenge",
    "/password",
    "/%61ccount",
    "/products/../account",
    "/products/%5csecret",
    "/products/%00secret",
    "/products/%3ftoken=secret",
    "/products/\nsecret",
  ]) {
    await assert.rejects(repository.appendJourney(id, pageView({ path })), {
      status: 400,
    });
  }
  for (const input of [
    { title: "" },
    { title: "x".repeat(201) },
    { occurredAt: "bad" },
    { occurredAt: new Date(0).toISOString() },
    { occurredAt: new Date(Date.now() + 600000).toISOString() },
  ]) {
    await assert.rejects(repository.appendJourney(id, pageView(input)), {
      status: 400,
    });
  }
  assert.equal((await repository.getSnapshot(id)).revision, 0);
  const persisted = pageView({ path: "/cart", title: "Private customer heading" });
  await repository.appendJourney(id, persisted);
  const row = await database.conversationMessage.findFirstOrThrow({
    where: { conversationId: id },
  });
  assert.equal(JSON.parse(row.partsJson)[0].title, "Cart");
  await database.conversationMessage.createMany({
    data: Array.from({ length: 510 }, (_, index) => ({
      ...row,
      id: randomUUID(),
      requestId: randomUUID(),
      sequence: index + 1,
    })),
  });
  await database.conversation.update({
    where: { id },
    data: { nextSequence: 511, journeyEventCount: 511 },
  });
  const final = await repository.appendJourney(id, pageView());
  assert.equal(final.snapshot.history.end, 512);
  await assert.rejects(repository.appendJourney(id, pageView()), { status: 429 });
  assert.equal((await repository.appendJourney(id, persisted)).observation, null);
  assert.equal(
    await database.conversationMessage.count({ where: { conversationId: id } }),
    512,
  );
});

test("a cart handoff adds invocation metadata without changing installed-client navigation arguments", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(), text: "The white TotalShade blind.",
  });
  const path = "/products/white-totalshade";
  const input = {
    providerCallId: randomUUID(), name: "navigate", arguments: { path, allowCartHandoff: true },
  };
  const tool = await repository.createToolInvocation(id, turn.assistantId, input);
  assert.deepEqual(tool, {
    id: tool.id, status: "pending", name: "navigate", arguments: { path, allowCartHandoff: true },
  });
  assert.deepEqual(await repository.createToolInvocation(id, turn.assistantId, input), tool);
  assert.deepEqual((await repository.getSnapshot(id)).tools, [tool]);
  const claim = executor();
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, claim), { claimed: true });
  assert.deepEqual((await repository.getSnapshot(id)).tools, [{ ...tool, status: "running" }]);
  assert.deepEqual(await repository.getBrowserToolContext(id, tool.id), {
    origin, name: input.name, arguments: input.arguments,
  });
});

test("competing catalog executors receive one durable claim and cannot complete another claim or conversation", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const { tool, turn, input } = await pendingLookup(id);
  assert.deepEqual(await repository.getBrowserToolContext(id, tool.id), {
    origin,
    name: input.name,
    arguments: input.arguments,
  });
  assert.deepEqual(
    await repository.createToolInvocation(id, turn.assistantId, input),
    tool,
  );
  assert.equal((await repository.getSnapshot(id)).revision, 2);
  const claims = [executor(), executor()];
  const outcomes = await Promise.all(
    claims.map((claim) => repository.claimToolInvocation(id, tool.id, claim)),
  );
  assert.equal(outcomes.filter((result) => result.claimed).length, 1);
  const winner = claims[outcomes.findIndex((result) => result.claimed)];
  const loser = claims[outcomes.findIndex((result) => !result.claimed)];
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, winner), {
    claimed: true,
  });
  const state = await repository.getSnapshot(id);
  assert.equal(state.revision, 3);
  assert.equal(state.tools[0].status, "running");
  assert.ok(!JSON.stringify(state).includes(winner.claimToken));
  const persisted = await database.toolInvocation.findUniqueOrThrow({
    where: { id: tool.id },
  });
  assert.match(persisted.claimTokenHash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(persisted).includes(winner.claimToken));
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, loser, { productIds: [] }),
    { status: 401 },
  );
  const { conversationId: otherId } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  await assert.rejects(
    repository.claimToolInvocation(otherId, tool.id, winner),
    { status: 404 },
  );
  await assert.rejects(
    repository.completeToolInvocation(otherId, tool.id, winner, {
      productIds: [],
    }),
    { status: 404 },
  );
});

test("catalog completion persists IDs idempotently without adding a recommendation widget", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const { tool, turn } = await pendingLookup(id);
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const result = {
    productIds: ["gid://shopify/Product/123", "gid://shopify/Product/456"],
    catalogQueries: [{ query: "blackout blinds", status: "succeeded", productIds: ["gid://shopify/Product/123", "gid://shopify/Product/456"] }],
  };
  await repository.completeToolInvocation(id, tool.id, claim, result);
  await repository.completeToolInvocation(id, tool.id, claim, result);
  let state = await repository.getSnapshot(id);
  assert.equal(state.revision, 4);
  assert.deepEqual(state.tools, []);
  assert.deepEqual(state.messages[1].parts, [{ type: "text", text: "" }]);
  const persisted = await database.toolInvocation.findUniqueOrThrow({
    where: { id: tool.id },
  });
  assert.deepEqual(JSON.parse(persisted.productIdsJson), result.productIds);
  assert.deepEqual(JSON.parse(persisted.resultJson), { queries: result.catalogQueries });
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, claim, { productIds: [], catalogQueries: [{ query: "blackout blinds", status: "succeeded", productIds: [] }] }),
    { status: 409 },
  );
  await repository.finishTurn(id, turn.assistantId, {
    text: "These are worth exploring.",
    status: "complete",
  });
  state = await repository.getSnapshot(id);
  assert.equal(state.revision, 5);
  assert.equal(state.messages[1].parts.length, 1);
  assert.equal(state.messages[1].parts[0].text, "These are worth exploring.");
  assert.deepEqual(
    await repository.claimToolInvocation(id, tool.id, executor()),
    { claimed: false },
  );
  assert.equal(
    await database.toolInvocation.count({ where: { name: "show_products" } }),
    0,
  );
});

test("navigation persists a claimed storefront action without product evidence or automatic cards", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Take me to that blind.",
  });
  const input = {
    providerCallId: randomUUID(),
    name: "navigate",
    arguments: { path: "/products/dalmatians?variant=123#measurements" },
  };
  const tool = await repository.createToolInvocation(
    id,
    turn.assistantId,
    input,
  );
  assert.deepEqual(tool, {
    id: tool.id,
    name: input.name,
    arguments: input.arguments,
    status: "pending",
  });
  const reloaded = loadRepository();
  assert.deepEqual((await reloaded.getSnapshot(id)).tools, [tool]);
  assert.deepEqual(await reloaded.getBrowserToolContext(id, tool.id), {
    origin,
    name: input.name,
    arguments: input.arguments,
  });
  const claim = executor();
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, claim), {
    claimed: true,
  });
  const claimed = await repository.getSnapshot(id);
  assert.equal(claimed.tools[0].status, "running");
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, claim, {
      productIds: ["gid://shopify/Product/123"],
    }),
    { status: 400 },
  );
  assert.deepEqual(await repository.getSnapshot(id), claimed);
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [],
    outcome: { status: "navigated", path: input.arguments.path },
  });
  const completed = await repository.getSnapshot(id);
  assert.deepEqual(completed.tools, []);
  assert.deepEqual(completed.messages[1].parts, [{ type: "text", text: "" }]);
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [],
    outcome: { status: "navigated", path: input.arguments.path },
  });
  assert.deepEqual(await repository.getSnapshot(id), completed);
  const persisted = await database.toolInvocation.findUniqueOrThrow({
    where: { id: tool.id },
  });
  assert.equal(persisted.name, "navigate");
  assert.equal(persisted.status, "complete");
  assert.deepEqual(JSON.parse(persisted.argumentsJson), input.arguments);
  assert.deepEqual(JSON.parse(persisted.productIdsJson), []);
  assert.deepEqual(completed.messages.at(-1).parts, [
    {
      type: "navigation",
      version: 1,
      invocationId: tool.id,
      path: "/products/dalmatians",
      title: "/products/dalmatians",
    },
  ]);
  assert.deepEqual(JSON.parse(persisted.resultJson), {
    status: "navigated",
    path: input.arguments.path,
  });
  await assert.rejects(
    repository.finishTurn(id, turn.assistantId, terminalResponse({
      text: "An ungrounded recommendation.",
      status: "complete",
      presentation: {
        callId: randomUUID(),
        productIds: ["gid://shopify/Product/123"],
        productRefs: productRefs(["gid://shopify/Product/123"]),
      },
    })),
    { status: 400 },
  );
  await repository.finishTurn(id, turn.assistantId, {
    text: "You are now on the blind page.",
    status: "complete",
  });
  assert.deepEqual((await repository.getSnapshot(id)).messages[1].parts, [
    { type: "text", text: "You are now on the blind page." },
  ]);
});

test("model history shares the active blind with the UI and distinguishes hidden page observations", async () => {
  const { id, tool } = await cartInvocation("navigate", { path: "/products/chosen-blind" });
  await repository.appendJourney(id, { requestId: randomUUID(), title: "Old hidden blind", path: "/products/old-hidden", occurredAt: new Date().toISOString() });
  assert.match((await repository.getModelHistory(id)).at(-1).text, /"activeBlind":null/);
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  await repository.completeToolInvocation(id, tool.id, claim, { productIds: [], outcome: {
    status: "navigated", path: "/products/chosen-blind", title: "Chosen blind",
  } });
  await repository.appendJourney(id, { requestId: randomUUID(), title: "Different hidden blind", path: "/products/different-hidden", occurredAt: new Date().toISOString() });
  const history = await repository.getModelHistory(id);
  assert.match(history.at(-1).text, /"activeBlind":\{"path":"\/products\/chosen-blind","title":"Chosen blind"\}/);
  assert.match(history.at(-1).text, /"backgroundPage":\{"title":"Different hidden","path":"\/products\/different-hidden"\}/);
  assert.equal(history.at(-1).source, "application_state");
  await repository.endConversation(id);
  assert.match((await repository.getModelHistory(id)).at(-1).text, /"activeBlind":null/);
});

test("confirmed navigation persists once before text or voice completion and retains private journey context", async () => {
  for (const voice of [false, true]) {
    const { id, turn, tool } = await cartInvocation(
      "navigate",
      { path: "/collections/all" },
      voice,
    );
    const claim = executor();
    await repository.appendJourney(id, {
      requestId: randomUUID(),
      title: "A private theme-rendered heading",
      path: "/collections/measuring",
      occurredAt: new Date().toISOString(),
    });
    await repository.claimToolInvocation(id, tool.id, claim);
    const result = {
      productIds: [],
      outcome: {
        status: "navigated",
        path: "/search?q=roller#results",
        title: "<Roller> & Blinds",
      },
    };
    await repository.completeToolInvocation(id, tool.id, claim, result);
    const snapshot = await repository.getSnapshot(id);
    const events = snapshot.messages.filter((row) =>
      row.parts.some((part) => part.type === "navigation"),
    );
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].parts, [
      {
        type: "navigation",
        version: 1,
        invocationId: tool.id,
        path: "/search",
        title: "<Roller> & Blinds",
      },
    ]);
    assert.equal(snapshot.busy, true);
    await repository.completeToolInvocation(id, tool.id, claim, result);
    assert.deepEqual(await repository.getSnapshot(id), snapshot);
    await repository.finishTurn(id, turn.assistantId, {
      status: "failed",
      text: "",
      error: "Provider failed after confirmed navigation.",
    });
    await repository.endConversation(id);
    const reloaded = await loadRepository().getSnapshot(id);
    assert.deepEqual(
      reloaded.messages.filter((row) =>
        row.parts.some((part) => part.type === "navigation"),
      ),
      events,
    );
    const history = JSON.stringify(await repository.getModelHistory(id));
    assert.match(history, /Measuring/);
    assert.doesNotMatch(history, /A private theme-rendered heading/);
    assert.match(history, /Application state.*\/search/);
    assert.doesNotMatch(history, /q=roller|#results/);
  }
});

test("navigation acknowledgements require a live owned claim and never fabricate failure or stale events", async () => {
  for (const scenario of [
    "wrong-owner",
    "unclaimed",
    "failed-result",
    "timeout",
    "cancelled",
    "ended",
  ]) {
    const { id, turn, tool } = await cartInvocation("navigate", {
      path: "/cart",
    });
    const claim = executor();
    if (scenario !== "unclaimed")
      await repository.claimToolInvocation(id, tool.id, claim);
    if (scenario === "timeout")
      await repository.failToolInvocation(id, tool.id, "Navigation timed out.");
    if (scenario === "cancelled")
      await repository.finishTurn(id, turn.assistantId, {
        status: "failed",
        text: "",
        error: "Cancelled.",
      });
    if (scenario === "ended") await repository.endConversation(id);
    const result =
      scenario === "failed-result"
        ? { productIds: [], error: "Page load unconfirmed." }
        : {
            productIds: [],
            outcome: { status: "navigated", path: "/cart", title: "Cart" },
          };
    const completion = repository.completeToolInvocation(
      id,
      tool.id,
      scenario === "wrong-owner" ? executor() : claim,
      result,
    );
    if (scenario === "failed-result") await completion;
    else await assert.rejects(completion);
    assert.equal(
      (await repository.getSnapshot(id)).messages.some((row) =>
        row.parts.some((part) => part.type === "navigation"),
      ),
      false,
      scenario,
    );
  }
});

test("navigation event persistence is atomic with the completed outcome", async () => {
  const { id, tool } = await cartInvocation("navigate", { path: "/cart" });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const before = await repository.getSnapshot(id);
  const result = {
    productIds: [],
    outcome: { status: "navigated", path: "/cart", title: "Cart" },
  };
  await database.$executeRawUnsafe(`ALTER TABLE dbo.ConversationMessage WITH NOCHECK ADD CONSTRAINT reject_navigation_event CHECK ([role] <> 'context')`);
  try {
    await assert.rejects(
      repository.completeToolInvocation(id, tool.id, claim, result),
    );
    assert.deepEqual(await repository.getSnapshot(id), before);
    const stored = await database.toolInvocation.findUniqueOrThrow({
      where: { id: tool.id },
    });
    assert.equal(stored.status, "running");
    assert.equal(stored.resultJson, null);
  } finally {
    await database.$executeRawUnsafe("ALTER TABLE dbo.ConversationMessage DROP CONSTRAINT reject_navigation_event");
  }
  await repository.completeToolInvocation(id, tool.id, claim, result);
  const after = await loadRepository().getSnapshot(id);
  assert.equal(
    after.messages.filter((row) =>
      row.parts.some((part) => part.type === "navigation"),
    ).length,
    1,
  );
});

test("navigation rejects external and malformed arguments before creating an invocation", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Open a page.",
  });
  const before = await repository.getSnapshot(id);
  for (const args of [
    { path: "https://other.example/products/blind" },
    { path: `${origin}/products/blind` },
    { path: "//other.example/products/blind" },
    { path: "/\\other.example/products/blind" },
    { path: "/products/\nblind" },
    { path: "javascript:alert(1)" },
    { path: "" },
    { path: `/${"x".repeat(2048)}` },
    { path: "/products/blind", extra: true },
    { path: 123 },
    {},
  ]) {
    await assert.rejects(
      repository.createToolInvocation(id, turn.assistantId, {
        providerCallId: randomUUID(),
        name: "navigate",
        arguments: args,
      }),
      { status: 400 },
    );
  }
  assert.deepEqual(await repository.getSnapshot(id), before);
  assert.equal(
    await database.toolInvocation.count({ where: { conversationId: id } }),
    0,
  );
});

async function completedCatalog(id, assistantId, productIds, overrides = {}) {
  const tool = await repository.createToolInvocation(id, assistantId, {
    providerCallId: randomUUID(),
    name: "search_products",
    arguments: { queries: ["blackout blinds"] },
    ...overrides,
  });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds,
    ...(tool.name === "search_products" ? { catalogQueries: tool.arguments.queries.map((query, index) => ({
      query, status: "succeeded", productIds: productIds.slice(index * 10, index * 10 + 10),
    })) } : {}),
  });
  return tool;
}

const productRefs = (productIds) =>
  productIds.map((id) => ({ id, title: `Shade ${id.split("/").at(-1)}` }));

test("a completed reply atomically presents one ordered subset of current-turn catalog matches", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Show two plain blackout options.",
  });
  const productIds = [1, 2, 3].map(
    (number) => `gid://shopify/Product/${number}`,
  );
  await completedCatalog(id, turn.assistantId, productIds.slice(0, 2));
  await completedCatalog(id, turn.assistantId, productIds.slice(2), {
    name: "lookup_catalog",
    arguments: { ids: [productIds[2]] },
  });
  const before = await repository.getSnapshot(id);
  assert.deepEqual(before.messages[1].parts, [{ type: "text", text: "" }]);
  const presentation = {
    callId: randomUUID(),
    productIds: [productIds[2], productIds[0]],
    productRefs: productRefs([productIds[2], productIds[0]]),
  };
  const reply = terminalResponse({
    text: "These two meet your preference.",
    status: "complete",
    presentation,
  });
  await repository.finishTurn(id, turn.assistantId, reply);
  const state = await loadRepository().getSnapshot(id);
  assert.equal(state.busy, false);
  assert.equal(state.revision, before.revision + 1);
  assert.deepEqual(state.tools, []);
  const shown = await database.toolInvocation.findFirstOrThrow({
    where: { conversationId: id, name: "show_products" },
  });
  assert.equal(shown.assistantId, turn.assistantId);
  assert.notEqual(shown.providerCallId, presentation.callId);
  assert.match(shown.providerCallId, /^roman:products:[a-f0-9]{64}$/);
  assert.equal(shown.status, "complete");
  assert.deepEqual(JSON.parse(shown.productIdsJson), presentation.productIds);
  assert.equal(shown.claimClientId, null);
  await assert.rejects(repository.getBrowserToolContext(id, shown.id), {
    status: 400,
  });
  assert.deepEqual(state.messages[1].parts.slice(0, 2), [
    { type: "text", text: reply.text },
    {
      type: "products",
      version: 1,
      invocationId: shown.id,
      productIds: presentation.productIds,
      productRefs: presentation.productRefs,
    },
  ]);
  await repository.finishTurn(id, turn.assistantId, reply);
  assert.deepEqual(await repository.getSnapshot(id), state);
  assert.equal(
    await database.toolInvocation.count({ where: { name: "show_products" } }),
    1,
  );
  const next = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Compare those.",
  });
  assert.ok(
    next.history.some(
      (entry) =>
        entry.role === "user" &&
        entry.text.startsWith("Storefront history") &&
        entry.text.includes(productIds[2]),
    ),
  );
});

test("ten selected products persist and restore as one ordered carousel", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Show ten roller blinds.",
  });
  const productIds = Array.from(
    { length: 10 },
    (_, index) => `gid://shopify/Product/${10 - index}`,
  );
  await completedCatalog(id, turn.assistantId, productIds);
  await repository.finishTurn(id, turn.assistantId, terminalResponse({
    text: "Here are ten options.",
    status: "complete",
    presentation: { callId: randomUUID(), productIds, productRefs: productRefs(productIds) },
  }));
  const restored = await loadRepository().getSnapshot(id);
  const cards = restored.messages[1].parts.find(
    (part) => part.type === "products",
  );
  assert.deepEqual(cards.productIds, productIds);
  assert.deepEqual(cards.productRefs, productRefs(productIds));
  assert.equal(restored.messages[1].status, "complete");
});

test("a displayed carousel keeps exact paths for later choices, and legacy cards still load", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Show me two roller blinds.",
  });
  const productIds = ["gid://shopify/Product/123", "gid://shopify/Product/456"];
  const refs = [
    {
      id: productIds[0],
      title: "Serene Green Roller Blind",
      productPath: "/products/serene-green",
    },
    {
      id: productIds[1],
      title: "Midnight Blue Roller Blind",
      productPath: "/products/midnight-blue",
    },
  ];
  await completedCatalog(id, turn.assistantId, productIds);
  await repository.finishTurn(id, turn.assistantId, terminalResponse({
    status: "complete",
    text: "Here are the two options.",
    presentation: { callId: randomUUID(), productIds, productRefs: refs },
  }));

  const restored = loadRepository();
  const carousel = (await restored.getSnapshot(id)).messages[1].parts.find(
    (part) => part.type === "products",
  );
  assert.deepEqual(carousel.productRefs, refs);
  await assert.rejects(restored.beginTurn(id, {
    requestId: randomUUID(),
    text: "I'd like the Serene Green Roller Blind.",
    productChoice: {
      carouselId: carousel.invocationId,
      productId: productIds[0],
      title: refs[0].title,
      productPath: refs[1].productPath,
    },
  }), { status: 409 });
  const voiceId = randomUUID();
  await database.voiceSession.create({
    data: {
      id: voiceId,
      conversationId: id,
      clientId: randomUUID(),
      status: "active",
      leaseExpiresAt: new Date(Date.now() + 45_000),
    },
  });
  await database.voiceTranscript.create({
    data: {
      id: randomUUID(),
      voiceId,
      conversationId: id,
      providerEventId: randomUUID(),
      sequence: 2,
      role: "user",
      text: "The green one",
      startMs: 0,
      endMs: 800,
    },
  });
  await database.conversation.update({ where: { id }, data: { nextSequence: 3 } });
  const history = await restored.getModelHistory(id);
  const observationIndex = history.findIndex((entry) =>
    entry.text.startsWith("Storefront history") &&
    entry.text.includes(carousel.invocationId),
  );
  const spokenIndex = history.findIndex((entry) =>
    entry.role === "user" && entry.text.endsWith(": The green one"),
  );
  assert.ok(observationIndex >= 0 && spokenIndex > observationIndex);
  const observations = JSON.parse(
    history[observationIndex].text.slice(history[observationIndex].text.indexOf(": ") + 2),
  );
  assert.deepEqual(observations[0].productRefs, refs);

  const stored = await database.conversationMessage.findUniqueOrThrow({
    where: { id: turn.assistantId },
  });
  const legacyParts = JSON.parse(stored.partsJson);
  delete legacyParts.find((part) => part.type === "products").productRefs;
  await database.conversationMessage.update({
    where: { id: turn.assistantId },
    data: { partsJson: JSON.stringify(legacyParts) },
  });
  const legacy = loadRepository();
  const oldCarousel = (await legacy.getSnapshot(id)).messages[1].parts.find(
    (part) => part.type === "products",
  );
  assert.equal(oldCarousel.productRefs, undefined);
  assert.ok((await legacy.getModelHistory(id)).some((entry) =>
    entry.text.includes(carousel.invocationId),
  ));
});

test("questions persist after product widgets, survive reload and keep short answers meaningful", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Suggest no-drill blinds.",
  });
  const productIds = ["gid://shopify/Product/123"];
  await completedCatalog(id, turn.assistantId, productIds);
  const questionPresentation = {
    callId: randomUUID(),
    question: "Is blackout your priority?",
    answers: ["Yes", "Daytime privacy"],
  };
  const result = terminalResponse({
    status: "complete",
    text: "These offer different levels of light control.",
    presentation: { callId: randomUUID(), productIds, productRefs: productRefs(productIds) },
    questionPresentation,
  });
  await repository.finishTurn(id, turn.assistantId, result);
  const state = await loadRepository().getSnapshot(id);
  assert.deepEqual(
    state.messages[1].parts.map((part) => part.type),
    ["text", "products", "question"],
  );
  const question = state.messages[1].parts.at(-1);
  const saved = await database.toolInvocation.findFirstOrThrow({
    where: { conversationId: id, name: "ask_question" },
  });
  assert.equal(saved.id, question.invocationId);
  assert.equal(saved.status, "complete");
  assert.equal(saved.claimClientId, null);
  assert.equal(saved.confirmedAt, null);
  await assert.rejects(repository.getBrowserToolContext(id, saved.id), {
    status: 400,
  });
  await repository.finishTurn(id, turn.assistantId, result);
  assert.deepEqual(await repository.getSnapshot(id), state);
  assert.equal(
    await database.toolInvocation.count({ where: { name: "ask_question" } }),
    1,
  );
  const next = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Yes",
  });
  assert.deepEqual(next.history.slice(-2), [
    {
      role: "user",
      source: "roman_question",
      text: 'Roman question: {"question":"Is blackout your priority?","answers":["Yes","Daytime privacy"]}',
      sequence: 1, endSequence: 1,
    },
    { role: "user", text: "Yes", sequence: 2, endSequence: 2 },
  ]);
  assert.ok(
    next.history
      .filter((entry) => entry.text.startsWith("Untrusted"))
      .every((entry) => !entry.text.includes('"type":"question"')),
  );
  assert.deepEqual(
    (await repository.getSnapshot(id)).messages[1].parts.at(-1),
    question,
  );
});

test("question-only replies persist without fabricated text, and invalid questions roll back every presentation", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Help me choose.",
  });
  const productIds = ["gid://shopify/Product/123"];
  await completedCatalog(id, turn.assistantId, productIds);
  const questionPresentation = {
    callId: randomUUID(),
    question: "Which room?",
    answers: ["Bedroom", "Kitchen"],
  };
  for (const invalid of [
    { ...questionPresentation, callId: "" },
    { ...questionPresentation, answers: ["a", "A"] },
  ]) {
    await assert.rejects(
      repository.finishTurn(id, turn.assistantId, terminalResponse({
        text: "",
        status: "complete",
        presentation: { callId: randomUUID(), productIds, productRefs: productRefs(productIds) },
        questionPresentation: invalid,
      })),
      { status: 400 },
    );
    assert.equal(
      await database.toolInvocation.count({
        where: { name: { in: ["show_products", "ask_question"] } },
      }),
      0,
    );
    assert.equal((await repository.getSnapshot(id)).busy, true);
  }
  await repository.finishTurn(id, turn.assistantId, {
    text: "",
    status: "complete",
    questionPresentation,
  });
  const snapshot = await loadRepository().getSnapshot(id);
  assert.deepEqual(
    snapshot.messages[1].parts.map((part) => part.type),
    ["question"],
  );
  const history = await repository.getModelHistory(id);
  assert.equal(history.at(-1).role, "user");
  assert.equal(history.at(-1).source, "application_state");
  assert.equal(history.at(-1).pendingQuestion.question, questionPresentation.question);
  assert.ok(!history.some((message) => message.role === "assistant"));
  assert.doesNotMatch(
    JSON.stringify(history),
    /Suggested answers:|Measurement input:/,
  );
  const corrupted = { ...snapshot.messages[1].parts[0], answers: ["a", "A"] };
  await database.conversationMessage.update({
    where: { id: turn.assistantId },
    data: { partsJson: JSON.stringify([corrupted]) },
  });
  await assert.rejects(repository.getSnapshot(id));
  await assert.rejects(repository.getModelHistory(id));
});

test("failed, cancelled and ended replies never persist questions", async () => {
  for (const mode of ["failed", "cancelled", "ended"]) {
    const { conversationId: id } = await createTestConversation(
      repository,
      shop,
      origin,
    );
    const turn = await repository.beginTurn(id, {
      requestId: randomUUID(),
      text: "Help me choose.",
    });
    if (mode === "ended") await repository.endConversation(id);
    if (mode === "cancelled")
      await repository.finishTurn(id, turn.assistantId, {
        status: "failed",
        text: "",
        error: "Cancelled.",
      });
    await repository.finishTurn(id, turn.assistantId, {
      status: mode === "failed" ? "failed" : "complete",
      text: "Late overview.",
      questionPresentation: {
        callId: randomUUID(),
        question: "Which room?",
        answers: ["Bedroom", "Kitchen"],
      },
    });
    assert.ok(
      (await repository.getSnapshot(id)).messages.every((message) =>
        message.parts.every((part) => part.type !== "question"),
      ),
    );
    assert.equal(
      await database.toolInvocation.count({
        where: { conversationId: id, name: "ask_question" },
      }),
      0,
    );
  }
});

test("invalid or ungrounded presentations cannot partially complete a reply", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Show recommendations.",
  });
  const available = Array.from(
    { length: 10 },
    (_, index) => `gid://shopify/Product/${index + 1}`,
  );
  await completedCatalog(id, turn.assistantId, available);
  const before = await repository.getSnapshot(id);
  for (const selection of [
    { callId: randomUUID(), productIds: [] },
    { callId: randomUUID(), productIds: [...available, "gid://shopify/Product/11"] },
    { callId: randomUUID(), productIds: [available[0], available[0]] },
    { callId: randomUUID(), productIds: ["gid://shopify/Product/999"] },
    { callId: randomUUID(), productIds: ["gid://shopify/ProductVariant/1"] },
    { callId: "", productIds: [available[0]] },
    { callId: "x".repeat(201), productIds: [available[0]] },
    { callId: randomUUID(), productIds: [available[0]], productRefs: [] },
    {
      callId: randomUUID(),
      productIds: [available[0]],
      productRefs: [{ id: available[1], title: "Wrong product" }],
    },
    {
      callId: randomUUID(),
      productIds: [available[0]],
      productRefs: [{ id: available[0], title: "" }],
    },
  ]) {
    const presentation = {
      ...selection,
      productRefs: selection.productRefs ?? productRefs(selection.productIds),
    };
    await assert.rejects(
      repository.finishTurn(id, turn.assistantId, terminalResponse({
        text: "This must not persist.",
        status: "complete",
        presentation,
      })),
      { status: 400 },
    );
    assert.deepEqual(await repository.getSnapshot(id), before);
    assert.equal(
      await database.toolInvocation.count({ where: { name: "show_products" } }),
      0,
    );
  }
});

test("presentation grounding excludes previous turns, other conversations and unsuccessful lookups", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const first = await pendingLookup(id);
  const claim = executor();
  await repository.claimToolInvocation(id, first.tool.id, claim);
  await repository.completeToolInvocation(id, first.tool.id, claim, {
    productIds: ["gid://shopify/Product/1"],
    catalogQueries: [{ query: "blackout blinds", status: "succeeded", productIds: ["gid://shopify/Product/1"] }],
  });
  await repository.finishTurn(id, first.turn.assistantId, {
    text: "A previous answer.",
    status: "complete",
  });
  const current = await pendingLookup(id);
  const { conversationId: otherId } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const other = await pendingLookup(otherId);
  await completedCatalog(otherId, other.turn.assistantId, [
    "gid://shopify/Product/2",
  ]);
  const failed = await repository.createToolInvocation(
    id,
    current.turn.assistantId,
    {
      providerCallId: randomUUID(),
      name: "get_product",
      arguments: { id: "gid://shopify/Product/3" },
    },
  );
  await repository.failToolInvocation(id, failed.id, "Catalog unavailable.");
  const before = await repository.getSnapshot(id);
  for (const productId of [1, 2, 3]) {
    await assert.rejects(
      repository.finishTurn(id, current.turn.assistantId, terminalResponse({
        text: "Stale or unknown recommendation.",
        status: "complete",
        presentation: {
          callId: randomUUID(),
          productIds: [`gid://shopify/Product/${productId}`],
          productRefs: productRefs([`gid://shopify/Product/${productId}`]),
        },
      })),
      { status: 400 },
    );
  }
  assert.deepEqual(await repository.getSnapshot(id), before);
  assert.equal(
    await database.toolInvocation.count({ where: { name: "show_products" } }),
    0,
  );
});

test("failed and ended replies do not publish a selected carousel", async () => {
  for (const ended of [false, true]) {
    const { conversationId: id } = await createTestConversation(
      repository,
      shop,
      origin,
    );
    const turn = await repository.beginTurn(id, {
      requestId: randomUUID(),
      text: "Show recommendations.",
    });
    const productIds = ["gid://shopify/Product/1"];
    await completedCatalog(id, turn.assistantId, productIds);
    if (ended) await repository.endConversation(id);
    await repository.finishTurn(id, turn.assistantId, terminalResponse({
      text: "An incomplete answer.",
      status: ended ? "complete" : "failed",
      error: ended ? undefined : "The reply failed.",
      presentation: { callId: randomUUID(), productIds, productRefs: productRefs(productIds) },
    }));
    const state = await repository.getSnapshot(id);
    assert.equal(state.busy, false);
    assert.equal(state.messages[1].status, "failed");
    assert.equal(
      state.messages[1].parts.some((part) => part.type === "products"),
      false,
    );
    assert.equal(
      await database.toolInvocation.count({
        where: { conversationId: id, name: "show_products" },
      }),
      0,
    );
  }
});

const guidePath = "/products/verified-shade";
const guideOutcome = (kinds = ["measuring", "fitting"]) => ({
  status: kinds.length ? "found" : "unavailable",
  productPath: guidePath,
  guides: kinds.map((kind) => ({
    kind,
    url: `${origin}/cdn/shop/files/${kind}.pdf?v=123`,
  })),
});
async function guideLookup(id, assistantId, outcome = guideOutcome()) {
  const sourceCallId = randomUUID();
  const tool = await repository.createToolInvocation(id, assistantId, {
    providerCallId: sourceCallId,
    name: "get_product_guides",
    arguments: { productPath: guidePath },
  });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  if (outcome)
    await repository.completeToolInvocation(id, tool.id, claim, {
      productIds: [],
      outcome,
    });
  return { tool, claim, sourceCallId };
}

test("only the current observed page's verified native limits carry to the next measuring turn", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const { snapshot: firstPage } = await repository.appendJourney(id, pageView({ path: guidePath }));
  // Separate the observation timestamp from the synthetic browser completion.
  await database.conversationMessage.update({ where: { id: firstPage.messages[0].id },
    data: { createdAt: new Date(Date.now() - 1000) } });
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Help me measure." });
  const configuration = {
    status: "available", productPath: guidePath, configurationId: randomUUID(), controls: [],
    measurements: { unit: "mm", width: null, height: null, availableUnits: ["mm"], entry: "single_pair",
      constraints: [{ unit: "mm",
        width: { kind: "number", min: 300, max: 2035, step: 1, stepBase: 0 },
        height: { kind: "number", min: 350, max: 2200, step: 1, stepBase: 0 },
      }] },
    configuredPrice: null, message: "Verified native setup.",
  };
  const first = await guideLookup(id, turn.assistantId, { ...guideOutcome(), configuration });
  const range = { min: 300, max: 2035, unit: "mm" };
  await repository.finishTurn(id, turn.assistantId, {
    status: "complete", text: "", questionPresentation: {
      callId: randomUUID(), sourceCallId: first.sourceCallId, question: "What width did you measure?", answers: [],
      measurement: { productPath: guidePath, label: "Width", unit: "mm", instructions: "", range },
    },
  });
  const publicTurn = await repository.getSnapshot(id);
  const questionId = publicTurn.current.pendingQuestion.invocationId;
  assert.deepEqual(publicTurn.current.measurementRange, { questionId, range });
  assert.equal(publicTurn.current.pendingQuestion.measurement.range, undefined);
  assert.equal(publicTurn.messages.at(-1).parts[0].measurement.range, undefined);
  const history = await repository.getHistoryPage(id, publicTurn.history.end);
  assert.equal(history.history.entries.at(-1).message.parts[0].measurement.range, undefined);
  const next = await repository.beginTurn(id, { requestId: randomUUID(), text: "Width: 500 mm" });
  assert.deepEqual(next.history.at(-1).measurementObservation, configuration);
  assert.doesNotMatch(next.history.at(-1).text, /2035/);
  const drop = await guideLookup(id, next.assistantId, { ...guideOutcome(), configuration });
  await repository.finishTurn(id, next.assistantId, {
    status: "complete", text: "The width is recorded.", questionPresentation: {
      callId: randomUUID(), sourceCallId: drop.sourceCallId, question: "What drop did you measure?", answers: [],
      measurement: { productPath: guidePath, label: "Drop", unit: "mm", instructions: "",
        range: { min: 350, max: 2200, unit: "mm" } },
    },
  });
  const beforeSwitch = await repository.getSnapshot(id);
  assert.equal(beforeSwitch.current.measurementRange.range.max, 2200);
  const { snapshot: sameBlindPage } = await repository.appendJourney(id, pageView({ path: `/collections/all${guidePath}` }));
  assert.equal(sameBlindPage.current.pendingQuestion.invocationId, beforeSwitch.current.pendingQuestion.invocationId);
  assert.equal(sameBlindPage.current.measurementRange, undefined);
  await repository.appendJourney(id, pageView({ path: "/products/other" }));
  await repository.appendJourney(id, pageView({ path: guidePath }));
  const revisit = await repository.beginTurn(id, { requestId: randomUUID(), text: "What is the range now?" });
  assert.equal(revisit.history.at(-1).measurementObservation, undefined);
});

test("measurement questions with unknown units persist without inventing units or dimensions for free-text replies", async () => {
  const {conversationId:id}=await createTestConversation(repository, shop,origin);
  const turn=await repository.beginTurn(id,{requestId:randomUUID(),text:"I have some measurements"});
  const source=await guideLookup(id,turn.assistantId);
  await repository.finishTurn(id,turn.assistantId,{
    status:"complete",text:"",questionPresentation:{
      callId:randomUUID(),sourceCallId:source.sourceCallId,
      question:"What width have you measured?",answers:[],
      measurement:{productPath:guidePath,label:"Width",unit:null,instructions:""},
    },
  });
  const restarted=loadRepository();
  const snapshot=await restarted.getSnapshot(id);
  const question=snapshot.messages.at(-1).parts.find(part=>part.type==="question");
  assert.deepEqual(question.measurement,{productPath:guidePath,label:"Width",unit:null,instructions:""});
  const text='Width: 1 1/2 in, or about 38 mm';
  const next=await restarted.beginTurn(id,{requestId:randomUUID(),text});
  assert.deepEqual(next.history.at(-1),{role:"user",text,sequence:2,endSequence:2});
  assert.ok(next.history.some(item=>item.source==="roman_question"&&item.text.includes('"unit":null')));
  assert.equal(await database.measurementDraft.count(),0);
});

test("measurement questions persist verified product context and resume through the canonical text and voice history", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Help me measure.",
  });
  const source = await guideLookup(id, turn.assistantId);
  const selection = {
    question: "What is the handle clearance?",
    answers: [],
    measurement: {
      productPath: guidePath,
      label: "Handle clearance",
      unit: "mm",
      instructions: "Measure from the handle to the front of the recess.",
    },
  };
  const result = {
    status: "complete",
    text: "",
    questionPresentation: {
      ...selection,
      callId: randomUUID(),
      sourceCallId: source.sourceCallId,
    },
  };
  await repository.finishTurn(id, turn.assistantId, result);
  const restarted = loadRepository();
  const snapshot = await restarted.getSnapshot(id);
  const question = snapshot.messages.at(-1).parts[0];
  assert.deepEqual(question, {
    type: "question",
    version: 1,
    invocationId: question.invocationId,
    ...selection,
  });
  const saved = await database.toolInvocation.findUniqueOrThrow({
    where: { id: question.invocationId },
  });
  assert.equal(saved.name, "ask_measurement");
  assert.equal(saved.status, "complete");
  assert.equal(saved.claimClientId, null);
  assert.equal(
    JSON.parse(saved.argumentsJson).sourceCallId,
    source.sourceCallId,
  );
  await assert.rejects(restarted.getBrowserToolContext(id, saved.id), {
    status: 400,
  });
  await restarted.finishTurn(id, turn.assistantId, result);
  assert.equal(
    await database.toolInvocation.count({ where: { name: "ask_measurement" } }),
    1,
  );
  assert.equal(await database.measurementDraft.count(), 0);
  const history = await restarted.getModelHistory(id);
  assert.equal(history.at(-1).source, "application_state");
  assert.deepEqual(history.at(-1).pendingQuestion, selection);
  assert.equal(history.filter((row) => row.text.includes(selection.question)).length, 1);
  const next = await restarted.beginTurn(id, {
    requestId: randomUUID(),
    text: "Handle clearance: 0 mm",
  });
  assert.deepEqual(next.history.slice(-2), [
    { role: "user", source: "roman_question", text: `Roman question: ${JSON.stringify(selection)}`, sequence: 1, endSequence: 1 },
    { role: "user", text: "Handle clearance: 0 mm", sequence: 2, endSequence: 2 },
  ]);
});

test("measurement presentations reject missing, mismatched or historical guide provenance atomically", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Measure this blind.",
  });
  const source = await guideLookup(id, turn.assistantId);
  const selection = {
    callId: randomUUID(),
    sourceCallId: source.sourceCallId,
    question: "What is the width?",
    answers: [],
    measurement: {
      productPath: guidePath,
      label: "Width",
      unit: "mm",
      instructions: "Measure the width at the top.",
    },
  };
  for (const invalid of [
    { ...selection, sourceCallId: undefined },
    { ...selection, sourceCallId: "unknown-source" },
    {
      ...selection,
      measurement: { ...selection.measurement, productPath: "/products/other" },
    },
    { ...selection, answers: ["500"] },
  ]) {
    await assert.rejects(
      repository.finishTurn(id, turn.assistantId, {
        status: "complete",
        text: "",
        questionPresentation: invalid,
      }),
      { status: 400 },
    );
    assert.equal(
      await database.toolInvocation.count({
        where: { name: "ask_measurement" },
      }),
      0,
    );
    assert.equal((await repository.getSnapshot(id)).busy, true);
  }
  await repository.finishTurn(id, turn.assistantId, {
    status: "complete",
    text: "Here is the guide.",
  });
  const next = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Continue.",
  });
  await assert.rejects(
    repository.finishTurn(id, next.assistantId, {
      status: "complete",
      text: "",
      questionPresentation: selection,
    }),
    { status: 400 },
  );
  await repository.finishTurn(id, next.assistantId, {
    status: "failed",
    text: "",
    error: "Interrupted",
    questionPresentation: selection,
  });
  assert.equal(
    await database.toolInvocation.count({ where: { name: "ask_measurement" } }),
    0,
  );
});

async function cachedGuideTurn() {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  await repository.appendJourney(id, pageView({ path: guidePath }));
  const original = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Help me measure.",
  });
  const source = await guideLookup(id, original.assistantId);
  await repository.finishTurn(id, original.assistantId, {
    status: "complete",
    text: "Use this product's original measuring guide.",
  });
  const current = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Continue with the next reading.",
  });
  const receipt = {
    sourceCallId: source.sourceCallId,
    sourceAssistantId: original.assistantId,
    productPath: guidePath,
    expiresAt: Date.now() + 30_000,
    kinds: ["measuring"],
  };
  const question = {
    callId: randomUUID(),
    sourceCallId: source.sourceCallId,
    question: "What is the width?",
    answers: [],
    measurement: {
      productPath: guidePath,
      label: "Width",
      unit: "mm",
      instructions: "Measure the width at the top.",
    },
  };
  return { id, original, current, source, receipt, question };
}

test("an unexpired original-guide receipt supports later numeric input without another lookup", async () => {
  const { id, current, receipt, question } = await cachedGuideTurn();
  await repository.appendJourney(
    id,
    pageView({
      path: "/en-gb/collections/roman/products/verified-shade",
    }),
  );
  const result = {
    status: "complete",
    text: "",
    cachedGuideSource: receipt,
    questionPresentation: question,
  };
  assert.equal(
    await repository.finishTurn(id, current.assistantId, result),
    true,
  );
  const state = await loadRepository().getSnapshot(id);
  const saved = state.messages.find(
    (message) => message.id === current.assistantId,
  );
  assert.deepEqual(
    saved.parts.map((part) => part.type),
    ["question"],
  );
  assert.deepEqual(saved.parts[0].measurement, question.measurement);
  assert.equal(JSON.stringify(state).includes("expiresAt"), false);
  assert.equal(
    await database.toolInvocation.count({
      where: { conversationId: id, name: "get_product_guides" },
    }),
    1,
  );
  assert.equal(
    await repository.finishTurn(id, current.assistantId, result),
    false,
  );
});

test("historical original-guide receipts reject expired, foreign, changed-page and unread sources atomically", async () => {
  for (const scenario of [
    "missing",
    "expired",
    "wrong-call",
    "wrong-assistant",
    "wrong-product",
    "empty-kinds",
    "unread-fitting",
    "failed-assistant",
    "failed-source",
    "foreign-conversation",
    "away",
    "away-return",
    "no-current-page",
  ]) {
    const { id, original, current, source, receipt, question } =
      await cachedGuideTurn();
    let cachedGuideSource = receipt;
    if (scenario === "missing") cachedGuideSource = undefined;
    if (scenario === "expired") receipt.expiresAt = Date.now() - 1;
    if (scenario === "wrong-call") receipt.sourceCallId = "another-call";
    if (scenario === "wrong-assistant")
      receipt.sourceAssistantId = randomUUID();
    if (scenario === "wrong-product") receipt.productPath = "/products/another";
    if (scenario === "empty-kinds") receipt.kinds = [];
    if (scenario === "unread-fitting")
      receipt.kinds = ["fitting"];
    if (scenario === "failed-assistant")
      await database.conversationMessage.update({
        where: { id: original.assistantId },
        data: { status: "failed" },
      });
    if (scenario === "failed-source")
      await database.toolInvocation.update({
        where: { id: source.tool.id },
        data: { status: "failed", error: "Unavailable" },
      });
    if (scenario === "foreign-conversation") {
      const other = await cachedGuideTurn();
      Object.assign(receipt, other.receipt);
      question.sourceCallId = other.source.sourceCallId;
    }
    if (scenario === "away" || scenario === "away-return") {
      await repository.appendJourney(
        id,
        pageView({ path: "/collections/roman" }),
      );
      if (scenario === "away-return")
        await repository.appendJourney(id, pageView({ path: guidePath }));
    }
    if (scenario === "no-current-page")
      await database.conversationMessage.deleteMany({
        where: { conversationId: id, role: "context" },
      });
    await assert.rejects(
      repository.finishTurn(id, current.assistantId, {
        status: "complete",
        text: "",
        cachedGuideSource,
        questionPresentation: question,
      }),
      { status: 400 },
      scenario,
    );
    assert.equal((await repository.getSnapshot(id)).busy, true, scenario);
    assert.equal(
      await database.toolInvocation.count({
        where: {
          assistantId: current.assistantId,
          name: "ask_measurement",
        },
      }),
      0,
      scenario,
    );
  }
});

test("guide results persist as evidence without creating display widgets", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Show this blind's fitting and measuring guides.",
  });
  const source = await guideLookup(id, turn.assistantId);
  const result = { productIds: [], outcome: guideOutcome() };
  await repository.completeToolInvocation(
    id,
    source.tool.id,
    source.claim,
    result,
  );
  assert.deepEqual(
    JSON.parse(
      (
        await database.toolInvocation.findUniqueOrThrow({
          where: { id: source.tool.id },
        })
      ).resultJson,
    ),
    result.outcome,
  );
  assert.ok(
    (await repository.getSnapshot(id)).messages.every((message) =>
      message.parts.every((part) => part.type !== "guides"),
    ),
  );
  await repository.finishTurn(id, turn.assistantId, {status: "complete", text: "Let's walk through the measuring guide."});
  const snapshot = await repository.getSnapshot(id);
  assert.deepEqual(snapshot.messages[1].parts.map(part => part.type), ["text"]);
  assert.doesNotMatch(JSON.stringify(await repository.getModelHistory(id)), /"type":"guides"/);
});

test("guide completion and saved widgets both revalidate exact product and storefront origin", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Show measuring.",
  });
  const source = await guideLookup(id, turn.assistantId, null);
  const valid = guideOutcome();
  const foreign = {
    ...valid,
    guides: [
      {
        kind: "measuring",
        url: "https://other-store.myshopify.com/cdn/shop/files/measuring.pdf",
      },
    ],
  };
  for (const outcome of [foreign, { ...valid, productPath: "/products/other" }])
    await assert.rejects(
      repository.completeToolInvocation(id, source.tool.id, source.claim, {
        productIds: [],
        outcome,
      }),
    );
  assert.equal(
    (
      await database.toolInvocation.findUniqueOrThrow({
        where: { id: source.tool.id },
      })
    ).resultJson,
    null,
  );
  await repository.completeToolInvocation(id, source.tool.id, source.claim, {
    productIds: [],
    outcome: valid,
  });
  await repository.finishTurn(id, turn.assistantId, { status: "complete", text: "Grounded help." });
  // Historical guide rows remain readable for admin audit, but reject foreign sources.
  const historic = {type: "guides", version: 1, invocationId: randomUUID(), productPath: guidePath, guides: valid.guides};
  const parts = [{type: "text", text: "Earlier guide."}, historic];
  await database.conversationMessage.update({where: {id: turn.assistantId}, data: {partsJson: JSON.stringify(parts)}});
  assert.equal((await repository.getSnapshot(id)).messages[1].parts[1].type, "guides");
  historic.guides = foreign.guides;
  await database.conversationMessage.update({where: {id: turn.assistantId}, data: {partsJson: JSON.stringify(parts)}});
  await assert.rejects(repository.getSnapshot(id));
  await assert.rejects(repository.getModelHistory(id));
});

test("invalid tool arguments and results cannot persist and lookups have a per-reply bound", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const { tool, turn, input } = await pendingLookup(id);
  for (const call of [
    { ...input, name: "clear_cart" },
    { ...input, arguments: { query: "x", arbitrary: true } },
    { ...input, arguments: { query: "" } },
  ]) {
    await assert.rejects(
      repository.createToolInvocation(id, turn.assistantId, call),
      { status: 400 },
    );
  }
  await assert.rejects(
    repository.claimToolInvocation(id, tool.id, {
      clientId: "bad",
      claimToken: "bad",
    }),
    { status: 400 },
  );
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  for (const result of [
    { productIds: ["gid://shopify/ProductVariant/123"] },
    { productIds: ["gid://shopify/Product/1", "gid://shopify/Product/1"] },
    { productIds: ["https://other.test"] },
    { productIds: ["gid://shopify/Product/1"], error: "failed" },
    { productIds: [], error: "x".repeat(501) },
  ]) {
    await assert.rejects(
      repository.completeToolInvocation(id, tool.id, claim, result),
      { status: 400 },
    );
  }
  for (let index = 1; index < 12; index++)
    await repository.createToolInvocation(id, turn.assistantId, {
      ...input,
      providerCallId: randomUUID(),
    });
  await assert.rejects(
    repository.createToolInvocation(id, turn.assistantId, {
      ...input,
      providerCallId: randomUUID(),
    }),
    { status: 429 },
  );
  assert.equal((await repository.getSnapshot(id)).tools.length, 12);
});

test("ending a chat and server recovery prevent late catalog writes without losing its transcript", async () => {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const { tool, turn } = await pendingLookup(id);
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const ended = await repository.endConversation(id);
  assert.equal(ended.status, "ended");
  assert.equal(ended.busy, false);
  assert.equal(ended.revision, 4);
  assert.deepEqual(ended.tools, []);
  assert.equal(ended.messages.length, 2);
  assert.deepEqual(await repository.endConversation(id), ended);
  await assert.rejects(
    repository.completeToolInvocation(id, tool.id, claim, { productIds: [] }),
    { status: 409 },
  );
  await assert.rejects(repository.appendJourney(id, pageView()), {
    status: 409,
  });
  await assert.rejects(
    repository.beginTurn(id, { requestId: randomUUID(), text: "Restart" }),
    { status: 409 },
  );
  await repository.finishTurn(id, turn.assistantId, {
    text: "Late reply",
    status: "complete",
  });
  assert.deepEqual(await repository.getSnapshot(id), ended);
  const { conversationId: nextId } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const next = await pendingLookup(nextId);
  await repository.claimToolInvocation(nextId, next.tool.id, claim);
  await database.conversation.update({
    where: { id: nextId },
    data: { pendingTurnExpiresAt: new Date(0) },
  });
  await assert.rejects(
    repository.completeToolInvocation(nextId, next.tool.id, claim, {
      productIds: [],
      catalogQueries: [{ query: "blackout blinds", status: "succeeded", productIds: [] }],
    }),
    { status: 409 },
  );
  await repository.failPending(nextId);
  const recovered = await repository.getSnapshot(nextId);
  assert.equal(recovered.busy, false);
  assert.deepEqual(recovered.tools, []);
  assert.equal(recovered.messages[1].status, "failed");
});

test("orphan settlement requires the pending request and assistant and preserves a committed cart receipt", async () => {
  const { id, turn, tool } = await cartInvocation("remove_from_cart", { lineKeys: ["123:abc"] });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [],
    outcome: {
      status: "updated", message: "The shade was removed.",
      cart: { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] },
    },
  });
  const readReceipt = () => database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
  const receipt = await readReceipt();
  const { pendingRequestId } = await database.conversation.findUniqueOrThrow({ where: { id } });
  const failure = { requestId: pendingRequestId, status: "failed", text: "", error: "Reply interrupted." };
  assert.equal(await repository.finishTurn(id, turn.assistantId, { ...failure, requestId: randomUUID() }), false);
  assert.equal(await repository.finishTurn(id, turn.assistantId, failure), true);
  assert.deepEqual(await readReceipt(), receipt);

  const requestId = randomUUID();
  const next = await repository.beginTurn(id, { requestId, text: "What should I measure first?" });
  assert.equal(await repository.finishTurn(id, next.assistantId, failure), false);
  assert.equal(await repository.finishTurn(id, turn.assistantId, { ...failure, requestId }), false);
  const snapshot = await repository.getSnapshot(id);
  assert.equal(snapshot.busy, true);
  assert.equal(snapshot.messages.find((message) => message.id === next.assistantId).status, "pending");
  assert.deepEqual(await readReceipt(), receipt);
});

test("saved cart removals preserve browser, text and voice history without changing receipts", async () => {
  const completed = await cartInvocation("remove_from_cart", { lineKeys: ["123:abc"] });
  const claim = executor();
  await repository.claimToolInvocation(completed.id, completed.tool.id, claim);
  await repository.completeToolInvocation(completed.id, completed.tool.id, claim, {
    productIds: [],
    outcome: {
      status: "updated",
      message: "The shade was removed.",
      cart: { currency: "GBP", itemCount: 0, totalPriceMinorUnits: 0, items: [] },
    },
  });
  await repository.finishTurn(completed.id, completed.turn.assistantId, {
    text: "The shade was removed.", status: "complete",
  });
  const pending = await cartInvocation("remove_from_cart", { lineKeys: ["456:def", "789:ghi"] });
  const readRows = () => database.toolInvocation.findMany({ orderBy: { id: "asc" } });
  const originalRows = await readRows();
  const originalSnapshot = await repository.getSnapshot(completed.id);
  const conversation = await database.conversation.findUniqueOrThrow({ where: { id: completed.id } });
  const originalHistory = await repository.getHistoryPage(completed.id, conversation.nextSequence);
  const restored = loadRepository();
  assert.deepEqual(await restored.getSnapshot(completed.id), originalSnapshot);
  assert.deepEqual(await restored.getHistoryPage(completed.id, conversation.nextSequence), originalHistory);
  assert.deepEqual((await restored.getSnapshot(pending.id)).tools[0].arguments, { lineKeys: ["456:def", "789:ghi"] });
  assert.deepEqual((await restored.getBrowserToolContext(completed.id, completed.tool.id)).arguments, { lineKeys: ["123:abc"] });
  const history = await restored.getModelHistory(completed.id);
  const action = history.find((entry) => entry.text.startsWith("Storefront action:"));
  assert.ok(action, "The completed removal remains available to later model turns");
  assert.deepEqual(JSON.parse(action.text.slice("Storefront action: ".length)).arguments, { lineKeys: ["123:abc"] });
  const startup = await restored.getVoiceStartupContext(completed.id);
  assert.ok(startup.history.some((entry) => entry.text === action.text));
  const resumed = await restored.beginTurn(completed.id, { requestId: randomUUID(), text: "Show my cart now." });
  assert.ok(resumed.assistantId);
  assert.ok(resumed.history.some((entry) => entry.text === action.text));
  assert.deepEqual(await readRows(), originalRows);
});

const libraryResult = () => ({
  library: "blinds",
  pagePath: "/pages/measuring-blinds",
  title: "Measuring blinds",
  sections: [
    {
      id: "s_" + "1".repeat(24),
      title: "Angled bay",
      text: "Read each straight section separately using the matching method.",
    },
  ],
  guides: [
    {
      id: "g_" + "2".repeat(24),
      title: "Roller blinds in an angled bay",
      section: "s_" + "1".repeat(24),
      url: origin + "/cdn/shop/files/bay.pdf?v=123",
    },
  ],
  diagramNotice:
    "Diagrams and videos were not interpreted; do not infer instructions that depend on them.",
});
async function libraryTurn(voice = false) {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  await repository.appendJourney(id, pageView({ path: guidePath }));
  const voiceId = voice ? randomUUID() : undefined;
  if (voiceId)
    await database.voiceSession.create({
      data: {
        id: voiceId,
        conversationId: id,
        clientId: randomUUID(),
        status: "active",
        leaseExpiresAt: new Date(Date.now() + 45_000),
      },
    });
  const turn = await repository.beginTurn(
    id,
    {
      requestId: randomUUID(),
      text: voiceId ? "" : "Help with this bay.",
    },
    voiceId,
  );
  const sourceCallId = randomUUID();
  const tool = await repository.createToolInvocation(id, turn.assistantId, {
    providerCallId: sourceCallId,
    name: "discover_guides",
    arguments: { library: "blinds" },
  });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const outcome = libraryResult();
  await repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [],
    outcome,
  });
  const inventory = repository.saveLibraryDiscovery(id, origin, outcome, {
    sourceCallId,
    sourceAssistantId: turn.assistantId,
  });
  const page = repository.latestProductPage(
    (await repository.getSnapshot(id)).messages,
  );
  const bound = repository.bindLibrarySource(
    id,
    origin,
    inventory.source,
    page,
  );
  const question = {
    callId: randomUUID(),
    sourceCallId,
    librarySource: bound,
    question: "What is the width of this section?",
    answers: [],
    measurement: {
      productPath: guidePath,
      label: "Section width",
      unit: "mm",
      instructions:
        "Measure this straight section using the established method.",
    },
  };
  return {
    id,
    turn,
    tool,
    claim,
    outcome,
    inventory,
    bound,
    question,
    voiceId,
  };
}

test("verified library HTML supports a product-bound numeric question without exposing source receipts", async () => {
  const value = await libraryTurn();
  assert.equal(
    (await repository.getBrowserToolContext(value.id, value.tool.id)).name,
    "discover_guides",
  );
  await repository.finishTurn(value.id, value.turn.assistantId, {
    status: "complete",
    text: "",
    questionPresentation: value.question,
  });
  const snapshot = await repository.getSnapshot(value.id);
  const part = snapshot.messages.at(-1).parts[0];
  assert.equal(part.type, "question");
  assert.equal(part.measurement.productPath, guidePath);
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /sourceAssistantId|librarySource|expiresAt|discoveryId/,
  );
  const next = await repository.beginTurn(value.id, {
    requestId: randomUUID(),
    text: "Next measurement please.",
  });
  await repository.finishTurn(value.id, next.assistantId, {
    status: "complete",
    text: "",
    questionPresentation: { ...value.question, callId: randomUUID() },
  });
  assert.equal(
    await database.toolInvocation.count({
      where: { conversationId: value.id, name: "discover_guides" },
    }),
    1,
  );
});

test("library measurement receipts reject unread PDFs, expiry, foreign sources and changed page episodes atomically", async () => {
  for (const scenario of [
    "unread-pdf",
    "expired",
    "wrong-call",
    "wrong-assistant",
    "different-product",
    "away-return",
    "evicted",
    "failed-source",
  ]) {
    const value = await libraryTurn();
    const question = structuredClone(value.question);
    if (scenario === "unread-pdf")
      question.librarySource.source.guideIds = [value.outcome.guides[0].id];
    if (scenario === "expired")
      question.librarySource.source.expiresAt = Date.now() - 1;
    if (scenario === "wrong-call") question.sourceCallId = randomUUID();
    if (scenario === "wrong-assistant")
      question.librarySource.source.sourceAssistantId = randomUUID();
    if (scenario === "different-product")
      question.measurement.productPath = "/products/another";
    if (scenario === "away-return") {
      await repository.appendJourney(value.id, pageView({ path: "/" }));
      await repository.appendJourney(value.id, pageView({ path: guidePath }));
    }
    if (scenario === "evicted") repository.clearLibrarySession(value.id);
    if (scenario === "failed-source")
      await database.toolInvocation.update({
        where: { id: value.tool.id },
        data: { status: "failed", error: "Failed discovery" },
      });
    await assert.rejects(
      repository.finishTurn(value.id, value.turn.assistantId, {
        status: "complete",
        text: "",
        questionPresentation: question,
      }),
      undefined,
      scenario,
    );
    assert.equal(
      await database.toolInvocation.count({
        where: { assistantId: value.turn.assistantId, name: "ask_measurement" },
      }),
      0,
      scenario,
    );
  }
});

test("library guide binding survives chat pagination, reload and same-product navigation but expires on departure", async () => {
  const { id, turn, question, bound, inventory } = await libraryTurn();
  await repository.finishTurn(id, turn.assistantId, { status: "complete", text: "First fit check", questionPresentation: question });
  const { nextSequence } = await database.conversation.findUniqueOrThrow({ where: { id } });
  // Thirty-three duplicate page observations also put the original visit
  // across the guide reader's batch boundary.
  const duplicate = JSON.stringify([{ type: "page_view", version: 1, title: "Reload", path: guidePath, occurredAt: new Date().toISOString() }]);
  const filler = Array.from({ length: 260 }, (_, index) => ({
    id: randomUUID(), conversationId: id, requestId: randomUUID(), sequence: nextSequence + index,
    role: index >= 227 ? "context" : index % 2 ? "assistant" : "user", status: "complete",
    partsJson: index >= 227 ? duplicate : '[{"type":"text","text":"Another window."}]',
  }));
  await database.$transaction([
    database.conversationMessage.createMany({ data: filler }),
    database.conversation.update({ where: { id }, data: { nextSequence: { increment: filler.length } } }),
  ]);
  await repository.appendJourney(id, pageView({ path: guidePath }));
  const next = await repository.beginTurn(id, { requestId: randomUUID(), text: "Start the separate fit check." });
  assert.notEqual(repository.latestProductPage(next.snapshot.messages).pageId, bound.pageId);
  assert.equal(next.guidePage.pageId, bound.pageId);
  const navigation = await repository.createToolInvocation(id, next.assistantId, {
    providerCallId: randomUUID(), name: "navigate", arguments: { path: guidePath },
  });
  const claim = executor();
  await repository.claimToolInvocation(id, navigation.id, claim);
  await repository.completeToolInvocation(id, navigation.id, claim, {
    productIds: [], outcome: { status: "navigated", path: guidePath, title: "The same blind" },
  });
  const page = await repository.getGuideProductPage(id);
  assert.deepEqual(page, next.guidePage);
  const librarySource = repository.bindLibrarySource(id, origin, inventory.source, page);
  assert.equal(await repository.finishTurn(id, next.assistantId, {
    status: "complete", text: "", questionPresentation: { ...question, callId: randomUUID(), librarySource },
  }), true);

  const last = await repository.beginTurn(id, { requestId: randomUUID(), text: "Continue the fit checks." });
  await repository.appendJourney(id, pageView({ path: "/collections/all" }));
  await repository.appendJourney(id, pageView({ path: guidePath }));
  assert.notEqual((await repository.getGuideProductPage(id)).pageId, bound.pageId);
  await assert.rejects(repository.finishTurn(id, last.assistantId, {
    status: "complete", text: "", questionPresentation: { ...question, callId: randomUUID(), librarySource },
  }), { name: "StaleMeasurementGuideError", reason: "product_visit_changed" });
});

test("footer support is a durable claimed read and cannot impersonate another library", async () => {
  const value = await libraryTurn();
  const tool = await repository.createToolInvocation(
    value.id,
    value.turn.assistantId,
    { providerCallId: randomUUID(), name: "get_store_support", arguments: {} },
  );
  const claim = executor();
  await repository.claimToolInvocation(value.id, tool.id, claim);
  const outcome = {
    status: "found",
    phone: "01 969 7247",
    hours: "9am - 5:30pm 7 days a week",
  };
  await repository.completeToolInvocation(value.id, tool.id, claim, {
    productIds: [],
    outcome,
  });
  assert.deepEqual(
    JSON.parse(
      (
        await database.toolInvocation.findUniqueOrThrow({
          where: { id: tool.id },
        })
      ).resultJson,
    ),
    outcome,
  );
  assert.equal(
    (await repository.getBrowserToolContext(value.id, tool.id)).name,
    "get_store_support",
  );
  const other = await repository.createToolInvocation(
    value.id,
    value.turn.assistantId,
    {
      providerCallId: randomUUID(),
      name: "discover_guides",
      arguments: { library: "curtains" },
    },
  );
  const otherClaim = executor();
  await repository.claimToolInvocation(value.id, other.id, otherClaim);
  await assert.rejects(
    repository.completeToolInvocation(value.id, other.id, otherClaim, {
      productIds: [],
      outcome: value.outcome,
    }),
    { status: 400 },
  );
});

test("Roman view switches persist independently of background navigation and reject mismatched views", async () => {
  const { id, tool } = await cartInvocation("show_view", { view: "cart" });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  await assert.rejects(repository.completeToolInvocation(id, tool.id, claim, {
    productIds: [], outcome: { status: "shown", view: "gallery" },
  }), { status: 400 });
  const result = { productIds: [], outcome: { status: "shown", view: "cart" } };
  await repository.completeToolInvocation(id, tool.id, claim, result);
  await repository.completeToolInvocation(id, tool.id, claim, result);
  const stored = await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
  assert.equal(stored.status, "complete");
  assert.deepEqual(JSON.parse(stored.resultJson), result.outcome);
  assert.equal((await repository.getSnapshot(id)).messages.some(row => row.parts.some(part => part.type === "navigation")), false);
});

async function savedProductChoice(canonicalPath) {
  const { conversationId: id } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: "Show roller blinds",
  });
  const productIds = ["gid://shopify/Product/123", "gid://shopify/Product/456"];
  await completedCatalog(id, turn.assistantId, productIds);
  const refs = [
    { id: productIds[0], title: "Green roller blind", ...(canonicalPath ? { productPath: canonicalPath } : {}) },
    { id: productIds[1], title: "Blue roller blind" },
  ];
  await repository.finishTurn(id, turn.assistantId, terminalResponse({
    text: "Two options.",
    status: "complete",
    presentation: { callId: randomUUID(), productIds, productRefs: refs },
  }));
  const snapshot = await repository.getSnapshot(id);
  const carousel = snapshot.messages
    .flatMap((message) => message.parts)
    .find((part) => part.type === "products");
  return {
    id,
    snapshot,
    choice: {
      carouselId: carousel.invocationId,
      productId: productIds[0],
      title: "Green roller blind",
      productPath: "/products/green-roller",
    },
  };
}

test("text carousel selections persist exact reference data separately from their friendly customer message", async () => {
  const { id, choice } = await savedProductChoice();
  const input = {
    requestId: randomUUID(),
    text: "I'd like the Green roller blind.",
    productChoice: choice,
  };
  const toolsBefore = await database.toolInvocation.count();
  const turn = await repository.beginTurn(id, input);
  assert.equal(turn.chosenProductPath, undefined, "legacy cards have no stored path to bind");
  const selected = turn.snapshot.messages.find(
    (row) => row.requestId === input.requestId,
  );
  assert.deepEqual(selected.parts, [
    { type: "text", text: input.text, productChoice: choice },
  ]);
  assert.doesNotMatch(selected.parts[0].text, /\/products\//);
  const reference = turn.history.find((row) =>
    row.text.startsWith("Carousel choice"),
  );
  assert.equal(reference.role, "user");
  assert.ok(reference.text.includes(choice.productId));
  assert.ok(reference.text.includes(choice.productPath));
  assert.ok(reference.text.includes(choice.title));
  assert.deepEqual(JSON.parse(reference.text.slice("Carousel choice: ".length)), {
    productId: choice.productId, title: choice.title, productPath: choice.productPath,
  });
  assert.equal(
    await database.toolInvocation.count(),
    toolsBefore,
    "selection alone cannot execute navigation or cart actions",
  );
  assert.equal((await repository.beginTurn(id, input)).assistantId, null);
  for (const productChoice of [
    { ...choice, productPath: "/products/another-green-roller" },
    { ...choice, productId: "gid://shopify/Product/456" },
  ])
    await assert.rejects(
      repository.beginTurn(id, { ...input, productChoice }),
      { status: 400 },
    );
  await assert.rejects(
    repository.beginTurn(id, { requestId: input.requestId, text: input.text }),
    { status: 400 },
  );
  await repository.finishTurn(id, turn.assistantId, {
    status: "complete",
    text: "Ready to explore it.",
  });
  const restored = loadRepository();
  assert.equal((await restored.beginTurn(id, input)).assistantId, null);
  assert.deepEqual(
    (await restored.getSnapshot(id)).messages.find(
      (row) => row.requestId === input.requestId,
    ).parts,
    selected.parts,
  );
  assert.equal(
    await database.conversationMessage.count({
      where: { conversationId: id, requestId: input.requestId, role: "user" },
    }),
    1,
  );
});

test("only the current card request can bind its stored canonical path", async () => {
  const canonicalPath = "/products/green-roller";
  const { id, choice } = await savedProductChoice(canonicalPath);
  const input = {
    requestId: randomUUID(),
    text: "I'd like the Green roller blind.",
    productChoice: choice,
  };
  await assert.rejects(repository.beginTurn(id, {
    ...input,
    productChoice: { ...choice, productPath: "/products/different" },
  }), { status: 409 });
  const turn = await repository.beginTurn(id, input);
  assert.equal(turn.chosenProductPath, canonicalPath);
  const duplicate = await repository.beginTurn(id, input);
  assert.equal(duplicate.assistantId, null);
  assert.equal(duplicate.chosenProductPath, undefined);
  await repository.finishTurn(id, turn.assistantId, { status: "complete", text: "Ready to explore it." });

  const typed = await repository.beginTurn(id, {
    requestId: randomUUID(),
    text: input.text,
  });
  assert.equal(typed.chosenProductPath, undefined);
});

test("text product choices reject unoffered products and forged metadata before creating a customer turn", async () => {
  const { id, choice, snapshot } = await savedProductChoice();
  const input = {
    requestId: randomUUID(),
    text: "I'd like the Green roller blind.",
    productChoice: choice,
  };
  for (const productChoice of [
    { ...choice, carouselId: randomUUID() },
    { ...choice, productId: "gid://shopify/Product/999" },
  ])
    await assert.rejects(
      repository.beginTurn(id, { ...input, productChoice }),
      { status: 409 },
    );
  await assert.rejects(
    repository.beginTurn(id, { ...input, text: "Add it to cart" }),
    { status: 400 },
  );
  await assert.rejects(
    repository.beginTurn(id, {
      ...input,
      productChoice: { ...choice, voiceId: randomUUID() },
    }),
    { status: 400 },
  );
  await assert.rejects(repository.beginTurn(id, input, randomUUID()), {
    status: 400,
  });
  const { conversationId: otherId } = await createTestConversation(
    repository,
    shop,
    origin,
  );
  await assert.rejects(repository.beginTurn(otherId, input), { status: 409 });
  assert.deepEqual(await repository.getSnapshot(id), snapshot);
});

test('checkout handoff is claimed once and persists only its bounded outcome', async()=>{
 for(const status of ['opened','blocked']){
 const {id,tool}=await cartInvocation('open_checkout',{});const claim=executor();
 assert.equal((await repository.claimToolInvocation(id,tool.id,claim)).claimed,true);
 assert.equal((await repository.claimToolInvocation(id,tool.id,executor())).claimed,false);
 const result={productIds:[],outcome:{status}};
 await repository.completeToolInvocation(id,tool.id,claim,result);await repository.completeToolInvocation(id,tool.id,claim,result);
 const stored=await database.toolInvocation.findUniqueOrThrow({where:{id:tool.id}});assert.deepEqual(JSON.parse(stored.resultJson),{status});
 const snapshot=await repository.getSnapshot(id);assert.equal(snapshot.status,'active');assert.equal(snapshot.messages.some(row=>row.parts.some(part=>part.type==='navigation')),false);
 }
});

// Build the two durable widget projections from one provider terminal call.
function terminalResponse(result) {
  const questionPresentation = result.questionPresentation ?? {
    callId: result.presentation.callId,
    question: "Which would you like to explore?",
    answers: ["Show more styles"],
  };
  return {
    ...result,
    presentation: { ...result.presentation, callId: questionPresentation.callId },
    questionPresentation,
  };
}

test("thirty catalog candidates ground a ten-card terminal response without sharing provider record IDs", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, {
    requestId: randomUUID(), text: "Show a range of blind categories.",
  });
  const candidates = Array.from({ length: 30 }, (_, i) => `gid://shopify/Product/${i + 1}`);
  await completedCatalog(id, turn.assistantId, candidates, {
    arguments: { queries: ["roller", "roman", "venetian"] },
  });
  const productIds = candidates.filter((_, i) => i % 3 === 2);
  const reply = terminalResponse({
    status: "complete", text: "Here are options from each style.",
    presentation: { callId: "x".repeat(200), productIds, productRefs: productRefs(productIds) },
  });
  assert.equal(await repository.finishTurn(id, turn.assistantId, reply), true);
  const records = await database.toolInvocation.findMany({
    where: { assistantId: turn.assistantId, name: { in: ["show_products", "ask_question"] } },
  });
  assert.equal(records.length, 2);
  assert.equal(new Set(records.map((row) => row.providerCallId)).size, 2);
  assert.ok(records.every((row) => row.providerCallId.length <= 200));
  assert.equal(records.find((row) => row.name === "ask_question").providerCallId, reply.questionPresentation.callId);
  const state = await loadRepository().getSnapshot(id);
  assert.deepEqual(state.messages[1].parts.map((part) => part.type), ["text", "products", "question"]);
  assert.deepEqual(state.messages[1].parts[1].productIds, productIds);
  assert.equal(await repository.finishTurn(id, turn.assistantId, reply), false);
});

test("simultaneous reservation and publication replays keep one browser action and one widget", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const { assistantId } = await repository.beginTurn(id, {
    requestId: randomUUID(), text: "What is in my cart?",
  });
  const input = {
    providerCallId: randomUUID(), name: "get_cart", arguments: {},
  };
  const reserve = () => repository.createToolInvocation(id, assistantId, input);
  const [first, replay] = await Promise.all([reserve(), reserve()]);
  assert.deepEqual(replay, first);

  const publication = {
    status: "complete", text: "The cart did not respond.",
    questionPresentation: {
      callId: randomUUID(), question: "Would you like to check again?", answers: ["Check cart"],
    },
  };
  const publish = () => repository.finishTurn(id, assistantId, publication);
  const outcomes = await Promise.all([publish(), publish()]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  const records = await database.toolInvocation.findMany({
    where: { conversationId: id, assistantId }, select: { id: true, name: true, status: true },
  });
  assert.equal(records.length, 2);
  assert.deepEqual(records.find((row) => row.name === "get_cart"), { id: first.id, name: "get_cart", status: "failed" });
  assert.equal(records.find((row) => row.name === "ask_question").status, "complete");
  const conversation = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(conversation.pendingRequestId, null);
  assert.equal(conversation.revision, 3, "each admitted turn, reserved action and publication advances once");
});

test("terminal widgets reject separate ownership and roll back a provider-call collision", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Show styles." });
  const productIds = ["gid://shopify/Product/1"];
  const source = await completedCatalog(id, turn.assistantId, productIds);
  const reply = terminalResponse({
    status: "complete", text: "A recommendation.",
    presentation: { callId: randomUUID(), productIds, productRefs: productRefs(productIds) },
  });
  const before = await repository.getSnapshot(id);
  for (const questionPresentation of [undefined, { ...reply.questionPresentation, callId: randomUUID() }]) {
    await assert.rejects(repository.finishTurn(id, turn.assistantId, { ...reply, questionPresentation }), { status: 400 });
    assert.deepEqual(await repository.getSnapshot(id), before);
  }
  const savedSource = await database.toolInvocation.findUniqueOrThrow({ where: { id: source.id } });
  const colliding = terminalResponse({
    ...reply,
    questionPresentation: { ...reply.questionPresentation, callId: savedSource.providerCallId },
  });
  await assert.rejects(repository.finishTurn(id, turn.assistantId, colliding));
  assert.deepEqual(await repository.getSnapshot(id), before);
  assert.equal(await database.toolInvocation.count({ where: { name: "show_products" } }), 0);
});

test("a combined carousel and measurement rejects unverified guidance before writing any part", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Show and measure this blind." });
  const productIds = ["gid://shopify/Product/1"];
  await completedCatalog(id, turn.assistantId, productIds);
  const source = await guideLookup(id, turn.assistantId);
  const reply = terminalResponse({
    status: "complete", text: "Let's measure this blind.",
    presentation: { callId: randomUUID(), productIds, productRefs: productRefs(productIds) },
    questionPresentation: {
      callId: randomUUID(), question: "What is the width?", answers: [],
      measurement: { productPath: guidePath, label: "Width", unit: null, instructions: "Measure across the top." },
    },
  });
  const before = await repository.getSnapshot(id);
  await assert.rejects(repository.finishTurn(id, turn.assistantId, reply), { status: 400 });
  assert.deepEqual(await repository.getSnapshot(id), before);
  assert.equal(await database.toolInvocation.count({ where: { name: { in: ["show_products", "ask_measurement"] } } }), 0);
  reply.questionPresentation.sourceCallId = source.sourceCallId;
  assert.equal(await repository.finishTurn(id, turn.assistantId, reply), true);
  const restored = await loadRepository().getSnapshot(id);
  assert.deepEqual(restored.messages[1].parts.map((part) => part.type), ["text", "products", "question"]);
  assert.equal(restored.messages[1].parts.at(-1).measurement.unit, null);
});

test("search receipts retain partial outcomes and reject missing, mismatched or forged query provenance", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Compare styles." });
  const tool = await repository.createToolInvocation(id, turn.assistantId, {
    providerCallId: randomUUID(), name: "search_products", arguments: { queries: ["roller", "roman"] },
  });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const productIds = ["gid://shopify/Product/1"];
  const queries = [
    { query: "roller", status: "succeeded", productIds },
    { query: "roman", status: "failed", productIds: [], error: "rate_limited", retryAfterSeconds: 4 },
  ];
  for (const catalogQueries of [
    undefined,
    [...queries].reverse(),
    [{ ...queries[0], query: "venetian" }, queries[1]],
    [{ ...queries[0], productIds: [] }, queries[1]],
    [queries[0], { ...queries[1], productIds }],
    [queries[0], { ...queries[1], error: "private server text" }],
    [queries[0], { ...queries[1], error: "timeout" }],
  ]) {
    await assert.rejects(repository.completeToolInvocation(id, tool.id, claim, { productIds, catalogQueries }), { status: 400 });
    assert.equal((await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } })).status, "running");
  }
  const result = { productIds, catalogQueries: queries };
  await repository.completeToolInvocation(id, tool.id, claim, result);
  await repository.completeToolInvocation(id, tool.id, claim, result);
  const saved = await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
  assert.deepEqual(JSON.parse(saved.resultJson), { queries });
  assert.deepEqual(JSON.parse(saved.productIdsJson), productIds);
  await repository.finishTurn(id, turn.assistantId, {
    status: "complete", text: "",
    questionPresentation: {
      callId: randomUUID(),
      question: "Product search is currently busy. Please try again in 4 seconds",
      answers: ["Try again", "See rollers"],
    },
  });
  const snapshot = await repository.getSnapshot(id);
  assert.deepEqual(snapshot.current.catalogueRetry, {
    at: saved.completedAt.getTime() + 4000,
    automatic: true,
  });
  assert.ok(!("catalogueRetry" in snapshot.current.pendingQuestion));
});

test("a failed exact catalog lookup persists its rate limit without publishing products", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Try again" });
  const tool = await repository.createToolInvocation(id, turn.assistantId, {
    providerCallId: randomUUID(), name: "get_product", arguments: { id: "gid://shopify/Product/1" },
  });
  const claim = executor();
  await repository.claimToolInvocation(id, tool.id, claim);
  const result = {
    productIds: [],
    error: "Shopify catalog request failed (HTTP 429).",
    catalogError: "rate_limited",
    retryAfterSeconds: 8,
  };
  await assert.rejects(repository.completeToolInvocation(id, tool.id, claim, {
    ...result, error: undefined,
  }), { status: 400 });
  await repository.completeToolInvocation(id, tool.id, claim, result);
  await repository.completeToolInvocation(id, tool.id, claim, result);
  const saved = await database.toolInvocation.findUniqueOrThrow({ where: { id: tool.id } });
  assert.equal(saved.status, "failed");
  assert.equal(saved.error, result.error);
  assert.deepEqual(JSON.parse(saved.productIdsJson), []);
  assert.deepEqual(JSON.parse(saved.resultJson), { catalogError: "rate_limited", retryAfterSeconds: 8 });
  await assert.rejects(repository.completeToolInvocation(id, tool.id, claim, {
    ...result, retryAfterSeconds: 7,
  }), { status: 409 });
  await repository.finishTurn(id, turn.assistantId, {
    status: "complete", text: "",
    questionPresentation: {
      callId: randomUUID(),
      question: "Product search is currently busy. Please try again in 8 seconds",
      answers: ["Try again"],
    },
  });
  assert.deepEqual((await repository.getSnapshot(id)).current.catalogueRetry, {
    at: saved.completedAt.getTime() + 8000,
    automatic: false,
  });
});

test("history supplies application facts once while preserving corrections, earlier questions and page transitions", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  await repository.appendJourney(id, pageView({ path: "/products/original", title: "Original blind" }));
  await repository.appendJourney(id, pageView({ path: "/products/original", title: "Original blind" }));
  const first = await repository.beginTurn(id, { requestId: randomUUID(), text: "Find a blind for my bedroom." });
  const question = { question: "What matters most?", answers: ["Privacy", "Blackout"] };
  await repository.finishTurn(id, first.assistantId, {
    status: "complete", text: "Let's narrow it down.",
    questionPresentation: { callId: randomUUID(), ...question },
  });
  const waiting = await repository.getModelHistory(id);
  assert.equal(waiting.filter((row) => row.source === "application_state").length, 1);
  assert.equal(waiting.filter((row) => row.text.includes(question.question)).length, 1);
  assert.equal(waiting.filter((row) => row.text.includes("/products/original")).length, 1);
  assert.deepEqual(waiting.at(-1).pendingQuestion, question);
  await repository.appendJourney(id, pageView({ path: "/products/other", title: "Different blind" }));
  await repository.appendJourney(id, pageView({ path: "/products/other", title: "Different blind" }));
  const next = await repository.beginTurn(id, { requestId: randomUUID(), text: "Actually the kitchen, and I need no drilling." });
  assert.ok(next.history.some((row) => row.text === "Find a blind for my bedroom."));
  assert.ok(next.history.some((row) => row.text === "Let's narrow it down."));
  assert.ok(next.history.some((row) => row.text === "Actually the kitchen, and I need no drilling."));
  assert.ok(next.history.some((row) => row.source === "roman_question" && row.text.includes(question.question)));
  const state = JSON.parse(next.history.at(-1).text.slice("Application state: ".length));
  assert.equal(state.activeBlind, null, "a hidden PDP is not a customer selection");
  assert.equal(state.backgroundPage.path, "/products/other");
  assert.equal(state.pendingQuestion, null);
  assert.equal(next.history.filter((row) => row.text.includes("/products/original")).length, 1);
  assert.equal(next.history.filter((row) => row.text.includes("/products/other")).length, 1);
});

async function longCaptionHistory({ memo = false } = {}) {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const voiceId = randomUUID();
  await database.voiceSession.create({ data: {
    id: voiceId, conversationId: id, clientId: randomUUID(), status: "closed",
    leaseExpiresAt: new Date(), closedAt: new Date(),
  } });
  await database.voiceTranscript.createMany({ data: Array.from({ length: 5000 }, (_, sequence) => ({
    id: randomUUID(), voiceId, conversationId: id, providerEventId: `history-${sequence}`,
    sequence, role: sequence % 2 ? "assistant" : "user",
    text: `Synthetic original ${sequence}: ${"historical evidence ".repeat(12)}`,
    startMs: sequence * 4000, endMs: sequence * 4000 + 500,
  })) });
  await database.conversation.update({ where: { id }, data: {
    nextSequence: 5000,
    ...(memo ? { memoJson: JSON.stringify({ windows: "Kitchen blind unfinished; bedroom follows. No new action is authorized." }) } : {}),
  } });
  await database.conversationContext.create({ data: {
    conversationId: id, model: repository.PRIMARY_TEXT_MODEL, throughSequence: 4900,
    inputJson: JSON.stringify([{ type: "compaction", encrypted_content: "primary-only-encrypted-state" }]),
  } });
  return { id, voiceId };
}

function voiceReadBound({ query, params }) {
  const limit = /\b(?:TOP\s*\(?\s*|FETCH\s+(?:NEXT|FIRST)\s+)(@P\d+|\d+)/i.exec(query)?.[1];
  if (!limit) return 0;
  return limit.startsWith("@") ? Number(params[Number(limit.slice(2)) - 1]) : Number(limit);
}

test("post-compaction turns read bounded caption tails and load another model's raw history only on demand", async () => {
  const { id, voiceId } = await longCaptionHistory();
  queries.length = 0;
  queryDetails.length = 0;
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Continue with the kitchen" });
  const captions = queryDetails.filter(({ query }) => /^SELECT/.test(query) && /FROM .*VoiceTranscript/.test(query));
  assert.ok(captions.length > 0);
  assert.ok(captions.every(({ query, params }) => {
    const bound = voiceReadBound({ query, params });
    return (bound > 0 && bound <= 256) ||
      (/sequence\]\s*>/.test(query) && params.includes(4900));
  }), "mutation reads have a positive row limit; model reads start at their saved checkpoint");
  assert.ok(turn.history.filter((item) => item.sequence !== undefined).every((item) => item.sequence > 4900));
  queries.length = 0;
  assert.deepEqual(await turn.memory.historyForModel(repository.PRIMARY_TEXT_MODEL), turn.history);
  assert.equal(queries.length, 0, "primary history was already read inside the turn transaction");
  await database.voiceTranscript.create({ data: {
    id: randomUUID(), voiceId, conversationId: id, providerEventId: "concurrent-later-caption",
    sequence: 5002, role: "user", text: "A later correction must not enter the earlier checkpoint", startMs: 21_000_000, endMs: 21_000_500,
  } });
  queries.length = 0;
  const fallback = await turn.memory.historyForModel("gpt-5.6-luna");
  assert.ok(fallback.some((item) => item.text.includes("Synthetic original 0:")), "empty memory cannot silently discard unsummarized history");
  assert.ok(!fallback.some((item) => item.text.includes("later correction")), "the callback pins the turn's inclusive source frontier");
  assert.ok(queries.some((query) => /VoiceTranscript/.test(query) && /sequence\]\s*>/.test(query) && /sequence\]\s*<=/.test(query)), queries.join("\n"));
  queries.length = 0;
  queryDetails.length = 0;
  await repository.finishTurn(id, turn.assistantId, { status: "complete", text: "The current question follows." });
  assert.ok(queryDetails.every((query) => voiceReadBound(query) > 0), "finishing retains exact durable sources without rereading all captions");
});

test("legacy notes cannot omit unreviewed history for another model; voice startup remains bounded", async () => {
  const { id } = await longCaptionHistory({ memo: true });
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Continue with the kitchen" });
  queries.length = 0;
  const fallback = await turn.memory.historyForModel("gpt-5.6-luna");
  assert.ok(fallback.some((item) => item.source === "memory" && item.text.includes("bedroom")));
  assert.ok(fallback.some((item) => item.text.includes("Synthetic original 0:")), "the first review needs original history, not an unverified legacy note");
  assert.ok(!JSON.stringify(fallback).includes("primary-only-encrypted-state"));
  assert.ok(queries.filter((query) => /FROM .*VoiceTranscript/.test(query)).every((query) => /sequence\]\s*>/.test(query)), queries.join("\n"));
  await repository.finishTurn(id, turn.assistantId, { status: "complete", text: "Continue." });
  queries.length = 0;
  queryDetails.length = 0;
  const startup = await repository.getVoiceStartupContext(id);
  assert.match(startup.history[0].text, /Context boundary/);
  assert.ok(startup.history.some((item) => item.source === "memory" && item.text.includes("bedroom")));
  assert.ok(!startup.history.some((item) => item.text.startsWith("Synthetic original 0:")));
  const startupCaptions = queryDetails.filter(({ query }) => /^SELECT/.test(query) && /FROM .*VoiceTranscript/.test(query));
  assert.equal(startupCaptions.length, 2, "latest customer context plus one bounded startup page");
  assert.ok(startupCaptions.every((query) => voiceReadBound(query) > 0 && voiceReadBound(query) <= 256));
});

test("rolling history projects a complete delayed voice utterance across the SQL turn boundary", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const voiceId = randomUUID();
  await database.voiceSession.create({ data: {
    id: voiceId, conversationId: id, clientId: randomUUID(), status: "closed",
    leaseExpiresAt: new Date(), closedAt: new Date(),
  } });
  await database.conversationMessage.createMany({ data: Array.from({ length: 14 }, (_, index) => {
    const sequence = index * 10 + 9;
    return { id: randomUUID(), conversationId: id, requestId: randomUUID(), sequence,
      role: "context", status: "complete", partsJson: JSON.stringify([
        { type: "voice_turn", version: 1, voiceId, throughSequence: sequence - 1, offsetMs: sequence * 100 },
      ]),
    };
  }) });
  await database.voiceTranscript.createMany({ data: [
    { id: randomUUID(), voiceId, conversationId: id, providerEventId: "first-fragment", sequence: 18,
      role: "user", text: "The kitchen width is ", startMs: 100, endMs: 200 },
    { id: randomUUID(), voiceId, conversationId: id, providerEventId: "late-fragment", sequence: 20,
      role: "user", text: "120 centimetres.", startMs: 200, endMs: 300 },
  ] });
  await database.conversation.update({ where: { id }, data: {
    nextSequence: 140, memoThroughSequence: 139, memoJson: JSON.stringify({ kitchen: "Width 120 cm" }),
  } });
  const originalSpeech = (await repository.getModelHistory(id)).filter(item => item.text.startsWith("Customer audio transcript"));
  const turn = await repository.beginTurn(id, { requestId: randomUUID(), text: "Continue with the kitchen" });
  const retainedSpeech = turn.history.filter(item => item.text.startsWith("Customer audio transcript"));
  assert.deepEqual(retainedSpeech, originalSpeech,
    "the rolling SQL boundary must preserve the original voice projection, including the earlier width prefix");
  assert.ok(retainedSpeech.some(item => item.text.includes("The kitchen width is ")));
  assert.ok(retainedSpeech.some(item => item.text.includes("120 centimetres.")));
});

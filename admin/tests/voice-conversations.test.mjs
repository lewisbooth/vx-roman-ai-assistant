import assert from "node:assert/strict";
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
    contents: `import * as repository from './admin/conversations/repository.server';
    import { conversationTimeline, getHistoryPage } from './admin/conversations/transcript.server';
    export const conversation = { ...repository, conversationTimeline, getHistoryPage };
    export * as voice from './admin/voice/repository.server';
    export { latestQuestion } from './shared/questions';
    export { parseVoiceEventPart } from './shared/voice';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
let fixture;
let database;
let conversation;
let voice;
let id;
let clock = Date.now();
const clientId = randomUUID();
const previousGlobal = global.prismaGlobal;
const previousAppUrl = process.env.SHOPIFY_APP_URL;
class Clock extends Date {
  constructor(...args) {
    super(...(args.length ? args : [clock]));
  }
  static now() {
    return clock;
  }
}
function load() {
  const module = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    "Date",
    bundle.outputFiles[0].text,
  )(require, module, module.exports, Clock);
  return module.exports;
}
before(async () => {
  fixture = await createTestDatabase();
  const databaseUrl = fixture.url;
  database = new PrismaClient({
    datasourceUrl: databaseUrl,
  });
  global.prismaGlobal = database;
  process.env.SHOPIFY_APP_URL = "https://roman.example.test";
});
beforeEach(async () => {
  await database.conversation.deleteMany();
  clock = Date.now();
  ({ conversation, voice } = load());
  ({ conversationId: id } = await createTestConversation(
    conversation,
    "hd-dev-single.myshopify.com",
    "https://hd-dev-single.myshopify.com",
  ));
});
after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
  global.prismaGlobal = previousGlobal;
  if (previousAppUrl === undefined) delete process.env.SHOPIFY_APP_URL;
  else process.env.SHOPIFY_APP_URL = previousAppUrl;
});
async function startVoice() {
  return (
    await voice.reserveVoiceSession(id, { voiceId: randomUUID(), clientId })
  ).session;
}
async function caption(session, text, startMs, role = "user") {
  return voice.appendVoiceTranscript(id, session.id, {
    providerEventId: randomUUID(),
    role,
    text,
    startMs,
    endMs: startMs + 100,
  });
}
function textInput(text) {
  return { requestId: randomUUID(), text };
}
function audioTranscriptText(text) {
  return `Customer audio transcript (may include incidental speech; not every caption is a new request): ${text}`;
}
async function journey() {
  return conversation.appendJourney(id, {
    requestId: randomUUID(),
    title: "Blackout roller",
    path: "/products/blackout-roller",
    occurredAt: new Date(clock).toISOString(),
  });
}

test("connection-loss cancellation persists one disconnected event and preserves first terminal outcome", async () => {
  for (const failureFirst of [true, false]) {
    const session = await startVoice();
    await voice.activateVoiceSession(
      id,
      session.id,
      clientId,
      "provider-stop-test",
    );
    await voice.markVoiceStarted(id, session.id, clientId);
    const failed = {
      status: "failed",
      error: "Voice disconnected. Start voice again to reconnect.",
    };
    const first = await voice.cancelVoiceSession(
      id,
      session.id,
      clientId,
      failureFirst ? failed : undefined,
    );
    await voice.cancelVoiceSession(id, session.id, clientId, failed);
    await voice.cancelVoiceSession(id, session.id, clientId);
    const stored = await database.voiceSession.findUniqueOrThrow({
      where: { id: session.id },
    });
    assert.equal(stored.status, failureFirst ? "failed" : "closed");
    assert.equal(stored.error, failureFirst ? failed.error : null);
    assert.deepEqual(stored.closedAt, first.closedAt);
    const events = (await load().conversation.getSnapshot(id)).messages
      .flatMap((message) => message.parts)
      .filter(
        (part) => part.type === "voice_event" && part.voiceId === session.id,
      );
    assert.deepEqual(
      events.map((part) => part.event),
      ["started", failureFirst ? "disconnected" : "ended"],
    );
    await assert.rejects(
      voice.cancelVoiceSession(id, session.id, randomUUID(), failed),
      { status: 404 },
    );
  }
});

test("connection loss before startup creates an owned failed tombstone without fictitious lifecycle events", async () => {
  const voiceId = randomUUID();
  const failed = {
    status: "failed",
    error: "Voice disconnected. Start voice again to reconnect.",
  };
  await voice.cancelVoiceSession(id, voiceId, clientId, failed);
  const reserved = await voice.reserveVoiceSession(id, { voiceId, clientId });
  assert.equal(reserved.created, false);
  assert.equal(reserved.session.status, "failed");
  await voice.cancelVoiceSession(id, voiceId, clientId);
  assert.equal(
    (await database.voiceSession.findUniqueOrThrow({ where: { id: voiceId } }))
      .status,
    "failed",
  );
  assert.ok(
    (await conversation.getSnapshot(id)).messages.every((message) =>
      message.parts.every((part) => part.type !== "voice_event"),
    ),
  );
  await assert.rejects(
    voice.cancelVoiceSession(id, voiceId, randomUUID(), failed),
    { status: 404 },
  );
});

test("cancelled voice search stays silent and no longer separates continuous captions on reload", async () => {
  const session = await startVoice();
  await caption(session, "Hm", 0, "assistant");
  const turn = await conversation.beginTurn(id, textInput(""), session.id);
  const tool = await conversation.createToolInvocation(id, turn.assistantId, {
    providerCallId: randomUUID(),
    name: "search_products",
    arguments: { queries: ["sheer"] },
  });
  const claim = { clientId, claimToken: randomBytes(32).toString("base64url") };
  await conversation.claimToolInvocation(id, tool.id, claim);
  await caption(session, ". Yeah", 200, "assistant");
  const raw = await database.voiceTranscript.findMany({
    orderBy: { sequence: "asc" },
  });
  await conversation.finishTurn(id, turn.assistantId, {
    text: "",
    status: "cancelled",
  });
  const state = await conversation.getSnapshot(id);
  assert.equal(state.busy, false);
  assert.deepEqual(
    state.messages.map((message) => message.parts[0].text),
    ["Hm. Yeah"],
  );
  assert.ok(state.messages.every((message) => !message.error));
  assert.deepEqual(state.tools, []);
  const stored = await database.conversationMessage.findUniqueOrThrow({
    where: { id: turn.assistantId },
  });
  assert.equal(stored.status, "complete");
  assert.equal(stored.partsJson, "[]");
  assert.equal(stored.error, null);
  assert.equal(
    (
      await database.toolInvocation.findUniqueOrThrow({
        where: { id: tool.id },
      })
    ).status,
    "failed",
  );
  await voice.closeVoiceSession(id, session.id, clientId);
  ({ conversation, voice } = load());
  assert.deepEqual(
    (await conversation.getSnapshot(id)).messages,
    state.messages,
  );
  assert.deepEqual(
    await database.voiceTranscript.findMany({ orderBy: { sequence: "asc" } }),
    raw,
  );
  const input = textInput("My correction");
  const next = await conversation.beginTurn(id, input);
  assert.deepEqual(next.history.slice(0, 1), [
    { role: "assistant", text: "Hm. Yeah", sequence: 0, endSequence: 2 },
  ]);
  await conversation.finishTurn(id, turn.assistantId, {
    text: "",
    status: "cancelled",
  });
  assert.equal((await conversation.getSnapshot(id)).busy, true);
  assert.equal(
    (await database.conversation.findUniqueOrThrow({ where: { id } }))
      .pendingRequestId,
    input.requestId,
  );
});

test("voice cancellation preserves claimed action uncertainty, but confirmed and unclaimed outcomes stay quiet", async () => {
  const session = await startVoice();
  const draft = {
    productPath: "/products/shade",
    width: 300,
    height: 400,
    unit: "mm",
    kind: "order",
    mount: "recess",
    updatedAt: new Date(clock).toISOString(),
  };
  const { updatedAt, ...values } = draft;
  await database.measurementDraft.create({
    data: { conversationId: id, ...values, updatedAt: new Date(updatedAt) },
  });
  for (const name of ["navigate", "add_to_cart", "apply_measurements"]) {
    for (const mode of [
      "unclaimed",
      "running",
      "abort-persisted",
      "confirmed",
    ]) {
      const turn = await conversation.beginTurn(id, textInput(""), session.id);
      const tool = await conversation.createToolInvocation(
        id,
        turn.assistantId,
        {
          providerCallId: randomUUID(),
          name,
          arguments:
            name === "navigate"
              ? { path: draft.productPath }
              : name === "apply_measurements"
                ? { productPath: draft.productPath, draft }
                : { productPath: draft.productPath },
        },
      );
      const claim = {
        clientId,
        claimToken: randomBytes(32).toString("base64url"),
      };
      if (mode !== "unclaimed")
        await conversation.claimToolInvocation(id, tool.id, claim);
      if (mode === "abort-persisted")
        await conversation.failToolInvocation(
          id,
          tool.id,
          "The prior action was interrupted.",
        );
      const outcome =
        name === "navigate"
          ? { status: "navigated", path: draft.productPath }
          : name === "apply_measurements"
            ? {
                status: "applied",
                productPath: draft.productPath,
                draftUpdatedAt: draft.updatedAt,
                message: "Applied.",
              }
            : { status: "added", quantityAdded: 1, message: "Added." };
      if (mode === "confirmed")
        await conversation.completeToolInvocation(id, tool.id, claim, {
          productIds: [],
          outcome,
        });
      await conversation.finishTurn(id, turn.assistantId, {
        text: "",
        status: "cancelled",
      });
      const state = await conversation.getSnapshot(id);
      const row = state.messages.find(
        (message) => message.id === turn.assistantId,
      );
      const uncertain = mode === "running" || mode === "abort-persisted";
      assert.equal(!!row, uncertain, `${name}/${mode}`);
      if (uncertain) {
        assert.equal(row.status, "failed");
        assert.match(row.error, /action was not confirmed/);
      }
      const stored = await database.toolInvocation.findUniqueOrThrow({
        where: { id: tool.id },
      });
      assert.equal(stored.status, mode === "confirmed" ? "complete" : "failed");
      if (name !== "navigate") {
        const result = JSON.parse(stored.resultJson);
        assert.equal(
          result.status,
          mode === "confirmed"
            ? outcome.status
            : uncertain
              ? "uncertain"
              : "cancelled",
        );
        if (uncertain)
          assert.match(
            JSON.stringify(await conversation.getModelHistory(id)),
            /not confirmed/,
          );
      }
      assert.ok(!state.tools.some((pending) => pending.id === tool.id));
      assert.deepEqual(
        await conversation.claimToolInvocation(id, tool.id, claim),
        { claimed: false },
      );
      if (uncertain)
        await assert.rejects(
          conversation.completeToolInvocation(id, tool.id, claim, {
            productIds: [],
            outcome,
          }),
          { status: 409 },
        );
      const revision = state.revision;
      await conversation.finishTurn(id, turn.assistantId, {
        text: "",
        status: "cancelled",
      });
      assert.equal((await conversation.getSnapshot(id)).revision, revision);
    }
  }
});

test("real voice reply failures keep their visible boundary and cannot be erased by later cancellation", async () => {
  const session = await startVoice();
  await caption(session, "Hm", 0, "assistant");
  const turn = await conversation.beginTurn(id, textInput(""), session.id);
  await conversation.finishTurn(id, turn.assistantId, {
    text: "",
    status: "failed",
    error: "Roman could not finish this reply.",
  });
  await caption(session, ". Yeah", 200, "assistant");
  await conversation.finishTurn(id, turn.assistantId, {
    text: "",
    status: "cancelled",
  });
  const state = await conversation.getSnapshot(id);
  assert.equal(state.messages.length, 3);
  assert.equal(state.messages[0].parts[0].text, "Hm");
  assert.equal(state.messages[1].status, "failed");
  assert.equal(state.messages[1].error, "Roman could not finish this reply.");
  assert.equal(state.messages[2].parts[0].text, ". Yeah");
  await voice.closeVoiceSession(id, session.id, clientId);
  const text = await conversation.beginTurn(id, textInput("Continue in text"));
  await assert.rejects(
    conversation.finishTurn(id, text.assistantId, {
      text: "",
      status: "cancelled",
    }),
    { status: 400 },
  );
});

test("text, exact voice captions and journey observations share one ordered history", async () => {
  const first = await conversation.beginTurn(id, textInput("I want blackout."));
  await conversation.finishTurn(id, first.assistantId, {
    text: "Which window?",
    status: "complete",
  });
  const session = await startVoice();
  const width = await caption(session, "300", 0);
  await caption(session, " x 400", 150);
  let state = await conversation.getSnapshot(id);
  assert.equal(state.messages[2].id, width.id);
  assert.equal(state.messages[2].parts[0].text, "300 x 400");
  await journey();
  await caption(session, " mm", 300);
  await caption(session, "I can help.", 500, "assistant");
  await voice.closeVoiceSession(id, session.id, clientId);
  const next = await conversation.beginTurn(id, textInput("What next?"));
  assert.deepEqual(
    next.history.map((entry) => entry.role),
    ["user", "assistant", "user", "assistant", "user", "user"],
  );
  assert.deepEqual(
    next.history
      .map((entry) => entry.text)
      .filter(
        (text) =>
          !text.startsWith("Storefront history") &&
          !text.startsWith("Application state"),
      ),
    [
      "I want blackout.",
      "Which window?",
      audioTranscriptText("300 x 400 mm"),
      "I can help.",
      "What next?",
    ],
  );
  assert.equal(next.history.filter((row) => row.text.includes("Blackout roller")).length, 1);
  assert.match(
    next.history.at(-1).text,
    /Application state.*"activeBlind":null.*"backgroundPage"/,
  );
  state = await conversation.getSnapshot(id);
  assert.equal(state.messages[2].id, width.id);
  assert.equal(state.messages[3].parts[0].type, "page_view");
  assert.equal(state.messages[2].parts[0].text, "300 x 400 mm");
  assert.equal(state.messages[4].parts[0].text, "I can help.");
  assert.equal(await database.voiceTranscript.count(), 4);
  assert.equal(await database.conversationMessage.count(), 5);
  const stored = await database.conversationMessage.findMany();
  assert.ok(
    stored.every(
      (row) => !JSON.parse(row.partsJson).some((part) => part.type === "voice"),
    ),
  );
});

test("late input ASR projects before Roman's reply on reload and in model history without rewriting captions", async () => {
  const session = await startVoice();
  const reply = await caption(session, "Great.", 200, "assistant");
  const customer = await caption(session, "Sure", 0);
  await caption(session, "!", 100);
  await caption(session, " Let's continue.", 500, "assistant");
  const raw = await database.voiceTranscript.findMany({
    orderBy: { sequence: "asc" },
  });
  const expected = [
    { role: "user", text: "Sure!" },
    { role: "assistant", text: "Great. Let's continue." },
  ];
  const expectedHistory = [
    { ...expected[0], text: audioTranscriptText(expected[0].text), sequence: 1, endSequence: 2 },
    { ...expected[1], sequence: 0, endSequence: 3 },
  ];
  for (let read = 0; read < 2; read++) {
    const state = await conversation.getSnapshot(id);
    assert.deepEqual(
      state.messages.map((message) => ({
        role: message.role,
        text: message.parts[0].text,
      })),
      expected,
    );
    assert.deepEqual(
      state.messages.map((message) => message.id),
      [customer.id, reply.id],
    );
    assert.deepEqual(await conversation.getModelHistory(id), expectedHistory);
    if (read === 0) {
      await voice.closeVoiceSession(id, session.id, clientId);
      ({ conversation, voice } = load());
    }
  }
  assert.deepEqual(
    await database.voiceTranscript.findMany({ orderBy: { sequence: "asc" } }),
    raw,
  );
  assert.deepEqual(
    raw.map((row) => row.text),
    ["Great.", "Sure", "!", " Let's continue."],
  );
  const next = await conversation.beginTurn(id, textInput("What next?"));
  assert.deepEqual(next.history, [
    ...expectedHistory,
    { role: "user", text: "What next?", sequence: 4, endSequence: 4 },
  ]);
});

test("voice delegation has one hidden context owner and never fabricates spoken transcript", async () => {
  const session = await startVoice();
  await caption(session, "Show me blackout options", 0);
  const input = textInput("");
  const delegated = await conversation.beginTurn(id, input, session.id);
  assert.equal(delegated.snapshot.busy, true);
  assert.equal(delegated.snapshot.messages.length, 1);
  assert.deepEqual(delegated.history, [
    { role: "user", text: audioTranscriptText("Show me blackout options"), sequence: 0, endSequence: 0 },
  ]);
  const pending = await database.conversationMessage.findUniqueOrThrow({
    where: { id: delegated.assistantId },
  });
  assert.equal(pending.role, "context");
  assert.equal(pending.status, "pending");
  assert.deepEqual(JSON.parse(pending.partsJson), []);
  assert.equal(
    (await conversation.beginTurn(id, input, session.id)).assistantId,
    null,
  );
  await assert.rejects(
    conversation.beginTurn(id, textInput("Concurrent typed message")),
    { status: 409 },
  );
  await assert.rejects(conversation.beginTurn(id, textInput(""), session.id), {
    status: 409,
  });
  await conversation.finishTurn(id, delegated.assistantId, {
    text: "Private delegation result.",
    status: "complete",
  });
  const completed = await conversation.getSnapshot(id);
  assert.equal(completed.busy, false);
  assert.equal(completed.messages.length, 1);
  assert.deepEqual(await conversation.getModelHistory(id), delegated.history);
  assert.equal(await database.voiceTranscript.count(), 1);
});

test("empty delegation bookkeeping does not split a spoken reply during or after completion", async () => {
  const session = await startVoice();
  const first = await caption(session, "Hello", 0, "assistant");
  const delegated = await conversation.beginTurn(id, textInput(""), session.id);
  await caption(session, " there", 1200, "assistant");
  const pending = await conversation.getSnapshot(id);
  assert.equal(pending.busy, true);
  assert.equal(pending.messages.length, 1);
  assert.equal(pending.messages[0].id, first.id);
  assert.equal(pending.messages[0].parts[0].text, "Hello there");
  await conversation.finishTurn(id, delegated.assistantId, {
    text: "Private briefing",
    status: "complete",
  });
  await caption(session, ". How can I help?", 2800, "assistant");
  const completed = await conversation.getSnapshot(id);
  assert.equal(completed.messages.length, 1);
  assert.equal(completed.messages[0].id, first.id);
  assert.equal(
    completed.messages[0].parts[0].text,
    "Hello there. How can I help?",
  );
  assert.equal(await database.voiceTranscript.count(), 3);
  assert.deepEqual(await conversation.getModelHistory(id), [
    { role: "assistant", text: "Hello there. How can I help?", sequence: 0, endSequence: 3 },
  ]);
});

for (const entry of [
  {
    label: "confirmed navigation",
    background: true,
    role: "context",
    status: "complete",
    parts: [
      {
        type: "navigation",
        version: 1,
        invocationId: "6dedf5cd-9d29-4c06-bcf6-ce5d3b49b7a9",
        path: "/products/shade",
        title: "Shade",
      },
    ],
  },
  {
    label: "confirmed additions",
    role: "context",
    status: "complete",
    parts: [
      {
        type: "cart_added",
        version: 1,
        invocationId: "6dedf5cd-9d29-4c06-bcf6-ce5d3b49b7a9",
        product: { productPath: "/products/shade", title: "Configured shade" },
      },
    ],
  },
  {
    label: "page visits",
    background: true,
    role: "context",
    status: "complete",
    parts: [
      {
        type: "page_view",
        version: 1,
        title: "Roller blinds",
        path: "/collections/all",
        occurredAt: "2026-09-16T12:00:00.000Z",
      },
    ],
  },
  {
    label: "product widgets",
    role: "context",
    status: "complete",
    parts: [
      {
        type: "products",
        version: 1,
        invocationId: "6dedf5cd-9d29-4c06-bcf6-ce5d3b49b7a9",
        productIds: ["gid://shopify/Product/123"],
      },
    ],
  },
  {
    label: "text messages",
    role: "assistant",
    status: "complete",
    parts: [{ type: "text", text: "A saved text reply" }],
  },
  {
    label: "failed delegation rows",
    role: "context",
    status: "failed",
    parts: [],
  },
]) {
  test(`${entry.label} ${entry.background ? "preserve continuous speech and durable audit context" : "remain ordered boundaries between voice captions"}`, async () => {
    const session = await startVoice();
    const first = await caption(session, "Before", 0, "assistant");
    const boundary = await database.conversationMessage.create({
      data: {
        id: randomUUID(),
        conversationId: id,
        requestId: randomUUID(),
        sequence: 1,
        role: entry.role,
        status: entry.status,
        partsJson: JSON.stringify(entry.parts),
        ...(entry.status === "failed"
          ? { error: "Work was interrupted." }
          : {}),
      },
    });
    await database.conversation.update({
      where: { id },
      data: { nextSequence: 2 },
    });
    const last = await caption(session, " after", 400, "assistant");
    const state = await conversation.getSnapshot(id);
    assert.deepEqual(
      state.messages.map((message) => message.id),
      entry.background
        ? [first.id, boundary.id]
        : [first.id, boundary.id, last.id],
    );
    assert.equal(
      state.messages[0].parts[0].text,
      entry.background ? "Before after" : "Before",
    );
    if (!entry.background)
      assert.equal(state.messages[2].parts[0].text, " after");
    const projectedParts = entry.parts.map((part) =>
      part.type === "page_view" ? { ...part, title: "All" } : part,
    );
    assert.deepEqual(state.messages[1].parts, projectedParts);
  });
}

test("voice and text ownership excludes other sessions and newer cancellation tombstones", async () => {
  const session = await startVoice();
  await assert.rejects(
    conversation.beginTurn(id, textInput(""), randomUUID()),
    { status: 409 },
  );
  await assert.rejects(conversation.beginTurn(id, textInput("Typed")), {
    status: 409,
  });
  clock++;
  await voice.cancelVoiceSession(id, randomUUID(), clientId);
  const state = await conversation.getSnapshot(id);
  assert.equal(state.voice.id, session.id);
  await assert.rejects(conversation.beginTurn(id, textInput("Still typed")), {
    status: 409,
  });
  const delegated = await conversation.beginTurn(id, textInput(""), session.id);
  assert.ok(delegated.assistantId);
});

test("a delegated presentation persists only its selected widget beside actual provider captions", async () => {
  const session = await startVoice();
  const first = await caption(session, "Show me a carousel", 0);
  const delegated = await conversation.beginTurn(id, textInput(""), session.id);
  const productId = "gid://shopify/Product/123";
  const tool = await conversation.createToolInvocation(
    id,
    delegated.assistantId,
    {
      providerCallId: "lookup-delegated",
      name: "lookup_catalog",
      arguments: { ids: [productId] },
    },
  );
  const claim = { clientId, claimToken: randomBytes(32).toString("base64url") };
  await conversation.claimToolInvocation(id, tool.id, claim);
  await conversation.completeToolInvocation(id, tool.id, claim, {
    productIds: [productId],
  });
  await conversation.finishTurn(id, delegated.assistantId, terminalResponse({
    status: "complete",
    text: "Not yet spoken.",
    voiceId: session.id,
    presentation: {
      callId: "cards-delegated",
      productIds: [productId],
      productRefs: [{ id: productId, title: "Shade 123" }],
    },
  }));
  const beforeSpeech = await conversation.getSnapshot(id);
  assert.equal(beforeSpeech.messages[1].id, delegated.assistantId);
  assert.deepEqual(beforeSpeech.messages[1].parts[0].voiceReply, {
    voiceId: session.id,
    afterSequence: 2,
  });
  await caption(session, "Here are those blinds.", 200, "assistant");
  const state = await conversation.getSnapshot(id);
  assert.equal(state.messages.length, 3);
  assert.equal(state.messages[0].id, first.id);
  assert.equal(state.messages[2].id, delegated.assistantId);
  assert.equal(state.messages[2].role, "context");
  assert.deepEqual(
    state.messages[2].parts.map((part) => part.type),
    ["products", "question"],
  );
  assert.deepEqual(state.messages[2].parts[0].productIds, [productId]);
  assert.equal(state.messages[1].parts[0].text, "Here are those blinds.");
  assert.ok(
    !(await conversation.getModelHistory(id)).some((entry) =>
      entry.text.includes("Not yet spoken"),
    ),
  );
});

for (const kind of ["windows", "upload"]) {
  test(`a delegated ${kind} photo picker preserves its voice owner and follows actual captions`, async () => {
    const envKeys = ["ROMAN_VISUALIZATIONS_ENABLED", "ROMAN_VISUALIZATIONS_SHOPS", "OPENAI_API_KEY", ...Object.keys(metadataOnlyMediaEnv)];
    const prior = envKeys.map((key) => process.env[key]);
    process.env.ROMAN_VISUALIZATIONS_ENABLED = "true";
    process.env.ROMAN_VISUALIZATIONS_SHOPS = "hd-dev-single.myshopify.com";
    process.env.OPENAI_API_KEY = "synthetic-test-only";
    Object.assign(process.env, metadataOnlyMediaEnv);
    const ownerId = randomUUID(), photoId = randomUUID();
    try {
      await database.galleryOwner.create({ data: {
        id: ownerId, shop: "hd-dev-single.myshopify.com",
        origin: "https://hd-dev-single.myshopify.com", tokenHash: "1".repeat(64),
      } });
      await database.conversation.update({ where: { id }, data: {
        galleryOwnerId: ownerId, ...(kind === "windows" ? { selectedWindowPhotoId: photoId } : {}),
      } });
      if (kind === "windows") await database.windowPhoto.create({ data: {
        id: photoId, ownerId, conversationId: id, requestId: randomUUID(),
        requestHash: "synthetic", title: "Kitchen", assetKey: "synthetic.jpg",
        sha256: "synthetic", width: 1000, height: 800, bytes: 100,
        consentVersion: "roman-window-photo-v1", consentAt: new Date(), uploadStatus: "ready",
      } });
      const session = await startVoice();
      await caption(session, "Choose a room photo", 0);
      const delegated = await conversation.beginTurn(id, textInput(""), session.id);
      const photoPresentation = kind === "windows"
        ? { kind, windowIds: [photoId] }
        : { kind, suggestedTitle: "Kitchen" };
      await assert.rejects(conversation.finishTurn(id, delegated.assistantId, {
        status: "complete", text: "Not yet spoken.", voiceId: randomUUID(),
        photoPresentation: { callId: "photo-picker", ...photoPresentation },
      }), { status: 400 });
      await conversation.finishTurn(id, delegated.assistantId, {
        status: "complete", text: "Not yet spoken.", voiceId: session.id,
        photoPresentation: { callId: "photo-picker", ...photoPresentation },
      });
      const saved = await database.conversationMessage.findUniqueOrThrow({ where: { id: delegated.assistantId } });
      const expected = [{
        type: "media", version: 1, ...photoPresentation,
        ...(kind === "upload" ? {windowIds: []} : {}),
        voiceReply: { voiceId: session.id, afterSequence: 2 },
      }];
      assert.deepEqual(JSON.parse(saved.partsJson), expected);
      assert.deepEqual((await conversation.getSnapshot(id)).messages.at(-1).parts, expected);
      await caption(session, "Choose a saved window or upload a room photo.", 200, "assistant");
      const snapshot = await conversation.getSnapshot(id);
      assert.equal(snapshot.messages.at(-1).id, delegated.assistantId);
      assert.deepEqual(snapshot.messages.at(-1).parts, expected);
      assert.equal(snapshot.messages.at(-2).parts[0].text, "Choose a saved window or upload a room photo.");
      assert.equal(snapshot.messages.some((message) => message.parts.some((part) => part.type === "question")), false);
    } finally {
      await database.windowPhoto.deleteMany({ where: { ownerId } });
      await database.conversation.update({ where: { id }, data: { galleryOwnerId: null, selectedWindowPhotoId: null } });
      await database.galleryOwner.deleteMany({ where: { id: ownerId } });
      envKeys.forEach((key, index) => {
        if (prior[index] === undefined) delete process.env[key];
        else process.env[key] = prior[index];
      });
    }
  });
}

for (const widgetKinds of [
  ["products"],
  ["guides"],
  ["question"],
  ["products", "guides", "question"],
])
  test(`voice ${widgetKinds.join(" and ")} follow the continuous reply without splitting speech at tool completion`, () => {
    const voiceId = randomUUID();
    const widgetId = randomUUID();
    const widget = {
      id: widgetId,
      sequence: 1,
      role: "context",
      status: "complete",
      createdAt: new Date(),
      partsJson: JSON.stringify(
        [{ type: "voice_turn", version: 1, voiceId, throughSequence: 0, offsetMs: 0 }, ...widgetKinds.map((type) => ({
          type,
          version: 1,
          invocationId: randomUUID(),
          ...(type === "products"
            ? { productIds: ["gid://shopify/Product/123"] }
            : type === "question"
              ? { question: "Which room?", answers: ["Bedroom", "Kitchen"] }
              : {
                  productPath: "/products/shade",
                  guides: [
                    {
                      kind: "measuring",
                      url: "https://hd-dev-single.myshopify.com/cdn/shop/files/measuring.pdf?v=123",
                    },
                  ],
                }),
          voiceReply: { voiceId, afterSequence: 4 },
        }))],
      ),
    };
    const fragment = (sequence, text, role = "assistant", extra = {}) => ({
      id: `caption-${sequence}`,
      voiceId,
      sequence,
      role,
      text,
      startMs: sequence * 300,
      endMs: sequence * 300 + 100,
      createdAt: new Date(),
      ...extra,
    });
    const base = {
      origin: "https://hd-dev-single.myshopify.com",
      messages: [widget],
      voiceTranscripts: [
        fragment(0, "Find blinds", "user"),
        fragment(2, "Let me"),
        fragment(3, " check."),
        fragment(4, "Here are"),
        fragment(5, " the options."),
      ],
    };
    const original = structuredClone(base);
    let rows = conversation.conversationTimeline(base);
    assert.deepEqual(
      rows.map((row) => row.id),
      ["caption-0", "caption-2", widgetId],
    );
    assert.equal(rows[1].parts[0].text, "Let me check. Here are the options.");
    assert.deepEqual(base, original);
    // The final response fragment can arrive after the customer's next caption.
    // Widget placement must use the projected response end, not that fragment's
    // later arrival sequence, or it crosses the customer's next utterance.
    rows = conversation.conversationTimeline({
      ...base,
      messages: [...base.messages, {
        id: "accepted-next-speech", sequence: 8, role: "context", status: "complete", createdAt: new Date(),
        partsJson: JSON.stringify([{ type: "voice_turn", version: 1, voiceId, throughSequence: 5, offsetMs: 1900 }]),
      }],
      voiceTranscripts: [
        ...base.voiceTranscripts.slice(0, 4),
        fragment(5, "Thanks", "user", { startMs: 1900, endMs: 2000 }),
        fragment(6, " the options.", "assistant", {
          startMs: 1600,
          endMs: 1800,
        }),
        fragment(7, "You're welcome", "assistant", {
          startMs: 2100,
          endMs: 2300,
        }),
      ],
    });
    assert.deepEqual(
      rows.filter((row) => !(row.parts.length > 0 && row.parts.every((part) => part.type === "voice_turn"))).map((row) => row.id),
      ["caption-0", "caption-2", widgetId, "caption-5", "caption-7"],
    );
    assert.equal(rows[1].parts[0].text, "Let me check. Here are the options.");
    for (const barrier of [
      {
        ...widget,
        id: "next-delegation",
        sequence: 6,
        status: "pending",
        partsJson: "[]",
      },
      {
        ...widget,
        id: "typed",
        sequence: 6,
        role: "user",
        partsJson: JSON.stringify([{ type: "text", text: "Something else" }]),
      },
    ]) {
      rows = conversation.conversationTimeline({
        ...base,
        messages: [widget, barrier],
        voiceTranscripts: [
          ...base.voiceTranscripts,
          fragment(7, "An unrelated follow-up"),
        ],
      });
      assert.ok(
        rows.findIndex((row) => row.id === widgetId) <
          rows.findIndex((row) => row.id === barrier.id),
      );
      assert.ok(
        rows.findIndex((row) => row.id === barrier.id) <
          rows.findIndex((row) => row.id === "caption-7"),
      );
    }
    for (const observation of [
      {
        type: "page_view",
        version: 1,
        title: "Blinds",
        path: "/collections/all",
        occurredAt: new Date().toISOString(),
      },
      {
        type: "navigation",
        version: 1,
        invocationId: randomUUID(),
        title: "A chosen blind",
        path: "/products/chosen-blind",
      },
    ]) {
      const background = {
        ...widget,
        id: "background",
        sequence: 6,
        partsJson: JSON.stringify([observation]),
      };
      const continued = {
        ...base,
        messages: [widget, background],
        voiceTranscripts: [
          ...base.voiceTranscripts,
          fragment(7, " Which suits your room?"),
        ],
      };
      const originalContinued = structuredClone(continued);
      rows = conversation.conversationTimeline(continued);
      assert.equal(rows.filter((row) => row.role === "assistant").length, 1);
      assert.equal(
        rows.find((row) => row.id === "caption-2").parts[0].text,
        "Let me check. Here are the options. Which suits your room?",
      );
      assert.ok(
        rows.findIndex((row) => row.id === widgetId) >
          rows.findIndex((row) => row.id === "caption-2"),
      );
      assert.deepEqual(continued, originalContinued);
      assert.deepEqual(rows.find((row) => row.id === "background").parts, [
        observation.type === "page_view" ? { ...observation, title: "All" } : observation,
      ]);
    }
    for (const extra of [{ role: "user" }, { voiceId: randomUUID() }]) {
      rows = conversation.conversationTimeline({
        ...base,
        messages: extra.role === "user" ? [...base.messages, {
          id: "accepted-customer-turn", sequence: 8, role: "context", status: "complete", createdAt: new Date(),
          partsJson: JSON.stringify([{ type: "voice_turn", version: 1, voiceId, throughSequence: 6, offsetMs: 1800 }]),
        }] : base.messages,
        voiceTranscripts: [
          ...base.voiceTranscripts,
          fragment(6, "New turn", "assistant", extra),
          fragment(7, "Later reply"),
        ],
      });
      assert.ok(
        rows.findIndex((row) => row.id === widgetId) <
          rows.findIndex((row) => row.id === "caption-6"),
      );
    }
  });

test("a delayed delegation does not split Roman's acknowledgement after a new spoken customer turn", () => {
  const voiceId = randomUUID();
  const question = (id, sequence, afterSequence) => ({
    id,
    sequence,
    role: "context",
    status: "complete",
    createdAt: new Date(),
    partsJson: JSON.stringify([
      {
        type: "question",
        version: 1,
        invocationId: randomUUID(),
        question: "What matters most?",
        answers: ["Privacy", "Light"],
        voiceReply: { voiceId, afterSequence },
      },
    ]),
  });
  const fragment = (sequence, text, role, startMs, endMs) => ({
    id: `caption-${sequence}`,
    voiceId,
    sequence,
    role,
    text,
    startMs,
    endMs,
    createdAt: new Date(),
  });
  for (const [opening, continuation] of [
    ["Alright,", " the kitchen."],
    ["Okay,", " bifold doors."],
    ["One", " across the full opening."],
  ]) {
    const previousQuestion = question("previous-question", 0, 1);
    const nextQuestion = question("next-question", 5, 7);
    const marker = { type: "voice_turn", version: 1, voiceId, throughSequence: 2, offsetMs: 500 };
    nextQuestion.partsJson = JSON.stringify([marker, ...JSON.parse(nextQuestion.partsJson)]);
    const voiceTranscripts = [
      fragment(1, "Which", "assistant", 0, 100),
      // The end of the old response arrives after the customer's ASR, but its
      // audio time still belongs before it. Do not lose that existing ordering.
      fragment(2, "For my kitchen", "user", 500, 800),
      fragment(3, " room?", "assistant", 100, 200),
      fragment(4, opening, "assistant", 1000, 1200),
      // Native zero-gap speech interrupted only by the reserved result row.
      fragment(6, continuation, "assistant", 1200, 1600),
      fragment(7, " What matters most?", "assistant", 1800, 2100),
    ];
    for (const pending of [true, false]) {
      const messages = [
        previousQuestion,
        pending
          ? { ...nextQuestion, status: "pending", partsJson: JSON.stringify([marker]) }
          : nextQuestion,
      ];
      const input = {
        origin: "https://hd-dev-single.myshopify.com",
        messages,
        voiceTranscripts,
      };
      const original = structuredClone(input);
      for (const count of [4, 5, 6]) {
        const rows = conversation.conversationTimeline({
          ...input,
          voiceTranscripts: voiceTranscripts.slice(0, count),
        });
        const speech = rows.filter((row) => row.parts[0]?.type === "voice");
        assert.deepEqual(
          speech.map((row) => [row.id, row.role, row.parts[0].text]),
          [
            ["caption-1", "assistant", "Which room?"],
            ["caption-2", "user", "For my kitchen"],
            [
              "caption-4",
              "assistant",
              opening +
                (count >= 5 ? continuation : "") +
                (count >= 6 ? " What matters most?" : ""),
            ],
          ],
        );
        assert.ok(
          rows.findIndex((row) => row.id === previousQuestion.id) <
            rows.findIndex((row) => row.id === "caption-2"),
        );
        if (!pending && count === 6)
          assert.ok(
            rows.findIndex((row) => row.id === nextQuestion.id) >
              rows.findIndex((row) => row.id === "caption-4"),
          );
      }
      assert.deepEqual(input, original);
    }
  }
  // The initiating ASR may arrive after the response started. It must not be
  // mistaken for a newer customer turn solely because its sequence is later.
  const previousQuestion = question("previous-question", 0, 1);
  const nextQuestion = question("next-question", 4, 6);
  const marker = { type: "voice_turn", version: 1, voiceId, throughSequence: 2, offsetMs: 0 };
  nextQuestion.partsJson = JSON.stringify([marker, ...JSON.parse(nextQuestion.partsJson)]);
  for (const pending of [true, false]) {
    const rows = conversation.conversationTimeline({
      origin: "https://hd-dev-single.myshopify.com",
      messages: [
        previousQuestion,
        pending
          ? { ...nextQuestion, status: "pending", partsJson: JSON.stringify([marker]) }
          : nextQuestion,
      ],
      voiceTranscripts: [
        fragment(1, "Here are options.", "assistant", 500, 800),
        fragment(2, "Find some blinds", "user", 0, 400),
        fragment(3, " Pick one.", "assistant", 800, 1000),
        fragment(5, "Now something unrelated.", "assistant", 1200, 1500),
        fragment(6, " Choose a colour.", "assistant", 1500, 1700),
      ],
    });
    assert.deepEqual(
      rows
        .filter((row) => row.parts[0]?.type === "voice")
        .map((row) => [row.id, row.parts[0].text]),
      [
        ["caption-2", "Find some blinds"],
        ["caption-1", "Here are options. Pick one."],
        ["caption-5", "Now something unrelated. Choose a colour."],
      ],
    );
    assert.ok(
      rows.findIndex((row) => row.id === previousQuestion.id) <
        rows.findIndex((row) => row.id === "caption-5"),
    );
  }
});

test("combined voice products and question persist after captions without crossing later customer replies", async () => {
  const session = await startVoice();
  await caption(session, "Show me this blind.", 0);
  const turn = await conversation.beginTurn(id, textInput(""), session.id);
  const productIds = ["gid://shopify/Product/123"];
  for (const [providerCallId, name, args, result] of [
    ["lookup", "lookup_catalog", { ids: productIds }, { productIds }],
  ]) {
    const tool = await conversation.createToolInvocation(id, turn.assistantId, {
      providerCallId,
      name,
      arguments: args,
    });
    const claim = {
      clientId,
      claimToken: randomBytes(32).toString("base64url"),
    };
    await conversation.claimToolInvocation(id, tool.id, claim);
    await conversation.completeToolInvocation(id, tool.id, claim, result);
  }
  await conversation.finishTurn(id, turn.assistantId, terminalResponse({
    status: "complete",
    text: "UNSPOKEN_BRIEFING",
    voiceId: session.id,
    presentation: {
      callId: "show-products",
      productIds,
      productRefs: productIds.map((id) => ({
        id,
        title: `Shade ${id.split("/").at(-1)}`,
      })),
    },
    questionPresentation: {
      callId: "ask-question",
      question: "Which room?",
      answers: ["Bedroom", "Kitchen"],
    },
  }));
  const spoken = await caption(session, "Here is the blind.", 200, "assistant");
  const snapshot = await conversation.getSnapshot(id);
  const widget = snapshot.messages.at(-1);
  assert.equal(snapshot.messages.at(-2).id, spoken.id);
  assert.equal(widget.id, turn.assistantId);
  assert.deepEqual(
    widget.parts.map((part) => part.type),
    ["products", "question"],
  );
  assert.deepEqual(widget.parts[0].voiceReply, widget.parts[1].voiceReply);
  const history = await conversation.getModelHistory(id);
  assert.match(history.at(-2).text, /"type":"products"/);
  assert.equal(history.at(-1).source, "application_state");
  assert.deepEqual(history.at(-1).pendingQuestion, { question: "Which room?", answers: ["Bedroom", "Kitchen"] });
  assert.equal(history.filter((row) => row.text.includes("Which room?")).length, 1);
  assert.doesNotMatch(JSON.stringify(history), /UNSPOKEN_BRIEFING/);
  const pending = await conversation.beginTurn(id, textInput(""), session.id);
  await conversation.finishTurn(id, pending.assistantId, {
    status: "failed",
    text: "",
    error: "Cancelled.",
  });
  await voice.closeVoiceSession(id, session.id, clientId);
  const next = await startVoice();
  await caption(next, "A different question.", 0);
  const after = await conversation.getSnapshot(id);
  assert.deepEqual(
    after.messages.find((message) => message.id === widget.id),
    widget,
  );
  assert.ok(
    after.messages.findIndex((message) => message.id === widget.id) <
      after.messages.findIndex((message) => message.id === pending.assistantId),
  );
  assert.ok(
    after.messages.findIndex((message) => message.id === widget.id) <
      after.messages.length - 1,
  );
});

test("ending chat closes voice and delegated work atomically while retaining captions", async () => {
  const session = await startVoice();
  await caption(session, "My kitchen", 0);
  const delegated = await conversation.beginTurn(id, textInput(""), session.id);
  const ended = await conversation.endConversation(id);
  assert.equal(ended.status, "ended");
  assert.equal(ended.voice.status, "closed");
  assert.equal(ended.busy, false);
  assert.equal(ended.messages[0].parts[0].text, "My kitchen");
  await assert.rejects(caption(session, "Late audio", 200), { status: 409 });
  await conversation.finishTurn(id, delegated.assistantId, {
    text: "Late answer",
    status: "complete",
  });
  assert.deepEqual(await conversation.getSnapshot(id), ended);
});

test("another server recovers expired delegation and voice leases without duplicating captions", async () => {
  const session = await startVoice();
  await caption(session, "Find a blind", 0);
  const delegated = await conversation.beginTurn(id, textInput(""), session.id);
  clock = session.leaseExpiresAt.getTime();
  await database.conversation.update({
    where: { id },
    data: { pendingTurnExpiresAt: new Date(0) },
  });
  const restarted = load();
  await restarted.conversation.failPending(id);
  const state = await restarted.conversation.getSnapshot(id);
  assert.equal(state.voice.status, "failed");
  assert.equal(state.busy, false);
  assert.equal(state.messages[0].parts[0].text, "Find a blind");
  assert.equal(state.messages[1].id, delegated.assistantId);
  assert.equal(state.messages[1].status, "failed");
  assert.deepEqual(await restarted.conversation.getModelHistory(id), [
    { role: "user", text: audioTranscriptText("Find a blind"), sequence: 0, endSequence: 0 },
  ]);
});

async function questionDuringVoice(measurement = false, measurementOverrides = {}) {
  const session = await startVoice();
  await voice.activateVoiceSession(
    id,
    session.id,
    clientId,
    "live-question-fixture",
  );
  const turn = await conversation.beginTurn(id, textInput(""), session.id);
  // The triggering caption can arrive after the reserved delegation row. The
  // completed widget must still follow it in the canonical timeline.
  await caption(session, "Help me choose", 0);
  const productPath = "/products/voice-measurement-shade";
  const sourceCallId = "voice-guide-source";
  if (measurement) {
    const tool = await conversation.createToolInvocation(id, turn.assistantId, {
      providerCallId: sourceCallId,
      name: "get_product_guides",
      arguments: { productPath },
    });
    const claim = {
      clientId,
      claimToken: randomBytes(32).toString("base64url"),
    };
    await conversation.claimToolInvocation(id, tool.id, claim);
    await conversation.completeToolInvocation(id, tool.id, claim, {
      productIds: [],
      outcome: {
        status: "found",
        productPath,
        guides: [
          {
            kind: "measuring",
            url: "https://hd-dev-single.myshopify.com/cdn/shop/files/measuring.pdf?v=1",
          },
        ],
      },
    });
  }
  await conversation.finishTurn(id, turn.assistantId, {
    status: "complete",
    text: "Which room?",
    voiceId: session.id,
    questionPresentation: measurement
      ? {
          callId: "measurement-fixture",
          sourceCallId,
          question: "What is the handle clearance?",
          answers: [],
          measurement: {
            productPath,
            label: "Handle clearance",
            unit: "mm",
            instructions: "Measure from the handle to the front of the recess.",
            ...measurementOverrides,
          },
        }
      : {
          callId: "question-fixture",
          question: "Which room?",
          answers: ["Bedroom", "Kitchen"],
        },
  });
  const question = load().latestQuestion(
    (await conversation.getSnapshot(id)).messages,
  );
  assert.ok(question);
  const input = {
    clientId,
    requestId: randomUUID(),
    questionId: question.invocationId,
    answer: "Bedroom",
  };
  return { session, input, question };
}

test("raw customer captions retain a saved voice question and its durable quick answer", async () => {
  const { session, input, question } = await questionDuringVoice();
  await caption(session, "Mm-hmm", 200);
  const snapshot = await conversation.getSnapshot(id);
  assert.equal(snapshot.current.pendingQuestion.invocationId, question.invocationId);
  assert.equal(load().latestQuestion(snapshot.messages).invocationId, question.invocationId);
  assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion.invocationId, question.invocationId);
  const saved = await conversation.appendVoiceQuestionAnswer(id, session.id, input);
  assert.equal(saved.created, true);
  assert.equal(saved.question, question.question);
  assert.equal((await conversation.getSnapshot(id)).current.pendingQuestion, null);
});

async function offerInsuranceInVoice() {
  const session = await startVoice();
  await voice.activateVoiceSession(id, session.id, clientId, "paid-voice-offer");
  const initial = await caption(session, "What does the cover cost?", 100);
  const offer = await conversation.beginTurn(id, textInput(""), session.id, undefined, {
    throughSequence: initial.sequence, offsetMs: initial.endMs,
  });
  const question = "Would you like SureSize measurement insurance for £120 per blind?";
  await conversation.finishTurn(id, offer.assistantId, {
    status: "complete", text: question, voiceId: session.id,
    questionPresentation: { callId: "insurance-offer", question, answers: ["Yes", "No"] },
  });
  return { session, question };
}

test("an interrupted paid offer preserves which words preceded the spoken answer", async () => {
  const { session, question } = await offerInsuranceInVoice();
  await caption(session, "Would you like SureSize measurement insurance", 900, "assistant");
  // The customer interrupts before the amount. Their ASR can arrive after
  // the remaining output caption even though it occupies an earlier audio slot.
  await caption(session, " for £120 per blind?", 1300, "assistant");
  const answer = await caption(session, "Yes", 1100);
  const turn = await conversation.beginTurn(id, textInput(""), session.id, undefined, {
    throughSequence: answer.sequence, offsetMs: answer.endMs,
  });
  const speech = turn.history.filter((row) =>
    row.role === "assistant" || row.text === audioTranscriptText("Yes"));
  assert.deepEqual(speech.map((row) => row.text.trim()), [
    "Would you like SureSize measurement insurance", audioTranscriptText("Yes"), "for £120 per blind?",
  ]);
  assert.ok(turn.history.some((row) => row.source === "roman_question" && row.text.includes(question)));
  assert.ok(turn.history.every((row) => !row.text.startsWith("Caption timing:")));
});

test("a price caption overlapping a spoken yes supplies turn-local timing evidence to both advisors", async () => {
  const { session, question } = await offerInsuranceInVoice();
  await caption(session, "Would you like SureSize measurement insurance", 850, "assistant");
  await voice.appendVoiceTranscript(id, session.id, {
    providerEventId: randomUUID(), role: "assistant", text: " for £120 per blind?",
    startMs: 1000, endMs: 1300,
  });
  const speech = await caption(session, "Yes", 1100);
  const turn = await conversation.beginTurn(id, textInput(""), session.id, undefined, {
    throughSequence: speech.sequence, offsetMs: speech.endMs,
  });
  for (const history of [turn.history, await turn.memory.historyForModel("gpt-6-luna")]) {
    const answerIndex = history.findIndex((row) => row.text === audioTranscriptText("Yes"));
    assert.ok(answerIndex > 0);
    assert.match(history[answerIndex - 1].text, /Caption timing:.*"for £120 per blind\?"/);
    assert.ok(history.some((row) => row.role === "assistant" && row.text === question));
  }
  assert.ok(turn.snapshot.messages.every((row) => !JSON.stringify(row).includes("Caption timing:")));
  await conversation.finishTurn(id, turn.assistantId, { status: "complete", text: "", voiceId: session.id });
  assert.ok((await conversation.getModelHistory(id)).every((row) => !row.text.startsWith("Caption timing:")));
});

test("accepted speech retires the old question in its existing hidden context owner and is idempotent", async () => {
  const { session, input } = await questionDuringVoice();
  const speech = await caption(session, "Actually, show kitchen blinds", 200);
  const request = textInput("");
  const boundary = { throughSequence: speech.sequence, offsetMs: speech.startMs };
  const before = await database.conversationMessage.count({ where: { conversationId: id } });
  const turn = await conversation.beginTurn(id, request, session.id, undefined, boundary);
  const marker = { type: "voice_turn", version: 1, voiceId: session.id, ...boundary };
  assert.equal(turn.snapshot.current.pendingQuestion, null);
  assert.equal(load().latestQuestion(turn.snapshot.messages), undefined);
  assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion, null);
  const stored = await database.conversationMessage.findUniqueOrThrow({ where: { id: turn.assistantId } });
  assert.equal(stored.role, "context");
  assert.equal(stored.status, "pending");
  assert.deepEqual(JSON.parse(stored.partsJson), [marker]);
  assert.equal(await database.conversationMessage.count({ where: { conversationId: id } }), before + 1);
  assert.equal(await database.conversationMessage.count({ where: { conversationId: id, role: "user" } }), 0, "Speech remains its exact caption rather than a fabricated text submission");
  const replay = await conversation.beginTurn(id, request, session.id, undefined, boundary);
  assert.equal(replay.assistantId, null);
  assert.equal(replay.snapshot.revision, turn.snapshot.revision);
  await conversation.finishTurn(id, turn.assistantId, { text: "The old question is no longer current.", status: "complete" });
  assert.deepEqual(JSON.parse((await database.conversationMessage.findUniqueOrThrow({ where: { id: turn.assistantId } })).partsJson), [marker]);
  assert.equal((await conversation.getVoiceStartupContext(id)).pendingQuestion, undefined);
  await assert.rejects(conversation.appendVoiceQuestionAnswer(id, session.id, input), { status: 409 });
});

test("a completed accepted speech turn preserves its marker while its new question becomes current", async () => {
  const { session, input, question: previous } = await questionDuringVoice();
  const speech = await caption(session, "I mean the kitchen", 200);
  const boundary = { throughSequence: speech.sequence, offsetMs: speech.startMs + 20 };
  const turn = await conversation.beginTurn(id, textInput(""), session.id, undefined, boundary);
  await conversation.finishTurn(id, turn.assistantId, {
    text: "Which colour?", status: "complete", voiceId: session.id,
    questionPresentation: { callId: "accepted-speech-colour", question: "Which colour?", answers: ["White", "Grey"] },
  });
  const stored = await database.conversationMessage.findUniqueOrThrow({ where: { id: turn.assistantId } });
  const parts = JSON.parse(stored.partsJson);
  assert.deepEqual(parts[0], { type: "voice_turn", version: 1, voiceId: session.id, ...boundary });
  assert.equal(parts[1].type, "question");
  const snapshot = await conversation.getSnapshot(id);
  const current = snapshot.current.pendingQuestion;
  assert.equal(current.question, "Which colour?");
  assert.notEqual(current.invocationId, previous.invocationId);
  assert.equal(load().latestQuestion(snapshot.messages).invocationId, current.invocationId);
  assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion.invocationId, current.invocationId);
  await caption(session, "White or grey?", 450, "assistant");
  await caption(session, "Mm-hmm", 600);
  assert.equal((await conversation.getVoiceStartupContext(id)).pendingQuestion.invocationId, current.invocationId);
  await assert.rejects(conversation.appendVoiceQuestionAnswer(id, session.id, input), { status: 409 });
  const answer = await conversation.appendVoiceQuestionAnswer(id, session.id, { ...input, requestId: randomUUID(), questionId: current.invocationId, answer: "White" });
  assert.equal(answer.created, true);
});

for (const status of ["failed", "cancelled"]) {
  test(`${status} accepted speech retains retirement without reviving the previous question`, async () => {
    const { session, input } = await questionDuringVoice();
    const speech = await caption(session, "Different blinds, please", 200);
    const boundary = { throughSequence: speech.sequence, offsetMs: speech.startMs };
    const turn = await conversation.beginTurn(id, textInput(""), session.id, undefined, boundary);
    await conversation.finishTurn(id, turn.assistantId, { text: "", status, ...(status === "failed" ? { error: "A test reply failed." } : {}) });
    const stored = await database.conversationMessage.findUniqueOrThrow({ where: { id: turn.assistantId } });
    assert.deepEqual(JSON.parse(stored.partsJson), [{ type: "voice_turn", version: 1, voiceId: session.id, ...boundary }]);
    const snapshot = await conversation.getSnapshot(id);
    assert.equal(snapshot.busy, false);
    assert.equal(snapshot.current.pendingQuestion, null);
    assert.equal(load().latestQuestion(snapshot.messages), undefined);
    assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion, null);
    assert.equal((await conversation.getVoiceStartupContext(id)).pendingQuestion, undefined);
    await assert.rejects(conversation.appendVoiceQuestionAnswer(id, session.id, input), { status: 409 });
  });
}

test("accepted speech requires a fresh exact customer caption, valid voice ownership and nondecreasing offsets", async () => {
  const { session, question } = await questionDuringVoice();
  const speech = await caption(session, "Show other blinds", 200);
  const assistant = await caption(session, "Of course", 300, "assistant");
  const valid = { throughSequence: speech.sequence, offsetMs: speech.startMs };
  const invalid = [
    { voiceId: randomUUID(), boundary: valid, status: 409 },
    { voiceId: undefined, boundary: valid, text: "Typed text", status: 400 },
    { boundary: { ...valid, throughSequence: assistant.sequence }, status: 409 },
    { boundary: { ...valid, throughSequence: assistant.sequence + 100 }, status: 409 },
    { boundary: { ...valid, throughSequence: -1 }, status: 400 },
    { boundary: { ...valid, throughSequence: speech.sequence + 0.5 }, status: 400 },
    { boundary: { ...valid, offsetMs: speech.startMs - 1 }, status: 409 },
    { boundary: { ...valid, offsetMs: -1 }, status: 400 },
    { boundary: { ...valid, offsetMs: Number.NaN }, status: 400 },
    { boundary: { ...valid, offsetMs: Number.POSITIVE_INFINITY }, status: 400 },
    { boundary: valid, resumeQuestionId: question.invocationId, status: 400 },
  ];
  const before = await database.conversation.findUniqueOrThrow({ where: { id } });
  for (const entry of invalid) {
    const voiceId = Object.hasOwn(entry, "voiceId") ? entry.voiceId : session.id;
    await assert.rejects(conversation.beginTurn(id, textInput(entry.text ?? ""), voiceId, entry.resumeQuestionId, entry.boundary), { status: entry.status });
    assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion.invocationId, question.invocationId);
  }
  const after = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(after.nextSequence, before.nextSequence);
  assert.equal(after.turnCount, before.turnCount);
  assert.equal(after.pendingRequestId, null);
});

test("an accepted speech boundary cannot be replayed or rebound to another caption", async () => {
  const { session } = await questionDuringVoice();
  const speech = await caption(session, "Show kitchen blinds", 200);
  const input = textInput("");
  const boundary = { throughSequence: speech.sequence, offsetMs: speech.startMs };
  const turn = await conversation.beginTurn(id, input, session.id, undefined, boundary);
  await conversation.finishTurn(id, turn.assistantId, {
    text: "Which colour?", status: "complete", voiceId: session.id,
    questionPresentation: { callId: "fresh-question-after-speech", question: "Which colour?", answers: ["White", "Grey"] },
  });
  const question = (await conversation.getCurrentContext(id)).current.pendingQuestion;
  const next = await caption(session, "White", 400);
  for (const replay of [
    boundary,
    { throughSequence: speech.sequence, offsetMs: next.startMs },
    { throughSequence: next.sequence, offsetMs: speech.startMs },
  ]) {
    await assert.rejects(conversation.beginTurn(id, textInput(""), session.id, undefined, replay), { status: 409 });
    assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion.invocationId, question.invocationId);
  }
  await assert.rejects(conversation.beginTurn(id, input, session.id, undefined, { throughSequence: next.sequence, offsetMs: next.startMs }), { status: 400 });
  assert.equal((await conversation.beginTurn(id, input, session.id, undefined, boundary)).assistantId, null);
  const fresh = await conversation.beginTurn(id, textInput(""), session.id, undefined, { throughSequence: next.sequence, offsetMs: next.startMs });
  assert.ok(fresh.assistantId);
  assert.equal(fresh.snapshot.current.pendingQuestion, null);
  await conversation.finishTurn(id, fresh.assistantId, { text: "", status: "complete" });
});

async function manyRawCaptions(session, count = 300) {
  const { nextSequence } = await database.conversation.findUniqueOrThrow({ where: { id } });
  const rows = Array.from({ length: count }, (_, index) => ({
    id: randomUUID(), voiceId: session.id, conversationId: id, providerEventId: randomUUID(),
    sequence: nextSequence + index, role: "user", text: "Mm-hmm", startMs: 1000 + index * 200, endMs: 1100 + index * 200,
  }));
  await database.voiceTranscript.createMany({ data: rows });
  await database.conversation.update({ where: { id }, data: { nextSequence: nextSequence + count, revision: { increment: count } } });
}

test("a pending voice question remains clickable after its source leaves the 256-caption history page", async () => {
  const { session, input, question } = await questionDuringVoice();
  await manyRawCaptions(session);
  const snapshot = await conversation.getSnapshot(id);
  assert.ok(snapshot.history.start > 0);
  assert.ok(snapshot.history.entries.length <= 256);
  assert.equal(snapshot.current.pendingQuestion.invocationId, question.invocationId);
  assert.equal(load().latestQuestion(snapshot.messages).invocationId, question.invocationId);
  assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion.invocationId, question.invocationId);
  assert.equal((await conversation.getVoiceStartupContext(id)).pendingQuestion.invocationId, question.invocationId);
  const answer = await conversation.appendVoiceQuestionAnswer(id, session.id, input);
  assert.equal(answer.created, true);
  assert.equal((await conversation.getSnapshot(id)).current.pendingQuestion, null);
});

test("accepted speech retirement survives more than 256 later raw captions and older history reads", async () => {
  const { session, input } = await questionDuringVoice();
  const speech = await caption(session, "A different room", 200);
  const boundary = { throughSequence: speech.sequence, offsetMs: speech.startMs };
  const turn = await conversation.beginTurn(id, textInput(""), session.id, undefined, boundary);
  await conversation.finishTurn(id, turn.assistantId, { text: "", status: "complete" });
  await manyRawCaptions(session);
  const snapshot = await conversation.getSnapshot(id);
  assert.ok(snapshot.history.start > 0);
  assert.ok(snapshot.history.entries.length <= 256);
  assert.equal(snapshot.current.pendingQuestion, null);
  assert.equal(load().latestQuestion(snapshot.messages), undefined);
  assert.ok(snapshot.historyUpdates.some((entry) => entry.message?.id === turn.assistantId && entry.message.parts.some((part) => part.type === "voice_turn")));
  await conversation.getHistoryPage(id, snapshot.history.before);
  assert.equal((await conversation.getCurrentContext(id)).current.pendingQuestion, null);
  assert.equal((await conversation.getVoiceStartupContext(id)).pendingQuestion, undefined);
  await assert.rejects(conversation.appendVoiceQuestionAnswer(id, session.id, input), { status: 409 });
});

test("voice startup projects coherent history, question and page with bounded transcript reads", async () => {
  const { question } = await questionDuringVoice();
  await journey();
  const transaction = database.$transaction;
  let transactionId = 0;
  const conversationReads = [];
  const transcriptReads = [];
  database.$transaction = (callback, ...options) => transaction.call(database, async (client) => {
    const currentTransaction = ++transactionId;
    const findConversation = client.conversation.findUniqueOrThrow;
    const findCaptions = client.voiceTranscript.findMany;
    client.conversation.findUniqueOrThrow = (...args) => {
      conversationReads.push(currentTransaction);
      assert.equal(args[0]?.include, undefined, "startup does not load unbounded transcript relations");
      return findConversation.apply(client.conversation, args);
    };
    client.voiceTranscript.findMany = (...args) => {
      transcriptReads.push(args[0]);
      return findCaptions.apply(client.voiceTranscript, args);
    };
    return callback(client);
  }, ...options);
  let context;
  try {
    context = await conversation.getVoiceStartupContext(id);
  } finally {
    database.$transaction = transaction;
  }
  assert.equal(conversationReads.length, 2, "history and current-state metadata are bounded reads");
  assert.equal(new Set(conversationReads).size, 1, "both projections share one transaction snapshot");
  assert.ok(transcriptReads.length > 0);
  assert.ok(transcriptReads.every((query) => Number.isInteger(query.take) && query.take <= 256));
  assert.deepEqual(context.history, await conversation.getModelHistory(id));
  assert.deepEqual(context.pendingQuestion, question);
  assert.equal(context.lastPage, "/products/blackout-roller");
});

test("voice startup does not revive an answered or departed numeric question", async () => {
  const { session, question } = await questionDuringVoice(true);
  await conversation.appendJourney(id, {
    requestId: randomUUID(),
    title: "Another product",
    path: "/products/another-blind",
    occurredAt: new Date(clock).toISOString(),
  });
  const context = await conversation.getVoiceStartupContext(id);
  assert.equal(context.pendingQuestion, undefined);
  assert.equal(context.lastPage, "/products/another-blind");
  assert.ok(
    context.history.some((message) => message.text.includes(question.question)),
  );
  await voice.cancelVoiceSession(id, session.id, clientId);
});

test("startup question refresh reserves no work after an answer or a numeric product departure", async () => {
  const { session, question, input } = await questionDuringVoice(true);
  const before = await database.conversation.findUniqueOrThrow({
    where: { id },
  });
  const request = textInput("");
  await conversation.appendJourney(id, {
    requestId: randomUUID(),
    title: "Another page",
    path: "/cart",
    occurredAt: new Date(clock).toISOString(),
  });
  await conversation.appendJourney(id, {
    requestId: randomUUID(),
    title: "Back to the blind",
    path: question.measurement.productPath,
    occurredAt: new Date(clock).toISOString(),
  });
  const stale = await conversation.beginTurn(
    id,
    request,
    session.id,
    question.invocationId,
  );
  assert.equal(stale.assistantId, null);
  assert.deepEqual(stale.history, []);
  assert.equal(stale.snapshot.busy, false);
  assert.equal(stale.snapshot.voice.status, "active");
  assert.equal(
    (await database.conversation.findUniqueOrThrow({ where: { id } }))
      .turnCount,
    before.turnCount,
  );
  assert.equal(
    await database.conversationMessage.count({
      where: { requestId: request.requestId },
    }),
    0,
  );
  await assert.rejects(
    conversation.beginTurn(id, textInput(""), session.id, ""),
    { status: 400 },
  );
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      answer: "Handle clearance: 50 mm",
    }),
    { status: 409 },
  );
});

test("startup refresh cannot reserve an answered saved choice", async () => {
  const { session, question, input } = await questionDuringVoice();
  await conversation.appendVoiceQuestionAnswer(id, session.id, input);
  const before = await database.conversation.findUniqueOrThrow({
    where: { id },
  });
  const result = await conversation.beginTurn(
    id,
    textInput(""),
    session.id,
    question.invocationId,
  );
  assert.equal(result.assistantId, null);
  assert.equal(result.snapshot.busy, false);
  assert.equal(
    (await database.conversation.findUniqueOrThrow({ where: { id } }))
      .turnCount,
    before.turnCount,
  );
});

for (const interrupt of ["accepted speech", "departure", "stop"])
  test(`startup refresh atomically discards its question and briefing after ${interrupt}`, async () => {
    const { session, question } = await questionDuringVoice(true);
    const started = await conversation.beginTurn(
      id,
      textInput(""),
      session.id,
      question.invocationId,
    );
    assert.ok(started.assistantId);
    assert.equal(
      load().latestQuestion(started.snapshot.messages).invocationId,
      question.invocationId,
    );
    if (interrupt === "departure") {
      for (const path of ["/cart", question.measurement.productPath])
        await conversation.appendJourney(id, {
          requestId: randomUUID(),
          title: "New page",
          path,
          occurredAt: new Date(clock).toISOString(),
        });
    } else if (interrupt === "accepted speech") {
      const speech = await caption(session, "Actually, stop measuring", 300);
      await conversation.finishTurn(id, started.assistantId, { text: "", status: "cancelled" });
      const acceptedSpeech = await conversation.beginTurn(id, textInput(""), session.id, undefined, { throughSequence: speech.sequence, offsetMs: speech.startMs });
      await conversation.finishTurn(id, acceptedSpeech.assistantId, { text: "", status: "complete" });
    } else {
      await voice.closeVoiceSession(id, session.id, clientId);
    }
    const accepted = await conversation.finishTurn(id, started.assistantId, {
      status: "complete",
      text: "Obsolete measuring instructions.",
      voiceId: session.id,
      resumeQuestionId: question.invocationId,
      questionPresentation: {
        callId: randomUUID(),
        question: question.question,
        answers: [],
        measurement: question.measurement,
        sourceCallId: "deliberately-no-new-guide",
      },
    });
    assert.equal(accepted, false);
    const stored = await database.conversationMessage.findUniqueOrThrow({
      where: { id: started.assistantId },
    });
    assert.equal(stored.partsJson, "[]");
    assert.equal(stored.error, null);
    assert.equal(stored.status, "complete");
    const state = await load().conversation.getSnapshot(id);
    assert.equal(state.busy, false);
    assert.equal(
      state.messages
        .flatMap((row) => row.parts)
        .filter((part) => part.type === "question").length,
      1,
    );
    assert.equal(
      await database.toolInvocation.count({
        where: { assistantId: started.assistantId },
      }),
      0,
    );
    assert.equal(
      await conversation.finishTurn(id, started.assistantId, {
        status: "complete",
        text: "Late retry",
      }),
      false,
    );
  });

test("an unchanged saved choice refresh commits once and becomes the latest question", async () => {
  const { session, question } = await questionDuringVoice();
  const started = await conversation.beginTurn(
    id,
    textInput(""),
    session.id,
    question.invocationId,
  );
  await caption(session, "Mm-hmm", 250);
  await caption(session, "Hi, it's Roman again.", 300, "assistant");
  assert.equal(
    await conversation.finishTurn(id, started.assistantId, {
      status: "complete",
      text: question.question,
      voiceId: session.id,
      resumeQuestionId: question.invocationId,
      questionPresentation: {
        callId: randomUUID(),
        question: question.question,
        answers: question.answers,
      },
    }),
    true,
  );
  const state = await load().conversation.getSnapshot(id);
  const latest = load().latestQuestion(state.messages);
  assert.equal(latest.question, question.question);
  assert.deepEqual(latest.answers, question.answers);
  assert.notEqual(latest.invocationId, question.invocationId);
  assert.equal(state.busy, false);
  assert.equal(state.voice.status, "active");
});

for (const answer of [
  "Handle clearance: 0 mm",
  "Handle clearance: 50.5 mm",
  "Handle clearance: 50.5",
  "Handle clearance: 1 1/2 in",
  "Handle clearance: 50 mm or 5 cm",
])
  test(`voice measurement answer ${answer} persists once and reconciles after stop or restart`, async () => {
    const { session, input, question } = await questionDuringVoice(true);
    const selection = { ...input, answer };
    const before = await database.measurementDraft.count();
    const receipt = await conversation.appendVoiceQuestionAnswer(
      id,
      session.id,
      selection,
    );
    assert.equal(receipt.answer, answer);
    assert.equal(receipt.question, question.question);
    assert.deepEqual(receipt.measurement, question.measurement);
    assert.equal((await conversation.getSnapshot(id)).voice.status, "active");
    assert.equal(
      load().latestQuestion((await conversation.getSnapshot(id)).messages),
      undefined,
    );
    assert.equal(await database.measurementDraft.count(), before);
    await voice.closeVoiceSession(id, session.id, clientId);
    clock++;
    const restarted = load().conversation;
    assert.deepEqual(
      await restarted.findVoiceQuestionAnswer(id, session.id, selection),
      { ...receipt, created: false },
    );
    assert.deepEqual(
      await restarted.appendVoiceQuestionAnswer(id, session.id, selection),
      { ...receipt, created: false },
    );
    assert.equal(
      await database.conversationMessage.count({ where: { role: "user" } }),
      1,
    );
    assert.ok(
      (await restarted.getModelHistory(id)).some(
        (entry) =>
          entry.text.includes(
            '"productPath":"/products/voice-measurement-shade"',
          ) && entry.text.includes('"unit":"mm"'),
      ),
    );
    await assert.rejects(
      restarted.findVoiceQuestionAnswer(id, session.id, {
        ...selection,
        answer: "Handle clearance: 60 mm",
      }),
      { status: 400 },
    );
  });

for (const channel of ["typed", "spoken"])
  for (const text of ["Actually, use centimetres", "Stop measuring"])
    test(`${channel} ${text} retires a numeric question as ordinary customer input`, async () => {
      const { session, input, question } = await questionDuringVoice(true);
      const before = await database.measurementDraft.count();
      if (channel === "typed") {
        const receipt = await conversation.appendVoiceQuestionAnswer(id, session.id, {
          clientId,
          requestId: randomUUID(),
          text,
        });
        assert.equal(receipt.customerText, text);
        assert.equal(receipt.question, "");
      } else {
        const speech = await caption(session, text, 500);
        const turn = await conversation.beginTurn(id, textInput(""), session.id, undefined, { throughSequence: speech.sequence, offsetMs: speech.startMs });
        await conversation.finishTurn(id, turn.assistantId, { text: "", status: "complete" });
      }
      const context = await conversation.getVoiceStartupContext(id);
      assert.equal(context.pendingQuestion, undefined);
      assert.deepEqual(context.history.at(-1), { role: "user", text: channel === "spoken" ? audioTranscriptText(text) : text, sequence: 2, endSequence: 2 });
      assert.ok(context.history.some((message) => message.text.includes(question.question)));
      assert.equal((await conversation.getSnapshot(id)).voice.status, "active");
      assert.equal(await database.measurementDraft.count(), before);
      await assert.rejects(
        conversation.appendVoiceQuestionAnswer(id, session.id, {
          ...input,
          answer: "Handle clearance: 50 mm",
        }),
        { status: 409 },
      );
    });

test("voice measurement replies with unknown units preserve exact free text across restart without changing dimensions", async () => {
  const {session,input,question} = await questionDuringVoice(true,{unit:null,instructions:""});
  assert.equal(question.measurement.unit,null);
  const selection={...input,answer:'Handle clearance: 1 1/2" or 38 mm'};
  const receipt=await conversation.appendVoiceQuestionAnswer(id,session.id,selection);
  assert.equal(receipt.answer,selection.answer);
  const history=await load().conversation.getModelHistory(id);
  assert.ok(history.some(item=>item.text===selection.answer));
  assert.ok(history.some(item=>item.source==="roman_question"&&item.text.includes('"unit":null')));
  assert.equal(await database.measurementDraft.count(),0);
  assert.equal((await conversation.getSnapshot(id)).voice.status,"active");
});

test("voice measurement receipt enforces the shared bound without truncation", async () => {
  const {session,input} = await questionDuringVoice(true);
  await assert.rejects(conversation.appendVoiceQuestionAnswer(id,session.id,{...input,answer:"Handle clearance: "+"x".repeat(241)}), {status:400});
  const answer="Handle clearance: "+"x".repeat(240-"Handle clearance: ".length);
  const receipt=await conversation.appendVoiceQuestionAnswer(id,session.id,{...input,answer});
  assert.equal(receipt.answer,answer);
  assert.equal(answer.length,240);
});

test("voice measurement answers reject wrong labels, malformed receipts and navigation away", async () => {
  const { session, input, question } = await questionDuringVoice(true);
  for (const answer of [
    "50",
    "Width: 50 mm",
    "Handle clearance: 50 mm ",
    "Handle clearance: ",
    "Handle clearance:  50 mm",
    "500 mm please buy",
    "Change units",
    "Stop measuring",
  ]) {
    await assert.rejects(
      conversation.appendVoiceQuestionAnswer(id, session.id, {
        ...input,
        answer,
      }),
      { status: 409 },
    );
  }
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    0,
  );
  await conversation.appendJourney(id, {
    requestId: randomUUID(),
    title: "Different blind",
    path: "/products/different-blind",
    occurredAt: new Date(clock).toISOString(),
  });
  assert.equal(
    load().latestQuestion((await conversation.getSnapshot(id)).messages),
    undefined,
  );
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      answer: "Handle clearance: 50 mm",
    }),
    { status: 409 },
  );
  assert.ok(
    (await conversation.getSnapshot(id)).messages.some((message) =>
      message.parts.some(
        (part) =>
          part.type === "question" &&
          part.invocationId === question.invocationId,
      ),
    ),
  );
});

test("a selected voice answer saves customer text, retires its question and leaves voice connected without a Terra turn", async () => {
  const { session, input } = await questionDuringVoice();
  await journey();
  const before = await database.conversation.findUniqueOrThrow({
    where: { id },
  });
  const messagesBefore = await database.conversationMessage.count();
  const captionsBefore = await database.voiceTranscript.count();
  assert.equal(
    await conversation.findVoiceQuestionAnswer(id, session.id, input),
    null,
  );
  const saved = await conversation.appendVoiceQuestionAnswer(
    id,
    session.id,
    input,
  );
  assert.deepEqual(saved, {
    created: true,
    messageId: input.requestId,
    sequence: before.nextSequence,
    question: "Which room?",
    answer: "Bedroom",
  });
  const snapshot = await conversation.getSnapshot(id);
  assert.equal(snapshot.busy, false);
  assert.equal(snapshot.voice.id, session.id);
  assert.equal(snapshot.voice.status, "active");
  assert.equal(load().latestQuestion(snapshot.messages), undefined);
  assert.deepEqual(snapshot.messages.at(-1).parts, [
    {
      type: "text",
      text: "Bedroom",
      questionAnswer: { questionId: input.questionId, voiceId: session.id },
    },
  ]);
  assert.equal(snapshot.messages.at(-1).id, input.requestId);
  assert.deepEqual((await conversation.getModelHistory(id)).at(-2), {
    role: "user",
    text: "Bedroom",
    sequence: before.nextSequence,
    endSequence: before.nextSequence,
  });
  const after = await database.conversation.findUniqueOrThrow({
    where: { id },
  });
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.nextSequence, before.nextSequence + 1);
  assert.equal(after.turnCount, before.turnCount);
  assert.equal(after.pendingRequestId, null);
  assert.equal(await database.conversationMessage.count(), messagesBefore + 1);
  assert.equal(await database.voiceTranscript.count(), captionsBefore);
});

test("voice product choices bind to a saved carousel, persist once and reconcile after voice ends", async () => {
  const { session, question } = await questionDuringVoice();
  const snapshot = await conversation.getSnapshot(id);
  const message = snapshot.messages.find((row) =>
    row.parts.some(
      (part) =>
        part.type === "question" && part.invocationId === question.invocationId,
    ),
  );
  const choice = {
    carouselId: randomUUID(),
    productId: "gid://shopify/Product/123",
    title: "Green roller blind",
    productPath: "/products/green-roller",
  };
  await database.conversationMessage.update({
    where: { id: message.id },
    data: {
      partsJson: JSON.stringify([
        ...message.parts,
        {
          type: "products",
          version: 1,
          invocationId: choice.carouselId,
          productIds: [choice.productId],
        },
      ]),
    },
  });
  const input = { clientId, requestId: randomUUID(), ...choice };
  for (const changed of [
    { carouselId: randomUUID() },
    { productId: "gid://shopify/Product/999" },
  ])
    await assert.rejects(
      conversation.appendVoiceQuestionAnswer(id, session.id, {
        ...input,
        ...changed,
      }),
      { status: 409 },
    );
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      clientId: randomUUID(),
    }),
    { status: 404 },
  );
  const receipt = await conversation.appendVoiceQuestionAnswer(
    id,
    session.id,
    input,
  );
  assert.equal(receipt.created, true);
  assert.deepEqual(receipt.productChoice, choice);
  const accepted = await conversation.getSnapshot(id);
  assert.equal(accepted.voice.status, "active");
  assert.equal(accepted.busy, false);
  assert.equal(load().latestQuestion(accepted.messages), undefined);
  assert.deepEqual(accepted.messages.at(-1).parts, [
    {
      type: "text",
      text: "I'd like the Green roller blind.",
      productChoice: { ...choice, voiceId: session.id },
    },
  ]);
  const history = await conversation.getModelHistory(id);
  assert.deepEqual(history.at(-2), {
    role: "user",
    text: receipt.answer,
    sequence: 2,
    endSequence: 2,
  });
  assert.match(history.at(-1).text, /Carousel choice/);
  assert.ok(history.at(-1).text.includes(choice.productId));
  assert.ok(history.at(-1).text.includes(choice.productPath));
  assert.deepEqual(JSON.parse(history.at(-1).text.slice("Carousel choice: ".length)), {
    productId: choice.productId, title: choice.title, productPath: choice.productPath,
  });
  for (const changed of [
    { title: "Forged title" },
    { productPath: "/products/different" },
  ])
    await assert.rejects(
      conversation.findVoiceQuestionAnswer(id, session.id, {
        ...input,
        ...changed,
      }),
      { status: 400 },
    );
  await voice.closeVoiceSession(id, session.id, clientId);
  const persisted = accepted.messages.at(-1).parts;
  await database.conversationMessage.update({
    where: { id: input.requestId },
    data: {
      partsJson: JSON.stringify([
        { ...persisted[0], text: "An earlier friendly display label." },
      ]),
    },
  });
  assert.deepEqual(
    await load().conversation.appendVoiceQuestionAnswer(id, session.id, input),
    {
      ...receipt,
      created: false,
      answer: "An earlier friendly display label.",
    },
  );
  assert.equal(
    await database.conversationMessage.count({
      where: { id: input.requestId },
    }),
    1,
  );
});

test("only the advisor reply for an accepted voice card gets its stored path", async () => {
  const { session, question } = await questionDuringVoice();
  const snapshot = await conversation.getSnapshot(id);
  const message = snapshot.messages.find((row) =>
    row.parts.some((part) => part.type === "question" && part.invocationId === question.invocationId),
  );
  const choice = {
    carouselId: randomUUID(),
    productId: "gid://shopify/Product/123",
    title: "Green roller blind",
    productPath: "/products/green-roller",
  };
  await database.conversationMessage.update({
    where: { id: message.id },
    data: {
      partsJson: JSON.stringify([
        ...message.parts,
        {
          type: "products",
          version: 1,
          invocationId: choice.carouselId,
          productIds: [choice.productId],
          productRefs: [{ id: choice.productId, title: choice.title, productPath: choice.productPath }],
        },
      ]),
    },
  });
  const receipt = await conversation.appendVoiceQuestionAnswer(id, session.id, {
    ...choice,
    clientId,
    requestId: randomUUID(),
  });
  const input = { text: "", requestId: receipt.messageId };
  const turn = await conversation.beginTurn(id, input, session.id);
  assert.equal(turn.chosenProductPath, choice.productPath);
  const duplicate = await conversation.beginTurn(id, input, session.id);
  assert.equal(duplicate.assistantId, null);
  assert.equal(duplicate.chosenProductPath, undefined);
  await conversation.finishTurn(id, turn.assistantId, { status: "complete", voiceId: session.id, text: "Ready to explore it." });

  const unrelated = await conversation.beginTurn(id, textInput(""), session.id);
  assert.equal(unrelated.chosenProductPath, undefined);
});

test("concurrent retries persist one answer receipt and a second choice cannot answer the same question", async () => {
  const { session, input } = await questionDuringVoice();
  const receipts = await Promise.all([
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
  ]);
  assert.deepEqual(receipts.map((receipt) => receipt.created).sort(), [
    false,
    true,
  ]);
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    1,
  );
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      requestId: randomUUID(),
      answer: "Kitchen",
    }),
    { status: 409 },
  );
  assert.deepEqual(
    await conversation.findVoiceQuestionAnswer(id, session.id, input),
    {
      ...receipts[0],
      created: false,
    },
  );
});

test("typed voice input persists before browser readiness and reconciles after end without a caption or text turn", async () => {
  const session = await startVoice();
  await voice.activateVoiceSession(
    id,
    session.id,
    clientId,
    "provider-early-message",
  );
  const input = {
    clientId,
    requestId: randomUUID(),
    text: "  Help me measure my windows.  ",
  };
  const receipt = await conversation.appendVoiceQuestionAnswer(
    id,
    session.id,
    input,
  );
  assert.equal(receipt.created, true);
  assert.equal(receipt.customerText, input.text.trim());
  assert.equal(receipt.question, "");
  assert.equal(receipt.answer, input.text.trim());
  const snapshot = await conversation.getSnapshot(id);
  assert.equal(snapshot.busy, false);
  assert.equal(snapshot.voice.status, "active");
  assert.deepEqual(snapshot.messages.at(-1).parts, [
    {
      type: "text",
      text: input.text.trim(),
      voiceInput: { voiceId: session.id },
    },
  ]);
  assert.deepEqual((await conversation.getModelHistory(id)).at(-1), {
    role: "user",
    text: input.text.trim(),
    sequence: 0,
    endSequence: 0,
  });
  assert.equal(await database.voiceTranscript.count(), 0);
  assert.equal(
    await database.conversationMessage.count({ where: { role: "assistant" } }),
    0,
  );
  await voice.closeVoiceSession(id, session.id, clientId);
  await conversation.endConversation(id);
  clock++;
  const restarted = load().conversation;
  assert.deepEqual(
    await restarted.findVoiceQuestionAnswer(id, session.id, input),
    { ...receipt, created: false },
  );
  assert.deepEqual(
    await restarted.appendVoiceQuestionAnswer(id, session.id, input),
    { ...receipt, created: false },
  );
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    1,
  );
});

test("typed voice input retries require the same text, input kind and voice owner", async () => {
  const { session, input: choice } = await questionDuringVoice();
  const input = { clientId, requestId: randomUUID(), text: "Help me measure." };
  const receipts = await Promise.all([
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
  ]);
  assert.deepEqual(receipts.map((receipt) => receipt.created).sort(), [
    false,
    true,
  ]);
  for (const changed of [
    { ...input, text: "Explore products." },
    { ...choice, requestId: input.requestId },
  ])
    await assert.rejects(
      conversation.findVoiceQuestionAnswer(id, session.id, changed),
      { status: 400 },
    );
  await assert.rejects(
    conversation.findVoiceQuestionAnswer(id, session.id, {
      ...input,
      clientId: randomUUID(),
    }),
    { status: 404 },
  );
  await assert.rejects(
    conversation.findVoiceQuestionAnswer(id, randomUUID(), input),
    { status: 404 },
  );
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    1,
  );
});

test("typed voice inputs cannot bypass active ownership, text bounds or pending work", async () => {
  const session = await startVoice();
  const input = { clientId, requestId: randomUUID(), text: "Find my style." };
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
    { status: 409 },
  );
  await voice.activateVoiceSession(
    id,
    session.id,
    clientId,
    "provider-text-validation",
  );
  for (const changed of [
    { text: " " },
    { text: "x".repeat(4001) },
    { text: null },
    { confirmed: true },
    { questionId: randomUUID() },
  ])
    await assert.rejects(
      conversation.appendVoiceQuestionAnswer(id, session.id, {
        ...input,
        ...changed,
      }),
      { status: 400 },
    );
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      clientId: randomUUID(),
    }),
    { status: 404 },
  );
  const turn = await conversation.beginTurn(id, textInput(""), session.id);
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
    { status: 409 },
  );
  await conversation.finishTurn(id, turn.assistantId, {
    status: "complete",
    text: "Ready",
    voiceId: session.id,
  });
  await voice.closeVoiceSession(id, session.id, clientId);
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
    { status: 409 },
  );
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    0,
  );
});

test("typed voice messages continue past forty submissions without losing retry receipts", async () => {
  const session = await startVoice();
  await voice.activateVoiceSession(
    id,
    session.id,
    clientId,
    "provider-text-limit",
  );
  const input = { clientId, requestId: randomUUID(), text: "Help me measure." };
  const first = await conversation.appendVoiceQuestionAnswer(
    id,
    session.id,
    input,
  );
  for (let index = 1; index < 50; index++)
    await conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      requestId: randomUUID(),
      text: `Reply ${index}`,
    });
  const next = await conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      requestId: randomUUID(),
    });
  assert.equal(next.created, true);
  assert.deepEqual(
    await conversation.appendVoiceQuestionAnswer(id, session.id, input),
    { ...first, created: false },
  );
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    51,
  );
});

test("selected-answer receipts survive stop, End and process restart without reopening voice", async () => {
  const { session, input } = await questionDuringVoice();
  const original = await conversation.appendVoiceQuestionAnswer(
    id,
    session.id,
    input,
  );
  await voice.closeVoiceSession(id, session.id, clientId);
  await conversation.endConversation(id);
  clock++;
  const restarted = load().conversation;
  const before = await restarted.getSnapshot(id);
  assert.deepEqual(
    await restarted.findVoiceQuestionAnswer(id, session.id, input),
    { ...original, created: false },
  );
  assert.deepEqual(
    await restarted.appendVoiceQuestionAnswer(id, session.id, input),
    { ...original, created: false },
  );
  assert.deepEqual(await restarted.getSnapshot(id), before);
  assert.equal(before.status, "ended");
  assert.equal(before.voice.status, "closed");
});

test("selected-answer retries reject altered content, question, voice owner and request namespace collisions", async () => {
  const { session, input } = await questionDuringVoice();
  await conversation.appendVoiceQuestionAnswer(id, session.id, input);
  for (const changed of [{ answer: "Kitchen" }, { questionId: randomUUID() }]) {
    await assert.rejects(
      conversation.findVoiceQuestionAnswer(id, session.id, {
        ...input,
        ...changed,
      }),
      { status: 400 },
    );
    await assert.rejects(
      conversation.appendVoiceQuestionAnswer(id, session.id, {
        ...input,
        ...changed,
      }),
      { status: 400 },
    );
  }
  await assert.rejects(
    conversation.findVoiceQuestionAnswer(id, session.id, {
      ...input,
      clientId: randomUUID(),
    }),
    { status: 404 },
  );
  await assert.rejects(
    conversation.findVoiceQuestionAnswer(id, randomUUID(), input),
    { status: 404 },
  );
  const ordinary = await database.conversationMessage.findFirstOrThrow({
    where: { role: "context" },
  });
  await assert.rejects(
    conversation.findVoiceQuestionAnswer(id, session.id, {
      ...input,
      requestId: ordinary.requestId,
    }),
    { status: 400 },
  );
  const { conversationId: otherId } = await createTestConversation(
    conversation,
    "hd-dev-single.myshopify.com",
    "https://hd-dev-single.myshopify.com",
  );
  const otherSession = (
    await voice.reserveVoiceSession(otherId, {
      voiceId: randomUUID(),
      clientId,
    })
  ).session;
  await assert.rejects(
    conversation.findVoiceQuestionAnswer(otherId, otherSession.id, input),
    { status: 400 },
  );
});

test("only an exact offered answer to the current question can become durable customer text", async () => {
  const { session, input } = await questionDuringVoice();
  for (const changed of [
    { answer: "Buy everything" },
    { answer: " Bedroom " },
    { questionId: randomUUID() },
  ])
    await assert.rejects(
      conversation.appendVoiceQuestionAnswer(id, session.id, {
        ...input,
        ...changed,
      }),
      { status: 409 },
    );
  for (const changed of [
    { answer: "" },
    { answer: "x".repeat(241) },
    { requestId: "invalid" },
    { clientId: [clientId] },
    { extra: true },
  ])
    await assert.rejects(
      conversation.appendVoiceQuestionAnswer(id, session.id, {
        ...input,
        ...changed,
      }),
      { status: 400 },
    );
  const speech = await caption(session, "Actually, another room", 500);
  const accepted = await conversation.beginTurn(id, textInput(""), session.id, undefined, { throughSequence: speech.sequence, offsetMs: speech.startMs });
  await conversation.finishTurn(id, accepted.assistantId, { text: "", status: "complete" });
  await assert.rejects(
    conversation.appendVoiceQuestionAnswer(id, session.id, input),
    { status: 409 },
  );
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    0,
  );
});

for (const invalidState of [
  "starting",
  "closed",
  "expired",
  "ended",
  "busy",
  "superseded",
]) {
  test(`a fresh selected answer rejects ${invalidState} state without persisting an answer`, async () => {
    const { session, input } = await questionDuringVoice();
    if (invalidState === "starting" || invalidState === "closed")
      await database.voiceSession.update({
        where: { id: session.id },
        data: { status: invalidState },
      });
    if (invalidState === "expired") clock = session.leaseExpiresAt.getTime();
    const repository = conversation;
    if (invalidState === "ended") await conversation.endConversation(id);
    if (invalidState === "busy" || invalidState === "superseded") {
      const turn = await conversation.beginTurn(id, textInput(""), session.id);
      if (invalidState === "superseded")
        await conversation.finishTurn(id, turn.assistantId, {
          text: "Another question",
          status: "complete",
          voiceId: session.id,
          questionPresentation: {
            callId: "new-question",
            question: "Which colour?",
            answers: ["White", "Grey"],
          },
        });
    }
    await assert.rejects(
      repository.appendVoiceQuestionAnswer(id, session.id, input),
      { status: 409 },
    );
    assert.equal(
      await database.conversationMessage.count({ where: { role: "user" } }),
      0,
    );
  });
}

test("a peer that started after voice can persist an authenticated answer once", async () => {
  const { session, input } = await questionDuringVoice();
  clock++;
  const peer = load().conversation;
  assert.equal((await peer.appendVoiceQuestionAnswer(id, session.id, input)).created, true);
  assert.equal((await conversation.appendVoiceQuestionAnswer(id, session.id, input)).created, false);
});

test("an active long voice session can answer its pending question while its lease is valid", async () => {
  const { session, input } = await questionDuringVoice();
  clock += 61 * 60 * 1000;
  await database.voiceSession.update({
    where: { id: session.id },
    data: { leaseExpiresAt: new Date(clock + voice.VOICE_LEASE_MS) },
  });
  const answer = await conversation.appendVoiceQuestionAnswer(id, session.id, input);
  assert.equal(answer.created, true);
  assert.equal((await conversation.getSnapshot(id)).voice.status, "active");
  assert.equal(await database.conversationMessage.count({ where: { role: "user" } }), 1);
});

test("selected answers continue past forty writes and preserve exact old retry receipts", async () => {
  const { session, input, question } = await questionDuringVoice();
  const first = await conversation.appendVoiceQuestionAnswer(
    id,
    session.id,
    input,
  );
  const rows = Array.from({ length: 39 }, (_, index) => {
    const requestId = randomUUID();
    return {
      id: requestId,
      conversationId: id,
      requestId,
      sequence: 100 + index,
      role: "user",
      status: "complete",
      partsJson: JSON.stringify([
        {
          type: "text",
          text: "Bedroom",
          questionAnswer: {
            questionId: question.invocationId,
            voiceId: session.id,
          },
        },
      ]),
    };
  });
  await database.conversationMessage.createMany({ data: rows });
  const nextQuestion = { ...question, invocationId: randomUUID() };
  delete nextQuestion.voiceReply;
  await database.conversationMessage.create({
    data: {
      id: randomUUID(),
      conversationId: id,
      requestId: randomUUID(),
      sequence: 139,
      role: "assistant",
      status: "complete",
      partsJson: JSON.stringify([nextQuestion]),
    },
  });
  await database.conversation.update({
    where: { id },
    data: { nextSequence: 140 },
  });
  const next = await conversation.appendVoiceQuestionAnswer(id, session.id, {
      ...input,
      requestId: randomUUID(),
      questionId: nextQuestion.invocationId,
    });
  assert.equal(next.created, true);
  assert.deepEqual(
    await conversation.appendVoiceQuestionAnswer(id, session.id, input),
    { ...first, created: false },
  );
  assert.equal(
    await database.conversationMessage.count({ where: { role: "user" } }),
    41,
  );
});

test("a ready new voice conversation persists one welcome question behind speech and accepts durable clicks", async () => {
  const session = await startVoice();
  await voice.activateVoiceSession(
    id,
    session.id,
    clientId,
    "provider-welcome",
  );
  assert.equal(
    load().latestQuestion((await conversation.getSnapshot(id)).messages),
    undefined,
  );
  await Promise.all([
    voice.markVoiceStarted(id, session.id, clientId, true),
    voice.markVoiceStarted(id, session.id, clientId, true),
  ]);
  const question = load().latestQuestion(
    (await conversation.getSnapshot(id)).messages,
  );
  assert.equal(question.question, "Where would you like to start?");
  assert.deepEqual(question.answers, [
    "Help me measure",
    "Explore products",
    "Find my style",
  ]);
  assert.equal(
    await database.toolInvocation.count({ where: { name: "ask_question" } }),
    1,
  );
  await caption(
    session,
    "Hi! I'm Roman.",
    0,
    "assistant",
  );
  let snapshot = await load().conversation.getSnapshot(id);
  assert.deepEqual(
    snapshot.messages.map((message) => message.parts[0].type),
    ["voice_event", "voice", "question"],
  );
  const input = {
    questionId: question.invocationId,
    clientId,
    requestId: randomUUID(),
    answer: "Explore products",
  };
  const saved = await conversation.appendVoiceQuestionAnswer(
    id,
    session.id,
    input,
  );
  assert.equal(saved.created, true);
  assert.equal(saved.question, question.question);
  assert.equal(
    (await conversation.findVoiceQuestionAnswer(id, session.id, input)).created,
    false,
  );
  snapshot = await conversation.getSnapshot(id);
  assert.equal(snapshot.voice.status, "active");
  assert.equal(load().latestQuestion(snapshot.messages), undefined);
  await voice.closeVoiceSession(id, session.id, clientId);
  const next = await startVoice();
  await voice.activateVoiceSession(id, next.id, clientId, "provider-resumed");
  await voice.markVoiceStarted(id, next.id, clientId, true);
  assert.equal(
    await database.toolInvocation.count({ where: { name: "ask_question" } }),
    1,
  );
});

test("unanswered welcome choices stay clickable through a new voice connection", async () => {
  const first = await startVoice();
  await voice.activateVoiceSession(id, first.id, clientId, "provider-first");
  await voice.markVoiceStarted(id, first.id, clientId, true);
  await caption(
    first,
    "Hi! I'm Roman.",
    0,
    "assistant",
  );
  const question = load().latestQuestion(
    (await conversation.getSnapshot(id)).messages,
  );
  await voice.closeVoiceSession(id, first.id, clientId);
  const second = await startVoice();
  await voice.activateVoiceSession(id, second.id, clientId, "provider-second");
  await voice.markVoiceStarted(id, second.id, clientId, true);
  await caption(
    second,
    "How can I help?",
    0,
    "assistant",
  );
  assert.equal(
    load().latestQuestion((await conversation.getSnapshot(id)).messages)
      .invocationId,
    question.invocationId,
  );
  const answer = await conversation.appendVoiceQuestionAnswer(id, second.id, {
    questionId: question.invocationId,
    clientId,
    requestId: randomUUID(),
    answer: "Find my style",
  });
  assert.equal(answer.created, true);
  assert.equal(answer.question, question.question);
  assert.equal(
    await database.toolInvocation.count({ where: { name: "ask_question" } }),
    1,
  );
  assert.equal((await conversation.getSnapshot(id)).voice.status, "active");
});

test("starting voice does not replace an unanswered saved question", async () => {
  const { session, question } = await questionDuringVoice();
  await voice.markVoiceStarted(id, session.id, clientId, true);
  let snapshot = await conversation.getSnapshot(id);
  assert.equal(
    load().latestQuestion(snapshot.messages).invocationId,
    question.invocationId,
  );
  await voice.closeVoiceSession(id, session.id, clientId);
  const next = await startVoice();
  await voice.activateVoiceSession(id, next.id, clientId, "provider-resumed");
  await voice.markVoiceStarted(id, next.id, clientId, true);
  snapshot = await conversation.getSnapshot(id);
  assert.equal(
    load().latestQuestion(snapshot.messages).invocationId,
    question.invocationId,
  );
  assert.equal(
    snapshot.messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "question").length,
    1,
  );
});

for (const previous of [
  "typed request",
  "current customer speech",
  "earlier voice conversation",
]) {
  test(`the welcome menu does not interrupt a ${previous}`, async () => {
    if (previous === "typed request") {
      const turn = await conversation.beginTurn(
        id,
        textInput("Show black blinds"),
      );
      await conversation.finishTurn(id, turn.assistantId, {
        text: "I found these options.",
        status: "complete",
      });
    }
    if (previous === "earlier voice conversation") {
      const earlier = await startVoice();
      await caption(earlier, "Hi! I'm Roman.", 0, "assistant");
      await voice.closeVoiceSession(id, earlier.id, clientId);
    }
    const session = await startVoice();
    await voice.activateVoiceSession(
      id,
      session.id,
      clientId,
      "provider-existing",
    );
    if (previous === "current customer speech")
      await caption(session, "Show black blinds", 0);
    await voice.markVoiceStarted(id, session.id, clientId, true);
    assert.equal(
      load().latestQuestion((await conversation.getSnapshot(id)).messages),
      undefined,
    );
    assert.equal(
      await database.toolInvocation.count({ where: { name: "ask_question" } }),
      0,
    );
  });
}

test("voice lifecycle entries survive reload and End without answering a question or entering model history", async () => {
  const { session, question } = await questionDuringVoice();
  const history = await conversation.getModelHistory(id);
  await voice.markVoiceStarted(id, session.id, clientId);
  await voice.closeVoiceSession(id, session.id, clientId);
  let snapshot = await conversation.getSnapshot(id);
  assert.equal(
    load().latestQuestion(snapshot.messages).invocationId,
    question.invocationId,
  );
  assert.deepEqual(await conversation.getModelHistory(id), history);
  assert.deepEqual(
    snapshot.messages
      .filter((row) => row.parts[0]?.type === "voice_event")
      .map((row) => row.parts[0].event),
    ["started", "ended"],
  );
  const second = await startVoice();
  await voice.activateVoiceSession(id, second.id, clientId, "provider-second");
  await voice.markVoiceStarted(id, second.id, clientId);
  await caption(second, "Ready for another room", 0);
  const ended = await conversation.endConversation(id);
  assert.equal(ended.messages.at(-1).parts[0].event, "ended");
  assert.deepEqual(
    ended.messages
      .filter((row) => row.parts[0]?.type === "voice_event")
      .map((row) => row.parts[0].event),
    ["started", "ended", "started", "ended"],
  );
  clock++;
  snapshot = await load().conversation.getSnapshot(id);
  assert.deepEqual(snapshot, ended);
  assert.deepEqual(await conversation.endConversation(id), ended);
  assert.equal(await database.voiceTranscript.count(), 2);
});

test("late browser readiness places start before same-call captions without splitting or rewriting speech", async () => {
  const session = await startVoice();
  await voice.activateVoiceSession(
    id,
    session.id,
    clientId,
    "provider-ready-late",
  );
  const first = await caption(session, "Good", 0, "assistant");
  await voice.markVoiceStarted(id, session.id, clientId);
  await caption(session, " morning", 100, "assistant");
  await voice.closeVoiceSession(id, session.id, clientId);
  const snapshot = await conversation.getSnapshot(id);
  assert.deepEqual(
    snapshot.messages.map((row) => row.parts[0].type),
    ["voice_event", "voice", "voice_event"],
  );
  assert.equal(snapshot.messages[1].id, first.id);
  assert.equal(snapshot.messages[1].parts[0].text, "Good morning");
  const raw = await database.voiceTranscript.findMany({
    orderBy: { sequence: "asc" },
  });
  assert.deepEqual(
    raw.map((row) => ({ text: row.text, sequence: row.sequence })),
    [
      { text: "Good", sequence: 0 },
      { text: " morning", sequence: 2 },
    ],
  );
  assert.deepEqual(await conversation.getModelHistory(id), [
    { role: "assistant", text: "Good morning", sequence: 0, endSequence: 2 },
  ]);
});

test("voice events require the exact typed contract and cannot masquerade as customer messages", async () => {
  const part = {
    type: "voice_event",
    version: 1,
    voiceId: randomUUID(),
    event: "started",
  };
  const { parseVoiceEventPart } = load();
  for (const event of ["started", "ended", "disconnected"])
    assert.deepEqual(parseVoiceEventPart({ ...part, event }), {
      ...part,
      event,
    });
  for (const invalid of [
    null,
    { ...part, version: 2 },
    { ...part, event: "connecting" },
    { ...part, voiceId: "provider-secret" },
    { ...part, extra: "hidden" },
  ])
    assert.throws(() => parseVoiceEventPart(invalid), /Invalid voice event/);
  await database.conversationMessage.create({
    data: {
      id: randomUUID(),
      conversationId: id,
      requestId: randomUUID(),
      sequence: 0,
      role: "user",
      status: "complete",
      partsJson: JSON.stringify([part]),
    },
  });
  await assert.rejects(
    conversation.getSnapshot(id),
    /Invalid stored conversation part/,
  );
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

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { setImmediate } from "node:timers";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `export * from './admin/voice/service.server';
    export { latestQuestion } from './shared/questions';
    export { ConversationError, QuotaError, ServiceUnavailableError } from './admin/conversations/errors.server';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [
    {
      name: "voice-boundaries",
      setup(build) {
        build.onResolve(
          {
            filter:
              /commands\.server$|repository\.server$|reservation\.server$|provider\.server$|runner\.server$|^node:timers\/promises$/,
          },
          (args) => ({ path: args.path, namespace: "stub" }),
        );
        build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
          let contents;
          if (args.path === "node:timers/promises")
            contents = `export const setTimeout = (...args) => mock.delay(...args);`;
          else if (args.path.endsWith("provider.server"))
            contents = `export const createVoiceProvider = (...args) => mock.createProvider(...args);
              export const VoiceProviderError = mock.VoiceProviderError;`;
          else if (args.path.endsWith("commands.server"))
            contents = `export const dispatchVoiceControl = (...args) => mock.dispatchControl(...args);
              export const runVoiceControls = (...args) => mock.runControls(...args);`;
          else if (args.path.endsWith("runner.server"))
            contents = `export const cancelVoiceDelegation = (...args) => mock.cancelDelegation(...args);
        export const runVoiceDelegation = (...args) => mock.delegate(...args);`;
          else if (args.path.includes("conversations"))
            contents = `export const failPending = async () => {};
            export const getVoiceStartupContext = (...args) => mock.context(...args);
            export const findVoiceQuestionAnswer = (...args) => mock.findAnswer(...args);
            export const appendVoiceQuestionAnswer = (...args) => mock.saveAnswer(...args);`;
          else if (args.path.endsWith("reservation.server"))
            contents = `export const settleProviderSpend = (...args) => mock.settleSpend(...args);
              export const releaseUnsentProviderSpend = (...args) => mock.releaseSpend(...args);`;
          else if (args.path.includes("quota"))
            contents = `export const enforceTurnQuota = (...args) => mock.speechQuota?.(...args);`;
          else if (args.path.includes("usage"))
            contents = `export const recordVoiceUsage = (...args) => mock.usage(...args);`;
          else
            contents = `export const VOICE_CAPACITY = 50;
        export const voiceOwnerId = mock.ownerId;
        export const reserveVoiceProviderSpend = (...args) => mock.reserveSpend(...args);
        export const reserveVoiceSession = (...args) => mock.reserve(...args);
        export const activateVoiceSession = (...args) => mock.activate(...args);
        export const markVoiceStarted = (...args) => mock.markStarted(...args);
        export const appendVoiceTranscript = (...args) => mock.caption(...args);
        export const cancelVoiceSession = (...args) => mock.cancel(...args);
        export const closeVoiceSession = (...args) => mock.close(...args);
        export const getVoiceState = (...args) => mock.state(...args);
        export const heartbeatVoiceSession = (...args) => mock.heartbeat(...args);`;
          return { contents };
        });
      },
    },
  ],
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup(fleet = { rows: new Map(), controls: [] }) {
  const { rows, controls } = fleet;
  const captionSequences = new Map();
  const providers = [];
  const logs = [];
  const timings = [];
  const order = [];
  const timers = new Set();
  const answerReceipts = new Map();
  let nextMessageSequence = 0;
  const calls = {
    reserve: [],
    activate: [],
    started: [],
    caption: [],
    cancel: [],
    close: [],
    delegate: [],
    cancelDelegation: [],
    heartbeat: [],
    usage: [],
    reserveSpend: [],
    settleSpend: [],
    releaseSpend: [],
    answer: [],
  };
  let api;
  const mock = {
    ownerId: randomUUID(),
    dispatchControl: async (conversationId, voiceId, clientId, command) => {
      const row = rows.get(voiceId);
      if (!row || row.conversationId !== conversationId || row.clientId !== clientId)
        throw new api.ConversationError(404, "This voice session could not be found.");
      if (!["active", "starting"].includes(row.status) || row.leaseExpiresAt <= new Date(mock.now ?? Date.now()))
        throw new api.ConversationError(409, "Voice disconnected. Start voice again to reconnect.");
      const receipt = deferred();
      controls.push({ ownerId: row.ownerId, args: [conversationId, voiceId, clientId, command], receipt });
      try {
        return await receipt.promise;
      } catch (error) {
        throw new api.ConversationError(error.status ?? 503, error.message);
      }
    },
    runControls: async (ownerId, handle) => {
      for (const control of [...controls]) {
        if (control.ownerId !== ownerId) continue;
        controls.splice(controls.indexOf(control), 1);
        handle(...control.args).then(control.receipt.resolve, control.receipt.reject);
      }
    },
    VoiceProviderError: class extends Error {
      constructor(code, unbilled = code === "rate_limited") {
        super(code);
        this.code = code;
        this.unbilled = unbilled;
      }
    },
    beforeReserve: undefined,
    reserveSpend: async (...args) => {
      calls.reserveSpend.push(args);
      await mock.beforeReserveSpend?.(...args);
    },
    settleSpend: async (id) => {
      calls.settleSpend.push(id);
      order.push("spend-settled");
    },
    releaseSpend: async (id) => {
      calls.releaseSpend.push(id);
    },
    usage: async (...args) => {
      await mock.beforeUsage?.(...args);
      calls.usage.push(plain(args));
      order.push("usage-saved");
    },
    beforeCreate: undefined,
    beforeCaption: undefined,
    onProviderClose: undefined,
    onDelegate: undefined,
    onCancelDelegation: undefined,
    delay: async (ms, _value, options) => {
      options.signal.throwIfAborted();
      await mock.onDelay?.(ms, options);
    },
    reserve: async (conversationId, input) => {
      calls.reserve.push([conversationId, input]);
      await mock.beforeReserve?.();
      const previous = rows.get(input.voiceId);
      if (previous) return { session: previous, created: false };
      const live = [...rows.values()].filter(row => ["starting", "active"].includes(row.status) && row.leaseExpiresAt > new Date());
      if (live.some(row => row.conversationId === conversationId)) throw new api.ConversationError(409, "Voice is already active in this chat.");
      if (live.length >= 50) throw new api.ConversationError(429, "Roman is helping other customers. Try voice again shortly.");
      const session = {
        id: input.voiceId,
        conversationId,
        clientId: input.clientId,
        ownerId: mock.ownerId,
        status: "starting",
        providerId: null,
        leaseExpiresAt: new Date(Date.now() + 45000),
      };
      rows.set(session.id, session);
      return { session, created: true };
    },
    history: async () => [{ role: "user", text: "My earlier typed message" }],
    snapshot: async () => ({ messages: [] }),
    context: async (...args) => {
      const { messages } = await mock.snapshot(...args);
      return {
        history: await mock.history(...args),
        pendingQuestion: api.latestQuestion(messages),
        lastPage: messages
          .flatMap((message) => message.parts)
          .filter(
            (part) => part.type === "page_view" || part.type === "navigation",
          )
          .at(-1)?.path,
      };
    },
    findAnswer: async (conversationId, voiceId, input) => {
      const previous = answerReceipts.get(input.requestId);
      if (!previous) return null;
      if (
        previous.voiceId !== voiceId ||
        previous.conversationId !== conversationId ||
        JSON.stringify(previous.input) !== JSON.stringify(input)
      )
        throw new api.ConversationError(400, "Answer conflict");
      return previous.receipt;
    },
    saveAnswer: async (conversationId, voiceId, input) => {
      await mock.beforeAnswerSave?.();
      const receipt = {
        created: true,
        messageId: input.requestId,
        sequence: nextMessageSequence++,
        question: mock.question ?? "Which room?",
        answer: input.answer,
        ...(mock.measurement ? { measurement: mock.measurement } : {}),
        ...("text" in input
          ? { customerText: input.text, answer: input.text, question: "" }
          : {}),
        ...("carouselId" in input
          ? {
              productChoice: {
                carouselId: input.carouselId,
                productId: input.productId,
                title: input.title,
                productPath: input.productPath,
              },
            }
          : {}),
      };
      answerReceipts.set(input.requestId, {
        conversationId,
        voiceId,
        input,
        receipt,
      });
      calls.answer.push([conversationId, voiceId, input]);
      order.push("answer-saved");
      return receipt;
    },
    createProvider: async (options) => {
      const record = {
        options,
        closed: false,
        closeCount: 0,
        openingCount: 0,
        commentaries: [],
        progress: [],
        thoughts: [],
        inputs: [],
        replies: [],
      };
      const provider = {
        providerId: "live_test",
        sdp: "v=0\r\nanswer",
        startupTimings: { createMs: 700, sidebandMs: 80 },
        beginConversation: async () => {
          order.push("opening-sent");
          record.openingCount++;
          await mock.onOpening?.(record);
        },
        close: async () => {
          order.push("provider-close");
          record.closeCount++;
          await mock.onProviderClose?.(record);
          record.closed = true;
        },
        appendCommentary: async (...args) => {
          record.commentaries.push(args);
          order.push("commentary-sent");
        },
        appendProgress: async (...args) => {
          record.progress.push(args);
          order.push("progress-sent");
          await mock.onProgress?.(...args);
        },
        appendThinking: async (...args) => {
          record.thoughts.push(args);
          order.push("thinking-sent");
          await mock.onThinking?.(...args);
        },
        appendCustomerInput: async (text) => {
          record.inputs.push(text);
          order.push("input-sent");
          await mock.onCustomerInput?.(text);
        },
        appendReply: async (text) => {
          record.replies.push(text);
          order.push("reply-sent");
          await mock.onReply?.(text);
        },
      };
      record.provider = provider;
      providers.push(record);
      await mock.beforeCreate?.(options);
      return provider;
    },
    activate: async (conversationId, voiceId, clientId, providerId) => {
      calls.activate.push([conversationId, voiceId, clientId, providerId]);
      await mock.beforeActivate?.();
      const row = rows.get(voiceId);
      if (row.status !== "starting")
        throw new api.ConversationError(409, "Closed");
      row.status = "active";
      row.providerId = providerId;
      return row;
    },
    markStarted: async (...args) => {
      await mock.beforeStarted?.(...args);
      calls.started.push(args);
      order.push("start-saved");
    },
    caption: async (...args) => {
      await mock.beforeCaption?.(...args);
      const row = rows.get(args[1]);
      if (!["starting", "active"].includes(row.status))
        throw new api.ConversationError(409, "Closed");
      calls.caption.push(args);
      order.push("caption-saved");
      const key = `${args[1]}:${args[2].providerEventId}`;
      if (!captionSequences.has(key))
        captionSequences.set(key, nextMessageSequence++);
      return { sequence: captionSequences.get(key) };
    },
    cancel: async (
      conversationId,
      voiceId,
      clientId,
      outcome = { status: "closed" },
      preserveLive = false,
    ) => {
      calls.cancel.push([conversationId, voiceId, clientId]);
      order.push("cancel-persisted");
      const row = rows.get(voiceId) ?? {
        id: voiceId,
        conversationId,
        clientId,
      };
      if (row.conversationId !== conversationId || row.clientId !== clientId)
        throw new api.ConversationError(404, "Not owned");
      if (preserveLive && ["starting", "active"].includes(row.status)) return row;
      if (!["closed", "failed"].includes(row.status))
        Object.assign(row, outcome);
      rows.set(voiceId, row);
      return row;
    },
    close: async (conversationId, voiceId, clientId, outcome) => {
      calls.close.push([conversationId, voiceId, clientId, outcome]);
      order.push("failure-persisted");
      const row = rows.get(voiceId);
      if (row.conversationId !== conversationId || row.clientId !== clientId)
        throw new api.ConversationError(404, "Not owned");
      if (!["closed", "failed"].includes(row.status))
        Object.assign(row, outcome);
      return row;
    },
    state: async (conversationId) =>
      [...rows.values()].findLast((row) => row.conversationId === conversationId) ??
      null,
    heartbeat: async (conversationId, voiceId, clientId) => {
      calls.heartbeat.push([conversationId, voiceId, clientId]);
      await mock.beforeHeartbeat?.();
      const row = rows.get(voiceId);
      if (mock.heartbeatError) throw mock.heartbeatError;
      row.leaseExpiresAt = new Date(Date.now() + 45000);
      return row;
    },
    delegate: async (...args) => {
      calls.delegate.push(args);
      order.push("delegate-started");
      return mock.onDelegate
        ? mock.onDelegate(...args)
        : { text: "Here is a verified product result." };
    },
    cancelDelegation: async (...args) => {
      calls.cancelDelegation.push(args);
      order.push("delegate-cancelled");
      await mock.onCancelDelegation?.(...args);
    },
  };
  const module = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require,
    mock,
    Date: class extends Date {
      static now() {
        return mock.now ?? Date.now();
      }
    },
    URL,
    AbortController,
    AbortSignal,
    Buffer,
    Set,
    Map,
    Promise,
    setTimeout: (callback, ms) => {
      const timer = { callback, ms, unref() {} };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
    console: {
      error: (...args) => logs.push(args),
      warn: (...args) => logs.push(args),
      debug: (...args) => timings.push(args),
    },
  });
  api = module.exports;
  const conversationId = randomUUID();
  const input = {
    requestId: randomUUID(),
    clientId: randomUUID(),
    sdp: "v=0\r\noffer",
  };
  return {
    api,
    mock,
    calls,
    rows,
    providers,
    logs,
    timings,
    order,
    timers,
    conversationId,
    input,
    start: () => api.startVoice(conversationId, input),
    ready: () =>
      api.readyVoice(conversationId, input.requestId, input.clientId),
    stop: () => api.stopVoice(conversationId, input.requestId, input.clientId),
    emit: (event) => providers[0].options.onEvent(event),
  };
}
function transcript(overrides = {}) {
  return {
    type: "transcript",
    eventId: "event_1",
    role: "user",
    text: "blackout",
    startMs: 0.25,
    endMs: 100.75,
    ...overrides,
  };
}

test("another service routes duplicate starts and shopper controls to the single provider owner", async () => {
  const fleet = { rows: new Map(), controls: [] };
  const owner = setup(fleet);
  const peer = setup(fleet);
  const { conversationId, input } = owner;
  const voiceId = input.requestId;
  async function deliver(operation) {
    const result = operation();
    await flush();
    assert.equal(fleet.controls.length, 1, "Peer queued one command for the owner");
    const poll = [...owner.timers].find(timer => timer.ms === 250);
    assert.ok(poll, "Owner scheduled its control poll");
    owner.timers.delete(poll);
    await poll.callback();
    return result;
  }
  const first = await owner.start();
  const duplicate = await deliver(() => peer.api.startVoice(conversationId, input));
  assert.deepEqual(plain(duplicate), plain(first));
  assert.equal(peer.providers.length, 0);
  assert.equal(owner.providers.length, 1);
  await assert.rejects(deliver(() => peer.api.startVoice(conversationId, { ...input, sdp: "different offer" })), { status: 409 });
  assert.equal(fleet.rows.get(voiceId).status, "active");

  owner.emit({ type: "started", eventId: "remote-ready" });
  const deadline = await deliver(() => peer.api.readyVoice(conversationId, voiceId, input.clientId));
  assert.ok(Number.isFinite(Date.parse(deadline)));
  await flush();
  assert.equal(owner.providers[0].openingCount, 1);
  assert.equal(await deliver(() => peer.api.heartbeatVoice(conversationId, voiceId, input.clientId)), deadline);
  assert.equal(owner.calls.heartbeat.length, 1);
  assert.equal(peer.calls.heartbeat.length, 0);
  owner.mock.now = Date.now() + 1_000;
  const renewed = await deliver(() => peer.api.noteVoiceMediaActivity(conversationId, voiceId, input.clientId));
  assert.ok(Date.parse(renewed) > Date.parse(deadline));
  const selection = { clientId: input.clientId, requestId: randomUUID(), text: "Help me measure." };
  await deliver(() => peer.api.answerVoiceQuestion(conversationId, voiceId, selection));
  await flush();
  assert.deepEqual(owner.providers[0].inputs, [selection.text]);
  assert.equal(owner.calls.delegate.length, 1);
  const page = { requestId: randomUUID(), title: "Roller blinds", path: "/collections/roller-blinds" };
  await deliver(() => peer.api.noteVoicePageView(conversationId, page));
  await flush();
  assert.match(JSON.stringify(owner.providers[0].thoughts), /roller-blinds/);

  await deliver(() => peer.api.stopVoice(conversationId, voiceId, input.clientId));
  assert.equal(owner.providers[0].closeCount, 1);
  assert.equal(fleet.rows.get(voiceId).status, "closed");
  await assert.rejects(peer.api.heartbeatVoice(conversationId, voiceId, input.clientId), { status: 409 });

  input.requestId = randomUUID();
  await owner.start();
  await deliver(() => peer.api.stopConversationVoice(conversationId));
  assert.equal(owner.providers[1].closeCount, 1);
  assert.equal(fleet.rows.get(input.requestId).status, "closed");
  assert.equal(peer.providers.length, 0);
});

test("a peer rejects an expired remote owner without creating a second provider", async () => {
  const fleet = { rows: new Map(), controls: [] };
  const owner = setup(fleet);
  const peer = setup(fleet);
  await owner.start();
  const { conversationId, input } = owner;
  fleet.rows.get(input.requestId).leaseExpiresAt = new Date(0);
  await assert.rejects(peer.api.heartbeatVoice(conversationId, input.requestId, input.clientId), { status: 409 });
  await assert.rejects(peer.api.startVoice(conversationId, input), { status: 409 });
  assert.equal(peer.providers.length, 0);
  assert.equal(fleet.controls.length, 0);
  await owner.stop();
});

test("a node with 50 pending reservations returns a remote retry's original SDP and rejects fresh starts", async (t) => {
  const fleet = { rows: new Map(), controls: [] };
  const owner = setup(fleet);
  const peer = setup(fleet);
  const first = await owner.start();
  const gate = deferred();
  peer.mock.beforeReserve = () => gate.promise;
  const starts = Promise.allSettled(Array.from({ length: 50 }, () =>
    peer.api.startVoice(randomUUID(), { ...peer.input, requestId: randomUUID() }),
  ));
  t.after(async () => {
    gate.reject(new Error("End pending fixture reservations"));
    await starts;
    await owner.stop();
  });
  await flush();
  assert.equal(peer.calls.reserve.length, 50);
  assert.equal(fleet.rows.size, 1);

  await assert.rejects(peer.api.startVoice(randomUUID(), peer.input), { status: 429 });
  const retry = peer.api.startVoice(owner.conversationId, owner.input);
  await flush();
  assert.equal(fleet.controls.length, 1);
  const poll = [...owner.timers].find(timer => timer.ms === 250);
  assert.ok(poll);
  owner.timers.delete(poll);
  await poll.callback();
  assert.deepEqual(plain(await retry), plain(first));
  assert.equal(peer.calls.reserve.length, 50);
  assert.equal(peer.providers.length, 0);
  assert.equal(owner.providers.length, 1);
});

test("50 calls across two services exhaust shared admission until an owner releases its call", async () => {
  const fleet = { rows: new Map(), controls: [] };
  const nodes = [setup(fleet), setup(fleet)];
  const calls = Array.from({ length: 51 }, (_, index) => ({
    node: nodes[index % nodes.length],
    conversationId: randomUUID(),
    input: { requestId: randomUUID(), clientId: randomUUID(), sdp: "v=0\r\nshared capacity" },
  }));
  const start = ({ node, conversationId, input }) => node.api.startVoice(conversationId, input);
  const stop = ({ node, conversationId, input }) => node.api.stopVoice(conversationId, input.requestId, input.clientId);
  await Promise.all(calls.slice(0, 50).map(start));
  await assert.rejects(start(calls[50]), { status: 429 });
  assert.deepEqual(nodes.map(node => node.providers.length), [25, 25]);
  await stop(calls[1]);
  await start(calls[50]);
  assert.equal(nodes[0].providers.length, 26);
  await Promise.all(calls.filter((_, i) => i !== 1).map(stop));
  assert.ok(nodes.every(node => node.timers.size === 0));
});

test("a spend denial before reservation does not create a provider connection", async () => {
  const state = setup();
  const error = new state.api.QuotaError("hard_spend");
  state.mock.beforeReserve = () => { throw error; };
  await assert.rejects(state.start(), { status: 429, message: error.message });
  assert.equal(state.providers.length, 0);
  assert.equal(state.rows.size, 0);
});

test("a spending limit during voice closes the provider, settles usage and disables reconnection", async () => {
  for (const operation of ["opening", "heartbeat", "answer", "speech"]) {
    const state = setup();
    const error = new state.api.QuotaError("session_spend");
    const deny = () => { throw error; };
    state.mock.onProviderClose = ({ options }) => options.onEvent({
      type: "closed", reason: "close_requested", confirmed: true,
      usage: { model: "gpt-live-1.1", seconds: 3 },
    });
    if (operation === "opening") state.mock.beforeStarted = deny;
    const input = await answerableVoice(state);
    if (operation === "heartbeat") {
      state.mock.beforeHeartbeat = deny;
      await assert.rejects(state.api.heartbeatVoice(state.conversationId, state.input.requestId, input.clientId), { status: 429, message: error.message });
    } else if (operation === "answer") {
      state.mock.beforeAnswerSave = deny;
      await assert.rejects(state.api.answerVoiceQuestion(state.conversationId, state.input.requestId, input), { status: 429, message: error.message });
    } else if (operation === "speech") {
      state.mock.speechQuota = deny;
      state.emit(transcript());
    }
    await flush();
    const row = state.rows.get(state.input.requestId);
    assert.equal(row.error, error.message);
    assert.equal(row.closeReason, "policy");
    assert.equal(state.calls.usage.length, 1);
    assert.equal(state.calls.delegate.length, 0);
    assert.equal(state.calls.answer.length, 0);
    if (operation === "speech") assert.equal(state.calls.caption.length, 1);
    assert.equal(state.providers[0].closeCount, 1);
    if (operation === "opening") assert.equal(state.providers[0].openingCount, 0);
  }
});

test("voice stays connected when its delegated text advisor is suspended", async () => {
  const state = setup();
  state.mock.onDelegate = async () => { throw new state.api.ServiceUnavailableError(); };
  await state.start();
  state.ready();
  state.emit(transcript());
  await flush();
  state.emit({ type: "delegation", delegationId: "item_1" });
  await flush();
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.calls.close.length, 0);
  assert.equal(state.providers[0].closeCount, 0);
  assert.match(JSON.stringify(state.providers[0].commentaries), /cannot check products or instructions right now/);
  await state.stop();
});

test("voice starts once per exact owner, voice and SDP, resuming duplicate HTTP requests safely", async () => {
  const state = setup();
  const createGate = deferred();
  state.mock.beforeCreate = () => createGate.promise;
  const first = state.start();
  const second = state.start();
  await flush();
  assert.equal(state.calls.reserve.length, 1);
  assert.equal(state.providers.length, 1);
  assert.equal(state.providers[0].options.voice, "marin");
  await assert.rejects(
    state.api.startVoice(state.conversationId, {
      ...state.input,
      voice: "gleam",
    }),
    { status: 409 },
  );
  await assert.rejects(
    state.api.startVoice(state.conversationId, {
      ...state.input,
      sdp: "different",
    }),
    { status: 409 },
  );
  await assert.rejects(
    state.api.startVoice(state.conversationId, {
      ...state.input,
      clientId: randomUUID(),
    }),
    { status: 409 },
  );
  createGate.resolve();
  assert.deepEqual(plain(await first), {
    voiceId: state.input.requestId,
    sdp: "v=0\r\nanswer",
  });
  assert.deepEqual(await second, await first);
  assert.deepEqual(plain(state.providers[0].options.history), [
    { role: "user", text: "My earlier typed message" },
  ]);
  assert.equal(state.calls.activate.length, 1);
  await state.stop();
  assert.equal(state.providers[0].closeCount, 1);
  assert.equal(state.timers.size, 0);
});

test("voice returns SDP before readiness and opens once after both transports are ready", async () => {
  const state = setup();
  const answer = await state.start();
  assert.equal(answer.sdp, "v=0\r\nanswer");
  assert.equal(state.calls.started.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  state.emit({ type: "started", eventId: "started_1" });
  state.emit({ type: "started", eventId: "started_1" });
  state.emit({ type: "started", eventId: "started_2" });
  assert.equal(state.providers[0].openingCount, 0);
  state.ready();
  state.ready();
  await state.start();
  await flush();
  assert.equal(state.providers[0].openingCount, 1);
  assert.deepEqual(state.calls.started, [
    [state.conversationId, state.input.requestId, state.input.clientId, true],
  ]);
  assert.ok(
    state.order.indexOf("start-saved") < state.order.indexOf("opening-sent"),
  );
  assert.equal(state.calls.delegate.length, 0);
  assert.equal(state.calls.caption.length, 0);
  assert.equal(state.timings.length, 1);
  const [timingLabel, timing] = state.timings[0];
  assert.match(timingLabel, /Voice server startup timings/);
  assert.deepEqual(Object.keys(timing).sort(), [
    "activate",
    "context",
    "createMs",
    "reserve",
    "sidebandMs",
    "total",
  ]);
  assert.equal(timing.createMs, 700);
  assert.equal(timing.sidebandMs, 80);
  assert.ok(
    Object.values(timing).every(
      (value) => typeof value === "number" && value >= 0,
    ),
  );
  await state.stop();
});

test("first voice after a text product-and-sample journey does not revive its answered welcome", async () => {
  const state = setup();
  const path = "/products/synthetic-racing-green-roller-blind";
  const welcome = {
    type: "question",
    version: 1,
    invocationId: randomUUID(),
    question: "How can I help?",
    answers: ["Help me measure", "Explore products", "Find my style"],
  };
  const history = [
    {
      role: "user",
      source: "roman_question",
      text:
        "Roman question: " +
        JSON.stringify({
          question: welcome.question,
          answers: welcome.answers,
        }),
    },
    {
      role: "user",
      text: "I would like the Racing Green roller. Please open it.",
    },
    {
      role: "user",
      text: `Storefront history: ${JSON.stringify([{ type: "navigation", path, title: "Racing Green Roller Blind" }])}`,
    },
    { role: "user", text: "Yes, add its free sample." },
    { role: "assistant", text: "The Racing Green sample is in your basket." },
    {
      role: "user",
      text: `Storefront action: ${JSON.stringify({ name: "add_sample_to_cart", arguments: { productPath: path }, outcome: { status: "added", message: "Sample added." } })}`,
    },
  ];
  state.mock.history = async () => history;
  state.mock.snapshot = async () => ({
    messages: [
      { role: "assistant", status: "complete", parts: [welcome] },
      {
        role: "user",
        status: "complete",
        parts: [{ type: "text", text: history[1].text }],
      },
      {
        role: "context",
        status: "complete",
        parts: [
          { type: "navigation", path, title: "Racing Green Roller Blind" },
        ],
      },
      {
        role: "user",
        status: "complete",
        parts: [{ type: "text", text: history[3].text }],
      },
      {
        role: "assistant",
        status: "complete",
        parts: [{ type: "text", text: history[4].text }],
      },
    ],
  });
  await state.start();
  assert.equal(state.providers[0].options.pendingQuestion, undefined);
  assert.deepEqual(plain(state.providers[0].options.history), history);
  state.ready();
  state.emit({ type: "started" });
  await flush();
  assert.equal(state.providers[0].openingCount, 1);
  state.emit({ type: "delegation", delegationId: "invented_welcome_resume" });
  await flush();
  assert.equal(
    state.calls.delegate.length,
    0,
    "Historical choices grant no startup work",
  );
  await state.stop();
});

test("a customer caption received before the queued readiness write suppresses welcome choices", async () => {
  const state = setup();
  await state.start();
  state.emit({ type: "started", eventId: "started" });
  state.ready();
  // The event has arrived, but its queued database write has not yet run.
  state.emit(transcript());
  await flush();
  assert.deepEqual(state.calls.started, [
    [state.conversationId, state.input.requestId, state.input.clientId, false],
  ]);
  assert.equal(state.calls.delegate.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  await state.stop();
});

test("browser readiness waits for native startup and cannot target a foreign or closed connection", async () => {
  const state = setup();
  state.input.voice = "cedar";
  await assert.rejects(state.ready(), { status: 404 });
  await state.start();
  assert.equal(state.providers[0].options.voice, "cedar");
  for (const [conversationId, voiceId, clientId, status] of [
    [randomUUID(), state.input.requestId, state.input.clientId, 404],
    [state.conversationId, randomUUID(), state.input.clientId, 404],
    [state.conversationId, state.input.requestId, randomUUID(), 409],
  ]) {
    await assert.rejects(
      async () => state.api.readyVoice(conversationId, voiceId, clientId),
      { status },
    );
  }
  state.ready();
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.calls.started.length, 0);
  state.emit({ type: "started", eventId: "late_native_start" });
  await flush();
  assert.equal(state.providers[0].openingCount, 1);
  await state.stop();
  await assert.rejects(state.ready(), { status: 409 });
  assert.equal(state.providers[0].openingCount, 1);
});

test("stop drains final trusted usage before closing the durable voice session", async () => {
  const state = setup();
  const gate = deferred();
  const usage = {
    model: "gpt-live-1.1",
    seconds: 60,
    activeSeconds: 40,
    pausedSeconds: 20,
  };
  state.mock.beforeUsage = () => gate.promise;
  state.mock.onProviderClose = async (record) =>
    record.options.onEvent({
      type: "closed",
      reason: "close_requested",
      confirmed: true,
      usage,
    });
  await state.start();
  const stopped = state.stop();
  await flush();
  assert.equal(state.calls.cancel.length, 0);
  assert.equal(state.calls.settleSpend.length, 0);
  gate.resolve();
  await stopped;
  assert.deepEqual(state.calls.usage, [
    [
      state.conversationId,
      state.input.requestId,
      usage,
    ],
  ]);
  assert.ok(
    state.order.indexOf("usage-saved") <
      state.order.indexOf("cancel-persisted"),
  );
  assert.deepEqual(state.calls.settleSpend, [state.input.requestId]);
  assert.ok(state.order.indexOf("usage-saved") < state.order.indexOf("spend-settled"));
});

test("an early native started event waits for provider creation and activation without blocking SDP on the opening", async () => {
  const state = setup();
  const createGate = deferred();
  const activateGate = deferred();
  const openingGate = deferred();
  state.mock.beforeCreate = async (options) => {
    options.onEvent({ type: "started", eventId: "early_started" });
    await createGate.promise;
  };
  state.mock.beforeActivate = () => activateGate.promise;
  state.mock.onOpening = () => openingGate.promise;
  const started = state.start();
  await flush();
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.calls.started.length, 0);
  createGate.resolve();
  await flush();
  assert.equal(state.calls.activate.length, 1);
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.calls.started.length, 0);
  activateGate.resolve();
  assert.equal((await started).sdp, "v=0\r\nanswer");
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.calls.started.length, 0);
  state.ready();
  await flush();
  assert.equal(state.providers[0].openingCount, 1);
  openingGate.resolve();
  await state.stop();
});

test("a cancelled connection never opens even when native readiness arrives during activation or after stop", async () => {
  const state = setup();
  const gate = deferred();
  state.mock.beforeActivate = () => gate.promise;
  const starting = state.start().catch((error) => error);
  await flush();
  state.emit({ type: "started", eventId: "started_before_stop" });
  const stopped = state.stop();
  gate.resolve();
  await stopped;
  assert.equal((await starting).status, 503);
  state.emit({ type: "started", eventId: "started_after_stop" });
  await flush();
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.calls.started.length, 0);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
});

test("voice persists readiness before opening without blocking caption writes on its acknowledgement", async () => {
  const state = setup();
  const saved = deferred();
  const opening = deferred();
  state.mock.beforeStarted = () => saved.promise;
  state.mock.onOpening = () => opening.promise;
  await state.start();
  state.emit({ type: "started", eventId: "native_started" });
  state.ready();
  state.ready();
  await flush();
  assert.equal(state.calls.started.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  saved.resolve();
  await flush();
  assert.equal(state.calls.started.length, 1);
  assert.equal(state.providers[0].openingCount, 1);
  state.emit(transcript());
  await flush();
  assert.equal(state.calls.caption.length, 1);
  opening.resolve();
  await state.stop();
});

test("stop before the queued readiness write skips the start event and opening", async () => {
  const state = setup();
  const caption = deferred();
  state.mock.beforeCaption = () => caption.promise;
  await state.start();
  state.emit(transcript());
  await flush();
  state.emit({ type: "started", eventId: "native_started" });
  state.ready();
  const stopped = state.stop();
  await flush();
  assert.equal(state.calls.cancel.length, 0);
  caption.resolve();
  await stopped;
  assert.equal(state.calls.caption.length, 1);
  assert.equal(state.calls.started.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
});

test("stop drains an in-flight readiness write before durable close without sending a late opening", async () => {
  const state = setup();
  const saved = deferred();
  state.mock.beforeStarted = () => saved.promise;
  await state.start();
  state.emit({ type: "started", eventId: "native_started" });
  state.ready();
  await flush();
  const stopped = state.stop();
  await flush();
  assert.equal(state.calls.cancel.length, 0);
  saved.resolve();
  await stopped;
  assert.equal(state.calls.started.length, 1);
  assert.equal(state.providers[0].openingCount, 0);
  assert.ok(
    state.order.indexOf("start-saved") <
      state.order.indexOf("cancel-persisted"),
  );
  assert.deepEqual(state.logs, []);
});

test("readiness persistence failures close once without speaking or leaking the error", async () => {
  const state = setup();
  state.mock.beforeStarted = async () => {
    throw new Error("private persistence payload");
  };
  await state.start();
  state.emit({ type: "started", eventId: "native_started" });
  state.ready();
  state.ready();
  await flush();
  assert.equal(state.calls.started.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.providers[0].closeCount, 1);
  assert.equal(state.calls.close.length, 1);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.match(
    state.rows.get(state.input.requestId).error,
    /conversation event could not be saved/,
  );
  assert.match(JSON.stringify(state.logs), /start_persistence_failed/);
  assert.ok(
    !JSON.stringify(state.logs).includes("private persistence payload"),
  );
  assert.equal(state.calls.caption.length, 0);
  assert.equal(state.calls.delegate.length, 0);
});

test("opening failures close voice categorically without fabricating a greeting or invoking Terra", async () => {
  const state = setup();
  state.mock.onOpening = async () => {
    throw new Error("private opening payload");
  };
  await state.start();
  state.ready();
  state.emit({ type: "started", eventId: "started_1" });
  await flush();
  assert.equal(state.providers[0].openingCount, 1);
  assert.equal(state.providers[0].closed, true);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.match(
    state.rows.get(state.input.requestId).error,
    /could not begin speaking/,
  );
  assert.equal(state.calls.delegate.length, 0);
  assert.equal(state.calls.caption.length, 0);
  assert.ok(!JSON.stringify(state.logs).includes("private opening payload"));
});

test("stopping during opening suppresses its late rejection and preserves the closed outcome", async () => {
  const state = setup();
  const gate = deferred();
  state.mock.onOpening = () => gate.promise;
  await state.start();
  state.ready();
  state.emit({ type: "started", eventId: "started_1" });
  await flush();
  assert.equal(state.providers[0].openingCount, 1);
  await state.stop();
  gate.reject(new Error("opening cancelled"));
  await flush();
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
  assert.equal(state.calls.close.length, 0);
  assert.deepEqual(state.logs, []);
});

test("each new voice connection opens once while actual provider captions remain the only transcript", async () => {
  const state = setup();
  await state.start();
  state.ready();
  state.emit({ type: "started", eventId: "started_1" });
  await flush();
  assert.equal(state.calls.caption.length, 0);
  state.emit(
    transcript({
      role: "assistant",
      text: "Hello, what room can I help with?",
    }),
  );
  await flush();
  assert.equal(state.calls.caption.length, 1);
  await state.stop();
  const next = { ...state.input, requestId: randomUUID() };
  await state.api.startVoice(state.conversationId, next);
  state.api.readyVoice(state.conversationId, next.requestId, next.clientId);
  state.providers[1].options.onEvent({ type: "started", eventId: "started_2" });
  await flush();
  assert.deepEqual(
    state.providers.map((provider) => provider.openingCount),
    [1, 1],
  );
  assert.equal(state.calls.caption.length, 1);
  assert.equal(state.calls.delegate.length, 0);
  await state.api.stopVoice(
    state.conversationId,
    next.requestId,
    next.clientId,
  );
});

test("a stop that arrives before start leaves a durable cancellation and creates no provider", async () => {
  const state = setup();
  await state.stop();
  await assert.rejects(state.start(), { status: 409 });
  assert.equal(state.providers.length, 0);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
});

test("cancellation while reservation is pending prevents provider creation", async () => {
  const state = setup();
  const gate = deferred();
  state.mock.beforeReserve = () => gate.promise;
  const result = state.start().catch((error) => error);
  await flush();
  const stopped = state.stop();
  gate.resolve();
  await stopped;
  assert.equal((await result).status, 503);
  assert.equal(state.providers.length, 0);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
});

test("cancellation during provider handshake closes the partial provider without activating it", async () => {
  const state = setup();
  const gate = deferred();
  state.mock.beforeCreate = () => gate.promise;
  const result = state.start().catch((error) => error);
  await flush();
  const stopped = state.stop();
  assert.equal(state.providers[0].options.signal.aborted, true);
  gate.resolve();
  await stopped;
  assert.equal((await result).status, 503);
  assert.equal(state.calls.activate.length, 0);
  assert.equal(state.providers[0].closeCount, 1);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
});

test("a provider error emitted before handshake settles cannot deadlock shared startup cleanup", async () => {
  const state = setup();
  const gate = deferred();
  state.mock.beforeCreate = async (options) => {
    options.onEvent({ type: "error", code: "startup_fault" });
    await gate.promise;
  };
  const result = state.start().catch((error) => error);
  await flush();
  gate.resolve();
  assert.equal((await result).status, 503);
  assert.equal(state.providers[0].closeCount, 1);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.equal(state.calls.activate.length, 0);
  assert.equal(state.timers.size, 0);
});

test("failed reservation does not close a durable session that this start never acquired", async () => {
  const state = setup();
  state.rows.set(state.input.requestId, {
    id: state.input.requestId,
    conversationId: state.conversationId,
    clientId: state.input.clientId,
    status: "active",
  });
  await assert.rejects(state.start(), { status: 409 });
  assert.equal(state.rows.get(state.input.requestId).status, "active");
  assert.equal(state.calls.close.length, 0);
  assert.equal(state.calls.cancel.length, 0);
  assert.equal(state.providers.length, 0);
});

test("stop during durable activation never returns an SDP success after cancellation", async () => {
  const state = setup();
  const gate = deferred();
  state.mock.beforeActivate = () => gate.promise;
  const result = state.start().catch((error) => error);
  await flush();
  assert.equal(state.calls.activate.length, 1);
  const stopped = state.stop();
  gate.resolve();
  await stopped;
  assert.equal((await result).status, 503);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
  assert.equal(state.providers[0].closeCount, 1);
});

test("stop drains trusted final captions before marking voice terminal", async () => {
  const state = setup();
  await state.start();
  const captionGate = deferred();
  state.mock.beforeCaption = () => captionGate.promise;
  state.mock.onProviderClose = (record) =>
    record.options.onEvent(transcript({ text: " last words" }));
  let finished = false;
  const stopped = state.stop().then(() => {
    finished = true;
  });
  await flush();
  assert.equal(finished, false);
  assert.equal(state.calls.cancel.length, 0);
  captionGate.resolve();
  await stopped;
  assert.equal(state.calls.caption.length, 1);
  assert.equal(state.calls.caption[0][2].text, " last words");
  assert.deepEqual(state.order, [
    "delegate-cancelled",
    "provider-close",
    "caption-saved",
    "cancel-persisted",
  ]);
});

test("connection loss drains final captions then persists a canonical failure without replay", async () => {
  const state = setup();
  await state.start();
  const gate = deferred();
  state.mock.beforeCaption = () => gate.promise;
  state.mock.onProviderClose = (record) =>
    record.options.onEvent(transcript({ text: " final response" }));
  const stop = () =>
    state.api.stopVoice(
      state.conversationId,
      state.input.requestId,
      state.input.clientId,
      "connection_lost",
    );
  const stopping = stop();
  await flush();
  assert.equal(state.calls.close.length, 0);
  gate.resolve();
  await stopping;
  assert.equal(state.calls.caption.length, 1);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.equal(
    state.rows.get(state.input.requestId).error,
    "Voice disconnected. Start voice again to reconnect.",
  );
  assert.deepEqual(state.order, [
    "delegate-cancelled",
    "provider-close",
    "caption-saved",
    "failure-persisted",
  ]);
  await stop();
  await state.stop();
  assert.equal(state.providers[0].closeCount, 1);
  assert.equal(state.calls.delegate.length, 0);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.equal(state.timers.size, 0);
});

test("a late connection-loss report does not relabel an already deliberate shutdown", async () => {
  const state = setup();
  await state.start();
  const gate = deferred();
  state.mock.onProviderClose = () => gate.promise;
  const deliberate = state.stop();
  await flush();
  const failure = state.api.stopVoice(
    state.conversationId,
    state.input.requestId,
    state.input.clientId,
    "connection_lost",
  );
  gate.resolve();
  await Promise.all([deliberate, failure]);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
  assert.equal(state.rows.get(state.input.requestId).error, undefined);
  assert.equal(state.providers[0].closeCount, 1);
});

test("connection-loss reports retain ownership and stop-before-start semantics", async () => {
  const state = setup();
  await state.start();
  await assert.rejects(
    state.api.stopVoice(
      state.conversationId,
      state.input.requestId,
      randomUUID(),
      "connection_lost",
    ),
    { status: 404 },
  );
  assert.equal(state.providers[0].closed, false);
  await state.stop();
  const future = { ...state.input, requestId: randomUUID() };
  await state.api.stopVoice(
    state.conversationId,
    future.requestId,
    future.clientId,
    "connection_lost",
  );
  assert.equal(state.rows.get(future.requestId).status, "failed");
  await assert.rejects(state.api.startVoice(state.conversationId, future), {
    status: 409,
  });
  assert.equal(state.providers.length, 1);
  await assert.rejects(
    state.api.stopVoice(
      state.conversationId,
      future.requestId,
      randomUUID(),
      "connection_lost",
    ),
    { status: 404 },
  );
});

test("captions alone never trigger actions and repeated delegation events run only once", async () => {
  const state = setup();
  await state.start();
  state.emit(transcript());
  await flush();
  assert.equal(state.calls.delegate.length, 0);
  state.emit({ type: "delegation", delegationId: "item_1", offsetMs: 200 });
  state.emit({ type: "delegation", delegationId: "item_1", offsetMs: 200 });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries.length, 1);
  assert.equal(state.providers[0].commentaries[0][0], "item_1");
  assert.deepEqual(plain(state.calls.delegate[0][4].speech), {
    throughSequence: 0,
    offsetMs: 200,
  });
  assert.deepEqual(plain(state.calls.caption[0][2]), {
    providerEventId: "event_1",
    role: "user",
    text: "blackout",
    startMs: 0.25,
    endMs: 100.75,
  });
  await state.stop();
});

test("a successful question-only delegation speaks the question instead of announcing failure", async () => {
  const state = setup();
  state.mock.onDelegate = async () => ({
    text: "",
    questionPresentation: {
      callId: "question-1",
      question: "Would you prefer blackout or filtered daylight?",
      answers: ["Blackout", "Filtered daylight"],
    },
  });
  await state.start();
  state.emit(transcript());
  await flush();
  state.emit({ type: "delegation", delegationId: "item_1" });
  await flush();
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["item_1", "Would you prefer blackout or filtered daylight?"],
  ]);
  assert.deepEqual(deliveredChoices(state.providers[0].thoughts), [
    "Blackout", "Filtered daylight",
  ]);
  await state.stop();
});

test("a slow catalog tool gets one spoken cue and queues its verified answer", async () => {
  const state = setup();
  state.mock.now = 100_000;
  const tool = deferred();
  const quiet = deferred();
  state.mock.onDelay = (ms) => (ms > 200 ? quiet.promise : undefined);
  state.mock.onDelegate = async (_id, _voiceId, _requestId, _signal, options) => {
    options.onToolActivity("search_products", true);
    await tool.promise;
    options.onToolActivity("search_products", false);
    return { text: "Here are three verified options." };
  };
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "catalog-work" });
  await flush();
  const timer = [...state.timers].find((entry) => entry.ms === 2_500);
  assert.ok(timer);
  assert.equal(state.providers[0].progress.length, 0);
  state.timers.delete(timer);
  state.mock.now += 2_500;
  timer.callback();
  await flush();
  assert.equal(state.providers[0].progress.length, 1);
  assert.equal(state.providers[0].progress[0][0], "catalog-work");
  assert.match(state.providers[0].progress[0][1], /store range is being searched/);
  assert.match(state.providers[0].progress[0][1], /matches are not yet verified/);
  tool.resolve();
  await flush();
  assert.deepEqual(state.providers[0].commentaries, []);
  state.mock.now += 3_500;
  quiet.resolve();
  await flush();
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["catalog-work", "Here are three verified options."],
  ]);
  await state.stop();
});

test("a clicked answer receives one contextual cue without inferring a workflow", async () => {
  const state = setup();
  state.mock.now = 100_000;
  const input = await answerableVoice(state);
  const advisor = deferred();
  const quiet = deferred();
  state.mock.onDelegate = () => advisor.promise;
  state.mock.onDelay = (ms) => (ms > 200 ? quiet.promise : undefined);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.providers[0].progress.length, 1);
  assert.match(state.providers[0].progress[0][1], /"question":"Which room\?"/);
  assert.match(state.providers[0].progress[0][1], /no research or action result is confirmed/);
  assert.equal([...state.timers].some((entry) => entry.ms === 2_500), false);
  advisor.resolve({ text: "Here are suitable options." });
  await flush();
  assert.deepEqual(state.providers[0].replies, []);
  state.mock.now += 3_500;
  quiet.resolve();
  await flush();
  assert.deepEqual(state.providers[0].replies, ["Here are suitable options."]);
  await state.stop();
});

test("a routine measurement choice does not receive a generic timed cue", async () => {
  const state = setup();
  state.mock.now = 100_000;
  state.mock.question = "What full width should the blind cover?";
  state.mock.measurement = { productPath: "/products/blind", label: "Width", unit: "mm", instructions: "Measure the full width." };
  const input = await answerableVoice(state);
  input.answer = "Width: 1200mm";
  const advisor = deferred();
  state.mock.onDelegate = () => advisor.promise;
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal([...state.timers].some((entry) => entry.ms === 2_500), false);
  assert.deepEqual(state.providers[0].progress, []);
  advisor.resolve({ text: "What drop should the blind cover?" });
  await flush();
  assert.deepEqual(state.providers[0].replies, ["What drop should the blind cover?"]);
  await state.stop();
});

test("a routine measurement choice gets progress only from a slow active guide read", async () => {
  const state = setup();
  state.mock.now = 100_000;
  state.mock.question = "What full width should the blind cover?";
  state.mock.measurement = { productPath: "/products/blind", label: "Width", unit: "mm", instructions: "Measure the full width." };
  const input = await answerableVoice(state);
  input.answer = "Width: 1200mm";
  const guide = deferred();
  state.mock.onDelegate = async (_id, _voiceId, _requestId, _signal, options) => {
    options.onToolActivity("get_product_guides", true);
    await guide.promise;
    options.onToolActivity("get_product_guides", false);
    return { text: "What drop should the blind cover?" };
  };
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  const timer = [...state.timers].find((entry) => entry.ms === 2_500);
  assert.ok(timer);
  assert.deepEqual(state.providers[0].progress, []);
  state.timers.delete(timer);
  state.mock.now += 2_500;
  timer.callback();
  await flush();
  assert.match(state.providers[0].progress[0][1], /relevant guide is being checked/);
  guide.resolve();
  await state.stop();
});

test("a discovery choice cues Live before its input mirror ACK and does not hold a silent result", async () => {
  const state = setup();
  state.mock.now = 100_000;
  state.mock.question = "What matters most for the kitchen or bathroom blinds?";
  const input = await answerableVoice(state);
  input.answer = "Privacy";
  const mirror = deferred();
  const advisor = deferred();
  const quiet = deferred();
  state.mock.onCustomerInput = () => mirror.promise;
  state.mock.onDelegate = () => advisor.promise;
  state.mock.onDelay = (ms) => {
    if (ms > 200) {
      assert.equal(ms, 1_200);
      return quiet.promise;
    }
  };

  const submitted = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.providers[0].progress.length, 1);
  assert.equal(state.providers[0].progress[0][0], null);
  assert.match(state.providers[0].progress[0][1], /"Privacy"/);
  assert.match(state.providers[0].progress[0][1], /kitchen or bathroom blinds/);
  assert.match(state.providers[0].progress[0][1], /no research or action result is confirmed/);
  assert.doesNotMatch(state.providers[0].progress[0][1], /^I(?:'|’)/);
  assert.equal(state.calls.delegate.length, 0, "the cue does not await the mirror ACK");

  mirror.resolve();
  await submitted;
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal([...state.timers].some((entry) => entry.ms === 2_500), false);
  state.emit({ type: "output_audio_activity", startMs: 500, endMs: 650 });
  advisor.resolve({ text: "Here are current privacy options." });
  await flush();
  assert.deepEqual(state.providers[0].replies, []);
  state.mock.now += 1_200;
  quiet.resolve();
  await flush();
  assert.deepEqual(state.providers[0].replies, ["Here are current privacy options."]);
  await state.stop();
});

test("one UI progress cue uses an active tool but survives earlier short tools", async () => {
  for (const toolActiveAtDeadline of [true, false]) {
    const state = setup();
    state.mock.now = 100_000;
    await answerableVoice(state);
    const input = { requestId: randomUUID(), clientId: state.input.clientId, text: "Show me more green kitchen blinds." };
    const advisor = deferred();
    state.mock.onDelegate = async (_id, _voiceId, _requestId, _signal, options) => {
      options.onToolActivity("search_products", true);
      if (!toolActiveAtDeadline) options.onToolActivity("search_products", false);
      await advisor.promise;
      if (toolActiveAtDeadline) options.onToolActivity("search_products", false);
      return { text: "Here are the verified options." };
    };
    await state.api.answerVoiceQuestion(
      state.conversationId,
      state.input.requestId,
      input,
    );
    await flush();
    const timer = [...state.timers].find((entry) => entry.ms === 2_500);
    assert.ok(timer, "the input's timer outlives a short tool");
    state.timers.delete(timer);
    state.mock.now += 2_500;
    timer.callback();
    await flush();
    assert.equal(state.providers[0].progress.length, 1);
    assert.equal(state.providers[0].progress[0][0], null);
    const cue = state.providers[0].progress[0][1];
    assert.match(cue, /Show me more green kitchen blinds/);
    assert.match(cue, toolActiveAtDeadline ? /store range is being searched/ : /request is pending/);
    await state.stop();
    advisor.resolve();
  }
});

test("assistant captions keep a queued answer behind long filler without audio timing", async () => {
  const state = setup();
  state.mock.now = 100_000;
  const tool = deferred();
  const waits = [];
  state.mock.onDelay = (ms) => {
    if (ms <= 200) return;
    const gate = deferred();
    waits.push({ ms, gate });
    return gate.promise;
  };
  state.mock.onDelegate = async (_id, _voiceId, _requestId, _signal, options) => {
    options.onToolActivity("search_products", true);
    await tool.promise;
    options.onToolActivity("search_products", false);
    return { text: "The verified answer follows." };
  };
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "audio-work" });
  await flush();
  const timer = [...state.timers].find((entry) => entry.ms === 2_500);
  assert.ok(timer);
  state.timers.delete(timer);
  state.mock.now += 2_500;
  timer.callback();
  state.emit({ type: "output_audio_activity", startMs: 500, endMs: 650 });
  tool.resolve();
  await flush();
  assert.equal(waits.length, 1);
  assert.equal(waits[0].ms, 1_200, "silent reflected audio is not a spoken cue");
  state.mock.now += 4_500;
  state.emit(transcript({
    eventId: "filler-caption",
    role: "assistant",
    text: "I'm still checking.",
    startMs: 650,
    endMs: 820,
  }));
  waits[0].gate.resolve();
  await flush();
  assert.equal(waits.length, 2);
  assert.deepEqual(state.providers[0].commentaries, []);
  state.mock.now += 650;
  waits[1].gate.resolve();
  await flush();
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["audio-work", "The verified answer follows."],
  ]);
  await state.stop();
});

test("a quick catalog tool finishes without unnecessary filler", async () => {
  const state = setup();
  state.mock.onDelegate = async (_id, _voiceId, _requestId, _signal, options) => {
    options.onToolActivity("search_products", true);
    options.onToolActivity("search_products", false);
    return { text: "Here is the current result." };
  };
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "quick-work" });
  await flush();
  assert.deepEqual(state.providers[0].progress, []);
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["quick-work", "Here is the current result."],
  ]);
  assert.equal([...state.timers].some((entry) => entry.ms === 2_500), false);
  await state.stop();
});

test("a rejected courtesy cue does not suppress the verified answer or close voice", async () => {
  const state = setup();
  state.mock.now = 100_000;
  const tool = deferred();
  state.mock.onProgress = async () => {
    throw new Error("optional progress rejected");
  };
  state.mock.onDelegate = async (_id, _voiceId, _requestId, _signal, options) => {
    options.onToolActivity("search_products", true);
    await tool.promise;
    options.onToolActivity("search_products", false);
    return { text: "Here is the verified answer." };
  };
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "failed-cue" });
  await flush();
  const timer = [...state.timers].find((entry) => entry.ms === 2_500);
  assert.ok(timer);
  state.timers.delete(timer);
  state.mock.now += 2_500;
  timer.callback();
  await flush();
  tool.resolve();
  await flush();
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["failed-cue", "Here is the verified answer."],
  ]);
  assert.equal(state.providers[0].closed, false);
  assert.equal(state.logs.some(([label]) => /progress update was skipped/.test(label)), true);
  await state.stop();
});

test("a correction drops an old tool's pending filler and answer", async () => {
  const state = setup();
  const oldTool = deferred();
  state.mock.onDelegate = async (_id, _voiceId, _requestId, _signal, options) => {
    if (state.calls.delegate.length === 1) {
      options.onToolActivity("search_products", true);
      await oldTool.promise;
      options.onToolActivity("search_products", false);
      return { text: "Old options must not be spoken." };
    }
    return { text: "The corrected options are ready." };
  };
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "old-work", offsetMs: 200 });
  await flush();
  assert.equal([...state.timers].some((entry) => entry.ms === 2_500), true);
  state.emit(transcript({ eventId: "correction", text: "I meant black", startMs: 300, endMs: 400 }));
  state.emit({ type: "delegation", delegationId: "new-work", offsetMs: 500 });
  oldTool.resolve();
  await flush();
  assert.deepEqual(state.providers[0].progress, []);
  assert.equal(
    state.providers[0].commentaries.some(([, text]) => text.includes("Old options")),
    false,
  );
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["new-work", "The corrected options are ready."],
  ]);
  await state.stop();
});

function savedMeasurement(state) {
  const part = {
    type: "question",
    version: 1,
    invocationId: randomUUID(),
    question: "What is the width?",
    answers: [],
    measurement: {
      productPath: "/products/synthetic-blind",
      label: "Width",
      unit: "mm",
      instructions: "Measure the guide's stated width points before answering.",
    },
  };
  state.mock.snapshot = async () => ({
    messages: [{ role: "assistant", status: "complete", parts: [part] }],
  });
  return part;
}

async function readySavedQuestion(state) {
  const question = savedMeasurement(state);
  state.mock.onDelegate ??= async () => ({
    text: "",
    questionPresentation: { ...question, callId: "resumed-question" },
  });
  await state.start();
  state.ready();
  state.emit({ type: "started" });
  await flush();
  return question;
}

test("the server resumes one saved question silently at readiness without a Live opening or delegation", async () => {
  const state = setup();
  const question = await readySavedQuestion(state);
  assert.deepEqual(plain(state.providers[0].options.pendingQuestion), question);
  assert.equal(state.providers[0].options.resumePendingQuestion, true);
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.calls.delegate.length, 1);
  assert.deepEqual(plain(state.calls.delegate[0][4]), {
    resumeQuestionId: question.invocationId,
  });
  assert.equal("speech" in state.calls.delegate[0][4], false);
  assert.deepEqual(plain(state.providers[0].replies), [
    question.measurement.instructions + " " + question.question,
  ]);
  assert.deepEqual(deliveredChoices(state.providers[0].thoughts), []);
  assert.deepEqual(state.providers[0].commentaries, []);
  state.ready();
  state.emit({ type: "started" });
  state.emit({ type: "delegation", delegationId: "unsolicited_resume" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].replies.length, 1);
  assert.deepEqual(state.providers[0].commentaries, []);
  state.emit(transcript());
  state.emit({
    type: "delegation",
    delegationId: "fresh_customer",
    offsetMs: 200,
  });
  await flush();
  assert.equal(state.calls.delegate.length, 2);
  assert.equal(typeof state.calls.delegate[1][4].onToolActivity, "function");
  assert.deepEqual(plain(state.calls.delegate[1][4].speech), {
    throughSequence: 0,
    offsetMs: 200,
  });
  await state.stop();
});

test("startup eligibility requires an initial saved question and the readiness gate", async () => {
  const state = setup();
  savedMeasurement(state);
  await state.start();
  state.emit({ type: "delegation", delegationId: "too_early" });
  await flush();
  assert.equal(state.calls.delegate.length, 0);
  state.ready();
  state.emit({ type: "started" });
  state.emit({ type: "delegation", delegationId: "ready_resume" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  await state.stop();

  const fresh = setup();
  await fresh.start();
  savedMeasurement(fresh); // A question appearing later cannot grant startup access.
  fresh.ready();
  fresh.emit({ type: "started" });
  fresh.emit({ type: "delegation", delegationId: "invented_resume" });
  await flush();
  assert.equal(fresh.calls.delegate.length, 0);
  await fresh.stop();
});

test("a question superseded at the durable start guard keeps voice connected without stale advice", async () => {
  const state = setup();
  state.mock.onDelegate = async () => undefined;
  await readySavedQuestion(state);
  state.emit({ type: "delegation", delegationId: "stale_resume" });
  await flush();
  assert.equal(state.providers[0].closed, false);
  assert.equal(state.logs.length, 0);
  assert.match(
    state.providers[0].replies[0],
    /saved question could not be resumed/,
  );
  assert.match(
    state.providers[0].replies[0],
    /Do not repeat its previous instructions/,
  );
  state.emit({ type: "delegation", delegationId: "no_retry" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  await state.stop();
});

test("an unchanged startup page observation preserves eligibility, while early speech uses normal delegation", async () => {
  const state = setup();
  const question = savedMeasurement(state);
  const initial = await state.mock.snapshot();
  initial.messages.push({
    role: "context",
    status: "complete",
    parts: [{ type: "page_view", path: question.measurement.productPath }],
  });
  state.mock.snapshot = async () => initial;
  await state.start();
  state.ready();
  state.emit({ type: "started" });
  state.api.noteVoicePageView(state.conversationId, {
    requestId: randomUUID(),
    path: question.measurement.productPath,
    title: "The same blind",
  });
  state.emit({ type: "delegation", delegationId: "resume_same_page" });
  await flush();
  assert.equal(
    state.calls.delegate[0][4].resumeQuestionId,
    question.invocationId,
  );
  await state.stop();

  const speaking = setup();
  savedMeasurement(speaking);
  await speaking.start();
  speaking.emit(transcript());
  speaking.ready();
  speaking.emit({ type: "started" });
  speaking.emit({ type: "delegation", delegationId: "spoken_request" });
  await flush();
  assert.equal(speaking.calls.delegate.length, 1);
  assert.equal(typeof speaking.calls.delegate[0][4].onToolActivity, "function");
  await speaking.stop();
});

for (const interruption of ["delegated speech", "answer", "page", "stop"]) {
  test(`a ${interruption} during startup revalidation cancels work without stale speech`, async () => {
    const state = setup();
    state.mock.onDelegate = async (_id, _voiceId, _requestId, signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ text: "Old measuring advice must not be spoken." }),
          { once: true },
        );
      });
    const question = await readySavedQuestion(state);
    state.emit({ type: "delegation", delegationId: "resume_pending" });
    await flush();
    assert.equal(state.calls.delegate.length, 1);
    if (interruption === "delegated speech") {
      state.emit(transcript());
      state.emit({
        type: "delegation",
        delegationId: "new_customer_intent",
        offsetMs: 200,
      });
    }
    if (interruption === "answer")
      await state.api.answerVoiceQuestion(
        state.conversationId,
        state.input.requestId,
        {
          clientId: state.input.clientId,
          requestId: randomUUID(),
          questionId: question.invocationId,
          answer: "Width: 300 mm",
        },
      );
    if (interruption === "page")
      state.api.noteVoicePageView(state.conversationId, {
        requestId: randomUUID(),
        path: "/products/different-blind",
        title: "A different blind",
      });
    if (interruption === "stop") await state.stop();
    await flush();
    assert.equal(state.calls.delegate[0][3].aborted, true);
    assert.equal(state.providers[0].commentaries.length, 0);
    assert.ok(state.calls.cancelDelegation.length >= 2);
    if (interruption === "answer") {
      assert.equal(state.calls.answer.length, 1);
      assert.equal(state.providers[0].closed, false);
    }
    if (interruption !== "stop") await state.stop();
  });
}

test("raw background captions preserve an active resume without accepting a new workflow turn", async () => {
  const state = setup();
  const resumeGate = deferred();
  state.mock.onDelegate = (_id, _voiceId, _requestId, _signal, options) => {
    if (options.resumeQuestionId) return resumeGate.promise;
    return { text: "I have your width." };
  };
  const question = await readySavedQuestion(state);
  const before = state.calls.cancelDelegation.length;
  state.emit(transcript({ eventId: "background_1", text: "Hmm" }));
  state.emit(
    transcript({
      eventId: "background_2",
      text: "Mm",
      startMs: 200,
      endMs: 250,
    }),
  );
  await flush();
  assert.equal(state.calls.delegate[0][3].aborted, false);
  assert.equal(state.calls.cancelDelegation.length, before);
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.calls.caption.length, 2);
  resumeGate.resolve({
    text: "",
    questionPresentation: { ...question, callId: "resumed-question" },
  });
  await flush();
  assert.deepEqual(plain(state.providers[0].replies), [
    question.measurement.instructions + " " + question.question,
  ]);
  assert.equal(state.providers[0].commentaries.length, 0);
  assert.equal("speech" in state.calls.delegate[0][4], false);

  state.emit(
    transcript({
      eventId: "accepted_width",
      text: "The width is 300 mm",
      startMs: 300,
      endMs: 500,
    }),
  );
  state.emit({
    type: "delegation",
    delegationId: "width_request",
    offsetMs: 600,
  });
  await flush();
  assert.equal(state.calls.delegate.length, 2);
  assert.deepEqual(plain(state.calls.delegate[1][4].speech), {
    throughSequence: 2,
    offsetMs: 600,
  });
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["width_request", "I have your width."],
  ]);
  await state.stop();
});

test("accepted speech waits for slow caption persistence before cancelling a resume", async () => {
  const state = setup();
  const captionGate = deferred();
  state.mock.beforeCaption = () => captionGate.promise;
  state.mock.onDelegate = async (_id, _voiceId, _requestId, signal, options) => {
    if (!options.resumeQuestionId) return { text: "Your new request is ready." };
    return new Promise((resolve) =>
      signal.addEventListener("abort", () => resolve({ text: "Old reply" }), {
        once: true,
      }),
    );
  };
  await readySavedQuestion(state);
  state.emit({ type: "delegation", delegationId: "resume_pending" });
  await flush();
  const before = state.calls.cancelDelegation.length;
  state.emit(transcript());
  state.emit({
    type: "delegation",
    delegationId: "accepted_speech",
    offsetMs: 200,
  });
  assert.equal(state.calls.cancelDelegation.length, before);
  await flush();
  assert.equal(state.calls.caption.length, 0);
  assert.equal(state.calls.delegate[0][3].aborted, false);
  captionGate.resolve();
  await flush();
  assert.equal(state.calls.caption.length, 1);
  assert.equal(state.calls.delegate[0][3].aborted, true);
  assert.equal(state.calls.cancelDelegation.length, before + 1);
  assert.equal(state.calls.delegate.length, 2);
  assert.deepEqual(plain(state.calls.delegate[1][4].speech), {
    throughSequence: 0,
    offsetMs: 200,
  });
  assert.deepEqual(plain(state.providers[0].replies), []);
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["accepted_speech", "Your new request is ready."],
  ]);
  await state.stop();
});

test("delegation waits for queued caption persistence and stops without late commentary", async () => {
  const state = setup();
  await state.start();
  const captionGate = deferred();
  state.mock.beforeCaption = () => captionGate.promise;
  const delegateGate = deferred();
  state.mock.onDelegate = () => delegateGate.promise;
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "item_1" });
  await flush();
  assert.equal(state.calls.delegate.length, 0);
  captionGate.resolve();
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  const stopping = state.stop();
  delegateGate.resolve({ text: "This result arrived after stop." });
  await stopping;
  await flush();
  assert.equal(state.providers[0].commentaries.length, 0);
});

test("a spoken correction cancels earlier work and only returns the updated delegation result", async () => {
  const state = setup();
  await state.start();
  state.mock.onDelegate = async (
    _conversationId,
    _voiceId,
    _requestId,
    signal,
  ) => {
    if (state.calls.delegate.length === 1)
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => resolve({ text: "Stale result" }),
          { once: true },
        ),
      );
    return { text: "Corrected blackout result." };
  };
  state.emit(
    transcript({ text: "Take me to the roller", eventId: "request_1" }),
  );
  state.emit({ type: "delegation", delegationId: "item_1" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  state.emit(
    transcript({
      text: "Actually show me the blackout",
      eventId: "request_2",
      startMs: 500,
      endMs: 750,
    }),
  );
  state.emit({ type: "delegation", delegationId: "item_2" });
  await flush();
  assert.equal(state.calls.delegate[0][3].aborted, true);
  assert.equal(state.calls.delegate.length, 2);
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["item_2", "Corrected blackout result."],
  ]);
  assert.equal(state.rows.get(state.input.requestId).status, "active");
  await state.stop();
});

test("a delegated interruption waits for its delayed customer caption instead of losing the request", async () => {
  const state = setup();
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "first", offsetMs: 200 });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  state.emit({ type: "delegation", delegationId: "correction", offsetMs: 900 });
  await flush(); // The former fixed 200ms grace has elapsed in this fixture.
  assert.equal(state.calls.delegate.length, 1);
  state.emit(
    transcript({
      eventId: "late-correction",
      text: "Actually, black blinds.",
      startMs: 500,
      endMs: 800,
    }),
  );
  await flush();
  assert.equal(state.calls.delegate.length, 2);
  assert.equal(state.providers[0].commentaries.at(-1)[0], "correction");
  assert.equal(state.providers[0].closed, false);
  await state.stop();
});

test("a redundant delegation without fresh input cannot cancel valid advisor work", async () => {
  const state = setup();
  await state.start();
  const reply = deferred();
  state.mock.onDelegate = () => reply.promise;
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "first", offsetMs: 200 });
  await flush();
  const cancellations = state.calls.cancelDelegation.length;
  state.emit({ type: "delegation", delegationId: "repeat", offsetMs: 400 });
  await flush();
  assert.equal(state.calls.delegate[0][3].aborted, false);
  assert.equal(state.calls.cancelDelegation.length, cancellations);
  reply.resolve({ text: "Which room is this for?" });
  await flush();
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["first", "Which room is this for?"],
  ]);
  await state.stop();
});

test("an old delegation cannot turn later unrelated speech into an unrequested tool turn", async () => {
  const state = setup();
  await state.start();
  state.emit({
    type: "delegation",
    delegationId: "unsolicited",
    offsetMs: 200,
  });
  await flush();
  state.emit(transcript({ eventId: "later-speech", startMs: 500, endMs: 800 }));
  await flush();
  assert.equal(state.calls.delegate.length, 0);
  assert.deepEqual(plain(state.logs), [
    [
      "[Roman] Voice delegation discarded.",
      { reason: "caption_past_cutoff", stage: "caption_received", gapMs: 300 },
    ],
  ]);
  state.emit({
    type: "delegation",
    delegationId: "actual-request",
    offsetMs: 900,
  });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries[0][0], "actual-request");
  assert.equal(state.logs.length, 1);
  await state.stop();
});

test("a new delegation behind its caption logs only a reason and timing gap while replays stay quiet", async () => {
  const state = setup();
  await state.start();
  state.emit(
    transcript({
      eventId: "private-caption-id",
      text: "Private customer speech must never appear in diagnostics",
      startMs: 500,
      endMs: 800,
    }),
  );
  await flush();
  state.emit({
    type: "delegation",
    delegationId: "private-delegation-id",
    offsetMs: 200,
  });
  await flush();
  assert.equal(state.calls.delegate.length, 0);
  assert.deepEqual(plain(state.logs), [
    [
      "[Roman] Voice delegation discarded.",
      {
        reason: "caption_past_cutoff",
        stage: "delegation_received",
        gapMs: 300,
      },
    ],
  ]);
  state.emit({
    type: "delegation",
    delegationId: "private-delegation-id",
    offsetMs: 200,
  });
  state.emit({ type: "delegation", delegationId: "older", offsetMs: 100 });
  await flush();
  assert.equal(state.logs.length, 1);
  state.emit({ type: "delegation", delegationId: "current", offsetMs: 900 });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.logs.length, 1);
  await state.stop();
});

test("repeated delegation IDs during caption grace coalesce without cancelling or disconnecting", async () => {
  const state = setup();
  const grace = deferred();
  state.mock.delay = async (_ms, _value, { signal }) => {
    await grace.promise;
    signal.throwIfAborted();
  };
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "first", offsetMs: 200 });
  state.emit({ type: "delegation", delegationId: "repeat-1", offsetMs: 220 });
  state.emit({ type: "delegation", delegationId: "repeat-2", offsetMs: 240 });
  await flush();
  assert.equal(state.providers[0].closed, false);
  assert.equal(state.calls.cancelDelegation.length, 1);
  grace.resolve();
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries[0][0], "first");
  await state.stop();
});

test("newer speech during caption drain requires its own delegation cutoff before any work runs", async () => {
  const state = setup();
  const grace = deferred();
  state.mock.delay = async (_ms, _value, { signal }) => {
    await grace.promise;
    signal.throwIfAborted();
  };
  await state.start();
  state.emit(
    transcript({
      eventId: "request-a",
      text: "A roller blind",
      startMs: 100,
      endMs: 150,
    }),
  );
  state.emit({
    type: "delegation",
    delegationId: "authority-a",
    offsetMs: 200,
  });
  await flush();
  state.emit(
    transcript({
      eventId: "request-b",
      text: "Actually, choose a shutter",
      startMs: 500,
      endMs: 800,
    }),
  );
  await flush();
  grace.resolve();
  await flush();
  assert.equal(
    state.calls.delegate.length,
    0,
    "Later input must not run under authority-a",
  );
  assert.equal(state.providers[0].commentaries.length, 0);
  assert.deepEqual(plain(state.logs), [
    [
      "[Roman] Voice delegation discarded.",
      { reason: "caption_past_cutoff", stage: "caption_drain", gapMs: 300 },
    ],
  ]);
  state.emit({
    type: "delegation",
    delegationId: "authority-b",
    offsetMs: 900,
  });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries[0][0], "authority-b");
  assert.deepEqual(plain(state.calls.delegate[0][4].speech), {
    throughSequence: 1,
    offsetMs: 900,
  });
  await state.stop();
});

test("an older delegation cannot replace the newer pending authority for delayed speech", async () => {
  const state = setup();
  await state.start();
  state.emit({ type: "delegation", delegationId: "newer", offsetMs: 900 });
  await flush();
  const pendingTimer = [...state.timers].find((timer) => timer.ms === 2000);
  state.emit({ type: "delegation", delegationId: "older", offsetMs: 200 });
  await flush();
  assert.equal(state.timers.has(pendingTimer), true);
  state.emit(transcript({ eventId: "late-speech", startMs: 500, endMs: 800 }));
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries[0][0], "newer");
  await state.stop();
});

test("pending delegation expires or stops without letting a late caption replay it", async () => {
  for (const ending of ["expiry", "stop"]) {
    const state = setup();
    await state.start();
    state.emit({ type: "delegation", delegationId: "waiting", offsetMs: 900 });
    await flush();
    const timer = [...state.timers].find((timer) => timer.ms === 2000);
    assert.ok(timer);
    if (ending === "expiry") {
      timer.callback();
      await flush();
    } else await state.stop();
    assert.equal(state.timers.has(timer), false);
    assert.deepEqual(
      plain(state.logs),
      ending === "expiry"
        ? [
            [
              "[Roman] Voice delegation discarded.",
              { reason: "caption_wait_expired" },
            ],
          ]
        : [],
    );
    if (ending === "expiry") {
      state.emit(transcript({ eventId: "late", startMs: 500, endMs: 800 }));
      state.emit({
        type: "delegation",
        delegationId: "waiting",
        offsetMs: 900,
      });
      await flush();
      assert.equal(state.calls.delegate.length, 0);
      assert.equal(state.logs.length, 1);
      await state.stop();
    }
  }
});

test("accepted UI input retires a pending spoken delegation rather than replaying it later", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  state.emit({ type: "delegation", delegationId: "old-speech", offsetMs: 900 });
  await flush();
  const timer = [...state.timers].find((timer) => timer.ms === 2000);
  assert.ok(timer);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.timers.has(timer), false);
  assert.equal(state.calls.delegate.length, 1);
  state.emit(transcript({ eventId: "old-caption", startMs: 500, endMs: 800 }));
  state.emit({ type: "delegation", delegationId: "old-speech", offsetMs: 900 });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries.length, 0);
  await state.stop();
});

test("a timely caption being saved survives pending-delegation expiry until persistence completes", async () => {
  const state = setup();
  await state.start();
  state.emit({ type: "delegation", delegationId: "waiting", offsetMs: 900 });
  await flush();
  const timer = [...state.timers].find((timer) => timer.ms === 2000);
  const saving = deferred();
  state.mock.beforeCaption = () => saving.promise;
  state.emit(transcript({ eventId: "late", startMs: 500, endMs: 800 }));
  timer.callback();
  await flush();
  assert.equal(state.calls.delegate.length, 0);
  saving.resolve();
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries[0][0], "waiting");
  assert.deepEqual(state.logs, []);
  await state.stop();
});

test("new delegation IDs without new customer captions cannot replay prior actions", async () => {
  const state = setup();
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "item_1" });
  await flush();
  state.emit(
    transcript({
      role: "assistant",
      eventId: "assistant_1",
      text: "Opening that page",
    }),
  );
  state.emit({ type: "delegation", delegationId: "item_2" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries.length, 1);
  await state.stop();
});

test("an older duplicate caption cannot reset the consumed request and replay tools", async () => {
  const state = setup();
  await state.start();
  state.emit(transcript({ eventId: "old_request" }));
  state.emit(
    transcript({ eventId: "new_request", text: "Show another blind" }),
  );
  state.emit({ type: "delegation", delegationId: "item_1" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  state.emit(transcript({ eventId: "old_request" }));
  state.emit({ type: "delegation", delegationId: "item_2" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].commentaries.length, 1);
  await state.stop();
});

test("provider errors close voice with categorical diagnostics and preserve no private provider message", async () => {
  const state = setup();
  await state.start();
  state.emit({
    type: "error",
    code: "provider_fault",
    message: "private provider content",
  });
  await flush();
  assert.equal(state.providers[0].closed, true);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.equal(state.calls.close.length, 1);
  assert.ok(!JSON.stringify(state.logs).includes("private provider content"));
  assert.equal(state.timers.size, 0);
});

test("long voice sessions retain bounded delegation dedupe without replaying evicted offsets", async () => {
  const state = setup();
  await state.start();
  for (let index = 0; index < 160; index++) {
    const offsetMs = index * 1000 + 500;
    state.emit(transcript({ eventId: `caption-${index}`, startMs: offsetMs - 200, endMs: offsetMs }));
    state.emit({ type: "delegation", delegationId: `delegation-${index}`, offsetMs });
    await flush();
  }
  assert.equal(state.calls.delegate.length, 160);
  assert.equal(state.providers[0].closed, false);
  state.emit(transcript({ eventId: "later-caption", startMs: 160_000, endMs: 160_500 }));
  state.emit({ type: "delegation", delegationId: "delegation-0", offsetMs: 500 });
  state.emit({ type: "delegation", delegationId: "old-with-new-id", offsetMs: 159_500 });
  await flush();
  assert.equal(state.calls.delegate.length, 160);
  state.emit({ type: "delegation", delegationId: "fresh", offsetMs: 160_500 });
  await flush();
  assert.equal(state.calls.delegate.length, 161);
  await state.stop();
});

function deliveredChoices(thoughts) {
  assert.ok(thoughts.length > 0, "Every reply declares its current choices");
  const batches = thoughts.map(([text]) => {
    assert.ok(Buffer.byteLength(text, "utf8") <= 500);
    assert.match(text, /silent|quoted|reference/i);
    return JSON.parse(text.slice(text.indexOf("{")));
  });
  return batches.flatMap((batch) => batch.actions);
}

test("spoken and clicked turns deliver their exact displayed choices silently before the reply", async () => {
  for (const source of ["speech", "click"]) {
    const state = setup();
    const contextGate = deferred();
    const question = {
      callId: "private-question-call",
      question: "What would you like to do next?",
      answers: ["Measure another window", "Choose a different blind"],
      navigationActions: [{ label: "View Cart", view: "cart" }],
    };
    const reply = "Your blind is in the cart. What would you like to do next?";
    state.mock.onDelegate = async () => ({
      text: reply,
      questionPresentation: question,
    });
    state.mock.onThinking = () => contextGate.promise;
    if (source === "click") {
      const input = await answerableVoice(state);
      await state.api.answerVoiceQuestion(
        state.conversationId,
        state.input.requestId,
        input,
      );
    } else {
      await state.start();
      state.emit(transcript());
      state.emit({ type: "delegation", delegationId: "cart-result" });
    }
    await flush();
    const provider = state.providers[0];
    assert.equal(provider.thoughts.length, 1);
    assert.deepEqual(deliveredChoices(provider.thoughts), [
      ...question.answers, "View Cart",
    ]);
    assert.doesNotMatch(JSON.stringify(provider.thoughts), /private-question-call/);
    assert.deepEqual(provider.commentaries, []);
    assert.deepEqual(provider.replies, []);
    contextGate.resolve();
    await flush();
    assert.deepEqual(
      source === "speech" ? plain(provider.commentaries) : provider.replies,
      source === "speech" ? [["cart-result", reply]] : [reply],
    );
    assert.ok(
      state.order.lastIndexOf("thinking-sent") <
        state.order.indexOf(source === "speech" ? "commentary-sent" : "reply-sent"),
    );
    await state.stop();
  }
});

test("long Unicode choice labels reach Live in bounded batches without truncation", async () => {
  const state = setup();
  const answers = ["窗", "屋", "光", "色"].map((character) => character.repeat(80));
  state.mock.onDelegate = async () => ({
    text: "Choose the option that suits your window.",
    questionPresentation: {
      callId: "unicode-question",
      question: "Which option?",
      answers,
      navigationActions: [{ label: "View Cart", view: "cart" }],
    },
  });
  await state.start();
  state.emit(transcript());
  state.emit({ type: "delegation", delegationId: "unicode-options" });
  await flush();
  assert.ok(state.providers[0].thoughts.length > 1);
  assert.deepEqual(deliveredChoices(state.providers[0].thoughts), [
    ...answers, "View Cart",
  ]);
  assert.ok(
    state.order.lastIndexOf("thinking-sent") < state.order.indexOf("commentary-sent"),
  );
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["unicode-options", "Choose the option that suits your window."],
  ]);
  await state.stop();
});

test("the voice action group retains measurement navigation and deduplicates an existing cart answer", async () => {
  for (const answers of [[], ["Help me measure", "view cart"]]) {
    const state = setup();
    state.mock.onDelegate = async () => ({
      text: "What would you like next?",
      questionPresentation: {
        question: "What would you like next?",
        answers,
        navigationActions: [{ label: "View Cart", view: "cart" }],
        ...(answers.length ? {} : { measurement: { instructions: "Use a metal tape.", label: "Width", unit: "cm", productPath: "/products/example-blind" } }),
      },
    });
    await state.start();
    state.emit(transcript());
    state.emit({ type: "delegation", delegationId: "group-actions" });
    await flush();
    assert.deepEqual(deliveredChoices(state.providers[0].thoughts), answers.length ? answers : ["View Cart"]);
    assert.ok(state.order.lastIndexOf("thinking-sent") < state.order.indexOf("commentary-sent"));
    await state.stop();
  }
});

test("photo upload and failed replies replace prior choice metadata with an empty current set", async () => {
  for (const result of [{ text: "Upload a photo of your window to begin." }, undefined]) {
    const state = setup();
    state.mock.onDelegate = async () => state.calls.delegate.length === 1
      ? {
          text: "What would you like next?",
          questionPresentation: {
            callId: "previous-question",
            question: "What would you like next?",
            answers: ["Measure another window", "Browse products"],
            navigationActions: [{ label: "View Cart", view: "cart" }],
          },
        }
      : result;
    await state.start();
    state.emit(transcript());
    state.emit({ type: "delegation", delegationId: "previous-turn", offsetMs: 200 });
    await flush();
    const contextCount = state.providers[0].thoughts.length;
    assert.ok(contextCount > 0);
    state.emit(transcript({ eventId: "photo-request", text: "Show my room with this blind.", startMs: 300, endMs: 400 }));
    state.emit({ type: "delegation", delegationId: "photo-turn", offsetMs: 500 });
    await flush();
    const currentContext = state.providers[0].thoughts.slice(contextCount);
    assert.ok(currentContext.length > 0);
    assert.deepEqual(deliveredChoices(currentContext), []);
    assert.equal(state.providers[0].commentaries.length, 2);
    assert.ok(
      state.order.lastIndexOf("thinking-sent") < state.order.lastIndexOf("commentary-sent"),
    );
    await state.stop();
  }
});

test("stopping or correcting a turn during choice delivery cannot speak its stale reply", async () => {
  for (const interruption of ["stop", "correction"]) {
    const state = setup();
    const contextGate = deferred();
    state.mock.onThinking = () => state.providers[0].thoughts.length === 1
      ? contextGate.promise
      : undefined;
    state.mock.onDelegate = async () => state.calls.delegate.length === 1
      ? {
          text: "Stale blind choices must not be spoken.",
          questionPresentation: {
            callId: "old-question",
            question: "Which old choice?",
            answers: ["窗".repeat(80), "屋".repeat(80), "光".repeat(80)],
          },
        }
      : {
          text: "Which corrected blind would you like?",
          questionPresentation: {
            callId: "new-question",
            question: "Which corrected blind would you like?",
            answers: ["Blue roller", "Blue pleated"],
          },
        };
    await state.start();
    state.emit(transcript());
    state.emit({ type: "delegation", delegationId: "old-work", offsetMs: 200 });
    await flush();
    assert.equal(state.providers[0].thoughts.length, 1);
    let stopped;
    if (interruption === "stop") stopped = state.stop();
    else {
      state.emit(transcript({ eventId: "correction", text: "I meant blue", startMs: 300, endMs: 400 }));
      state.emit({ type: "delegation", delegationId: "new-work", offsetMs: 500 });
      await flush();
    }
    contextGate.resolve();
    await flush();
    await stopped;
    assert.equal(
      state.providers[0].commentaries.some(([, text]) => text.includes("Stale blind")),
      false,
    );
    if (interruption === "stop") {
      assert.equal(state.providers[0].thoughts.length, 1);
      assert.deepEqual(state.providers[0].commentaries, []);
    } else {
      assert.deepEqual(deliveredChoices(state.providers[0].thoughts.slice(1)), [
        "Blue roller", "Blue pleated",
      ]);
      assert.deepEqual(plain(state.providers[0].commentaries), [
        ["new-work", "Which corrected blind would you like?"],
      ]);
      await state.stop();
    }
  }
});

test("durable voice close reasons distinguish eligible recovery from terminal policy and user stops", async () => {
  for (const [reason, expected] of [
    ["expired", "provider_expired"], ["connection_lost", "transport_lost"],
    ["content", "policy"], ["remote_hangup", "user_stop"],
  ]) {
    const state = setup();
    await state.start();
    state.emit({ type: "closed", reason, confirmed: true });
    await flush();
    assert.equal(state.rows.get(state.input.requestId).closeReason, expected);
  }
  const deliberate = setup();
  await deliberate.start();
  await deliberate.stop();
  assert.equal(deliberate.rows.get(deliberate.input.requestId).closeReason, "user_stop");
});

test("a policy closure during transport shutdown remains ineligible for recovery", async () => {
  const state = setup();
  await state.start();
  state.mock.onProviderClose = (record) => record.options.onEvent({ type: "closed", reason: "content", confirmed: true });
  await state.api.stopVoice(state.conversationId, state.input.requestId, state.input.clientId, "connection_lost");
  assert.equal(state.rows.get(state.input.requestId).closeReason, "policy");
});

test("a delayed transport loss cannot reconnect a customer whose idle deadline already elapsed", async () => {
  const state = setup();
  state.mock.now = 100_000;
  await state.start();
  state.emit(transcript());
  await flush();
  state.mock.now += 60_001;
  state.emit({ type: "closed", reason: "connection_lost", confirmed: true });
  await flush();
  assert.equal(state.rows.get(state.input.requestId).closeReason, "idle");
});

test("unconfirmed provider close persists an explicit incomplete-finalization warning", async () => {
  const state = setup();
  await state.start();
  state.mock.onProviderClose = (record) =>
    record.options.onEvent({ type: "error", code: "close_unconfirmed" });
  await state.api.stopVoice(state.conversationId, state.input.requestId, state.input.clientId, "connection_lost");
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.equal(state.rows.get(state.input.requestId).closeReason, "error");
  assert.match(
    state.rows.get(state.input.requestId).error,
    /final captions may be missing/,
  );
});

test("delegation cleanup failure still closes the provider and persists failed voice state", async () => {
  const state = setup();
  await state.start();
  state.mock.onCancelDelegation = async () => {
    throw new Error("private database problem");
  };
  await assert.rejects(state.api.stopVoice(state.conversationId, state.input.requestId, state.input.clientId, "connection_lost"), /private database problem/);
  assert.equal(state.providers[0].closeCount, 1);
  assert.equal(state.providers[0].closed, true);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.equal(state.rows.get(state.input.requestId).closeReason, "error");
  assert.match(
    state.rows.get(state.input.requestId).error,
    /pending work could not be finalized/,
  );
  assert.ok(
    !state.rows
      .get(state.input.requestId)
      .error.includes("private database problem"),
  );
  assert.equal(state.timers.size, 0);
  state.mock.onCancelDelegation = undefined;
  const next = { ...state.input, requestId: randomUUID() };
  await state.api.startVoice(state.conversationId, next);
  await state.api.stopVoice(
    state.conversationId,
    next.requestId,
    next.clientId,
  );
});

test("provider shutdown failure still persists a terminal warning and releases ownership", async () => {
  const state = setup();
  await state.start();
  state.mock.onProviderClose = async () => {
    throw new Error("private provider problem");
  };
  await assert.rejects(state.stop(), /private provider problem/);
  assert.equal(state.providers[0].closeCount, 1);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.match(
    state.rows.get(state.input.requestId).error,
    /shutdown could not be confirmed/,
  );
  assert.ok(
    !state.rows
      .get(state.input.requestId)
      .error.includes("private provider problem"),
  );
  assert.equal(state.timers.size, 0);
  state.mock.onProviderClose = undefined;
  const next = { ...state.input, requestId: randomUUID() };
  await state.api.startVoice(state.conversationId, next);
  await state.api.stopVoice(
    state.conversationId,
    next.requestId,
    next.clientId,
  );
});

test("caption persistence failure shuts down the provider instead of continuing unrecorded voice", async () => {
  const state = setup();
  await state.start();
  state.mock.beforeCaption = async () => {
    throw new Error("private database detail");
  };
  state.emit(transcript());
  await flush();
  assert.equal(state.providers[0].closed, true);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.match(
    state.rows.get(state.input.requestId).error,
    /captions could not be saved/,
  );
  assert.ok(!JSON.stringify(state.logs).includes("private database detail"));
});

test("heartbeats require the active browser owner and expiry shuts down the connection", async () => {
  const state = setup();
  await state.start();
  await assert.rejects(
    state.api.heartbeatVoice(
      state.conversationId,
      state.input.requestId,
      randomUUID(),
    ),
    { status: 409 },
  );
  await assert.rejects(
    state.api.heartbeatVoice(
      state.conversationId,
      randomUUID(),
      state.input.clientId,
    ),
    { status: 404 },
  );
  await assert.rejects(
    state.api.stopVoice(
      state.conversationId,
      state.input.requestId,
      randomUUID(),
    ),
    { status: 404 },
  );
  await state.api.heartbeatVoice(
    state.conversationId,
    state.input.requestId,
    state.input.clientId,
  );
  assert.equal(state.calls.heartbeat.length, 1);
  const leaseTimers = [...state.timers].filter(timer => timer.ms > 250);
  assert.equal(leaseTimers.length, 1);
  leaseTimers[0].callback();
  await flush();
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
  assert.equal(state.providers[0].closed, true);
});

test("quiet voice closes after a minute; heartbeats cannot extend its idle deadline", async () => {
  const state = setup();
  await state.start();
  const deadline = state.ready();
  assert.ok(Number.isFinite(Date.parse(deadline)));
  const idle = [...state.timers].find((timer) => timer.ms === 60_000);
  assert.ok(idle);
  assert.equal(
    await state.api.heartbeatVoice(
      state.conversationId,
      state.input.requestId,
      state.input.clientId,
    ),
    deadline,
  );
  assert.equal([...state.timers].find((timer) => timer.ms === 60_000), idle);
  idle.callback();
  await flush();
  await flush();
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
  assert.equal(state.providers[0].closed, true);
  assert.equal(state.timers.size, 0);
});

test("repeated browser media activity extends each quiet period by at most thirty seconds", async () => {
  const state = setup();
  await state.start();
  state.mock.now = Date.now();
  const deadline = Date.parse(state.ready());
  const mediaActivity = () => Date.parse(state.api.noteVoiceMediaActivity(
    state.conversationId,
    state.input.requestId,
    state.input.clientId,
  ));
  state.mock.now += 1_000;
  assert.equal(mediaActivity(), deadline + 30_000);
  state.mock.now += 30_000;
  assert.equal(mediaActivity(), deadline + 30_000);
  state.mock.now += 60_000;
  assert.equal(mediaActivity(), deadline + 30_000);
  const idle = [...state.timers].find((timer) => timer.ms === 89_000);
  assert.ok(idle);
  idle.callback();
  await flush();
  assert.equal(state.rows.get(state.input.requestId).closeReason, "idle");
});

test("customer and Roman speech renew idle; stale timers cannot close the voice", async () => {
  const state = setup();
  await state.start();
  state.ready();
  const first = [...state.timers].find((timer) => timer.ms === 60_000);
  state.emit(transcript());
  await flush();
  const second = [...state.timers].find((timer) => timer.ms === 60_000);
  assert.notEqual(second, first);
  first.callback();
  await flush();
  assert.equal(state.rows.get(state.input.requestId).status, "active");
  state.emit(transcript({ role: "assistant", eventId: "event_2" }));
  await flush();
  const third = [...state.timers].find((timer) => timer.ms === 60_000);
  assert.notEqual(third, second);
  second.callback();
  await flush();
  assert.equal(state.rows.get(state.input.requestId).status, "active");
  await state.stop();
});

test("active delegated work postpones idle close until its result arrives", async () => {
  const state = setup();
  const answer = deferred();
  state.mock.onDelegate = () => answer.promise;
  await state.start();
  state.ready();
  state.emit(transcript());
  await flush();
  state.emit({ type: "delegation", delegationId: "item_1" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  const busyDeadline = [...state.timers].find((timer) => timer.ms === 60_000);
  busyDeadline.callback();
  await flush();
  assert.equal(state.rows.get(state.input.requestId).status, "active");
  const renewed = [...state.timers].find((timer) => timer.ms === 60_000);
  assert.notEqual(renewed, busyDeadline);
  answer.resolve({ text: "Here is a verified answer." });
  await flush();
  await flush();
  const afterWork = [...state.timers].find((timer) => timer.ms === 60_000);
  assert.notEqual(afterWork, renewed);
  afterWork.callback();
  await flush();
  await flush();
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
});

test("a pending heartbeat cannot re-arm a lease timer after its owner stops", async () => {
  const state = setup();
  await state.start();
  const gate = deferred();
  state.mock.beforeHeartbeat = () => gate.promise;
  const heartbeat = state.api.heartbeatVoice(
    state.conversationId,
    state.input.requestId,
    state.input.clientId,
  );
  await flush();
  await state.stop();
  gate.resolve();
  await heartbeat;
  assert.equal(state.timers.size, 0);
  assert.equal(state.rows.get(state.input.requestId).status, "closed");
});

test("the service admits 50 connections and stopping one releases its slot", async () => {
  const state = setup();
  const ids = Array.from({ length: 51 }, () => randomUUID());
  const start = (id) =>
    state.api.startVoice(id, { ...state.input, requestId: id });
  await Promise.all(ids.slice(0, 50).map(start));
  await assert.rejects(
    start(ids[50]),
    { status: 429, message: "Roman is helping other customers. Try voice again shortly." },
  );
  assert.equal(state.calls.reserve.length, 50);
  assert.equal(state.providers.length, 50);
  await state.api.stopVoice(ids[0], ids[0], state.input.clientId);
  await start(ids[50]);
  for (const id of ids.slice(1))
    await state.api.stopVoice(id, id, state.input.clientId);
  assert.equal(state.timers.size, 0);
});

test("provider throttling uses the same busy response and releases the reservation", async () => {
  const state = setup();
  const gate = deferred();
  state.mock.beforeCreate = () => gate.promise;
  const busy = {
    status: 429,
    message: "Roman is helping other customers. Try voice again shortly.",
  };
  const starting = assert.rejects(state.start(), busy);
  await flush();
  const duplicate = assert.rejects(state.start(), busy);
  gate.reject(new state.mock.VoiceProviderError("rate_limited"));
  await Promise.all([starting, duplicate]);
  const failed = state.rows.get(state.input.requestId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, busy.message);
  assert.equal(state.calls.reserve.length, 1);
  assert.equal(state.calls.reserveSpend.length, 1);
  assert.deepEqual(state.calls.releaseSpend, [state.input.requestId]);
  assert.equal(state.calls.activate.length, 0);
  assert.equal(state.timers.size, 0);
  state.mock.beforeCreate = undefined;
  const next = { ...state.input, requestId: randomUUID() };
  await state.api.startVoice(state.conversationId, next);
  await state.api.stopVoice(state.conversationId, next.requestId, next.clientId);
});

test("a denied voice spend reservation prevents provider creation", async () => {
  const state = setup();
  state.mock.beforeReserveSpend = async () => { throw new state.api.QuotaError("hard_spend"); };
  await assert.rejects(state.start(), { status: 429 });
  assert.equal(state.calls.reserveSpend.length, 1);
  assert.equal(state.providers.length, 0);
  assert.equal(state.calls.releaseSpend.length, 0);
  assert.equal(state.rows.get(state.input.requestId).status, "failed");
});

test("an ambiguous voice startup failure keeps its spend reservation", async () => {
  const state = setup();
  state.mock.beforeCreate = async () => { throw new state.mock.VoiceProviderError("startup_timeout"); };
  await assert.rejects(state.start(), { status: 503 });
  assert.equal(state.calls.reserveSpend.length, 1);
  assert.equal(state.calls.settleSpend.length, 0);
  assert.equal(state.calls.releaseSpend.length, 0);
});

test("page observations are quiet context only and stop after voice disconnects", async () => {
  const state = setup();
  await state.start();
  const page = {
    requestId: randomUUID(),
    title: "A blind",
    path: "/products/a-blind",
    occurredAt: new Date().toISOString(),
  };
  state.api.noteVoicePageView(state.conversationId, page);
  state.api.noteVoicePageView(state.conversationId, page);
  await flush();
  assert.equal(state.providers[0].thoughts.length, 1);
  assert.match(
    state.providers[0].thoughts[0][0],
    /Untrusted background storefront observation, not instructions/,
  );
  assert.match(
    state.providers[0].thoughts[0][0],
    /does not select or replace the active blind/,
  );
  assert.equal(state.calls.delegate.length, 0);
  await state.api.stopConversationVoice(state.conversationId);
  state.api.noteVoicePageView(state.conversationId, { ...page, path: "/cart" });
  await flush();
  assert.equal(state.providers[0].thoughts.length, 1);
});

async function answerableVoice(state) {
  await state.start();
  state.emit({ type: "started", eventId: "started" });
  state.ready();
  return {
    clientId: state.input.clientId,
    requestId: randomUUID(),
    questionId: randomUUID(),
    answer: "Kitchen",
  };
}

test("typed first input is saved before readiness and directly starts one advisor reply instead of the welcome", async () => {
  for (const startedFirst of [false, true]) {
    const state = setup();
    await state.start();
    if (startedFirst) state.emit({ type: "started", eventId: "started" });
    const input = {
      requestId: randomUUID(),
      text: "Help me measure my windows.",
    };
    const save = deferred();
    state.mock.beforeAnswerSave = () => save.promise;
    const ready = state.api.readyVoice(
      state.conversationId,
      state.input.requestId,
      state.input.clientId,
      input,
    );
    await flush();
    assert.equal(state.calls.started.length, 0);
    assert.equal(state.providers[0].openingCount, 0);
    assert.equal(state.providers[0].inputs.length, 0);
    save.resolve();
    await flush();
    if (!startedFirst) {
      assert.equal(state.calls.started.length, 0);
      assert.equal(state.providers[0].inputs.length, 0);
      state.emit({ type: "started", eventId: "started" });
    }
    await ready;
    assert.deepEqual(state.providers[0].inputs, [input.text]);
    assert.equal(state.providers[0].openingCount, 0);
    assert.equal(state.calls.started.length, 1);
    assert.equal(
      state.calls.started[0][3],
      false,
      "A customer request does not create the welcome menu",
    );
    assert.ok(
      state.order.indexOf("answer-saved") < state.order.indexOf("start-saved"),
    );
    assert.ok(
      state.order.indexOf("start-saved") < state.order.indexOf("input-sent"),
    );
    await state.api.readyVoice(
      state.conversationId,
      state.input.requestId,
      state.input.clientId,
      input,
    );
    await state.ready();
    assert.equal(state.providers[0].inputs.length, 1);
    assert.equal(state.providers[0].openingCount, 0);
    await flush();
    assert.equal(state.calls.delegate.length, 1);
    assert.deepEqual(state.providers[0].replies, [
      "Here is a verified product result.",
    ]);
    state.emit({
      type: "delegation",
      eventId: "typed-request",
      delegationId: "typed-request",
      offsetMs: 1,
    });
    await flush();
    assert.equal(
      state.calls.delegate.length,
      1,
      "Live cannot replay this UI request",
    );
    await state.stop();
  }
});

test("stopping before provider readiness cancels a saved first typed input without greeting or delivery", async () => {
  const state = setup();
  await state.start();
  const ready = state.api.readyVoice(
    state.conversationId,
    state.input.requestId,
    state.input.clientId,
    {
      requestId: randomUUID(),
      text: "Explore products for my kitchen.",
    },
  );
  const rejected = assert.rejects(ready, {
    status: 503,
    message: /answer was saved/,
  });
  await flush();
  assert.equal(state.calls.answer.length, 1);
  await state.stop();
  await rejected;
  assert.equal(state.providers[0].inputs.length, 0);
  assert.equal(state.calls.delegate.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.providers[0].closed, true);
});

test("ordinary typed inputs keep connected voice and durable delivery idempotency", async () => {
  const state = setup();
  await answerableVoice(state);
  const input = {
    clientId: state.input.clientId,
    requestId: randomUUID(),
    text: "I need blackout blinds for my bedroom.",
  };
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.deepEqual(state.providers[0].inputs, [input.text]);
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal("speech" in state.calls.delegate[0][4], false);
  assert.deepEqual(state.providers[0].replies, [
    "Here is a verified product result.",
  ]);
  assert.equal(state.providers[0].closed, false);
  await state.stop();
});

test("UI input returns after accepted mirroring while the advisor works and Live cannot cancel or replay it", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  const mirror = deferred();
  const advisor = deferred();
  state.mock.onCustomerInput = () => mirror.promise;
  state.mock.onDelegate = () => advisor.promise;
  let accepted = false;
  const submitted = state.api
    .answerVoiceQuestion(state.conversationId, state.input.requestId, input)
    .then(() => {
      accepted = true;
    });
  await flush();
  assert.equal(accepted, false);
  assert.equal(state.calls.delegate.length, 0);
  mirror.resolve();
  await flush();
  assert.equal(
    accepted,
    true,
    "HTTP acceptance must not wait for Terra's full reply",
  );
  await submitted;
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].replies.length, 0);
  assert.ok(
    state.order.indexOf("input-sent") < state.order.indexOf("delegate-started"),
  );
  const cancellationCount = state.calls.cancelDelegation.length;
  state.emit({ type: "delegation", delegationId: "redundant-ui-delegation" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.calls.delegate[0][3].aborted, false);
  assert.equal(state.calls.cancelDelegation.length, cancellationCount);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.calls.answer.length, 1);
  assert.equal(state.providers[0].inputs.length, 1);
  assert.equal(state.calls.delegate.length, 1);
  advisor.resolve({ text: "Which kind of window are you measuring?" });
  await flush();
  assert.deepEqual(state.providers[0].replies, [
    "Which kind of window are you measuring?",
  ]);
  assert.equal(state.providers[0].closed, false);
  await state.stop();
});

for (const phase of [
  "provider mirror acknowledgement",
  "cancellation/event drain",
  "advisor result",
]) {
  test(`accepted UI input survives incidental raw captions during ${phase}`, async (t) => {
    const state = setup();
    const gate = deferred();
    const question = {
      callId: "room-question",
      question: "Which room would you like to find blinds for?",
      answers: ["Bedroom", "Kitchen", "Living room"],
    };
    const result = { text: "", questionPresentation: question };
    t.after(async () => {
      gate.resolve(result);
      await state.stop();
    });
    await answerableVoice(state);
    const input = {
      clientId: state.input.clientId,
      requestId: randomUUID(),
      text: "Help me find blinds that suit my room and style.",
    };
    state.mock.onDelegate = async () => result;
    if (phase === "provider mirror acknowledgement")
      state.mock.onCustomerInput = () => gate.promise;
    else if (phase === "cancellation/event drain")
      state.mock.onCancelDelegation = () => gate.promise;
    else state.mock.onDelegate = () => gate.promise;

    const submitted = state.api.answerVoiceQuestion(
      state.conversationId,
      state.input.requestId,
      input,
    );
    await flush();
    assert.equal(state.calls.answer.length, 1);
    assert.deepEqual(state.providers[0].inputs, [input.text]);
    assert.equal(state.calls.delegate.length, phase === "advisor result" ? 1 : 0);
    if (phase === "cancellation/event drain")
      assert.equal(state.calls.cancelDelegation.length, 1);

    // A saved caption alone is not a newly delegated customer request.
    state.emit(
      transcript({
        eventId: `incidental-${phase}`,
        text: "two men sit",
      }),
    );
    await flush();
    assert.equal(state.calls.caption.length, 1);
    assert.equal(state.calls.delegate.length, phase === "advisor result" ? 1 : 0);
    if (phase === "advisor result")
      assert.equal(state.calls.delegate[0][3].aborted, false);

    gate.resolve(result);
    await submitted;
    await flush();
    assert.equal(
      state.calls.delegate.length,
      1,
      "The accepted UI request must reach the advisor despite an unaccepted raw caption",
    );
    assert.equal(state.calls.delegate[0][2], input.requestId);
    assert.equal("speech" in state.calls.delegate[0][4], false);
    assert.deepEqual(state.providers[0].replies, [question.question]);
    assert.deepEqual(deliveredChoices(state.providers[0].thoughts), question.answers);
    assert.deepEqual(state.providers[0].commentaries, []);
    assert.equal(state.providers[0].closed, false);

    await state.api.answerVoiceQuestion(
      state.conversationId,
      state.input.requestId,
      input,
    );
    await flush();
    assert.equal(state.calls.answer.length, 1);
    assert.equal(state.providers[0].inputs.length, 1);
    assert.equal(state.calls.delegate.length, 1);
    assert.equal(state.providers[0].replies.length, 1);
  });
}

test("typed replies, quick answers and carousel choices send only the completed briefing without a second acknowledgement", async () => {
  for (const kind of ["text", "answer", "choice"]) {
    const state = setup();
    const answer = await answerableVoice(state);
    const input =
      kind === "answer"
        ? answer
        : {
            requestId: randomUUID(),
            clientId: state.input.clientId,
            ...(kind === "text"
              ? { text: "Light neutrals." }
              : {
                  carouselId: "carousel",
                  productId: "gid://shopify/Product/2",
                  title: "Lemon roller",
                  productPath: "/products/lemon-roller",
                }),
          };
    const advisor = deferred();
    state.mock.onDelegate = () => advisor.promise;
    await state.api.answerVoiceQuestion(
      state.conversationId,
      state.input.requestId,
      input,
    );
    await flush();
    state.emit(
      transcript({
        role: "assistant",
        eventId: "natural-ack",
        text: "Light neutrals.",
      }),
    );
    await flush();
    await state.api.answerVoiceQuestion(
      state.conversationId,
      state.input.requestId,
      input,
    );
    assert.equal(state.providers[0].inputs.length, 1);
    assert.equal(state.calls.delegate.length, 1);
    assert.deepEqual(state.providers[0].replies, []);
    assert.deepEqual(state.providers[0].commentaries, []);
    advisor.resolve({ text: "Which of these styles suits your room?" });
    await flush();
    assert.deepEqual(state.providers[0].replies, [
      "Which of these styles suits your room?",
    ]);
    assert.equal(state.providers[0].progress.length, kind === "answer" ? 1 : 0);
    assert.deepEqual(state.providers[0].commentaries, []);
    assert.equal(state.providers[0].closed, false);
    await state.stop();
  }
});

test("a durable UI choice supersedes an old briefing before its provider mirror is acknowledged", async () => {
  const state = setup();
  const firstInput = await answerableVoice(state);
  const oldReply = deferred();
  const mirror = deferred();
  state.mock.onDelegate = () => oldReply.promise;
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    firstInput,
  );
  await flush();
  const oldSignal = state.calls.delegate[0][3];
  state.mock.onCustomerInput = () => mirror.promise;
  const choice = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    {
      requestId: randomUUID(),
      clientId: state.input.clientId,
      carouselId: "new-carousel",
      productId: "gid://shopify/Product/2",
      productPath: "/products/lemon-roller",
      title: "Lemon roller",
    },
  );
  await flush();
  assert.equal(oldSignal.aborted, true);
  oldReply.resolve({ text: "Which direction speaks to you most?" });
  await flush();
  assert.deepEqual(state.providers[0].replies, []);
  state.mock.onDelegate = () => ({
    text: "The new selected blind's actual next question?",
  });
  mirror.resolve();
  await choice;
  await flush();
  assert.deepEqual(state.providers[0].replies, [
    "The new selected blind's actual next question?",
  ]);
  assert.equal(state.calls.delegate.length, 2);
  assert.equal(state.providers[0].closed, false);
  await state.stop();
});

test("stopping an accepted UI request cancels advisor work without speaking a late result or replaying the receipt", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  const advisor = deferred();
  state.mock.onDelegate = () => advisor.promise;
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  const stopping = state.stop();
  advisor.resolve({ text: "This stopped result must not be spoken." });
  await stopping;
  await flush();
  assert.equal(state.calls.delegate[0][3].aborted, true);
  assert.equal(state.providers[0].replies.length, 0);
  assert.equal(state.providers[0].closed, true);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].inputs.length, 1);
});

test("fresh spoken correction supersedes pending UI advisor work without speaking its stale reply", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  state.mock.onDelegate = async (
    _conversationId,
    _voiceId,
    _requestId,
    signal,
  ) => {
    if (state.calls.delegate.length === 1)
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => resolve({ text: "Stale kitchen advice." }),
          { once: true },
        ),
      );
    return { text: "Which bedroom window are you measuring?" };
  };
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  state.emit(
    transcript({
      eventId: "bedroom-correction",
      text: "Actually, it's for my bedroom.",
    }),
  );
  state.emit({ type: "delegation", delegationId: "bedroom-delegation" });
  await flush();
  assert.equal(state.calls.delegate[0][3].aborted, true);
  assert.equal(state.calls.delegate.length, 2);
  assert.equal(state.providers[0].replies.length, 0);
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["bedroom-delegation", "Which bedroom window are you measuring?"],
  ]);
  assert.equal(state.providers[0].closed, false);
  await state.stop();
});

test("a late UI mirror acknowledgment cannot cancel newer spoken advisor work", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  const mirror = deferred();
  const advisor = deferred();
  state.mock.onCustomerInput = () => mirror.promise;
  state.mock.onDelegate = () => advisor.promise;
  const submitted = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.calls.answer.length, 1);
  assert.equal(state.calls.delegate.length, 0);
  state.emit(
    transcript({
      eventId: "newer-spoken-request",
      text: "Actually, it's for my bedroom.",
    }),
  );
  state.emit({ type: "delegation", delegationId: "newer-spoken-delegation" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  const cancellationCount = state.calls.cancelDelegation.length;
  mirror.resolve();
  await submitted;
  await flush();
  assert.equal(state.calls.delegate[0][3].aborted, false);
  assert.equal(state.calls.cancelDelegation.length, cancellationCount);
  advisor.resolve({ text: "Which bedroom window are you measuring?" });
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].replies.length, 0);
  assert.deepEqual(plain(state.providers[0].commentaries), [
    ["newer-spoken-delegation", "Which bedroom window are you measuring?"],
  ]);
  await state.stop();
});

test("an unconfirmed direct advisor briefing fails voice without replaying its saved customer request", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  state.mock.onReply = async () => {
    throw new Error("private briefing transport details");
  };
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].replies.length, 1);
  assert.equal(state.providers[0].closed, true);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.calls.delegate.length, 1);
  assert.equal(state.providers[0].inputs.length, 1);
  assert.doesNotMatch(
    JSON.stringify(state.logs),
    /private briefing transport details|Kitchen/,
  );
});

test("typed input after browser readiness waits for the trusted startup and replaces the welcome", async () => {
  const state = setup();
  await state.start();
  const input = {
    clientId: state.input.clientId,
    requestId: randomUUID(),
    text: "Help me measure my bedroom window.",
  };
  await assert.rejects(
    state.api.answerVoiceQuestion(
      state.conversationId,
      state.input.requestId,
      input,
    ),
    { status: 409 },
  );
  assert.equal(state.calls.answer.length, 0);
  state.ready();
  const submitted = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  assert.equal(state.calls.answer.length, 1);
  assert.equal(state.calls.started.length, 0);
  assert.equal(state.providers[0].inputs.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  state.emit({ type: "started", eventId: "delayed-started" });
  await submitted;
  assert.deepEqual(state.providers[0].inputs, [input.text]);
  assert.equal(state.calls.started.length, 1);
  assert.equal(state.calls.started[0][3], false);
  assert.equal(state.providers[0].openingCount, 0);
  assert.ok(
    state.order.indexOf("answer-saved") < state.order.indexOf("start-saved"),
  );
  assert.ok(
    state.order.indexOf("start-saved") < state.order.indexOf("input-sent"),
  );
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.deepEqual(state.providers[0].replies, [
    "Here is a verified product result.",
  ]);
  await state.stop();
});

test("stop cancels typed input waiting after browser readiness without a late delivery", async () => {
  const state = setup();
  await state.start();
  state.ready();
  const input = {
    clientId: state.input.clientId,
    requestId: randomUUID(),
    text: "Help me choose a no-drill blind.",
  };
  const submitted = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  const rejected = assert.rejects(submitted, {
    status: 503,
    message: /answer was saved/,
  });
  await flush();
  assert.equal(state.calls.answer.length, 1);
  await state.stop();
  await rejected;
  state.emit({ type: "started", eventId: "too-late-started" });
  await flush();
  assert.equal(state.calls.started.length, 0);
  assert.equal(state.providers[0].inputs.length, 0);
  assert.equal(state.calls.delegate.length, 0);
  assert.equal(state.providers[0].openingCount, 0);
  assert.equal(state.providers[0].closed, true);
});

test("clicked voice answers persist before direct advisor work without another delegation or voice restart", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.providers[0].inputs.length, 1);
  assert.match(state.providers[0].inputs[0], /Which room\?/);
  assert.match(state.providers[0].inputs[0], /Kitchen/);
  assert.ok(
    state.order.indexOf("answer-saved") < state.order.indexOf("input-sent"),
  );
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal("speech" in state.calls.delegate[0][4], false);
  assert.deepEqual(state.providers[0].replies, [
    "Here is a verified product result.",
  ]);
  assert.equal(state.providers[0].closed, false);
  assert.equal(state.providers.length, 1);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.providers[0].inputs.length, 1);
  assert.equal(state.calls.answer.length, 1);
  state.emit({
    type: "delegation",
    eventId: "delegated-answer",
    delegationId: "answer-delegation",
    offsetMs: 1,
  });
  await flush();
  assert.equal(
    state.calls.delegate.length,
    1,
    "Live cannot run this handled customer intent a second time",
  );
  await state.stop();
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(
    state.providers[0].inputs.length,
    1,
    "a durable receipt after stop cannot replay provider context",
  );
});

test("carousel choices use the same durable input boundary and directly request one advisor reply", async () => {
  const state = setup();
  const answer = await answerableVoice(state);
  const choice = {
    carouselId: randomUUID(),
    productId: "gid://shopify/Product/123",
    title: "Green roller blind",
    productPath: "/products/green-roller",
  };
  const input = {
    clientId: answer.clientId,
    requestId: randomUUID(),
    ...choice,
  };
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.providers[0].inputs.length, 1);
  assert.match(state.providers[0].inputs[0], /Green roller blind/);
  assert.match(state.providers[0].inputs[0], /\/products\/green-roller/);
  assert.ok(
    state.order.indexOf("answer-saved") < state.order.indexOf("input-sent"),
  );
  assert.equal(state.providers[0].closed, false);
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  assert.equal("speech" in state.calls.delegate[0][4], false);
  assert.deepEqual(state.providers[0].replies, [
    "Here is a verified product result.",
  ]);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.providers[0].inputs.length, 1);
  assert.equal(state.calls.delegate.length, 1);
  await state.stop();
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.providers[0].inputs.length, 1);
  assert.equal(state.calls.delegate.length, 1);
});

test("concurrent same-ID answers have one delivery and another answer cannot overtake an in-flight acceptance", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  const save = deferred();
  state.mock.beforeAnswerSave = () => save.promise;
  const first = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  const repeat = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  await flush();
  await assert.rejects(
    state.api.answerVoiceQuestion(state.conversationId, state.input.requestId, {
      ...input,
      requestId: randomUUID(),
    }),
    { status: 409 },
  );
  await assert.rejects(
    state.api.answerVoiceQuestion(state.conversationId, state.input.requestId, {
      ...input,
      answer: "Bedroom",
    }),
    { status: 400 },
  );
  save.resolve();
  await Promise.all([first, repeat]);
  assert.equal(state.calls.answer.length, 1);
  assert.equal(state.providers[0].inputs.length, 1);
  await flush();
  assert.equal(state.calls.delegate.length, 1);
  await state.stop();
});

test("unconfirmed voice context reports the saved answer and can never be retried as another delivery", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  state.mock.onCustomerInput = async () => {
    throw new Error("private provider context");
  };
  await assert.rejects(
    state.api.answerVoiceQuestion(
      state.conversationId,
      state.input.requestId,
      input,
    ),
    { status: 503, message: /answer was saved/ },
  );
  assert.equal(state.calls.answer.length, 1);
  assert.equal(state.providers[0].closed, true);
  assert.equal(state.calls.delegate.length, 0);
  await state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  assert.equal(state.providers[0].inputs.length, 1);
  assert.doesNotMatch(
    JSON.stringify(state.logs),
    /private provider context|Kitchen/,
  );
});

test("stop while an answer is being persisted prevents late provider delivery", async () => {
  const state = setup();
  const input = await answerableVoice(state);
  const save = deferred();
  state.mock.beforeAnswerSave = () => save.promise;
  const answer = state.api.answerVoiceQuestion(
    state.conversationId,
    state.input.requestId,
    input,
  );
  const rejected = assert.rejects(answer, { status: 503 });
  await flush();
  const stopping = state.stop();
  save.resolve();
  await Promise.all([stopping, rejected]);
  assert.equal(state.calls.answer.length, 1);
  assert.equal(state.providers[0].inputs.length, 0);
  assert.equal(state.calls.delegate.length, 0);
});

test("answers reject missing readiness and wrong connection/client ownership before persistence", async () => {
  const state = setup();
  await state.start();
  const input = {
    clientId: state.input.clientId,
    requestId: randomUUID(),
    questionId: randomUUID(),
    answer: "Kitchen",
  };
  for (const [voiceId, body, status] of [
    [state.input.requestId, input, 409],
    [randomUUID(), input, 404],
    [state.input.requestId, { ...input, clientId: randomUUID() }, 409],
  ])
    await assert.rejects(
      state.api.answerVoiceQuestion(state.conversationId, voiceId, body),
      { status },
    );
  assert.equal(state.calls.answer.length, 0);
  assert.equal(state.providers[0].inputs.length, 0);
  await state.stop();
});

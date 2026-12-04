import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: ["admin/conversations/runner.server.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [
    {
      name: "guide-activity-boundaries",
      setup(build) {
        build.onResolve(
          { filter: /visualizations\/tools\.server$|upload-analysis\.server$/ },
          (args) => ({ path: args.path, namespace: "gallery-disabled" }),
        );
        build.onLoad({ filter: /.*/, namespace: "gallery-disabled" }, () => ({
          contents: "export const createVisualizationTurn=async()=>undefined; export const prepareUploadAnalysis=async()=>undefined; export const withUploadAnalysis=h=>h;",
        }));
        build.onResolve(
          {
            filter:
              /availability\.server$|repository\.server$|model\.server$|browser-tools\.server$|measurements\/service\.server$|guides\/(?:library|summary-reader)\.server$|quota\/text-spend\.server$/,
          },
          (args) => ({
            path: args.importer.endsWith("text-allowance.server.ts") && args.path === "./repository.server"
              ? "../usage/repository.server"
              : args.path,
            namespace: "stub",
          }),
        );
        build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
          contents: path.endsWith("text-spend.server")
            ? "export const createTextSpendGuard=()=>({check(){},committed(){},unconfirmed(){}});"
            : path.endsWith("model.server")
            ? "export const TEXT_MODEL='synthetic'; export const generateReply=(options)=>mock.generate(options); export class ModelResponseError extends Error {}; export const providerFailureDiagnostics=()=>({})"
            : path.endsWith("availability.server")
              ? "export const assertServiceAvailable=async()=>{}; export const isServiceSuspended=()=>false; export const UNAVAILABLE_MESSAGE='Roman is currently unavailable';"
              : path.endsWith("library.server")
                ? `export const readLibraryInventory=(...args)=>{mock.libraryReads.push(args);return []};
                 export const readBoundLibrarySource=()=>undefined;
                 export const readBoundLibrarySummaries=()=>[];
                 export const readCachedLibraryDiscovery=()=>undefined;
                 export const discardLibraryTurn=(...args)=>mock.libraryDiscards.push(args);
                 export const saveLibraryDiscovery=()=>{throw Error('Unexpected library discovery')};
                 export const readLibraryGuides=()=>{throw Error('Unexpected library read')};
                 export const bindLibrarySource=()=>{throw Error('Unexpected library binding')};
                 export const clearLibrarySession=(id)=>mock.libraryClears.push(id);`
                : path.endsWith("summary-reader.server")
                  ? "export const createGuideSummaryReader=()=>undefined;"
                : path.includes("usage")
                  ? "export const recordModelUsage=async()=>{}; export const recordReplyModelUsage=async()=>{};"
                  : path.endsWith("browser-tools.server")
                    ? "export const requestBrowserTool=()=>{throw Error('Unexpected browser action');};"
                    : path.includes("measurements")
                      ? "export const executeMeasurementTool=()=>{throw Error('Unexpected measurement action');};"
                      : `export const beginTurn=(...args)=>mock.begin(...args);
                   export const finishTurn=(...args)=>mock.finish(...args);
                   export const getSnapshot=(...args)=>mock.snapshot(...args);
                   export const getGuideProductPage=async()=>undefined;
                   export const saveReplyProgress=async()=>{};
             export const readReplyProgress=async()=>undefined;
             export const pollReplyStream=async()=>undefined;
             export const releaseReplyStream=async()=>{};
             export const replayTextTurn=async()=>null; export const claimReplyStream=async(id)=>{
               const row=await mock.snapshot(id);
               const message=row.messages.find((item)=>item.role==="assistant" && item.status==="pending");
               return message && {id:"fixture-lease",assistantId:message.id};
             };
             export const getConversationReadHead=async(id)=>({revision:mock.rows.get(id).revision,pendingRequestId:null});
                   export const getFinishedTurn=()=>undefined;
                   export const failPending=async()=>{};
                   export const TURN_LEASE_SECONDS=30;
                   export const renewTurnLease=async()=>true;
                   export const endConversation=(...args)=>mock.end(...args);`,
        }));
      },
    },
  ],
});

const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup() {
  const rows = new Map();
  const generations = [];
  const logs = [];
  let next = 0;
  const mock = {
    rows,
    libraryReads: [],
    libraryClears: [],
    libraryDiscards: [],
    snapshot: async (id) => {
      const row = rows.get(id);
      return plain({
        ...row,
        busy: row.messages.some((item) => item.status === "pending"),
        messages: row.messages.filter(
          (item) => item.role !== "context" || item.status === "failed",
        ),
      });
    },
    begin: async (id, input, voiceId) => {
      const row = rows.get(id) ?? {
        id,
        status: "active",
        revision: 0,
        tools: [],
        messages: [],
      };
      const assistantId = `reply-${++next}`;
      row.messages.push({
        id: assistantId,
        role: voiceId ? "context" : "assistant",
        status: "pending",
        parts: [],
      });
      row.revision++;
      rows.set(id, row);
      return {
        assistantId,
        spend: { sessionId: "fixture-visit", sessionUsd: 0, sessionSpendReadAt: 0 },
        snapshot: await mock.snapshot(id),
        history: [],
        origin: "https://store.example",
      };
    },
    finish: async (id, assistantId, result) => {
      await mock.beforeFinish?.();
      const row = rows.get(id);
      const message = row.messages.find((item) => item.id === assistantId);
      if (!message || message.status !== "pending") return false;
      message.status =
        result.status === "cancelled" ? "complete" : result.status;
      row.revision++;
      return true;
    },
    end: async (id) => {
      const row = rows.get(id);
      row.status = "ended";
      row.messages.forEach((item) => {
        item.status = "complete";
      });
      row.revision++;
      return mock.snapshot(id);
    },
    generate: ({ onText, signal, onGuideReading, libraryReuse, onDraft }) => {
      const result = deferred();
      generations.push({
        text: onText,
        signal,
        reading: onGuideReading,
        library: libraryReuse,
        draft: onDraft,
        result,
      });
      return result.promise;
    },
  };
  const module = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require,
    mock,
    process: { env: {} },
    AbortController,
    AbortSignal,
    ReadableStream, TextEncoder, setTimeout, clearTimeout, setInterval, clearInterval,
    URL,
    console: { error: (...args) => logs.push(args), info: () => {} },
  });
  const api = module.exports;
  const start = async (voice = false, id = "chat") => {
    const requestId = `request-${next + 1}`;
    const done = voice
      ? api.runVoiceDelegation(
          id,
          "voice-1",
          requestId,
          new AbortController().signal,
        )
      : api.startTurn(id, { requestId, text: "A synthetic request" });
    await flush();
    return { generation: generations.at(-1), done };
  };
  return { api, mock, rows, logs, start };
}

async function eventFrom(reader) {
  const result = await reader.read();
  if (result.done) return;
  const frame = new TextDecoder().decode(result.value);
  assert.match(frame, /^data: .*\n\n$/);
  return JSON.parse(frame.slice(6));
}

test("text SSE replays current drafts, retracts discarded attempts and announces the committed snapshot", async () => {
  const ctx = setup();
  const { generation } = await ctx.start();
  const signal = new AbortController().signal;
  const header = { productIds: [], question: "Which room?", answers: ["Lounge", "Kitchen"], text: "" };
  const first = (await ctx.api.openReplyEvents("chat", signal)).getReader();
  assert.equal((await eventFrom(first)).type, "refresh");
  generation.draft(header);
  assert.deepEqual((await eventFrom(first)).draft, header);
  generation.draft({ ...header, text: "Some words" });
  assert.equal((await eventFrom(first)).draft.text, "Some words");
  // Reconnection catches up without replaying a token log or altering the durable row.
  const other = (await ctx.api.openReplyEvents("chat", signal)).getReader();
  assert.equal((await eventFrom(other)).type, "refresh");
  const replay = await eventFrom(other);
  assert.equal(replay.attempt, 1);
  assert.equal(replay.draft.text, "Some words");
  const snapshot = await ctx.api.readConversation("chat");
  assert.equal(snapshot.messages[0].id, replay.assistantId);
  assert.equal(snapshot.streamRevision, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /Some words/);

  generation.draft(null);
  assert.deepEqual(await eventFrom(first), { type: "draft", assistantId: replay.assistantId, attempt: 2, draft: null });
  generation.draft({ ...header, text: "Revised" });
  assert.equal((await eventFrom(first)).attempt, 2);
  await other.cancel();
  const saving = deferred();
  ctx.mock.beforeFinish = () => saving.promise;
  generation.result.resolve({ text: "Revised", model: "synthetic" });
  await flush();
  assert.equal((await ctx.api.readConversation("chat")).busy, true);
  saving.resolve();
  assert.equal((await eventFrom(first)).type, "refresh");
  assert.equal((await ctx.api.readConversation("chat")).busy, false);
  assert.equal(await eventFrom(first), undefined);
  const late = (await ctx.api.openReplyEvents("chat", signal)).getReader();
  assert.equal((await eventFrom(late)).type, "refresh");
  assert.equal(await eventFrom(late), undefined);
});

test("slow and disconnected readers stay bounded and never cancel the reply", async () => {
  const ctx = setup();
  const { generation } = await ctx.start();
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const clients = await Promise.all(controllers.map(async (controller) => (await ctx.api.openReplyEvents("chat", controller.signal)).getReader()));
  await assert.rejects(() => ctx.api.openReplyEvents("chat", new AbortController().signal), (error) => error.status === 429);
  controllers[0].abort();
  const replacement = (await ctx.api.openReplyEvents("chat", new AbortController().signal)).getReader();
  await replacement.cancel();
  const header = { productIds: [], question: "Which room?", answers: [], text: "" };
  for (let i = 1; i <= 100; i++) generation.draft({ ...header, text: "x".repeat(i) });
  assert.equal((await eventFrom(clients[1])).type, "refresh");
  assert.equal((await eventFrom(clients[1])).draft.text.length, 100);
  assert.equal(generation.signal.aborted, false);
  for (const reader of clients) await reader.cancel();
  generation.result.resolve({ text: "Done", model: "synthetic" });
  await flush();
});

for (const voice of [false, true]) {
  test(`${voice ? "voice" : "text"} guide activity advances poll versions, clears and never exposes voice briefing text`, async () => {
    const ctx = setup();
    const { generation, done } = await ctx.start(voice);
    assert.deepEqual(plain(generation.library.inventory), []);
    assert.deepEqual(plain(ctx.mock.libraryReads), [
      ["chat", "https://store.example"],
    ]);
    const before = await ctx.api.readConversation("chat");
    assert.equal(before.streamRevision, 0);
    if (voice) generation.text("PRIVATE_UNSPOKEN_BRIEFING");
    if (voice) {
      assert.equal(generation.draft, undefined);
      const reader = (await ctx.api.openReplyEvents("chat", new AbortController().signal)).getReader();
      assert.equal((await eventFrom(reader)).type, "refresh");
      assert.equal(await eventFrom(reader), undefined);
    }
    assert.equal(
      (await ctx.api.readConversation("chat", before)).unchanged,
      true,
    );
    const kinds = ["measuring"];
    generation.reading(kinds);
    kinds.push("fitting"); // Callback input ownership cannot mutate public state.
    const reading = await ctx.api.readConversation("chat", before);
    assert.deepEqual(plain(reading.readingGuides), ["measuring"]);
    assert.equal(reading.streamRevision, 1);
    assert.doesNotMatch(JSON.stringify(reading), /PRIVATE_UNSPOKEN_BRIEFING/);
    generation.reading(["measuring"]);
    assert.equal(
      (await ctx.api.readConversation("chat", reading)).unchanged,
      true,
    );
    generation.reading(["measuring", "fitting"]);
    const both = await ctx.api.readConversation("chat", reading);
    assert.equal(both.streamRevision, 2);
    generation.reading(undefined);
    const cleared = await ctx.api.readConversation("chat", both);
    assert.equal(cleared.readingGuides, undefined);
    assert.equal(cleared.streamRevision, 3);
    generation.reading(["fitting"]);
    generation.result.resolve({ text: "Done", model: "synthetic" });
    await done;
    await flush();
    const final = await ctx.api.readConversation("chat");
    assert.equal(final.busy, false);
    assert.equal(final.readingGuides, undefined);
    assert.equal(final.streamRevision, 0);
    assert.deepEqual(ctx.mock.libraryClears, []);
    assert.ok(
      ctx.rows
        .get("chat")
        .messages.every((message) => !Object.hasOwn(message, "readingGuides")),
    );
  });
}

test("provider failure clears reading activity and preserves the failed outcome", async () => {
  const ctx = setup();
  const { generation, done } = await ctx.start(true);
  generation.reading(["fitting"]);
  generation.result.reject(new Error("PRIVATE_PROVIDER_FAILURE"));
  await done;
  const final = await ctx.api.readConversation("chat");
  assert.equal(final.readingGuides, undefined);
  assert.equal(final.busy, false);
  assert.equal(final.messages[0].status, "failed");
  assert.doesNotMatch(JSON.stringify(ctx.logs), /PRIVATE_PROVIDER_FAILURE/);
  assert.deepEqual(ctx.mock.libraryClears, []);
  assert.equal(ctx.mock.libraryDiscards.length, 1);
  assert.equal(ctx.mock.libraryDiscards[0][0], "chat");
});

test("cancel clears activity before persistence, and obsolete callbacks cannot affect a replacement", async () => {
  const ctx = setup();
  const first = await ctx.start(true);
  first.generation.reading(["measuring"]);
  const reading = await ctx.api.readConversation("chat");
  const finish = deferred();
  ctx.mock.beforeFinish = () => finish.promise;
  const cancelled = ctx.api.cancelVoiceDelegation("chat", "voice-1");
  const clearing = await ctx.api.readConversation("chat", reading);
  assert.equal(clearing.readingGuides, undefined);
  assert.equal(clearing.streamRevision, reading.streamRevision + 1);
  finish.resolve();
  await cancelled;
  assert.deepEqual(ctx.mock.libraryClears, []);
  assert.equal(ctx.mock.libraryDiscards.length, 1);
  assert.equal(ctx.mock.libraryDiscards[0][0], "chat");
  ctx.mock.beforeFinish = undefined;
  const second = await ctx.start(true);
  const cleanupAtReplacement = ctx.mock.libraryDiscards.length;
  second.generation.reading(["fitting"]);
  first.generation.reading(["measuring"]);
  first.generation.result.resolve({ text: "Stale", model: "synthetic" });
  await first.done;
  assert.equal(
    ctx.mock.libraryDiscards.length,
    cleanupAtReplacement,
    "Obsolete generation cleanup cannot erase a replacement's library evidence",
  );
  const replacement = await ctx.api.readConversation("chat");
  assert.deepEqual(plain(replacement.readingGuides), ["fitting"]);
  assert.equal(replacement.busy, true);
  second.generation.result.resolve({ text: "Current", model: "synthetic" });
  await second.done;
});

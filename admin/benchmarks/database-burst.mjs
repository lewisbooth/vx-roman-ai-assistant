import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PrismaClient } from "@prisma/client";
import { createTestMedia } from "../tests/helpers/blob.mjs";
import { createTestDatabase } from "../tests/helpers/database.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const serve = join(root, "dev/serve.mjs");
const loopback = "127.0.0.1";
const secret = "roman-burst-benchmark-synthetic-app-secret";
const shops = ["hd-dev-single.myshopify.com", "hd-dev-multi.myshopify.com"];
const prompt = "This is an isolated database benchmark turn.";
const replyText = "The isolated database benchmark reply is ready.";
const replyQuestion = "What would you like to do next?";
const replyAnswers = ["Explore products", "Help me measure"];
const measurementCallPrefix = "bench_measure_";
const turnMetricsPrefix = "[Roman] Advisor turn metrics. ";
const timedWrites = ["textSpendAdmission", "textSpendSettlement", "replyPublication"];
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const runtimeProbe = new URL("./runtime-probe.mjs", import.meta.url).href;

function integer(value, label, min, max) {
  if (!/^\d+$/.test(value) || +value < min || +value > max)
    throw new Error(`${label} must be an integer in ${min}–${max}.`);
  return +value;
}

const { values: args } = parseArgs({
  options: {
    build: { type: "string", default: "build/server/index.js" },
    mode: { type: "string", default: "turn" },
    "text-transport": { type: "string" },
    "linked-gallery": { type: "boolean", default: false },
    "background-reads": { type: "boolean", default: false },
    "tool-rounds": { type: "string", default: "0" },
    "recent-usage": { type: "string", default: "0" },
    concurrency: { type: "string", default: "30,50,100" },
    "history-turns": { type: "string", default: "0,132" },
    "pace-ms": { type: "string", default: "0" },
    "provider-ms": { type: "string", default: "4000" },
    "deadline-ms": { type: "string", default: "110000" },
    repeats: { type: "string", default: "1" },
    instances: { type: "string", default: "1" },
    "duration-s": { type: "string", default: "0" },
    "interval-ms": { type: "string", default: "0" },
    "expect-session-refusals": { type: "string", default: "0" },
    "sessions-per-hour": { type: "string" },
    "sql-connections": { type: "string" },
    "app-worker-threads": { type: "string" },
    "assert-clean": { type: "boolean", default: false },
  },
});
const options = {
  build: resolve(root, args.build),
  mode: args.mode,
  ...(args.mode === "turn" ? {
    textTransport: args["text-transport"] ?? "full", linkedGallery: args["linked-gallery"], backgroundReads: args["background-reads"],
  } : {}),
  concurrency: args.concurrency.split(",").map((v) => integer(v, "concurrency", 1, 500)),
  histories: args["history-turns"].split(",").map((v) => integer(v, "history-turns", 0, 250)),
  paceMs: integer(args["pace-ms"], "pace-ms", 0, 30_000),
  toolRounds: integer(args["tool-rounds"], "tool-rounds", 0, 8),
  recentUsage: integer(args["recent-usage"], "recent-usage", 0, 20_000),
  providerMs: integer(args["provider-ms"], "provider-ms", 0, 30_000),
  deadlineMs: integer(args["deadline-ms"], "deadline-ms", 150, 180_000),
  repeats: integer(args.repeats, "repeats", 1, 10),
  instances: integer(args.instances, "instances", 1, 8),
  durationSeconds: integer(args["duration-s"], "duration-s", 0, 7200),
  intervalMs: integer(args["interval-ms"], "interval-ms", 0, 60_000),
  expectedSessionRefusals: integer(args["expect-session-refusals"], "expect-session-refusals", 0, 500),
  sessionsPerHour: args["sessions-per-hour"] === undefined ? undefined : integer(args["sessions-per-hour"], "sessions-per-hour", 1, 10000),
  sqlConnections: args["sql-connections"] === undefined ? undefined : integer(args["sql-connections"], "sql-connections", 1, 500),
  appWorkerThreads: args["app-worker-threads"] === undefined ? undefined : integer(args["app-worker-threads"], "app-worker-threads", 1, 32),
};
if (!["turn", "bootstrap", "bootstrap-gallery"].includes(options.mode))
  throw new Error("mode must be turn, bootstrap, or bootstrap-gallery.");
if (args["text-transport"] !== undefined &&
    (options.mode !== "turn" || !["full", "compact"].includes(options.textTransport)))
  throw new Error("text-transport must be full or compact and is only valid in turn mode.");
if (args["linked-gallery"] && options.mode !== "turn")
  throw new Error("linked-gallery is only valid in turn mode.");
if (args["background-reads"] && options.mode !== "turn")
  throw new Error("background-reads is only valid in turn mode.");
if ((options.toolRounds || options.recentUsage) && options.mode !== "turn")
  throw new Error("tool-rounds and recent-usage are only valid in turn mode.");
if ((options.durationSeconds || options.intervalMs) && options.mode !== "turn")
  throw new Error("duration-s and interval-ms repeat turns on the same admitted conversations.");
if (options.expectedSessionRefusals && options.mode === "turn")
  throw new Error("expect-session-refusals is for fresh chat bootstrap scenarios.");
if (!/^sqlserver:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?;/i.test(process.env.ROMAN_TEST_DATABASE_URL ?? ""))
  throw new Error("The database benchmark requires a loopback SQL Server master fixture.");
await access(options.build);

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

async function closeServer(server) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

async function localProvider() {
  let requests = 0;
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      const data = [];
      for await (const chunk of request) data.push(chunk);
      const { model, service_tier, input } = JSON.parse(Buffer.concat(data));
      requests++;
      const id = randomUUID();
      const measurementReads = Array.isArray(input) ? input.filter((item) =>
        item.type === "function_call_output" && item.call_id?.startsWith(measurementCallPrefix)).length : 0;
      const readMeasurements = measurementReads < options.toolRounds;
      const item = {
        type: "function_call", id, name: readMeasurements ? "get_measurements" : "ask_question",
        call_id: readMeasurements ? measurementCallPrefix + id : id,
      };
      // Only the public message is streamed. The terminal call reviews private
      // memory with null, exactly as a real no-change turn would.
      const parameters = JSON.stringify(readMeasurements ? {
        productPath: `/products/benchmark-roller-blind-${measurementReads + 1}`,
      } : {
        productIds: [], question: replyQuestion,
        answers: replyAnswers, navigationActions: [],
        message: replyText, memoryUpdate: null,
      });
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
      const write = (type, event) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...event })}\n\n`);
      // Leave most of the simulated model interval for independent client SSE
      // subscriptions. A turn may legitimately finish before they connect.
      await delay(Math.floor(options.providerMs / 4), undefined, { ref: false });
      if (response.destroyed) return;
      write("response.output_item.added", { output_index: 0, item: { ...item, arguments: "" } });
      write("response.function_call_arguments.delta", { output_index: 0, item_id: id, delta: parameters });
      await delay(Math.ceil(options.providerMs * 3 / 4), undefined, { ref: false });
      if (response.destroyed) return;
      write("response.completed", { response: {
        id, status: "completed", model, service_tier,
        output: [{ ...item, arguments: parameters, status: "completed" }],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      } });
      response.end();
    } catch {
      response.destroy();
    }
  });
  const port = await listen(server);
  return { server, url: `http://${loopback}:${port}/v1`, calls: () => requests };
}

async function startRoman(databaseUrl, providerUrl, mediaEnv, concurrency) {
  const reservation = createServer();
  const port = await listen(reservation);
  await closeServer(reservation);
  // Keep Windows runtime variables, but never pass real provider credentials,
  // data paths, proxies, app configuration or user preloads into the server.
  const system = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(name)));
  const child = spawn(process.execPath, ["--import", runtimeProbe, serve, options.build], {
    cwd: root,
    env: {
      ...system,
      NODE_ENV: "production", HOST: loopback, PORT: String(port),
      DATABASE_URL: options.sqlConnections === undefined
        ? databaseUrl : `${databaseUrl.replace(/;+$/, "")};connectionLimit=${options.sqlConnections}`,
      OPENAI_BASE_URL: providerUrl, OPENAI_API_KEY: "synthetic-not-a-real-key",
      SHOPIFY_APP_URL: "https://localhost", SHOPIFY_API_KEY: "synthetic-not-a-real-key", SHOPIFY_API_SECRET: secret,
      SCOPES: "write_app_proxy", ROMAN_VISUALIZATIONS_ENABLED: String(!!options.linkedGallery), ...mediaEnv,
      ROMAN_MAX_CONCURRENT_TURNS: String(Math.max(100, concurrency)),
      ...(options.appWorkerThreads === undefined ? {} : { TOKIO_WORKER_THREADS: String(options.appWorkerThreads) }),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  let tail = "";
  let ready = false;
  let processError;
  const prismaLogMentions = {};
  const prismaDiagnostics = {};
  const turnTimings = new Map();
  const ingest = (stream) => {
    let partial = "";
    stream.setEncoding("utf8").on("data", (chunk) => {
      tail = (tail + chunk).slice(-4096);
      ready ||= tail.includes("[Roman] HTTP server listening on port ");
      const lines = (partial + chunk).split("\n");
      partial = lines.pop();
      for (const line of lines) {
        if (line.startsWith(turnMetricsPrefix)) {
          const { assistantId, database } = JSON.parse(line.slice(turnMetricsPrefix.length));
          if (database) turnTimings.set(assistantId, database);
          continue;
        }
        const diagnostic = /^ROMAN_BENCH_DB (P\d{4}) (\w+) (\w+) (\w+)\r?$/.exec(line);
        if (diagnostic) {
          const key = diagnostic.slice(1).join(":");
          prismaDiagnostics[key] = (prismaDiagnostics[key] ?? 0) + 1;
          continue;
        }
        for (const code of new Set(line.match(/\bP\d{4}\b/g)))
          prismaLogMentions[code] = (prismaLogMentions[code] ?? 0) + 1;
      }
    });
  };
  ingest(child.stdout);
  ingest(child.stderr);
  child.on("error", (error) => { processError = error; });
  const ended = new Promise((done) => child.once("close", done));
  const stop = async () => {
    child.kill();
    const stopping = new AbortController();
    const force = delay(2000, undefined, { signal: stopping.signal, ref: false })
      .then(() => child.kill("SIGKILL"), () => undefined);
    await ended;
    stopping.abort();
    await force;
  };
  const deadline = performance.now() + 15_000;
  while (!ready && !processError && child.exitCode === null && performance.now() < deadline)
    await delay(25);
  if (!ready) {
    await stop();
    throw new Error("The isolated Roman server did not start.", { cause: processError });
  }
  const sample = async () => {
    const reply = once(child, "message", { signal: AbortSignal.timeout(5_000) });
    child.send("benchmark:runtime");
    const [usage] = await reply;
    return usage;
  };
  return { url: `http://${loopback}:${port}`, stop, prismaLogMentions, prismaDiagnostics, sample, turnTimings };
}

async function seed(database, count, historyTurns) {
  const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await database.session.createMany({ data: shops.map((shop) => ({
    id: `offline_${shop}`, shop, state: "isolated-benchmark", accessToken: "unused-synthetic-token",
    scope: "write_app_proxy", expires: future,
  })) });
  const lanes = Array.from({ length: count }, (_, index) => {
    const shop = shops[index % shops.length];
    return {
      id: randomUUID(), requestId: randomUUID(), token: randomBytes(32).toString("base64url"),
      profileId: randomUUID(), sessionToken: randomBytes(32).toString("base64url"),
      shop, origin: `https://${shop}`, ownerId: randomUUID(), galleryToken: randomBytes(32).toString("base64url"),
      previousRevision: 2 * historyTurns, nextSequence: 2 * historyTurns,
    };
  });
  if (options.mode === "bootstrap-gallery" || options.linkedGallery) {
    await database.galleryOwner.createMany({ data: lanes.map(({ ownerId, galleryToken, shop, origin }) => ({
      id: ownerId, tokenHash: sha256(galleryToken), shop, origin,
    })) });
  }
  if (options.mode !== "turn") return lanes;
  await database.romanProfile.createMany({ data: lanes.map(({ profileId, sessionToken, shop, origin }) => ({
    id: profileId, tokenHash: sha256(sessionToken), shop, origin,
  })) });
  const admittedAt = new Date();
  await database.romanSession.createMany({ data: lanes.map(({ profileId }) => ({
    id: randomUUID(), profileId, startedAt: admittedAt, lastActivityAt: admittedAt,
  })) });
  await database.conversation.createMany({ data: lanes.map(({ id, token, shop, origin, nextSequence, previousRevision, ownerId, profileId }) => ({
    id, shop, origin, romanProfileId: profileId, credentialHash: sha256(token), credentialExpiresAt: future,
    turnCount: historyTurns, nextSequence, revision: previousRevision,
    memoThroughSequence: 2 * historyTurns - 1,
    ...(options.linkedGallery && { galleryOwnerId: ownerId }),
  })) });
  for (const { id } of lanes) {
    if (!historyTurns) break;
    await database.conversationMessage.createMany({ data: Array.from({ length: historyTurns }, (_, turn) => {
      const requestId = randomUUID();
      const createdAt = new Date(Date.now() - (historyTurns - turn) * 100_000);
      return ["user", "assistant"].map((role, part) => ({
        id: randomUUID(), conversationId: id, requestId, role, sequence: 2 * turn + part,
        status: "complete", createdAt, completedAt: createdAt,
        partsJson: JSON.stringify([{ type: "text", text: role === "user"
          ? `Synthetic chat history question ${turn + 1} about comparing blind styles.`
          : `Synthetic chat history reply ${turn + 1} noting the corresponding window and product preference.` }]),
      }));
    }).flat() });
  }
  return lanes;
}

async function seedRecentUsage(database, count) {
  if (!count) return null;
  const createdAt = new Date(Date.now() - 3_600_000);
  const conversationId = randomUUID();
  const assistantId = randomUUID();
  await database.conversation.create({ data: {
    id: conversationId, shop: shops[0], origin: `https://${shops[0]}`,
    credentialHash: sha256(randomBytes(32)), credentialExpiresAt: createdAt,
    createdAt, status: "ended",
  } });
  await database.conversationMessage.create({ data: {
    id: assistantId, conversationId, role: "assistant", sequence: 0,
    requestId: randomUUID(), status: "complete", createdAt, completedAt: createdAt,
  } });
  for (let i = 0; i < count; i += 100) {
    await database.modelUsage.createMany({ data: Array.from({ length: Math.min(100, count - i) }, () => ({
      id: randomUUID(), conversationId, assistantId, status: "completed",
      model: "gpt-6.1-terra", serviceTier: "fast", createdAt, completedAt: createdAt,
      inputTokens: 1000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 200,
    })) });
  }
  return conversationId;
}

function signedPath(operation, lane) {
  const query = new URLSearchParams({ shop: lane.shop, storefront_origin: lane.origin, timestamp: String(Math.floor(Date.now() / 1000)) });
  query.sort();
  const canonical = [...query].map(([key, value]) => `${key}=${value}`).join("");
  query.set("signature", createHmac("sha256", secret).update(canonical).digest("hex"));
  return `/api/storefront/${operation}?${query}`;
}

async function bootstrap(baseUrl, lane, signal, result, resume = false) {
  const response = await fetch(baseUrl + signedPath("bootstrap", lane), {
    method: "POST", signal, headers: { Origin: lane.origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(resume
        ? { conversationId: lane.id, token: lane.token }
        : { sessionToken: lane.sessionToken }),
      ...(options.mode === "bootstrap-gallery" && { gallery: { ownerId: lane.ownerId, token: lane.galleryToken } }),
    }),
  });
  result.admissionStatus = response.status;
  const body = await response.json();
  if (!response.ok) {
    result.refusalCode = body.error?.code;
    return;
  }
  result.conversationId = body.conversationId ?? null;
  result.outcome = result.conversationId && body.token && body.conversation?.id === result.conversationId &&
    (!resume || (lane.id === body.conversationId && lane.token === body.token))
    ? "complete" : "invalid_bootstrap_response";
  if (!resume && result.outcome === "complete") {
    lane.id = body.conversationId;
    lane.token = body.token;
  }
}

async function backgroundRead(baseUrl, lane, index, signal) {
  const mix = index % (options.linkedGallery ? 3 : 2);
  if (mix === 1) {
    const resume = {};
    await bootstrap(baseUrl, lane, signal, resume, true);
    return resume.outcome === "complete" ? "resume_ok" : "resume_failed";
  }
  const gallery = mix === 2;
  const path = gallery ? `/api/gallery/${lane.ownerId}/list` : signedPath("availability", lane);
  const response = await fetch(baseUrl + path, {
    headers: { Origin: lane.origin, ...(gallery && { Authorization: `Bearer ${lane.galleryToken}` }) }, signal,
  });
  await response.arrayBuffer();
  return `${gallery ? "gallery" : "availability"}_${response.ok ? "ok" : "failed"}`;
}

async function readEvents(response, result, started) {
  result.sseStatus = response.status;
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const decoder = new TextDecoder();
  let partial = "";
  result.refreshes = 0;
  for await (const chunk of response.body) {
    const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
    partial = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const event = JSON.parse(line.slice(6));
      if (event.type === "refresh") result.refreshes++;
      if (event.type === "draft" && event.draft?.text)
        result.firstDraftMs ??= performance.now() - started;
    }
  }
}

function hasText(message, text) {
  return Array.isArray(message?.parts) &&
    message.parts.some((part) => part?.type === "text" && part.text === text);
}

function compactMessages(update, lane, fromRevision, start, count) {
  const history = update.history;
  if (
    update.id !== lane.id || update.requestId !== lane.requestId ||
    update.fromRevision !== fromRevision || update.revision !== fromRevision + 1 ||
    update.streamRevision !== 0 || history?.start !== start ||
    history.end !== start + count ||
    (history.before !== null && history.before !== start) ||
    !Array.isArray(history.entries) || history.entries.length !== count ||
    !history.entries.every((entry, index) => entry?.sequence === start + index &&
      typeof entry.message?.id === "string" && entry.message.id.length > 0)
  ) return;
  return history.entries.map(({ message }) => message);
}

function validFinishedCurrent(current, reply) {
  const question = current?.pendingQuestion;
  return current?.activeProduct === null && current.hasCustomerReply === true &&
    question?.type === "question" && question.version === 1 &&
    typeof question.invocationId === "string" && !!question.invocationId &&
    question.question === replyQuestion && Array.isArray(question.answers) &&
    question.answers.length === replyAnswers.length &&
    replyAnswers.every((answer, index) => question.answers[index] === answer) &&
    Array.isArray(reply?.parts) && reply.parts.some((part) =>
      part?.type === "question" && part.invocationId === question.invocationId);
}

async function turn(baseUrl, readUrl, lane, signal, result, started) {
  const path = `${baseUrl}/api/conversations/${lane.id}`;
  const readPath = `${readUrl}/api/conversations/${lane.id}`;
  const headers = { Origin: lane.origin, Authorization: `Bearer ${lane.token}` };
  const optIn = options.textTransport === "compact";
  const admission = await fetch(`${path}/messages${optIn ? `?fromRevision=${lane.previousRevision}` : ""}`, {
    method: "POST", signal, headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: lane.requestId, text: prompt }),
  });
  result.admissionStatus = admission.status;
  const admitted = await admission.json();
  result.admissionMs = performance.now() - started;
  if (admission.status !== 202) {
    result.refusalCode = admitted.error?.code;
    return;
  }
  const compact = optIn && admitted.kind === "turnAccepted";
  let assistant;
  if (compact) {
    const [user, pending] = compactMessages(admitted, lane, lane.previousRevision, lane.nextSequence, 2) ?? [];
    if (user?.role !== "user" || user.status !== "complete" || user.requestId !== lane.requestId ||
      !hasText(user, prompt) || pending?.id !== admitted.assistantId ||
      pending?.role !== "assistant" || pending.status !== "pending") {
      result.outcome = "invalid_admission_update";
      return;
    }
    assistant = pending;
  } else if (admitted.kind === undefined && admitted.id === lane.id && Array.isArray(admitted.messages)) {
    assistant = admitted.messages.find((message) => message.role === "assistant" && message.status === "pending");
  }
  if (!assistant) {
    result.outcome = "missing_admission_receipt";
    return;
  }
  result.admissionTransport = compact ? "compact" : "full";
  result.assistantId = assistant.id;
  const streamStarted = performance.now();
  const events = await fetch(`${readPath}/events`, {
    signal, headers: { ...headers, Accept: "text/event-stream", "Accept-Encoding": "identity" },
  });
  result.sseOpenMs = performance.now() - streamStarted;
  await readEvents(events, result, started);
  // The SSE refresh tells the client to reconcile with the durable snapshot.
  // A missed stream (for example a 429) must not be scored as a finished turn.
  const version = compact ? new URLSearchParams({
    revision: String(admitted.revision), streamRevision: "0",
    replyId: assistant.id, replyRequestId: lane.requestId,
  }) : null;
  const finalStarted = performance.now();
  const final = await fetch(version ? `${readPath}?${version}` : readPath, { signal, headers });
  result.snapshotStatus = final.status;
  const snapshot = await final.json();
  result.revision = snapshot.revision;
  result.finalReadMs = performance.now() - finalStarted;
  if (!final.ok) {
    result.outcome = "snapshot_error";
    return;
  }
  let reply;
  if (compact && snapshot.kind === "turnFinished") {
    [reply] = compactMessages(snapshot, lane, admitted.revision, lane.nextSequence + 1, 1) ?? [];
    if (snapshot.assistantId !== assistant.id || reply?.id !== assistant.id ||
      reply.role !== "assistant" || reply.status !== "complete" ||
      !validFinishedCurrent(snapshot.current, reply) || !hasText(reply, replyText)) {
      result.outcome = "invalid_finished_update";
      return;
    }
    result.finalTransport = "delta";
    result.outcome = "complete";
    return;
  }
  if (snapshot.kind === undefined && snapshot.id === lane.id && Array.isArray(snapshot.messages)) {
    result.finalTransport = compact ? "fullFallback" : "full";
    reply = snapshot.messages.find((message) => message.id === assistant.id);
  }
  if (reply?.status !== "complete") {
    result.outcome = reply?.status ?? "missing_reply";
  } else {
    result.outcome = snapshot.busy === false && hasText(reply, replyText)
      ? "complete" : "invalid_publication";
  }
}

function histogram(values) {
  const result = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return result;
}

function percentiles(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const at = (p) => Math.round(sorted[Math.ceil(sorted.length * p) - 1]);
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

async function checkDurability(database, lanes, results) {
  if (options.mode !== "turn") {
    const rows = await database.conversation.findMany({ select: { id: true, galleryOwnerId: true, shop: true } });
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const acknowledged = results.filter(({ outcome }) => outcome === "complete");
    return {
      unacknowledgedConversations: rows.length - acknowledged.length,
      unmatchedSessionAdmissions: await database.romanSession.count() - acknowledged.length,
      invalidOrMissingOwnedConversation: results.filter((result, index) => {
        if (result.outcome !== "complete") return false;
        const row = rowById.get(result.conversationId);
        return !row || row.shop !== lanes[index].shop || row.galleryOwnerId !==
          (options.mode === "bootstrap-gallery" ? lanes[index].ownerId : null);
      }).length,
    };
  }
  const rows = await database.conversationMessage.findMany({
    where: { requestId: { in: lanes.map(({ requestId }) => requestId) } },
    select: {
      role: true, status: true, requestId: true, modelUsage: { select: { status: true } },
      toolInvocations: { where: { name: "get_measurements" }, select: { status: true } },
    },
  });
  const byRequest = Map.groupBy(rows, ({ requestId }) => requestId);
  return {
    lostAcknowledgedInputs: results.filter((result, index) => result.admissionStatus === 202 &&
      byRequest.get(lanes[index].requestId)?.filter(({ role, status }) => role === "user" && status === "complete").length !== 1).length,
    duplicateReceipts: [...byRequest.values()].filter((pair) => pair.length > 2).length,
    unacknowledgedInputs: results.filter((result, index) => result.admissionStatus !== 202 && byRequest.has(lanes[index].requestId)).length,
    pendingReplies: rows.filter(({ role, status }) => role === "assistant" && status === "pending").length,
    invalidUsageReceipts: rows.filter(({ role, status, modelUsage }) => role === "assistant" && status === "complete" &&
      (modelUsage.length !== options.toolRounds + 1 || modelUsage.some((row) => row.status !== "completed"))).length,
    invalidToolReceipts: rows.filter(({ role, status, toolInvocations }) => role === "assistant" && status === "complete" &&
      (toolInvocations.length !== options.toolRounds || toolInvocations.some((row) => row.status !== "complete"))).length,
  };
}

async function sqlCpuSeconds(database) {
  const [row] = await database.$queryRaw`
    SELECT process_kernel_time_ms + process_user_time_ms AS milliseconds
    FROM sys.dm_os_sys_info
  `;
  return Number(row.milliseconds) / 1_000;
}

async function runWave(servers, provider, database, lanes, wave) {
  const concurrency = lanes.length;
  const quotaRows = () => options.mode === "turn" ? database.providerSpendReservation.count({
    where: { conversationId: { in: lanes.map(({ id }) => id) }, kind: { in: ["model", "text"] } },
  }) : 0;
  const beforeQuotaRows = await quotaRows();
  const cpuUsage = () => Promise.all([sqlCpuSeconds(database), ...servers.map((server) => server.sample())]);
  const before = await cpuUsage();
  const previousCalls = provider.calls();
  let inFlight = 0;
  let peakInFlight = 0;
  const burstStart = performance.now();
  const results = await Promise.all(lanes.map(async (lane, index) => {
    const wait = concurrency > 1 ? Math.round(options.paceMs * index / (concurrency - 1)) : 0;
    if (wait) await delay(wait);
    const write = servers[(index + wave) % servers.length];
    const read = servers[(index + wave + 1) % servers.length];
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const started = performance.now();
    const signal = AbortSignal.timeout(options.deadlineMs);
    const result = { outcome: "admission_rejected" };
    try {
      if (options.mode === "turn") {
        const background = options.backgroundReads ? backgroundRead(read.url, lane, index + wave, signal) : undefined;
        const [reply, reader] = await Promise.allSettled([turn(write.url, read.url, lane, signal, result, started), background]);
        result.backgroundRead = reader.status === "fulfilled" ? reader.value : "read_failed";
        if (reply.status === "rejected") throw reply.reason;
      } else {
        await bootstrap(write.url, lane, signal, result);
        result.admissionMs = performance.now() - started;
        if (result.outcome === "complete" && servers.length > 1) {
          const resume = {};
          await bootstrap(read.url, lane, signal, resume, true);
          result.resumeStatus = resume.admissionStatus;
          if (resume.outcome !== "complete") result.outcome = "resume_failed";
        }
      }
    } catch (error) {
      result.outcome = signal.aborted ? "deadline" : `client_${error.name}`;
    }
    result.elapsedMs = performance.now() - started;
    inFlight--;
    result.admissionMs ??= result.elapsedMs;
    return result;
  }));
  const elapsedMs = Math.round(performance.now() - burstStart);
  const after = await cpuUsage();
  const cpu = {
    elapsedMs,
    romanSecondsByInstance: after.slice(1).map((value, i) => Math.round((value.cpuSeconds - before[i + 1].cpuSeconds) * 1000) / 1000),
    rssMiBByInstance: after.slice(1).map((value) => value.rssMiB),
    eventLoopP99MsByInstance: after.slice(1).map((value) => value.loopP99Ms),
    sqlServerSeconds: Math.round((after[0] - before[0]) * 1000) / 1000,
  };
  const complete = results.filter(({ outcome }) => outcome === "complete");
  const completedIds = new Set(complete.map(({ assistantId }) => assistantId));
  const timings = servers.flatMap(({ turnTimings }) => {
    const completed = [...turnTimings].filter(([id]) => completedIds.has(id)).map(([, timing]) => timing);
    turnTimings.clear();
    return completed;
  });
  const integrity = await checkDurability(database, lanes, results);
  const providerRequests = provider.calls() - previousCalls;
  const modelQuotaRows = await quotaRows() - beforeQuotaRows;
  const sessionRefusals = results.filter((r) => r.admissionStatus === 429 && r.refusalCode === "session_rate_limit").length;
  for (const [i, result] of results.entries()) {
    if (options.mode === "turn" && result.outcome === "complete") {
      lanes[i].requestId = randomUUID();
      lanes[i].previousRevision = result.revision;
      lanes[i].nextSequence += 2;
    }
  }
  return {
    wave: wave + 1, peakInFlight, sessionRefusals,
    backgroundReads: histogram(results.flatMap(({ backgroundRead }) => backgroundRead ? [backgroundRead] : [])),
    refusalCodes: histogram(results.flatMap(({ refusalCode }) => refusalCode ? [refusalCode] : [])),
    resumeStatus: histogram(results.flatMap(({ resumeStatus }) => resumeStatus ? [resumeStatus] : [])),
    admissionStatus: histogram(results.map(({ admissionStatus }) => admissionStatus ?? "no_response")),
    outcomes: histogram(results.map(({ outcome }) => outcome)),
    sseStatus: histogram(results.flatMap(({ sseStatus }) => sseStatus ? [sseStatus] : [])),
    snapshotStatus: histogram(results.flatMap(({ snapshotStatus }) => snapshotStatus ? [snapshotStatus] : [])),
    ...(options.mode === "turn" ? {
      admissionTransport: histogram(results.map(({ admissionTransport }) => admissionTransport ?? "notReceived")),
      finalTransport: histogram(results.map(({ finalTransport }) => finalTransport ?? "notReceived")),
      sseOpenMs: percentiles(results.map(({ sseOpenMs }) => sseOpenMs)),
      finalReadMs: percentiles(results.map(({ finalReadMs }) => finalReadMs)),
      turnWriteMs: Object.fromEntries(timedWrites.map((operation) => [operation,
        percentiles(timings.map((timing) => timing[operation]?.durationMs))])),
    } : {}),
    completionMs: percentiles(complete.map(({ elapsedMs }) => elapsedMs)),
    admissionMs: percentiles(results.map(({ admissionMs }) => admissionMs)),
    firstDraftMs: percentiles(results.map(({ firstDraftMs }) => firstDraftMs)),
    providerRequests, modelQuotaRows, integrity, cpu,
    clean: complete.length + sessionRefusals === concurrency && sessionRefusals === options.expectedSessionRefusals &&
      (!options.backgroundReads || results.every((result) => result.backgroundRead?.endsWith("_ok"))) &&
      Object.values(integrity).every((count) => count === 0) &&
      (options.mode !== "turn" || (providerRequests === concurrency * (options.toolRounds + 1) &&
        results.every((result) => result.sseStatus === 200 && result.refreshes > 0))),
  };
}

async function runScenario(concurrency, historyTurns, repeat) {
  let fixture;
  let media;
  let database;
  let provider;
  const servers = [];
  try {
    fixture = await createTestDatabase();
    if (options.linkedGallery) media = await createTestMedia();
    database = new PrismaClient({ datasourceUrl: fixture.url });
    if (options.sessionsPerHour !== undefined)
      await database.romanQuotaSettings.update({ where: { id: 1 }, data: { sessionsPerHour: options.sessionsPerHour } });
    const quota = await database.romanQuotaSettings.findUniqueOrThrow({
      where: { id: 1 },
      select: { sessionsPerHour: true, softSpendUsd: true, hardSpendUsd: true, sessionSpendUsd: true },
    });
    const lanes = await seed(database, concurrency, historyTurns);
    const historyId = await seedRecentUsage(database, options.recentUsage);
    provider = await localProvider();
    for (let i = 0; i < options.instances; i++)
      servers.push(await startRoman(fixture.url, provider.url, media?.env, concurrency));
    const pricedHistoryRows = historyId ? await database.providerSpendReservation.count({
      where: { conversationId: historyId, chargedUsd: { not: null } },
    }) : 0;
    const start = performance.now();
    let wave = 0;
    do {
      const result = await runWave(servers, provider, database, lanes, wave++);
      console.log(JSON.stringify({ type: "scenario", repeat, historyTurns, concurrency, quota, pricedHistoryRows, ...result,
        elapsedSeconds: Math.round((performance.now() - start) / 1000),
        prismaDiagnostics: servers.map((s) => s.prismaDiagnostics), prismaLogMentions: servers.map((s) => s.prismaLogMentions),
      }));
      if (!result.clean) {
        if (args["assert-clean"]) process.exitCode = 1;
        break;
      }
      const remainingMs = options.durationSeconds * 1000 - (performance.now() - start);
      if (remainingMs > 0 && options.intervalMs) await delay(Math.min(options.intervalMs, remainingMs));
    } while (performance.now() - start < options.durationSeconds * 1000);
  } finally {
    try {
      await Promise.all(servers.map((server) => server.stop()));
      if (provider) await closeServer(provider.server);
    } finally {
      try {
        await database?.$disconnect();
        await fixture?.dispose();
      } finally {
        await media?.dispose();
      }
    }
  }
}

console.log(JSON.stringify({ type: "settings", node: process.version, platform: process.platform, ...options }));
for (let repeat = 1; repeat <= options.repeats; repeat++) {
  for (const concurrency of options.concurrency) {
    for (const historyTurns of options.mode === "turn" ? options.histories : [0]) {
      await runScenario(concurrency, historyTurns, repeat);
    }
  }
}

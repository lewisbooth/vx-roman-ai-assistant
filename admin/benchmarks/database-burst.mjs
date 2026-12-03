import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PrismaClient } from "@prisma/client";
import { createTestDatabase } from "../tests/helpers/database.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const serve = join(createRequire(import.meta.url).resolve("@react-router/serve/package.json"), "../dist/cli.js");
const loopback = "127.0.0.1";
const secret = "roman-burst-benchmark-synthetic-app-secret";
const shops = ["hd-dev-single.myshopify.com", "hd-dev-multi.myshopify.com"];
const prompt = "This is an isolated database benchmark turn.";
const replyText = "The isolated database benchmark reply is ready.";
const replyQuestion = "What would you like to do next?";
const replyAnswers = ["Explore products", "Help me measure"];
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const runtimeProbe = fileURLToPath(new URL("./runtime-probe.mjs", import.meta.url));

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
    concurrency: { type: "string", default: "30,50,100" },
    "history-turns": { type: "string", default: "0,132" },
    "pace-ms": { type: "string", default: "0" },
    "provider-ms": { type: "string", default: "4000" },
    "deadline-ms": { type: "string", default: "110000" },
    repeats: { type: "string", default: "1" },
    "sql-connections": { type: "string" },
    "app-worker-threads": { type: "string" },
    "assert-clean": { type: "boolean", default: false },
  },
});
const options = {
  build: resolve(root, args.build),
  mode: args.mode,
  ...(args.mode === "turn" ? {
    textTransport: args["text-transport"] ?? "full", linkedGallery: args["linked-gallery"],
  } : {}),
  concurrency: args.concurrency.split(",").map((v) => integer(v, "concurrency", 1, 500)),
  histories: args["history-turns"].split(",").map((v) => integer(v, "history-turns", 0, 250)),
  paceMs: integer(args["pace-ms"], "pace-ms", 0, 30_000),
  providerMs: integer(args["provider-ms"], "provider-ms", 0, 30_000),
  deadlineMs: integer(args["deadline-ms"], "deadline-ms", 150, 180_000),
  repeats: integer(args.repeats, "repeats", 1, 10),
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
      const { model, service_tier } = JSON.parse(Buffer.concat(data));
      requests++;
      const id = randomUUID();
      const item = { type: "function_call", name: "ask_question", id, call_id: id };
      // Only the public message is streamed. The terminal call reviews private
      // memory with null, exactly as a real no-change turn would.
      const parameters = JSON.stringify({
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

async function startRoman(databaseUrl, providerUrl, directory, concurrency) {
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
      SCOPES: "write_app_proxy", ROMAN_VISUALIZATIONS_ENABLED: String(!!options.linkedGallery), ROMAN_MEDIA_ROOT: join(directory, "media"),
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
  const ingest = (stream) => {
    let partial = "";
    stream.setEncoding("utf8").on("data", (chunk) => {
      tail = (tail + chunk).slice(-4096);
      ready ||= tail.includes("[react-router-serve] http://localhost:");
      const lines = (partial + chunk).split("\n");
      partial = lines.pop();
      for (const line of lines) {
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
  const cpuSeconds = async () => {
    const reply = once(child, "message", { signal: AbortSignal.timeout(5_000) });
    child.send("benchmark:cpu");
    const [{ user, system }] = await reply;
    return (user + system) / 1_000_000;
  };
  return { url: `http://${loopback}:${port}`, stop, prismaLogMentions, prismaDiagnostics, cpuSeconds };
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
  await database.conversation.createMany({ data: lanes.map(({ id, token, shop, origin, nextSequence, previousRevision, ownerId }) => ({
    id, shop, origin, credentialHash: sha256(token), credentialExpiresAt: future,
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

async function bootstrap(baseUrl, lane, signal, result) {
  const query = new URLSearchParams({ shop: lane.shop, storefront_origin: lane.origin, timestamp: String(Math.floor(Date.now() / 1000)) });
  query.sort();
  const canonical = [...query].map(([key, value]) => `${key}=${value}`).join("");
  query.set("signature", createHmac("sha256", secret).update(canonical).digest("hex"));
  const response = await fetch(`${baseUrl}/api/storefront/bootstrap?${query}`, {
    method: "POST", signal, headers: { Origin: lane.origin, "Content-Type": "application/json" },
    body: JSON.stringify(options.mode === "bootstrap-gallery" ? { gallery: { ownerId: lane.ownerId, token: lane.galleryToken } } : {}),
  });
  result.admissionStatus = response.status;
  const body = await response.json();
  if (!response.ok) return;
  result.conversationId = body.conversationId ?? null;
  result.outcome = result.conversationId && body.token && body.conversation?.id === result.conversationId
    ? "complete" : "invalid_bootstrap_response";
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

async function turn(baseUrl, lane, signal, result, started) {
  const path = `${baseUrl}/api/conversations/${lane.id}`;
  const headers = { Origin: lane.origin, Authorization: `Bearer ${lane.token}` };
  const optIn = options.textTransport === "compact";
  const admission = await fetch(`${path}/messages${optIn ? `?fromRevision=${lane.previousRevision}` : ""}`, {
    method: "POST", signal, headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: lane.requestId, text: prompt }),
  });
  result.admissionStatus = admission.status;
  const admitted = await admission.json();
  result.admissionMs = performance.now() - started;
  if (admission.status !== 202) return;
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
  const events = await fetch(`${path}/events`, {
    signal, headers: { ...headers, Accept: "text/event-stream", "Accept-Encoding": "identity" },
  });
  await readEvents(events, result, started);
  // The SSE refresh tells the client to reconcile with the durable snapshot.
  // A missed stream (for example a 429) must not be scored as a finished turn.
  const version = compact ? new URLSearchParams({
    revision: String(admitted.revision), streamRevision: "0",
    replyId: assistant.id, replyRequestId: lane.requestId,
  }) : null;
  const finalStarted = performance.now();
  const final = await fetch(version ? `${path}?${version}` : path, { signal, headers });
  result.snapshotStatus = final.status;
  const snapshot = await final.json();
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
    select: { role: true, status: true, requestId: true, modelUsage: { select: { status: true } } },
  });
  const byRequest = Map.groupBy(rows, ({ requestId }) => requestId);
  return {
    lostAcknowledgedInputs: results.filter((result, index) => result.admissionStatus === 202 &&
      byRequest.get(lanes[index].requestId)?.filter(({ role, status }) => role === "user" && status === "complete").length !== 1).length,
    duplicateReceipts: [...byRequest.values()].filter((pair) => pair.length > 2).length,
    unacknowledgedInputs: results.filter((result, index) => result.admissionStatus !== 202 && byRequest.has(lanes[index].requestId)).length,
    pendingReplies: rows.filter(({ role, status }) => role === "assistant" && status === "pending").length,
    invalidUsageReceipts: rows.filter(({ role, status, modelUsage }) => role === "assistant" && status === "complete" &&
      (modelUsage.length !== 1 || modelUsage[0].status !== "completed")).length,
  };
}

async function sqlCpuSeconds(database) {
  const [row] = await database.$queryRaw`
    SELECT process_kernel_time_ms + process_user_time_ms AS milliseconds
    FROM sys.dm_os_sys_info
  `;
  return Number(row.milliseconds) / 1_000;
}

async function runScenario(concurrency, historyTurns, repeat) {
  const directory = await mkdtemp(join(tmpdir(), "roman-db-burst-"));
  let fixture;
  let database;
  let provider;
  let roman;
  try {
    fixture = await createTestDatabase();
    database = new PrismaClient({ datasourceUrl: fixture.url });
    const lanes = await seed(database, concurrency, historyTurns);
    provider = await localProvider();
    roman = await startRoman(fixture.url, provider.url, directory, concurrency);
    const before = await Promise.all([roman.cpuSeconds(), sqlCpuSeconds(database)]);
    const burstStart = performance.now();
    const results = await Promise.all(lanes.map(async (lane, index) => {
      const wait = concurrency > 1 ? Math.round(options.paceMs * index / (concurrency - 1)) : 0;
      if (wait) await delay(wait);
      const started = performance.now();
      const signal = AbortSignal.timeout(options.deadlineMs);
      const result = { outcome: "admission_rejected" };
      try {
        if (options.mode === "turn") await turn(roman.url, lane, signal, result, started);
        else await bootstrap(roman.url, lane, signal, result);
      } catch (error) {
        result.outcome = signal.aborted ? "deadline" : `client_${error.name}`;
      }
      result.elapsedMs = performance.now() - started;
      result.admissionMs ??= result.elapsedMs;
      return result;
    }));
    const elapsedMs = Math.round(performance.now() - burstStart);
    const after = await Promise.all([roman.cpuSeconds(), sqlCpuSeconds(database)]);
    const cpu = {
      elapsedMs,
      romanSeconds: Math.round((after[0] - before[0]) * 1000) / 1000,
      sqlServerSeconds: Math.round((after[1] - before[1]) * 1000) / 1000,
    };
    const complete = results.filter(({ outcome }) => outcome === "complete");
    const integrity = await checkDurability(database, lanes, results);
    return {
      concurrency, historyTurns, repeat,
      admissionStatus: histogram(results.map(({ admissionStatus }) => admissionStatus ?? "no_response")),
      outcomes: histogram(results.map(({ outcome }) => outcome)),
      sseStatus: histogram(results.flatMap(({ sseStatus }) => sseStatus ? [sseStatus] : [])),
      snapshotStatus: histogram(results.flatMap(({ snapshotStatus }) => snapshotStatus ? [snapshotStatus] : [])),
      ...(options.mode === "turn" ? {
        admissionTransport: histogram(results.map(({ admissionTransport }) => admissionTransport ?? "notReceived")),
        finalTransport: histogram(results.map(({ finalTransport }) => finalTransport ?? "notReceived")),
        finalReadMs: percentiles(results.map(({ finalReadMs }) => finalReadMs)),
      } : {}),
      completionMs: percentiles(complete.map(({ elapsedMs }) => elapsedMs)),
      admissionMs: percentiles(results.map(({ admissionMs }) => admissionMs)),
      firstDraftMs: percentiles(results.map(({ firstDraftMs }) => firstDraftMs)),
      providerRequests: provider.calls(), integrity, cpu, prismaLogMentions: roman.prismaLogMentions,
      prismaDiagnostics: roman.prismaDiagnostics,
      clean: complete.length === concurrency && Object.values(integrity).every((count) => count === 0) &&
        (options.mode !== "turn" || (provider.calls() === concurrency && results.every((result) => result.sseStatus === 200 && result.refreshes > 0))),
    };
  } finally {
    try {
      await roman?.stop();
      if (provider) await closeServer(provider.server);
    } finally {
      try {
        await database?.$disconnect();
        await fixture?.dispose();
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

console.log(JSON.stringify({ type: "settings", node: process.version, platform: process.platform, ...options }));
for (let repeat = 1; repeat <= options.repeats; repeat++) {
  for (const concurrency of options.concurrency) {
    for (const historyTurns of options.mode === "turn" ? options.histories : [0]) {
      const result = await runScenario(concurrency, historyTurns, repeat);
      console.log(JSON.stringify({ type: "scenario", ...result }));
      if (args["assert-clean"] && !result.clean) process.exitCode = 1;
    }
  }
}

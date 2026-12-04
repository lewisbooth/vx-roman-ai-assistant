import process from "node:process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { PrismaClient } from "@prisma/client";

// This preload runs only in the benchmark child. Emit fixed categories, never
// stack traces, SQL, exception messages, IDs or other application data.
function record(code, stage, operation, detail = "unspecified") {
  if (typeof code === "string" && /^P\d{4}$/.test(code)) {
    process.stderr.write(`ROMAN_BENCH_DB ${code} ${stage} ${operation} ${detail}\n`);
  }
}

function transactionTimeout(error) {
  if (error?.code !== "P2028") return "unspecified";
  const message = String(error.meta?.error ?? error.message ?? "");
  if (/unable to start a transaction in the given time|max.?wait/i.test(message)) return "maxWait";
  if (/expired transaction|transaction has expired|the timeout for this transaction/i.test(message)) return "expired";
  if (/transaction already closed|transaction not found|invalid transaction id|closed transaction/i.test(message)) return "closed";
  return "other";
}

function operationOf(stack) {
  return /\bfailPending\b/.test(stack) ? "failPending"
    : /\bbeginTurn\b/.test(stack) ? "beginTurn"
    : /\bfinishTurn\b/.test(stack) ? "finishTurn"
    : /\b(?:getSnapshot|readConversation)\b/.test(stack) ? "snapshot"
    : /\b(?:bootstrap|createConversation)\b/.test(stack) ? "bootstrap"
    : "unknown";
}

const transaction = PrismaClient.prototype.$transaction;
PrismaClient.prototype.$transaction = async function benchmarkTransaction(action, options) {
  let stage = typeof action === "function" ? "opening" : "batch";
  const origin = {};
  Error.captureStackTrace(origin, benchmarkTransaction);
  const wrapped = typeof action === "function" ? async (client) => {
    stage = "body";
    const result = await action(client);
    stage = "commit";
    return result;
  } : action;
  try {
    return await transaction.call(this, wrapped, options);
  } catch (error) {
    if (typeof error?.code === "string" && /^P\d{4}$/.test(error.code)) {
      record(error.code, stage, operationOf(origin.stack ?? ""), transactionTimeout(error));
    }
    throw error;
  }
};

const operations = new Set([
  "modelUsagePending", "modelUsageTerminal", "modelUsageLate", "textSpendAdmission", "textSpendSettlement",
  "replyPublication", "failedReplyPublication",
]);
const routes = new Set(["messages", "events", "journey", "end", "claim", "result", "bootstrap", "voice", "ready", "heartbeat", "stop", "conversation"]);
const warn = console.warn;
const logError = console.error;
console.warn = (message, ...args) => {
  const [details] = args;
  if (message === "[Roman] Retrying a turn write after a database conflict.") {
    const phase = details?.phase === "admission" || details?.phase === "continuation" ? details.phase : "unknown";
    record(details?.code, "retry", phase);
  }
  return warn(message, ...args);
};
console.error = (message, ...args) => {
  const [details] = args;
  if (message === "[Roman] Conversation request failed.") {
    record(details?.prismaCode, "request", routes.has(details?.route) ? details.route : "unknown");
  } else if (message === "[Roman] Text reply failed." || message === "[Roman] Could not settle the reply allowance.") {
    record(details?.prismaCode, "reply", operations.has(details?.databaseOperation) ? details.databaseOperation : "unknown");
  }
  return logError(message, ...args);
};

const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();
process.on("message", (value) => {
  if (value !== "benchmark:runtime") return;
  const { user, system } = process.cpuUsage();
  process.send({
    cpuSeconds: (user + system) / 1_000_000, rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    loopP99Ms: eventLoopDelay.count ? Math.round(eventLoopDelay.percentile(99) / 1_000_000) : null,
  });
  eventLoopDelay.reset();
});

import { performance } from "node:perf_hooks";
import { createVisualizationTurn } from "../visualizations/tools.server";
import { prepareUploadAnalysis, withUploadAnalysis } from "./upload-analysis.server";
import type { GuideReuse } from "./guide-turn.server";
import type { ModelMemory } from "./memory.server";
import type { ModelMessage } from "./history.server";
import type { ModelUsageRecorder } from "../usage/contracts";
import { createGuideSummaryReader } from "../guides/summary-reader.server";
import type {
  ConversationCurrentState,
  ConversationSnapshot,
  ConversationRead,
  ConversationReadSnapshot,
  ConversationReadVersion,
  ConversationTurnAccepted,
  ConversationTurnFinished,
  SendMessageInput,
} from "../../shared/conversation";
import { ConversationError, prismaRequestErrorCode, prismaWriteConflictCode, QuotaError, ServiceUnavailableError, StaleMeasurementGuideError } from "./errors.server";
import { TurnMetrics, type TurnDatabaseOperation } from "./turn-metrics.server";
import {
  assertServiceAvailable,
  isServiceSuspended,
  UNAVAILABLE_MESSAGE,
} from "./availability.server";
import { requestBrowserTool } from "./browser-tools.server";
import { wasRequestedQuoteDisclosed } from "./quoted-configuration.server";
import { subscribeReplyEvents, ReplyEventChannel } from "./reply-events.server";
import { readReplyProgress } from "./reply-stream-repository.server";
import {
  generateReply,
  providerFailureDiagnostics,
  TEXT_MODEL,
  type ModelReply,
} from "./model.server";
import { createTextSpendAllowance } from "../usage/text-allowance.server";
import type { AdvisorSpendContext } from "../quota/repository.server";
import { executeMeasurementTool } from "../measurements/service.server";
import { latestQuestion, type QuestionPart } from "../../shared/questions";
import type { ProductGuideKind } from "../../shared/product-guides";
import {
  readGuideSession,
  saveGuideSession,
  clearGuideSession,
  GUIDE_SESSION_TTL_MS,
} from "../guides/session.server";
import {
  readLibraryInventory,
  readCachedLibraryDiscovery,
  readBoundLibrarySource,
  readBoundLibrarySummaries,
  saveLibraryDiscovery,
  readLibraryGuides,
  bindLibrarySource,
  clearLibrarySession,
  discardLibraryTurn,
} from "../guides/library.server";
import {
  beginTurn,
  replayTextTurn,
  failPending,
  finishTurn,
  getGuideProductPage,
  getFinishedTurn,
  getSnapshot,
  getConversationReadHead,
  endConversation,
  renewTurnLease,
  TURN_LEASE_SECONDS,
  type TurnWriter,
} from "./repository.server";

interface ActiveTurn {
  requestId: string;
  assistantId: string | null;
  streamRevision: number;
  events?: ReplyEventChannel;
  readingGuides?: ProductGuideKind[];
  ready: Promise<void>;
  stopLease?: () => void;
  controller: AbortController;
  voiceId?: string;
  resumeQuestion?: QuestionPart;
  onToolActivity?: (name: string, active: boolean) => void;
}

// SQL owns admission and expiry. Only the process running a provider call can
// cancel its socket; observing a lost lease aborts that call on this process.
const active = new Map<string, ActiveTurn>();
const ending = new Set<string>();
const configuredTurnLimit = process.env.ROMAN_MAX_CONCURRENT_TURNS ?? "100";
if (!/^[1-9]\d{0,2}$/.test(configuredTurnLimit) || Number(configuredTurnLimit) > 500) {
  throw new Error("ROMAN_MAX_CONCURRENT_TURNS must be an integer from 1 to 500.");
}
const MAX_CONCURRENT_TURNS = Number(configuredTurnLimit);

// A disconnected SQL client may have committed either publication. Retry only
// its terminal write when the shopper returns. The durable lease handles longer
// outages, processes that exit and entries displaced from this bounded map.
type FailedPublication = {
  assistantId: string;
  result: Parameters<typeof finishTurn>[2] & { requestId: string };
  recovery?: Promise<void>;
};
const failedPublications = new Map<string, FailedPublication>();

function rememberFailedPublication(id: string, publication: FailedPublication) {
  if (!failedPublications.has(id) && failedPublications.size >= MAX_CONCURRENT_TURNS) {
    const oldest = failedPublications.keys().next();
    if (!oldest.done) failedPublications.delete(oldest.value);
  }
  failedPublications.set(id, publication);
}

async function recoverFailedPublication(id: string) {
  const pending = failedPublications.get(id);
  if (!pending) return;
  pending.recovery ??= finishTurn(id, pending.assistantId, pending.result)
    .then(() => {})
    .finally(() => {
      if (failedPublications.get(id) === pending) failedPublications.delete(id);
    });
  await pending.recovery;
}

/** The caller owns a replay-safe write and keeps its original request or row ID. */
async function retryDatabaseConflict<T>(
  write: () => Promise<T>,
  onRetry: (code: "P2034" | "P2010") => void,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const code = prismaWriteConflictCode(error);
    if (!code) throw error;
    onRetry(code);
    return write();
  }
}

// SQL Server locks the owning chat row for a lifecycle write. Unrelated chats
// do not share an application queue; an aborted transaction gets one retry.
function turnWriter(mode: "text" | "voice"): TurnWriter {
  return (work, phase) => retryDatabaseConflict(work, (code) => {
    console.warn("[Roman] Retrying a turn write after a database conflict.", { mode, code, phase });
  });
}

const writeText = turnWriter("text");
const writeVoice = turnWriter("voice");

function finishCancelledVoiceTurn(id: string, assistantId: string) {
  return writeVoice(() => finishTurn(id, assistantId, {
    text: "",
    status: "cancelled",
  }), "continuation");
}

export function openReplyEvents(id: string, signal: AbortSignal) {
  return subscribeReplyEvents(id, signal, () => active.get(id)?.events);
}

export function readConversation(id: string): Promise<ConversationReadSnapshot>;
export function readConversation(
  id: string,
  known: ConversationReadVersion | undefined,
): Promise<ConversationRead>;
export function readConversation(
  id: string,
  known: ConversationReadVersion | undefined,
  reply: { assistantId: string; requestId: string } | undefined,
): Promise<ConversationRead | ConversationTurnFinished>;
export async function readConversation(
  id: string,
  known?: ConversationReadVersion,
  reply?: { assistantId: string; requestId: string },
): Promise<ConversationRead | ConversationTurnFinished> {
  await active.get(id)?.ready;
  await recoverFailedPublication(id);
  if (known && known.streamRevision === 0 && reply && !active.has(id)) {
    const finished = await getFinishedTurn(id, { revision: known.revision, ...reply });
    if (finished && !active.has(id)) return finished;
  }
  const { revision, pendingRequestId } = await getConversationReadHead(id, !active.has(id));
  const current = active.get(id);
  const remote = !current?.assistantId && pendingRequestId ? await readReplyProgress(id, pendingRequestId) : undefined;
  const streamRevision = current?.streamRevision ?? remote?.progress?.streamRevision ?? 0;
  if (known?.revision === revision && known.streamRevision === streamRevision)
    return { id, revision, streamRevision, unchanged: true };
  const snapshot = await getSnapshot(id);
  const turn = active.get(id);
  let projectedStreamRevision = 0;
  if (
    turn?.assistantId &&
    (turn.voiceId
      ? snapshot.busy
      : snapshot.messages.some(
          (message) =>
            message.id === turn.assistantId && message.status === "pending",
        ))
  ) {
    projectedStreamRevision = turn.streamRevision;
    if (turn.readingGuides && !turn.controller.signal.aborted)
      snapshot.readingGuides = [...turn.readingGuides];
  } else if (remote?.progress && snapshot.revision === revision &&
    (remote.voice ? snapshot.busy : snapshot.messages.some((message) =>
      message.id === remote.assistantId && message.status === "pending"))) {
    projectedStreamRevision = remote.progress.streamRevision;
    snapshot.readingGuides = remote.progress.readingGuides;
  }
  return { ...snapshot, streamRevision: projectedStreamRevision };
}

function releaseTurn(id: string, turn: ActiveTurn) {
  turn.stopLease?.();
  if (active.get(id) === turn) active.delete(id);
  turn.events?.finish();
}

// Renew while preparing and generating. A stalled SQL connection cannot keep
// a provider call alive past our own deadline.
async function maintainTurnLease(id: string, turn: ActiveTurn, admissionStarted: number) {
  const renewMs = 5_000;
  let stopped = false;
  let renewal: ReturnType<typeof setTimeout>;
  let deadline: ReturnType<typeof setTimeout>;
  const stop = () => {
    stopped = true;
    clearTimeout(renewal);
    clearTimeout(deadline);
    turn.controller.signal.removeEventListener("abort", stop);
  };
  turn.stopLease = stop;
  if (turn.controller.signal.aborted) return;
  turn.controller.signal.addEventListener("abort", stop, { once: true });
  const armDeadline = (started: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(() => turn.controller.abort(),
      Math.max(0, started + TURN_LEASE_SECONDS * 1_000 - performance.now()));
    deadline.unref();
  };
  const schedule = () => {
    renewal = setTimeout(() => { void renew(); }, renewMs);
    renewal.unref();
  };
  const renew = async () => {
    const started = performance.now();
    try {
      const owned = await renewTurnLease(id, turn.requestId);
      if (stopped) return;
      if (!owned) {
        turn.controller.abort();
        return;
      }
      armDeadline(started);
    } catch (error) {
      if (stopped) return;
      console.warn("[Roman] Could not renew a reply lease.", {
        conversationId: id, prismaCode: prismaRequestErrorCode(error),
      });
    }
    if (!stopped) schedule();
  };
  // A slow admission may outlive its first lease before returning a snapshot.
  if (performance.now() - admissionStarted >= renewMs) {
    const started = performance.now();
    try {
      if (!await renewTurnLease(id, turn.requestId))
        throw new ConversationError(409, "This reply is no longer pending.");
    } catch (error) {
      stop();
      throw error;
    }
    if (stopped) return;
    armDeadline(started);
  } else {
    armDeadline(admissionStarted);
  }
  schedule();
}

export async function startTurn(
  id: string,
  input: SendMessageInput,
  fromRevision?: number,
): Promise<ConversationReadSnapshot | ConversationTurnAccepted> {
  await assertServiceAvailable();
  if (ending.has(id))
    throw new ConversationError(409, "This conversation is ending.");
  const existing = active.get(id);
  if (existing?.requestId === input.requestId) {
    await existing.ready;
    if (!active.has(id)) return startTurn(id, input);
    // The repository checks the idempotency key before reporting a busy turn.
    const replay = await beginTurn(id, input, undefined, undefined, undefined, writeText);
    return { ...replay.snapshot, streamRevision: 0 };
  }
  if (existing || active.size >= MAX_CONCURRENT_TURNS) {
    const replay = await replayTextTurn(id, input);
    if (replay) return { ...replay, streamRevision: 0 };
    if (existing)
      throw new ConversationError(
        409, "Roman is still replying. Wait for that reply before sending another message.",
      );
    throw new ConversationError(429, "Roman is helping other customers. Please try again shortly.");
  }
  let initialized!: () => void;
  const turn: ActiveTurn = {
    requestId: input.requestId,
    assistantId: null,
    streamRevision: 0,
    controller: new AbortController(),
    ready: new Promise<void>((resolve) => {
      initialized = resolve;
    }),
  };
  active.set(id, turn);
  const admissionStarted = performance.now();
  try {
    await recoverFailedPublication(id);
    await writeText(() => failPending(id), "admission");
    // Retry a database operation, never the preparation of an already-claimed reply.
    const started = await beginTurn(id, input, undefined, undefined, undefined, writeText, fromRevision);
    if ("accepted" in started) {
      const { accepted, prepare } = started;
      turn.assistantId = accepted.assistantId;
      await maintainTurnLease(id, turn, admissionStarted);
      turn.events = new ReplyEventChannel(accepted.assistantId);
      // Return the durable receipt without making the HTTP connection own preparation.
      const ownsTurn = () => active.get(id) === turn && !turn.controller.signal.aborted;
      const runAccepted = async () => {
        if (!ownsTurn()) {
          releaseTurn(id, turn);
          return;
        }
        let prepared: Awaited<ReturnType<typeof prepare>>;
        try {
          prepared = await prepare();
        } catch (error) {
          if (ownsTurn())
            console.error("[Roman] Could not prepare the accepted reply.", {
              conversationId: id, assistantId: accepted.assistantId,
              category: error instanceof Error ? error.name : "UnknownError",
              prismaCode: prismaRequestErrorCode(error),
            });
          releaseTurn(id, turn);
          return;
        }
        if (!ownsTurn()) {
          releaseTurn(id, turn);
          return;
        }
        await completeTurn(
          id, accepted.assistantId, prepared.history, prepared.origin, turn,
          prepared.current, prepared.guidePage, prepared.spend, prepared.memory, prepared.chosenProductPath,
        );
      };
      setImmediate(() => { void runAccepted(); });
      return accepted;
    }
    if (!started.assistantId) {
      active.delete(id);
      return { ...started.snapshot, streamRevision: 0 };
    }
    turn.assistantId = started.assistantId;
    await maintainTurnLease(id, turn, admissionStarted);
    turn.events = new ReplyEventChannel(started.assistantId);
    // Generation belongs to the server, not to the lifetime of the HTTP request.
    void completeTurn(
      id,
      started.assistantId,
      started.history,
      started.origin,
      turn,
      started.snapshot.current,
      started.guidePage,
      started.spend,
      started.memory,
      started.chosenProductPath,
    );
    return { ...started.snapshot, streamRevision: 0 };
  } catch (error) {
    active.delete(id);
    throw error;
  } finally {
    initialized();
  }
}

async function completeTurn(
  id: string,
  assistantId: string,
  history: ModelMessage[],
  origin: string,
  turn: ActiveTurn,
  initial: ConversationCurrentState,
  initialPage: Awaited<ReturnType<typeof getGuideProductPage>>,
  spendContext: AdvisorSpendContext,
  memory?: ModelMemory,
  chosenProductPath?: string,
): Promise<ModelReply | undefined> {
  const metrics = new TurnMetrics();
  let outcome: "complete" | "failed" | "cancelled" = "failed";
  const turnBudgetMs = 90_000;
  const deadlineAtMonotonicMs = performance.now() + turnBudgetMs;
  const signal = AbortSignal.any([
    turn.controller.signal,
    AbortSignal.timeout(turnBudgetMs),
  ]);
  let persistenceFailure: { error: unknown; operation: TurnDatabaseOperation } | undefined;
  async function persist<T>(
    operation: TurnDatabaseOperation,
    write: () => Promise<T>,
    cancellation?: AbortSignal,
  ): Promise<T> {
    const started = performance.now();
    let retried = false;
    try {
      return await retryDatabaseConflict(
        () => { cancellation?.throwIfAborted(); return write(); },
        (prismaCode) => {
          cancellation?.throwIfAborted();
          retried = true;
          console.warn("[Roman] Retrying advisor persistence after a database conflict.", {
            conversationId: id, assistantId, databaseOperation: operation, prismaCode,
          });
        },
      );
    } catch (error) {
      persistenceFailure = { error, operation };
      throw error;
    } finally {
      metrics.database(operation, performance.now() - started, retried);
    }
  }
  const databaseFailureDetails = (error: unknown) => {
    const prismaCode = prismaRequestErrorCode(error);
    return prismaCode === undefined ? {} : {
      assistantId,
      prismaCode,
      ...(persistenceFailure && persistenceFailure.error === error && {
        databaseOperation: persistenceFailure.operation,
      }),
    };
  };
  const setGuideReading = (kinds?: ProductGuideKind[]) => {
    if (active.get(id) !== turn) return;
    const next = kinds?.length ? kinds : undefined;
    if (turn.readingGuides?.join(",") === next?.join(",")) return;
    turn.readingGuides = next ? [...next] : undefined;
    turn.streamRevision++;
    turn.events?.guideActivity(turn.streamRevision, turn.readingGuides);
  };
  const clearGuideReading = () => setGuideReading();
  const onAbort = () => {
    clearGuideReading();
    turn.events?.updateDraft(null);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const cached = readGuideSession(id, origin, initialPage);
  const boundLibrary = readBoundLibrarySource(id, origin, initialPage);
  const libraryBindings = new Map<string, NonNullable<typeof initialPage>>();
  const productGuidePages = new Map<string, NonNullable<typeof initialPage>>();
  if (boundLibrary)
    libraryBindings.set(boundLibrary.source.sourceCallId, boundLibrary);
  let libraryFinished = false;
  let readGuides:
    | (Parameters<GuideReuse["read"]>[0] & { pageId: string; sourceAssistantId: string })
    | undefined;
  const allowance = createTextSpendAllowance({
    id: assistantId, conversationId: id, ...spendContext, signal,
  }, persist);
  let closingAllowance: ReturnType<typeof allowance.close> | undefined;
  const closeAllowance = () => closingAllowance ??= allowance.close().catch((error: unknown) => {
    console.error("[Roman] Could not settle the reply allowance.", {
      conversationId: id, assistantId,
      category: error instanceof Error ? error.name : "UnknownError",
      ...databaseFailureDetails(error),
    });
    return undefined;
  });
  const onUsage: ModelUsageRecorder = (usage, budget) => {
    metrics.usage(usage);
    if (usage.status === "pending") {
      if (!budget || budget === "no_charge") throw new Error("Pending model usage has no request budget.");
      return allowance.prepare(usage, budget);
    }
    return allowance.observe(usage, budget === "no_charge");
  };
  const summaries = createGuideSummaryReader(origin, onUsage,
    (stage, durationMs) => metrics.toolDuration(stage, durationMs));
  try {
    if (!turn.resumeQuestion && initial?.selectedWindow?.analysis) {
      const gallery = await prepareUploadAnalysis(id, assistantId, signal);
      if (gallery) {
        history = withUploadAnalysis(history, gallery);
        const historyForModel = memory?.historyForModel;
        if (memory && historyForModel) memory = { ...memory,
          historyForModel: async (model) => withUploadAnalysis(await historyForModel(model), gallery),
        };
      }
    }
    let reply = await generateReply({
      history,
      // Unvalidated provider text and private voice briefings stay server-side.
      onText: () => {},
      signal,
      execute: async (callId, name, input) => {
        await assertServiceAvailable();
        if (name === "set_measurements" || name === "get_measurements") {
          const result = await executeMeasurementTool(id, assistantId, callId, name, input);
          if (name === "set_measurements") turn.events?.refresh();
          return result;
        }
        const before = name === "get_product_guides"
          ? await getGuideProductPage(id)
          : undefined;
        signal.throwIfAborted();
        const result = await requestBrowserTool(
          id, assistantId, callId, name, input, signal,
          () => turn.events?.refresh(),
        );
        if (before && "productPath" in result &&
            result.productPath === before.productPath) {
          const after = await getGuideProductPage(id);
          signal.throwIfAborted();
          if (active.get(id) === turn &&
              after?.pageId === before.pageId)
            productGuidePages.set(callId, before);
        }
        return result;
      },
      mode: turn.voiceId ? "voice" : "text",
      onUsage,
      storefrontOrigin: origin,
      resumeQuestion: turn.resumeQuestion,
      onGuideReading: (kinds) => {
        if (!signal.aborted) setGuideReading(kinds);
      },
      guideReuse: {
        cached,
        summaries,
        read: (context) => {
          const inherited = cached?.sourceCallId === context.sourceCallId ? cached : undefined;
          const page = productGuidePages.get(context.sourceCallId) ?? inherited;
          if (!signal.aborted && active.get(id) === turn &&
              page?.productPath === context.productPath)
            readGuides = { ...context, pageId: page.pageId, sourceAssistantId: inherited?.sourceAssistantId ?? assistantId };
        },
        clear: () => {
          if (active.get(id) !== turn) return;
          readGuides = undefined;
          clearGuideSession(id);
        },
      },
      libraryReuse: {
        inventory: readLibraryInventory(id, origin),
        bound: boundLibrary,
        summaries: (bound) => readBoundLibrarySummaries(id, origin, bound),
        recall: (library, refresh) => readCachedLibraryDiscovery(id, origin, library, refresh),
        discover: (sourceCallId, result) => {
          signal.throwIfAborted();
          if (active.get(id) !== turn)
            throw new Error("The library reply is no longer active.");
          return saveLibraryDiscovery(id, origin, result, {
            sourceCallId,
            sourceAssistantId: assistantId,
          });
        },
        read: (selection, readSignal, attachedUrls) =>
          readLibraryGuides(id, origin, selection, readSignal, attachedUrls, summaries),
        bind: async (source, productPath) => {
          signal.throwIfAborted();
          const page = await getGuideProductPage(id);
          signal.throwIfAborted();
          if (active.get(id) !== turn)
            return undefined;
          if (!page || (productPath && page.productPath !== productPath))
            return undefined;
          const previous = libraryBindings.get(source.sourceCallId);
          if (
            previous &&
            (previous.pageId !== page.pageId ||
              previous.productPath !== page.productPath)
          )
            return undefined;
          libraryBindings.set(source.sourceCallId, page);
          return bindLibrarySource(id, origin, source, page);
        },
      },
      onToolActivity: (name, active) => {
        metrics.activity(name, active);
        turn.onToolActivity?.(name, active);
      },
      memory,
      recallHistory: memory?.recall,
      visualizations: turn.resumeQuestion || !initial?.galleryEnabled
        ? undefined
        : initial.selectedWindow === undefined ? "upload-only" : await createVisualizationTurn(id, assistantId, signal),
      onDiagnostic: (event) => metrics.diagnostic(event),
      deadlineAtMonotonicMs,
      onDraft: !turn.voiceId && turn.events ? (draft) => {
        if (active.get(id) !== turn || signal.aborted) return;
        if (draft?.text.trim()) metrics.previewProseReady();
        turn.events?.updateDraft(draft);
      } : undefined,
      requestedQuoteWasDisclosed: (configuration) => wasRequestedQuoteDisclosed(id, assistantId, configuration),
      chosenProductPath,
    });
    signal.throwIfAborted();
    await assertServiceAvailable();
    // Normally this is settled before publishing the reply so the next queued
    // shopper message cannot compete against the previous turn's spare budget.
    await closeAllowance();
    signal.throwIfAborted();
    const publication = {
      status: "complete" as const,
      voiceId: turn.voiceId,
      resumeQuestionId: turn.resumeQuestion?.invocationId,
    };
    // The transaction only publishes a pending reply with this exact assistant ID.
    const publishReply = (value: ModelReply) => persist(
      "replyPublication",
      () => finishTurn(id, assistantId, { ...value, ...publication }),
      signal,
    );
    let finished;
    try {
      finished = await publishReply(reply);
    } catch (error) {
      if (!(error instanceof StaleMeasurementGuideError) || !reply.questionPresentation?.measurement)
        throw error;
      turn.events?.updateDraft(null);
      signal.throwIfAborted();
      console.warn("[Roman] Measurement question withheld.", {
        conversationId: id, assistantId, stage: "publication", reason: error.reason,
      });
      // The first transaction rolled back its presentation. Keep completed
      // action receipts and withhold every instruction tied to the stale guide.
      reply = {
        model: reply.model,
        serviceTier: reply.serviceTier,
        text: "I couldn’t verify the measuring guide for the blind currently open. Please hold off on measuring. I can check the guide again when you’re ready.",
      };
      readGuides = undefined;
      finished = await publishReply(reply);
    }
    if (finished) {
      outcome = "complete";
      metrics.ready(!!reply.presentation, !!turn.voiceId);
      libraryFinished = true;
      if (readGuides && !signal.aborted && active.get(id) === turn) {
        const page = await getGuideProductPage(id);
        if (signal.aborted || active.get(id) !== turn || !page) return reply;
        const bindingExpiry =
          cached?.productPath === page.productPath && cached.pageId === page.pageId
            ? cached.expiresAt
            : Date.now() + GUIDE_SESSION_TTL_MS;
        const expiresAt = Math.min(bindingExpiry, ...(readGuides.summaries ?? []).map((summary) => summary.expiresAt));
        // A fresh destination read can establish its own episode after
        // navigation; leaving that episode still invalidates the source.
        if (
          readGuides && page.productPath === readGuides.productPath &&
          page.pageId === readGuides.pageId &&
          expiresAt > Date.now()
        )
          saveGuideSession(id, {
            ...readGuides,
            origin,
            pageId: page.pageId,
            kinds: readGuides.sources.map(({ kind }) => kind),
            expiresAt,
          });
      }
      return reply;
    }
  } catch (error) {
    turn.events?.updateDraft(null);
    if (turn.controller.signal.aborted) return;
    // Provider messages can include request data. Keep diagnostics categorical.
    if (!(error instanceof QuotaError)) {
      console.error("[Roman] Text reply failed.", {
        conversationId: id,
        category: error instanceof Error ? error.name : "UnknownError",
        ...databaseFailureDetails(error),
        ...providerFailureDiagnostics(error),
      });
    }
    const failedReply = {
        requestId: turn.requestId,
        text: "",
        status: "failed" as const,
        error: error instanceof QuotaError || error instanceof ServiceUnavailableError ? error.message : isServiceSuspended()
          ? UNAVAILABLE_MESSAGE
          : "Roman could not finish this reply. Please send another message to continue.",
        model: TEXT_MODEL,
        voiceId: turn.voiceId,
        resumeQuestionId: turn.resumeQuestion?.invocationId,
    };
    try {
      await closeAllowance();
      await persist("failedReplyPublication", () => finishTurn(id, assistantId, failedReply), turn.controller.signal);
    } catch (error) {
      if (!turn.controller.signal.aborted && active.get(id) === turn)
        rememberFailedPublication(id, { assistantId, result: failedReply });
      console.error("[Roman] Could not save the failed reply.", {
        conversationId: id,
        ...databaseFailureDetails(error),
      });
    }
  } finally {
    if (signal.aborted && outcome !== "complete") outcome = "cancelled";
    const spend = await closeAllowance();
    console.info("[Roman] Advisor turn metrics.", JSON.stringify({
      conversationId: id, assistantId, requestId: turn.requestId,
      mode: turn.voiceId ? "voice" : "text",
      outcome,
      ...(spend && { spend }),
      ...metrics.snapshot(),
    }));
    if (!libraryFinished && active.get(id) === turn)
      discardLibraryTurn(id, assistantId);
    clearGuideReading();
    signal.removeEventListener("abort", onAbort);
    // A queued follow-up can start as soon as the browser receives this wake.
    releaseTurn(id, turn);
  }
}

/** Uses the same bounded runner and browser executor without duplicating spoken text. */
export async function runVoiceDelegation(
  id: string,
  voiceId: string,
  requestId: string,
  signal: AbortSignal,
  options?: {
    resumeQuestionId?: string;
    speech?: { throughSequence: number; offsetMs: number };
    onToolActivity?: (name: string, active: boolean) => void;
  },
): Promise<ModelReply | undefined> {
  await assertServiceAvailable();
  signal.throwIfAborted();
  if (ending.has(id) || active.has(id))
    throw new ConversationError(
      409,
      "Roman is already working on this conversation.",
    );
  if (active.size >= MAX_CONCURRENT_TURNS)
    throw new ConversationError(
      429,
      "Roman is helping other customers. Please try again shortly.",
    );
  let initialized!: () => void;
  const turn: ActiveTurn = {
    requestId,
    assistantId: null,
    streamRevision: 0,
    voiceId,
    ready: new Promise<void>((resolve) => {
      initialized = resolve;
    }),
    controller: new AbortController(),
    onToolActivity: options?.onToolActivity,
  };
  const abort = () => turn.controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  active.set(id, turn);
  const admissionStarted = performance.now();
  try {
    await recoverFailedPublication(id);
    await writeVoice(() => failPending(id), "admission");
    const started = await beginTurn(
      id,
      { requestId, text: "" },
      voiceId,
      options?.resumeQuestionId,
      options?.speech,
      writeVoice,
    );
    const { assistantId } = started;
    turn.assistantId = assistantId;
    if (assistantId) turn.events = new ReplyEventChannel(assistantId);
    initialized();
    if (!assistantId) return;
    await maintainTurnLease(id, turn, admissionStarted);
    if (options?.resumeQuestionId) {
      const question = latestQuestion(started.snapshot.messages);
      if (question?.invocationId !== options.resumeQuestionId) {
        await finishCancelledVoiceTurn(id, assistantId);
        return;
      }
      const range = started.snapshot.current?.measurementRange;
      turn.resumeQuestion = question.measurement && range?.questionId === question.invocationId
        ? { ...question, measurement: { ...question.measurement, range: range.range } }
        : question;
    }
    if (turn.controller.signal.aborted) {
      await finishCancelledVoiceTurn(id, assistantId);
      return;
    }
    return await completeTurn(
      id,
      assistantId,
      started.history,
      started.origin,
      turn,
      started.snapshot.current,
      started.guidePage,
      started.spend,
      started.memory,
      started.chosenProductPath,
    );
  } finally {
    initialized();
    signal.removeEventListener("abort", abort);
    turn.stopLease?.();
    if (active.get(id) === turn) active.delete(id);
  }
}

export async function cancelVoiceDelegation(id: string, voiceId: string) {
  const turn = active.get(id);
  if (!turn || turn.voiceId !== voiceId) return;
  turn.controller.abort();
  await turn.ready;
  const assistantId = turn.assistantId;
  if (assistantId) {
    discardLibraryTurn(id, assistantId);
    await finishCancelledVoiceTurn(id, assistantId);
  }
  if (active.get(id) === turn) active.delete(id);
}

export async function endTurn(id: string): Promise<ConversationSnapshot> {
  ending.add(id);
  clearGuideSession(id);
  clearLibrarySession(id);
  try {
    const turn = active.get(id);
    turn?.controller.abort();
    await turn?.ready;
    const snapshot = await endConversation(id);
    turn?.events?.finish();
    return snapshot;
  } finally {
    ending.delete(id);
  }
}

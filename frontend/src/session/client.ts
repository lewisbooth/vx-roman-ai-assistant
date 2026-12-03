import { parseCheckoutCall } from "../../../shared/checkout";
import { GALLERY_STORAGE_KEY, isMediaId, isMediaPart, isWindowPhotoDto } from "../../../shared/visualizations";
import {
  MAX_MESSAGE_LENGTH,
  requiresDurableReceipt,
  CONVERSATION_HISTORY_PAGE_SIZE,
  MAX_HISTORY_UPDATES,
  CONVERSATION_STORAGE_KEY,
  type ConversationBootstrap,
  type ConversationHistoryEntry,
  type ConversationHistoryPage,
  type ConversationCredential,
  type ConversationSnapshot,
  type ConversationMessage,
  type ConversationReadVersion,
  type ConversationTurnAccepted,
  type ConversationTurnFinished,
  type BrowserToolInvocation,
  type ToolClaim,
} from "../../../shared/conversation";
import { isCatalogTool, parseCatalogCall } from "../../../shared/catalog-tools";
import type { CatalogQueryError } from "../../../shared/catalog";
import { CatalogRequestError } from "../tools/catalog";
import { parseViewCall } from "../../../shared/assistant-view";
import { parseGuideLibraryCall } from "../../../shared/guide-library";
import { parseStoreSupportCall } from "../../../shared/store-support";
import {
  isProductConfigurationTool,
  parseProductConfigurationCall,
} from "../../../shared/product-configuration";
import {
  parseGuidePart,
  parseProductGuidesCall,
} from "../../../shared/product-guides";
import {
  isCartTool,
  parseCartAddedProduct,
  parseCartAddedSample,
  parseCartCall,
} from "../../../shared/cart-tools";
import {
  parseApplyMeasurementsCommand,
  parseMeasurementCall,
  parseMeasurementToolResult,
} from "../../../shared/measurements";
import {
  parseNavigationCommand,
  parseNavigationPart,
} from "../../../shared/navigation-tool";
import { productPagePath } from "../../../shared/product-path";
import {
  currentQuestion,
  isQuestionAnswer,
  parseMeasurementRange,
  parseQuestionAnswerReference,
  parseVoiceInputReference,
  parseQuestionPart,
  type QuestionAnswerReference,
  type VoiceSelectionInput,
} from "../../../shared/questions";
import {
  isProductListPart,
  parseProductChoice,
  parseProductChoiceReference,
  productChoiceText,
  type ProductChoiceReference,
  type ProductChoice,
} from "../../../shared/product-choice";
import type {
  createStorefrontExecutor,
  BrowserToolResult,
} from "./storefront-executor";
import { isConversationStorefront } from "../../../shared/storefronts";
import type { ConversationClient, ConversationClientState } from "./types";
import { createConversationHistory } from "./history";
import { shopperToken } from "./shopper-token";
import { followReplyEvents } from "./reply-events";
import { markReply, replyPerformance } from "../reply-performance";
import { persistWelcomeState } from "../welcome-state";
import {
  createVoiceConnection,
  MicrophonePermissionError,
} from "./voice-connection";
import {
  DEFAULT_LIVE_VOICE,
  canRecoverVoice,
  isLiveVoice,
  parseVoiceEventPart,
  parseVoiceTurnPart,
  isVoiceCloseReason,
  VOICE_IDLE_WARNING_MS,
  type LiveVoice,
  type VoiceClientState,
  type VoiceCloseReason,
  type VoiceSessionSnapshot,
} from "../../../shared/voice";

const STORAGE_KEY = CONVERSATION_STORAGE_KEY;
const CART_HANDOFF_KEY = "roman:cart-navigation-handoff";
const CART_HANDOFF_MS = 45_000;
const VOICE_STORAGE_KEY = "roman:voice";
const UNAVAILABLE_MESSAGE = "Roman is currently unavailable";
const CONNECTION_ERROR = "Roman could not connect. Please try again.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type CartHandoff = {
  conversationId: string;
  toolId: string;
  claim: ToolClaim;
  url: string;
  productPath: string;
  expiresAt: number;
};

function handoffUrl(value: string, productPath: string): URL {
  const url = new URL(value);
  if (
    url.origin !== window.location.origin ||
    url.username || url.password ||
    productPagePath(url.pathname) !== productPath
  )
    throw new Error("The selected product page could not be confirmed.");
  return url;
}

function readCartHandoff(conversationId: string): CartHandoff | undefined {
  try {
    const stored = window.sessionStorage.getItem(CART_HANDOFF_KEY);
    if (!stored) return;
    const value: unknown = JSON.parse(stored);
    if (
      record(value) && value.conversationId === conversationId &&
      typeof value.toolId === "string" && UUID.test(value.toolId) &&
      record(value.claim) && typeof value.claim.clientId === "string" && UUID.test(value.claim.clientId) &&
      typeof value.claim.claimToken === "string" && /^[A-Za-z0-9_-]{43}$/.test(value.claim.claimToken) &&
      typeof value.productPath === "string" && typeof value.url === "string" &&
      typeof value.expiresAt === "number" && Number.isSafeInteger(value.expiresAt) && value.expiresAt > Date.now()
    ) {
      handoffUrl(value.url, value.productPath);
      return value as CartHandoff;
    }
  } catch { /* An invalid receipt cannot authorize work. */ }
  clearCartHandoffStorage();
}

function clearCartHandoffStorage() {
  try { window.sessionStorage.removeItem(CART_HANDOFF_KEY); }
  catch { /* The original claim still expires on the server. */ }
}
const idleVoice: VoiceClientState = {
  status: "idle",
  muted: false,
  error: null,
};

function voiceIdleWarningAt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? performance.now() + value - VOICE_IDLE_WARNING_MS
    : null;
}

function latestVoiceCaption(
  messages: readonly ConversationMessage[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    for (
      let partIndex = message.parts.length - 1;
      partIndex >= 0;
      partIndex--
    ) {
      const part = message.parts[partIndex];
      if (part.type === "voice")
        return `${message.id}:${part.voiceId}:${part.endMs}:${part.text}`;
    }
  }
  return null;
}

function voiceSnapshot(value: unknown) {
  return (
    value == null ||
    (record(value) &&
      typeof value.id === "string" &&
      UUID.test(value.id) &&
      typeof value.clientId === "string" &&
      UUID.test(value.clientId) &&
      ["starting", "active", "closed", "failed"].includes(
        String(value.status),
      ) &&
      (value.error === undefined || typeof value.error === "string") &&
      (value.closeReason === undefined || isVoiceCloseReason(value.closeReason)))
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validGuidePart(value: unknown) {
  try {
    parseGuidePart(value, window.location.origin);
    return true;
  } catch {
    return false;
  }
}

function validQuestionPart(value: unknown) {
  try {
    parseQuestionPart(value);
    return true;
  } catch {
    return false;
  }
}

function validMeasurementRange(value: unknown) {
  if (!record(value) || typeof value.questionId !== "string" || !UUID.test(value.questionId)) return false;
  try {
    parseMeasurementRange(value.range);
    return true;
  } catch {
    return false;
  }
}

function validProductChoice(value: unknown) {
  try {
    parseProductChoiceReference(value);
    return true;
  } catch {
    return false;
  }
}

function validQuestionAnswer(value: unknown) {
  try {
    parseQuestionAnswerReference(value);
    return true;
  } catch {
    return false;
  }
}

function validVoiceInput(value: unknown) {
  try {
    parseVoiceInputReference(value);
    return true;
  } catch {
    return false;
  }
}

function validVoiceEvent(value: unknown) {
  try {
    parseVoiceEventPart(value);
    return true;
  } catch {
    return false;
  }
}

function validVoiceTurn(value: unknown) {
  try { parseVoiceTurnPart(value); return true; }
  catch { return false; }
}

function validNavigationPart(value: unknown) {
  try {
    parseNavigationPart(value);
    return true;
  } catch {
    return false;
  }
}

function validCartAddedPart(value: Record<string, unknown>) {
  if (
    value.version !== 1 ||
    typeof value.invocationId !== "string" ||
    !UUID.test(value.invocationId) ||
    Object.keys(value).some(
      (key) => !["type", "version", "invocationId", "product"].includes(key),
    )
  )
    return false;
  try {
    parseCartAddedProduct(value.product);
    return true;
  } catch {
    return false;
  }
}

function validCartSampleAddedPart(value: Record<string, unknown>) {
  if (
    value.version !== 1 ||
    typeof value.invocationId !== "string" ||
    !UUID.test(value.invocationId) ||
    Object.keys(value).some(
      (key) => !["type", "version", "invocationId", "sample"].includes(key),
    )
  )
    return false;
  try {
    parseCartAddedSample(value.sample);
    return true;
  } catch {
    return false;
  }
}

function credential(value: unknown): value is ConversationCredential {
  if (
    !record(value) ||
    typeof value.conversationId !== "string" ||
    !UUID.test(value.conversationId) ||
    typeof value.token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.token) ||
    typeof value.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    typeof value.apiBaseUrl !== "string"
  )
    return false;
  try {
    const url = new URL(value.apiBaseUrl);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/api/conversations"
    );
  } catch {
    return false;
  }
}

function snapshot(value: unknown): value is ConversationSnapshot {
  if (!record(value) || !validHistoryPage(value.history)) return false;
  const historyStart = value.history.start;
  return (
    typeof value.id === "string" &&
    UUID.test(value.id) &&
    typeof value.busy === "boolean" &&
    (value.status === "active" || value.status === "ended") &&
    Number.isSafeInteger(value.revision) &&
    Number(value.revision) >= 0 &&
    (value.readingGuides === undefined ||
      (value.status === "active" &&
        value.busy &&
        Array.isArray(value.readingGuides) &&
        value.readingGuides.length >= 1 &&
        value.readingGuides.length <= 2 &&
        new Set(value.readingGuides).size === value.readingGuides.length &&
        value.readingGuides.every(
          (kind) => kind === "measuring" || kind === "fitting",
        ))) &&
    voiceSnapshot(value.voice) &&
    Array.isArray(value.tools) &&
    value.tools.length <= 12 &&
    value.tools.every((tool) => {
      if (
        !record(tool) ||
        typeof tool.id !== "string" ||
        !UUID.test(tool.id) ||
        (tool.status !== "pending" && tool.status !== "running")
      )
        return false;
      try {
        const name = String(tool.name);
        if (tool.name === "navigate") {
          const path = parseNavigationCommand(tool.arguments);
          if (tool.allowCartHandoff !== undefined &&
              (tool.allowCartHandoff !== true || path.currentProduct || productPagePath(path.path) !== path.path))
            return false;
        } else if (tool.name === "show_view") parseViewCall(tool.arguments);
        else if (tool.name === "open_checkout") parseCheckoutCall(tool.arguments);
        else if (isCartTool(String(tool.name)))
          parseCartCall(String(tool.name), tool.arguments);
        else if (tool.name === "apply_measurements")
          parseApplyMeasurementsCommand(tool.arguments);
        else if (tool.name === "get_product_guides")
          parseProductGuidesCall(tool.arguments);
        else if (tool.name === "discover_guides")
          parseGuideLibraryCall(tool.arguments);
        else if (tool.name === "get_store_support")
          parseStoreSupportCall(tool.arguments);
        else if (isProductConfigurationTool(name))
          parseProductConfigurationCall(name, tool.arguments);
        else parseCatalogCall(String(tool.name), tool.arguments);
        return true;
      } catch {
        return false;
      }
    }) &&
    Array.isArray(value.messages) &&
    value.messages.length <= CONVERSATION_HISTORY_PAGE_SIZE + MAX_HISTORY_UPDATES &&
    value.messages.every(validMessage) &&
    Array.isArray(value.historyUpdates) && value.historyUpdates.length <= MAX_HISTORY_UPDATES &&
    value.historyUpdates.every(entry => validHistoryEntry(entry) && "message" in entry && entry.sequence < historyStart) &&
    new Set(value.historyUpdates.map(entry => entry.sequence)).size === value.historyUpdates.length &&
    record(value.current) &&
    typeof value.current.hasCustomerReply === "boolean" &&
    (value.current.galleryEnabled === undefined || typeof value.current.galleryEnabled === "boolean") &&
    (value.current.selectedWindow === undefined || value.current.selectedWindow === null || isWindowPhotoDto(value.current.selectedWindow)) &&
    (value.current.pendingQuestion === null || validQuestionPart(value.current.pendingQuestion)) &&
    (value.current.measurementRange === undefined || validMeasurementRange(value.current.measurementRange)) &&
    (value.current.catalogueRetry === undefined || (
      record(value.current.catalogueRetry) &&
      typeof value.current.catalogueRetry.at === "number" &&
      Number.isSafeInteger(value.current.catalogueRetry.at) &&
      value.current.catalogueRetry.at > 0 &&
      value.current.catalogueRetry.at <= 8.64e15 &&
      typeof value.current.catalogueRetry.automatic === "boolean"
    )) &&
    (value.current.activeProduct === null || (record(value.current.activeProduct) &&
      typeof value.current.activeProduct.path === "string" && /^\/products\/[a-z0-9][a-z0-9-]*$/i.test(value.current.activeProduct.path) &&
      typeof value.current.activeProduct.title === "string"))
  );
}

function validMessage(message: unknown): message is ConversationMessage {
  return record(message) &&
        typeof message.id === "string" &&
        (message.role === "user" ||
          message.role === "assistant" ||
          message.role === "context") &&
        ["pending", "complete", "failed"].includes(String(message.status)) &&
        typeof message.createdAt === "string" &&
        (message.requestId === undefined ||
          (message.role === "user" &&
            typeof message.requestId === "string" &&
            UUID.test(message.requestId))) &&
        (message.error === undefined || typeof message.error === "string") &&
        Array.isArray(message.parts) &&
        message.parts.every(
          (part) =>
            record(part) &&
            ((part.type === "text" &&
              typeof part.text === "string" &&
              (part.questionAnswer === undefined ||
                (message.role === "user" &&
                  validQuestionAnswer(part.questionAnswer))) &&
              (part.productChoice === undefined ||
                (message.role === "user" &&
                  part.questionAnswer === undefined &&
                  validProductChoice(part.productChoice))) &&
              (part.voiceInput === undefined ||
                (message.role === "user" &&
                  part.questionAnswer === undefined &&
                  part.productChoice === undefined &&
                  validVoiceInput(part.voiceInput)))) ||
              (part.type === "guides" && validGuidePart(part)) ||
              (part.type === "media" && isMediaPart(part)) ||
              (part.type === "question" && validQuestionPart(part)) ||
              (part.type === "voice_event" &&
                message.role === "context" &&
                validVoiceEvent(part)) ||
              (part.type === "voice_turn" &&
                message.role === "context" && validVoiceTurn(part)) ||
              (part.type === "navigation" && validNavigationPart(part)) ||
              (part.type === "cart_added" && validCartAddedPart(part)) ||
              (part.type === "cart_sample_added" &&
                validCartSampleAddedPart(part)) ||
              (part.type === "voice" &&
                part.version === 1 &&
                typeof part.voiceId === "string" &&
                UUID.test(part.voiceId) &&
                typeof part.text === "string" &&
                part.text.length <= 2000 * CONVERSATION_HISTORY_PAGE_SIZE &&
                typeof part.startMs === "number" &&
                Number.isFinite(part.startMs) &&
                Number(part.startMs) >= 0 &&
                typeof part.endMs === "number" &&
                Number.isFinite(part.endMs) &&
                Number(part.endMs) >= Number(part.startMs)) ||
              isProductListPart(part) ||
              (part.type === "page_view" &&
                part.version === 1 &&
                typeof part.title === "string" &&
                typeof part.path === "string" &&
                /^\/(?!\/)[^?#]*$/.test(part.path) &&
                typeof part.occurredAt === "string")),
        );
}

function validHistoryEntry(entry: unknown): entry is ConversationHistoryEntry {
  if (!record(entry) || !Number.isSafeInteger(entry.sequence) || Number(entry.sequence) < 0) return false;
  if ("message" in entry) return validMessage(entry.message);
  if (!record(entry.caption)) return false;
  const caption = entry.caption;
  return typeof caption.id === "string" && typeof caption.voiceId === "string" && UUID.test(caption.voiceId) &&
    caption.sequence === entry.sequence && (caption.role === "user" || caption.role === "assistant") &&
    typeof caption.text === "string" && caption.text.length <= 2000 && typeof caption.createdAt === "string" &&
    typeof caption.startMs === "number" && Number.isFinite(caption.startMs) && caption.startMs >= 0 &&
    typeof caption.endMs === "number" && Number.isFinite(caption.endMs) && caption.endMs >= caption.startMs;
}

function validHistoryPage(value: unknown): value is ConversationHistoryPage {
  return record(value) && Number.isSafeInteger(value.start) && Number(value.start) >= 0 &&
    Number.isSafeInteger(value.end) && Number(value.end) >= Number(value.start) &&
    Number(value.end) - Number(value.start) <= CONVERSATION_HISTORY_PAGE_SIZE &&
    value.before === (value.start || null) && Array.isArray(value.entries) &&
    value.entries.length <= CONVERSATION_HISTORY_PAGE_SIZE &&
    value.entries.every(entry => validHistoryEntry(entry) && entry.sequence >= Number(value.start) && entry.sequence < Number(value.end)) &&
    new Set(value.entries.map(entry => entry.sequence)).size === value.entries.length;
}

type ReplyIdentity = Pick<ConversationTurnAccepted, "assistantId" | "requestId" | "revision">;

function supportsReplyEvents() {
  return typeof ReadableStream !== "undefined" && typeof TextDecoder !== "undefined";
}

function turnPatch(
  value: Record<string, unknown>,
  base: ConversationSnapshot,
  identity: Omit<ReplyIdentity, "revision">,
  kind: ConversationTurnAccepted["kind"] | ConversationTurnFinished["kind"],
): ConversationSnapshot | undefined {
  const accepted = kind === "turnAccepted";
  const size = accepted ? 2 : 1;
  const end = base.history.end + (accepted ? size : 0);
  const page = value.history;
  if (
    value.kind !== kind || value.id !== base.id ||
    value.requestId !== identity.requestId || value.assistantId !== identity.assistantId ||
    value.streamRevision !== 0 || value.fromRevision !== base.revision ||
    value.revision !== base.revision + 1 ||
    !validHistoryPage(page) || page.start !== end - size || page.end !== end ||
    page.entries.length !== size
  )
    return;
  const messages = page.entries.flatMap((entry) => "message" in entry ? [entry.message] : []);
  const assistant = page.entries.at(-1);
  if (
    messages.length !== size || !assistant || !("message" in assistant) ||
    assistant.sequence !== end - 1 || assistant.message.role !== "assistant" ||
    assistant.message.id !== identity.assistantId ||
    assistant.message.status !== (accepted ? "pending" : "complete") ||
    (accepted
      ? messages[0].role !== "user" || messages[0].status !== "complete" ||
        messages[0].requestId !== identity.requestId
      : !base.messages.some((message) =>
        message.id === identity.assistantId && message.role === "assistant" && message.status === "pending"))
  )
    return;
  const patched = {
    ...base,
    revision: value.revision,
    streamRevision: 0,
    history: page,
    historyUpdates: [],
    messages,
    busy: accepted,
    current: accepted
      ? { ...base.current, pendingQuestion: null, measurementRange: undefined, catalogueRetry: undefined, hasCustomerReply: true }
      : value.current,
  };
  return snapshot(patched) ? patched : undefined;
}

class SessionRequestError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

function pendingUserMessage(
  requestId: string,
  text: string,
  questionAnswer?: QuestionAnswerReference,
  productChoice?: ProductChoiceReference,
): ConversationMessage {
  return {
    id: requestId,
    requestId,
    role: "user",
    status: "pending",
    parts: [
      {
        type: "text",
        text,
        ...(questionAnswer ? { questionAnswer } : {}),
        ...(productChoice ? { productChoice } : {}),
      },
    ],
    createdAt: new Date().toISOString(),
  };
}

export function createConversationClient(
  executor?: ReturnType<typeof createStorefrontExecutor>,
): ConversationClient {
  let state: ConversationClientState = {
    open: false,
    availability: "available",
    availabilityChecked: !isConversationStorefront(window.location.origin),
    conversation: null,
    optimisticMessage: null,
    pending: false,
    restoring: false,
    loadingHistory: false,
    historyBefore: null,
    historyError: null,
    historyVersion: 0,
    error: null,
    voice: idleVoice,
    voiceIdleWarningAt: null,
    selectedVoice: DEFAULT_LIVE_VOICE,
  };
  let access: ConversationCredential | null = null;
  let resumeAccess: ConversationCredential | null = null;
  let bootstrapping: { epoch: number; promise: Promise<void> } | undefined;
  let disposed = false;
  let pollTimer: number | undefined;
  let availabilityTimer: number | undefined;
  let checkingAvailability: Promise<void> | undefined;
  let availabilityFailureVersion = 0;
  let pollFailures = 0;
  let polling = false;
  let pollAfterCurrent = false;
  let pageHidden = false;
  let replyStream: {
    assistantId: string;
    attempt: number;
    connections: number;
    healthy: boolean;
    sawProse?: boolean;
    refreshAt?: number;
    refreshPending?: boolean;
    controller?: AbortController;
    retryTimer?: number;
  } | undefined;
  let recoveryRefreshPending = false;
  let apiSequence = 0;
  let appliedSequence = 0;
  let readVersion: ConversationReadVersion | undefined;
  let compactReply: ReplyIdentity | undefined;
  let history = createConversationHistory();
  let epoch = 0;
  let ending = false;
  let voiceEpoch = 0;
  let voiceActivityVersion = 0;
  let voiceId: string | undefined;
  let voiceConnection: ReturnType<typeof createVoiceConnection> | undefined;
  // Customer capture preference survives only this voice session's reconnects.
  let microphoneMuted = false;
  let heartbeatTimer: number | undefined;
  let heartbeatTimeoutTimer: number | undefined;
  let heartbeatController: AbortController | undefined;
  let voiceRecoveryEnabled = false;
  let voiceRecoveryAttempts = 0;
  let voiceRecoveryEpoch = 0;
  let voiceRecoveryTimer: number | undefined;
  let voiceStableTimer: number | undefined;
  let wakeVoiceRecovery: (() => void) | undefined;
  let recoveringVoice = false;
  let voiceStop: Promise<void> | undefined;
  let voiceStart: Promise<void> | undefined;
  let queuedVoiceInput:
    | {
        requestId: string;
        text: string;
        claimed: boolean;
        voiceId?: string;
        cancel?: () => void;
      }
    | undefined;
  let voiceStorageWarned = false;
  let journeyQueue: Promise<unknown> = Promise.resolve();
  let processingTool = false;
  let toolController: AbortController | undefined;
  let activeToolId: string | undefined;
  let activeToolClaimed = false;
  let activeToolSettlement: Promise<void> | undefined;
  let endingRequested = false;
  let cartHandoff: CartHandoff | undefined;
  let leavingForCartHandoff = false;
  const clientId = window.crypto.randomUUID();
  const toolAttempts = new Map<
    string,
    {
      claim: ToolClaim;
      durable: boolean;
      attempts: number;
      abandoned?: boolean;
      outcome?:
        | { result: BrowserToolResult }
        | { error: string; catalogError?: CatalogQueryError; retryAfterSeconds?: number };
    }
  >();
  let uncertainSubmission: {
    requestId: string;
    text: string;
    productChoice?: ProductChoice;
  } | null = null;
  let uncertainVoiceAnswer: (VoiceSelectionInput & { voiceId: string }) | null =
    null;
  let uncertainMeasurement: { requestId: string; key: string } | null = null;
  const listeners = new Set<() => void>();
  const lifetime = new AbortController();

  function update(change: Partial<ConversationClientState>) {
    if (state.availability === "suspended" && "error" in change)
      change = { ...change, error: null };
    if (
      state.optimisticMessage &&
      change.conversation?.messages.some(
        (message) =>
          message.role === "user" &&
          (message.requestId === state.optimisticMessage?.id ||
            message.id === state.optimisticMessage?.id),
      )
    )
      change = { ...change, optimisticMessage: null };
    if (
      disposed ||
      Object.entries(change).every(
        ([key, value]) => state[key as keyof ConversationClientState] === value,
      )
    )
      return;
    state = { ...state, ...change };
    if ("conversation" in change || "open" in change || "pending" in change ||
        "availability" in change || "voice" in change || "restoring" in change) {
      const previousStream = replyStream;
      syncReplyStream();
      if (previousStream && replyStream !== previousStream) {
        if (state.replyDraft) state = { ...state, replyDraft: null };
        schedulePoll();
      }
    }
    listeners.forEach((listener) => listener());
    refreshAfterRecovery();
    if (replyStream && pollAfterCurrent && !polling && !state.pending && !state.restoring) {
      pollAfterCurrent = false;
      void poll();
    }
  }

  function isSuspended() {
    return state.availability === "suspended";
  }

  function refreshAfterRecovery() {
    if (
      !recoveryRefreshPending ||
      disposed ||
      ending ||
      isSuspended() ||
      !access ||
      polling ||
      state.restoring ||
      state.pending
    )
      return false;
    recoveryRefreshPending = false;
    pollFailures = 0;
    window.clearTimeout(pollTimer);
    void poll();
    return true;
  }

  function setAvailability(availability: ConversationClientState["availability"]) {
    if (state.availability === availability && state.availabilityChecked) return;
    const wasSuspended = state.availability === "suspended";
    if (availability === "suspended" && !wasSuspended) {
      cancelVoiceRecovery();
      recoveryRefreshPending = false;
      const id = voiceId;
      closeVoiceLocally(false);
      if (!activeToolClaimed) toolController?.abort();
      voiceId = undefined;
      if (id) bestEffortVoiceStop(id);
      window.clearTimeout(pollTimer);
      update({
        availability,
        availabilityChecked: true,
        voice: idleVoice,
        error: null,
      });
      scheduleAvailability();
      return;
    }
    update({ availability, availabilityChecked: true });
    if (wasSuspended && availability !== "suspended") {
      if (state.restoring) return;
      if (access) {
        recoveryRefreshPending = true;
        refreshAfterRecovery();
      } else if (resumeAccess) restore();
    }
  }

  function scheduleAvailability() {
    window.clearTimeout(availabilityTimer);
    if (disposed || !state.open) return;
    availabilityTimer = window.setTimeout(
      () => void checkAvailability(),
      state.availability === "suspended" ? 3_000 : 10_000,
    );
  }

  function checkAvailability(): Promise<void> {
    if (disposed || !state.open) return Promise.resolve();
    if (checkingAvailability) return checkingAvailability;
    window.clearTimeout(availabilityTimer);
    const failureVersion = availabilityFailureVersion;
    checkingAvailability = (async () => {
      try {
        const result = await request(
          new URL("/apps/roman/availability", window.location.origin).href,
          { method: "GET", mode: "same-origin", credentials: "same-origin" },
        );
        if (
          failureVersion === availabilityFailureVersion &&
          record(result) &&
          (result.status === "available" ||
            result.status === "degraded" ||
            result.status === "suspended")
        )
          setAvailability(result.status);
      } catch {
        // Keep the last confirmed status. A browser or proxy error cannot prove
        // that the global AI service is suspended or recovered.
      } finally {
        checkingAvailability = undefined;
        scheduleAvailability();
      }
    })();
    return checkingAvailability;
  }

  function persist() {
    try {
      if (access)
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(access));
      else {
        window.sessionStorage.removeItem(STORAGE_KEY);
        persistWelcomeState(true);
      }
    } catch {
      console.warn(
        "[Roman] Conversation storage is unavailable; this conversation cannot resume after a page reload.",
      );
    }
  }

  function warnVoiceStorage() {
    if (voiceStorageWarned) return;
    voiceStorageWarned = true;
    console.warn(
      "[Roman] Voice preference storage is unavailable; the default will return after a page reload.",
    );
  }

  function restoreVoiceChoice() {
    try {
      const saved = window.sessionStorage.getItem(VOICE_STORAGE_KEY);
      update({
        selectedVoice: isLiveVoice(saved) ? saved : DEFAULT_LIVE_VOICE,
      });
    } catch {
      warnVoiceStorage();
    }
  }

  function setVoice(voice: LiveVoice) {
    if (disposed) throw new Error("Roman has been removed.");
    if (state.availability === "suspended")
      throw new Error(UNAVAILABLE_MESSAGE);
    if (!isLiveVoice(voice))
      throw new Error("Choose one of the available voices.");
    if (
      ending ||
      voiceId ||
      state.voice.status === "starting" ||
      state.voice.status === "active" ||
      state.voice.status === "stopping" ||
      (state.voice.status === "error" && state.voice.muted) ||
      state.conversation?.voice?.status === "starting" ||
      state.conversation?.voice?.status === "active"
    )
      throw new Error("End voice before changing the voice.");
    update({ selectedVoice: voice });
    try {
      window.sessionStorage.setItem(VOICE_STORAGE_KEY, voice);
    } catch {
      warnVoiceStorage();
    }
  }

  async function request(url: string, init: RequestInit): Promise<unknown> {
    try {
      const response = await window.fetch(url, {
        ...init,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([
          lifetime.signal,
          AbortSignal.timeout(20_000),
          ...(init.signal ? [init.signal] : []),
        ]),
      });
      if (!response.headers.get("content-type")?.includes("application/json")) {
        throw new SessionRequestError(
          CONNECTION_ERROR,
          response.status,
        );
      }
      const body: unknown = await response.json();
      if (disposed) throw new SessionRequestError("Roman has been removed.");
      if (!response.ok) {
        if (
          response.status === 503 &&
          record(body) &&
          record(body.error) &&
          body.error.code === "SERVICE_UNAVAILABLE"
        ) {
          availabilityFailureVersion++;
          setAvailability("suspended");
          throw new SessionRequestError(UNAVAILABLE_MESSAGE, response.status);
        }
        const error =
          response.status === 401 ||
          response.status === 403 ||
          response.status >= 500
            ? CONNECTION_ERROR
            : record(body) &&
                record(body.error) &&
                typeof body.error.message === "string"
              ? body.error.message
              : "Roman could not complete the request. Please try again.";
        throw new SessionRequestError(error, response.status);
      }
      return body;
    } catch (error) {
      if (error instanceof SessionRequestError) throw error;
      throw new SessionRequestError(
        CONNECTION_ERROR,
      );
    }
  }

  function bootstrap(resume: ConversationCredential | null) {
    // Stopping voice must not race a subsequent text reply into a second chat.
    if (bootstrapping?.epoch === epoch) return bootstrapping.promise;
    const attempt = { epoch, promise: requestBootstrap(resume) };
    bootstrapping = attempt;
    void attempt.promise
      .finally(() => {
        if (bootstrapping === attempt) bootstrapping = undefined;
      })
      .catch(() => undefined);
    return attempt.promise;
  }

  async function requestBootstrap(resume: ConversationCredential | null) {
    const requestedEpoch = epoch;
    let gallery: { ownerId: string; token: string } | undefined;
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(GALLERY_STORAGE_KEY) ?? "null");
      if (record(stored) && isMediaId(stored.ownerId) && typeof stored.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(stored.token)) gallery = { ownerId: stored.ownerId, token: stored.token };
    } catch { /* Gallery persistence is optional; its owner reports storage availability. */ }
    const token = shopperToken(gallery?.token ?? resume?.token);
    const sessionToken = typeof token === "string" ? token : await token;
    if (requestedEpoch !== epoch || disposed)
      throw new SessionRequestError("The conversation has changed.");
    const url = new URL("/apps/roman/bootstrap", window.location.origin);
    url.searchParams.set("storefront_origin", window.location.origin);
    const sendBootstrap = (includeGallery: boolean) => request(url.href, {
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionToken, ...(resume ? { conversationId: resume.conversationId, token: resume.token } : {}), ...(includeGallery && gallery ? { gallery } : {}) }),
    });
    let result: unknown;
    try { result = await sendBootstrap(true); }
    catch (error) {
      // A rejected Gallery capability must not invalidate the independent chat.
      // Keep it saved so its owner can surface recovery rather than lose photos.
      // On resume, a Gallery ownership conflict is also independent of chat.
      const galleryRejected = error instanceof SessionRequestError && (error.status === 401 || !!resume && error.status === 409);
      if (!gallery || !galleryRejected || requestedEpoch !== epoch || disposed) throw error;
      result = await sendBootstrap(false);
    }
    if (requestedEpoch !== epoch || disposed)
      throw new SessionRequestError("The conversation has changed.");
    if (
      !credential(result) ||
      !record(result) ||
      !snapshot(result.conversation) ||
      result.conversation.id !== result.conversationId
    ) {
      throw new SessionRequestError(
        "Roman received an invalid session response.",
      );
    }
    const boot = result as unknown as ConversationBootstrap;
    access = {
      conversationId: boot.conversationId,
      token: boot.token,
      expiresAt: boot.expiresAt,
      apiBaseUrl: boot.apiBaseUrl,
    };
    resumeAccess = null;
    readVersion = undefined;
    compactReply = undefined;
    persist();
    history = createConversationHistory();
    history.merge(boot.conversation.history, { revision: boot.conversation.revision, streamRevision: 0 }, boot.conversation.historyUpdates);
    update({ conversation: { ...boot.conversation, messages: history.messages() }, historyBefore: history.before, historyError: null });
  }

  async function rawApi(path = "", body?: unknown, signal?: AbortSignal) {
    const credential = access;
    const requestedEpoch = epoch;
    const cleanup =
      (body === undefined && (path === "" || path.startsWith("?") || path.startsWith("/history?"))) ||
      path === "/end" ||
      /^\/voice\/[^/]+\/stop$/.test(path) ||
      /^\/tools\/[^/]+\/result$/.test(path);
    if (isSuspended() && !cleanup)
      throw new SessionRequestError(UNAVAILABLE_MESSAGE, 503);
    if (!credential)
      throw new SessionRequestError("Start a conversation first.");
    const result = await request(
      `${credential.apiBaseUrl}/${credential.conversationId}${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        mode: "cors",
        credentials: "omit",
        headers: {
          Authorization: `Bearer ${credential.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      },
    );
    if (isSuspended() && !cleanup)
      throw new SessionRequestError(UNAVAILABLE_MESSAGE, 503);
    if (
      requestedEpoch !== epoch ||
      access?.conversationId !== credential.conversationId
    )
      throw new SessionRequestError("The conversation has changed.");
    return result;
  }

  async function api(path = "", body?: unknown, forceSnapshot = false) {
    if (!access) throw new SessionRequestError("Start a conversation first.");
    const sequence = ++apiSequence;
    const isRead = path === "" && body === undefined;
    const requestedVersion = isRead && !forceSnapshot ? readVersion : undefined;
    const postedRequest = path === "/messages" && record(body) ? body : undefined;
    const postedRequestId = typeof postedRequest?.requestId === "string"
      ? postedRequest.requestId : undefined;
    const previous = state.conversation;
    const admissionBase = postedRequestId && !postedRequest?.productChoice && state.open && !pageHidden &&
      supportsReplyEvents() && previous?.status === "active" && !previous.busy &&
      !previous.tools.length && !previous.current.selectedWindow && !voiceId &&
      state.voice.status !== "starting" && state.voice.status !== "active" && !history.hasGap
      ? previous.revision : undefined;
    const requestedStream = requestedVersion && replyStream;
    const expectedReply = requestedStream?.refreshPending && requestedStream.connections === 1 &&
      compactReply && requestedStream.assistantId === compactReply.assistantId &&
      requestedVersion?.revision === compactReply.revision && requestedVersion.streamRevision === 0
      ? compactReply : undefined;
    if (requestedStream) requestedStream.refreshPending = false;
    const query = requestedVersion
      ? `?revision=${requestedVersion.revision}&streamRevision=${requestedVersion.streamRevision}` +
        (expectedReply ? `&replyId=${expectedReply.assistantId}&replyRequestId=${expectedReply.requestId}` : "")
      : admissionBase === undefined ? "" : `?fromRevision=${admissionBase}`;
    const timing = requestedStream && replyPerformance();
    const refreshAt = timing ? requestedStream?.refreshAt : undefined;
    if (requestedStream && timing) requestedStream.refreshAt = undefined;
    const requestedAt = timing ? timing.now() : undefined;
    let result = await rawApi(`${path}${query}`, body);
    const version =
      record(result) &&
      Number.isSafeInteger(result.revision) &&
      Number(result.revision) >= 0 &&
      Number.isSafeInteger(result.streamRevision) &&
      Number(result.streamRevision) >= 0
        ? {
            revision: Number(result.revision),
            streamRevision: Number(result.streamRevision),
          }
        : undefined;
    let acceptedReply: ReplyIdentity | undefined;
    if (record(result) && (result.kind === "turnAccepted" || result.kind === "turnFinished")) {
      const base = state.conversation;
      const accepted = result.kind === "turnAccepted";
      const identity = accepted
        ? postedRequestId && typeof result.assistantId === "string" && UUID.test(result.assistantId)
          ? { requestId: postedRequestId, assistantId: result.assistantId }
          : undefined
        : expectedReply === compactReply && requestedStream === replyStream ? expectedReply : undefined;
      const patched = identity && base && base.id === access?.conversationId &&
        base.revision === (accepted ? admissionBase : expectedReply?.revision)
        ? turnPatch(result, base, identity, result.kind)
        : undefined;
      if (!patched) {
        if (forceSnapshot)
          throw new SessionRequestError("Roman received an invalid conversation response.");
        compactReply = undefined;
        await api("", undefined, true);
        if (postedRequestId && !state.conversation?.messages.some((message) =>
          message.role === "user" && message.requestId === postedRequestId))
          throw new SessionRequestError("Roman could not confirm your message.");
        return;
      }
      if (accepted && identity) acceptedReply = { ...identity, revision: patched.revision };
      result = patched;
    }
    if (record(result) && result.unchanged === true) {
      if (
        !isRead ||
        !requestedVersion ||
        !version ||
        result.id !== access?.conversationId ||
        version.revision !== requestedVersion.revision ||
        version.streamRevision !== requestedVersion.streamRevision
      )
        throw new SessionRequestError(
          "Roman received an invalid conversation version.",
        );
      // An intervening mutation can supersede this read. Retry only work from
      // the current authoritative state, including a lost tool-result response.
      void executePendingTool();
      return;
    }
    if (isRead && !version)
      throw new SessionRequestError(
        "Roman received an invalid conversation version.",
      );
    if (!snapshot(result) || result.id !== access?.conversationId)
      throw new SessionRequestError(
        "Roman received an invalid conversation response.",
      );
    // Older backend snapshots may omit requestId; a valid POST acknowledgement
    // still confirms this exact submission without comparing customer text.
    const acknowledged =
      postedRequestId !== undefined && postedRequestId === state.optimisticMessage?.requestId;
    const revision = state.conversation?.revision ?? -1;
    const currentStream =
      readVersion?.revision === revision ? readVersion.streamRevision : 0;
    if (
      result.revision > revision ||
      (result.revision === revision &&
        ((version && version.streamRevision > currentStream) ||
          ((!readVersion || (forceSnapshot && version?.streamRevision === currentStream)) &&
            sequence >= appliedSequence)))
    ) {
      appliedSequence = Math.max(sequence, appliedSequence);
      readVersion = version;
      compactReply = acceptedReply;
      // A spoken correction can retire work before it completes in this page.
      // Cancel the browser action as soon as its authoritative invocation ends.
      if (
        activeToolId &&
        !result.tools.some((tool) => tool.id === activeToolId)
      )
        toolController?.abort();
      const voiceActivity =
        state.voice.status === "active" &&
        (latestVoiceCaption(result.messages) !==
          latestVoiceCaption(state.conversation?.messages ?? []) ||
          result.busy !== state.conversation?.busy);
      if (voiceActivity) voiceActivityVersion++;
      history.merge(result.history, version ?? { revision: result.revision, streamRevision: 0 }, result.historyUpdates);
      const messages = history.messages();
      if (timing && requestedStream && replyStream === requestedStream && result.status === "active" &&
          messages.some(row => row.id === requestedStream.assistantId && row.status === "complete")) {
        // Refresh frames are generic. Attribute only a wake seen before this
        // read started, and keep timestamps only when this read settles the turn.
        if (refreshAt !== undefined)
          markReply(timing, "roman:reply-wake", requestedStream.assistantId, refreshAt);
        else timing.clearMarks("roman:reply-wake");
        markReply(timing, "roman:reply-snapshot-request", requestedStream.assistantId, requestedAt);
        markReply(timing, "roman:reply-snapshot-applied", requestedStream.assistantId);
      }
      update({
        conversation: { ...result, messages },
        historyBefore: history.before,
        ...(voiceActivity ? { voiceIdleWarningAt: null } : {}),
        ...(acknowledged ? { optimisticMessage: null } : {}),
      });
      if (result.status === "ended") reset();
      else {
        if (
          voiceId &&
          result.voice?.id === voiceId &&
          (result.voice.status === "closed" ||
            result.voice.status === "failed") &&
          state.voice.status !== "stopping"
        ) {
          handleVoiceEnded(result.voice);
        }
        void executePendingTool();
        if (history.hasGap) void loadOlderHistory();
      }
    } else {
      if (acknowledged) update({ optimisticMessage: null });
      // Same-version snapshots can arrive from idempotent mutation responses.
      // They must not replace streamed text or retrigger transcript rendering.
      void executePendingTool();
    }
  }

  async function loadOlderHistory() {
    const before = history.before;
    if (before === null || state.loadingHistory || !access || disposed) return;
    const requestedEpoch = epoch;
    update({ loadingHistory: true, historyError: null });
    try {
      const result = await rawApi(`/history?before=${before}`, undefined, lifetime.signal);
      if (requestedEpoch !== epoch || disposed) return;
      if (!record(result) || result.id !== access?.conversationId ||
        !Number.isSafeInteger(result.revision) || Number(result.revision) < 0 ||
        !validHistoryPage(result.history) || result.history.end !== before)
        throw new SessionRequestError("Roman received an invalid history page.");
      history.merge(result.history, { revision: Number(result.revision), streamRevision: 0 });
      if (state.conversation)
        update({ conversation: { ...state.conversation, messages: history.messages() }, historyBefore: history.before, historyVersion: state.historyVersion + 1 });
    } catch (error) {
      if (requestedEpoch === epoch && !disposed)
        update({ historyError: error instanceof Error ? error.message : "Earlier messages could not load. Scroll up to retry." });
    } finally {
      if (requestedEpoch === epoch && !disposed) {
        update({ loadingHistory: false });
        if (history.hasGap && !state.historyError) void loadOlderHistory();
      }
    }
  }

  function reset() {
    stopReplyStream();
    cancelVoiceRecovery();
    closeVoiceLocally();
    microphoneMuted = false;
    voiceId = undefined;
    voiceStop = undefined;
    toolController?.abort();
    epoch++;
    access = null;
    readVersion = undefined;
    compactReply = undefined;
    history = createConversationHistory();
    resumeAccess = null;
    uncertainSubmission = null;
    uncertainVoiceAnswer = null;
    uncertainMeasurement = null;
    toolAttempts.clear();
    clearCartHandoff();
    pollAfterCurrent = false;
    recoveryRefreshPending = false;
    window.clearTimeout(pollTimer);
    persist();
    update({
      conversation: null,
      replyDraft: null,
      optimisticMessage: null,
      pending: false,
      restoring: false,
      loadingHistory: false,
      historyBefore: null,
      historyError: null,
      historyVersion: 0,
      error: null,
      voice: idleVoice,
    });
  }

  function clearCartHandoff() {
    if (cartHandoff) clearCartHandoffStorage();
    cartHandoff = undefined;
    leavingForCartHandoff = false;
  }

  function reconcileCartHandoff() {
    const receipt = cartHandoff;
    if (!receipt || !state.conversation) return;
    const tool = state.conversation.tools.find((item) => item.id === receipt.toolId);
    if (state.conversation.id !== receipt.conversationId || !tool ||
        tool.name !== "navigate" || receipt.expiresAt <= Date.now()) {
      toolAttempts.delete(receipt.toolId);
      clearCartHandoff();
      return;
    }
    if (leavingForCartHandoff || toolAttempts.has(tool.id)) return;
    const command = parseNavigationCommand(tool.arguments);
    if (tool.status !== "running" || !tool.allowCartHandoff || command.path !== receipt.productPath) {
      clearCartHandoff();
      return;
    }
    let outcome: { result: BrowserToolResult } | { error: string };
    try {
      if (receipt.url !== window.location.href || !executor)
        throw new Error("The selected product page did not open in this tab.");
      outcome = { result: executor.confirmCartHandoff(receipt.url, receipt.productPath) };
    } catch (error) {
      outcome = { error: (error instanceof Error
        ? error.message : "The selected product page could not be confirmed.").slice(0, 500) };
    }
    // Restore the result only. Never reclaim or re-execute the original tool.
    toolAttempts.set(tool.id, { claim: receipt.claim, attempts: 0, durable: false, outcome });
  }

  async function executePendingTool() {
    if (
      disposed ||
      ending ||
      endingRequested ||
      state.availability === "suspended" ||
      state.voice.status === "stopping" ||
      processingTool ||
      !executor ||
      state.conversation?.status !== "active"
    )
      return;
    reconcileCartHandoff();
    if (leavingForCartHandoff) return;
    const voice = state.conversation.voice;
    if (
      voice &&
      (voice.status === "starting" || voice.status === "active") &&
      (voice.clientId !== clientId || state.voice.status === "error")
    )
      return;
    const tool = state.conversation.tools.find(
      (item) => item.status === "pending" || toolAttempts.has(item.id),
    );
    if (!tool) return;
    processingTool = true;
    const startedEpoch = epoch;
    const startedVoiceEpoch = voiceEpoch;
    const controller = new AbortController();
    toolController = controller;
    activeToolId = tool.id;
    activeToolClaimed = false;
    let settle!: () => void;
    const settlement = new Promise<void>((resolve) => {
      settle = resolve;
    });
    activeToolSettlement = settlement;
    let submitted = false;
    try {
      submitted =
        (await executeTool(tool, startedEpoch, controller.signal)) === true;
    } catch (error) {
      if (
        !disposed &&
        startedEpoch === epoch &&
        !ending &&
        !controller.signal.aborted
      )
        update({
          error:
            error instanceof Error
              ? error.message
              : "The storefront tool could not finish.",
        });
    } finally {
      if (
        controller.signal.aborted &&
        requiresDurableReceipt(tool.name)
      ) {
        const attempt = toolAttempts.get(tool.id);
        if (attempt) {
          // End/Stop may fail while a claim response is in flight. Ownership
          // can be reconciled later, but that cannot revive permission to act.
          attempt.abandoned = true;
        }
      }
      processingTool = false;
      if (toolController === controller) {
        toolController = undefined;
        activeToolId = undefined;
        activeToolClaimed = false;
      }
      if (activeToolSettlement === settlement) activeToolSettlement = undefined;
      settle();
      if (
        submitted &&
        !disposed &&
        !ending &&
        startedEpoch === epoch &&
        startedVoiceEpoch === voiceEpoch
      ) {
        const stillListed = state.conversation?.tools.some((item) => item.id === tool.id);
        // The result response is authoritative and can already carry the next
        // invocation. Give SSE any further work rather than request it twice.
        if (!stillListed) void executePendingTool();
        if (!hasPendingWork()) {
          schedulePoll();
        } else if (stillListed || !replyStream?.healthy) {
          // Older or interrupted streams still need prompt reconciliation.
          if (polling) pollAfterCurrent = true;
          else if (pollFailures === 0) {
            window.clearTimeout(pollTimer);
            void poll();
          }
        }
      }
      // A lost claim/result response needs another authoritative read even if
      // the open stream has no new durable mutation to announce.
      if (!submitted && replyStream?.healthy && toolAttempts.has(tool.id)) schedulePoll();
    }
  }

  async function executeTool(
    tool: BrowserToolInvocation,
    startedEpoch: number,
    signal: AbortSignal,
  ) {
    let attempt = toolAttempts.get(tool.id);
    if (!attempt) {
      const bytes = window.crypto.getRandomValues(new Uint8Array(32));
      const claimToken = window
        .btoa(String.fromCharCode(...bytes))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
      attempt = {
        claim: { clientId, claimToken },
        durable: requiresDurableReceipt(tool.name),
        attempts: 0,
      };
      toolAttempts.set(tool.id, attempt);
    }
    signal.throwIfAborted();
    if (isSuspended() || endingRequested) return;
    if (attempt.attempts++ >= 5) return;
    if (!attempt.outcome) {
      const claimed = await rawApi(`/tools/${tool.id}/claim`, attempt.claim);
      if (!record(claimed) || claimed.claimed !== true) {
        if (record(claimed) && claimed.claimed === false) {
          toolAttempts.delete(tool.id);
          return false;
        }
        throw new Error(
          "Roman could not confirm ownership of this storefront action.",
        );
      }
      activeToolClaimed = attempt.durable;
      if (
        disposed ||
        ending ||
        endingRequested ||
        isSuspended() ||
        signal.aborted ||
        startedEpoch !== epoch
      )
        return;
      try {
        if (attempt.abandoned)
          throw new Error(
            "This action was interrupted. Check the product or cart before requesting another change; Roman will not repeat it automatically.",
          );
        if (tool.name === "navigate") {
          const command = parseNavigationCommand(tool.arguments);
          const result = await executor!.execute(
            "navigate",
            tool.allowCartHandoff ? { path: command.path, allowCartHandoff: true } : command,
            signal,
          );
          if (result.status === "cart_handoff") {
            signal.throwIfAborted();
            if (!tool.allowCartHandoff || !access ||
                disposed || ending || endingRequested || pageHidden || isSuspended() ||
                startedEpoch !== epoch || voiceId ||
                state.conversation?.voice?.status === "starting" ||
                state.conversation?.voice?.status === "active")
              throw new Error("Roman could not safely open the selected product from the cart.");
            const url = handoffUrl(result.url, command.path);
            const receipt: CartHandoff = {
              conversationId: access.conversationId,
              toolId: tool.id,
              claim: attempt.claim,
              url: url.href,
              productPath: command.path,
              expiresAt: Date.now() + CART_HANDOFF_MS,
            };
            // Refuse to unload if this tab cannot restore both the conversation
            // and the exact claim that must be completed on the new page.
            window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(access));
            window.sessionStorage.setItem(CART_HANDOFF_KEY, JSON.stringify(receipt));
            cartHandoff = receipt;
            leavingForCartHandoff = true;
            try {
              window.location.assign(url.href);
              // The old document can return from the back/forward cache. It
              // must never retry this claim as a fresh browser execution.
              toolAttempts.delete(tool.id);
            } catch (error) {
              clearCartHandoff();
              throw error;
            }
            return;
          }
          attempt.outcome = { result };
        } else attempt.outcome = {
          result: tool.name === "apply_measurements"
              ? await executor!.execute(
                  "apply_measurements",
                  tool.arguments,
                  signal,
                )
              : tool.name === "open_checkout"
                  ? await executor!.execute("open_checkout", tool.arguments, signal)
                : tool.name === "show_view"
                  ? await executor!.execute("show_view", tool.arguments, signal)
                  : tool.name === "get_product_guides" ||
                      tool.name === "discover_guides" ||
                      tool.name === "get_store_support"
                    ? await executor!.execute(tool.name, tool.arguments, signal)
                    : tool.name === "get_cart" ||
                        tool.name === "add_to_cart" ||
                        tool.name === "add_sample_to_cart" ||
                        tool.name === "remove_from_cart" ||
                        tool.name === "set_cart_quantity" ||
                        tool.name === "clear_cart"
                      ? await executor!.execute(
                          tool.name,
                          tool.arguments,
                          signal,
                        )
                      : tool.name === "get_product_configuration" ||
                          tool.name === "configure_product"
                        ? await executor!.execute(
                            tool.name,
                            tool.arguments,
                            signal,
                          )
                        : await executor!.execute(
                            tool.name as
                              | "search_products"
                              | "get_product"
                              | "lookup_catalog",
                            tool.arguments,
                            signal,
                          ),
        };
      } catch (error) {
        attempt.outcome = {
          error: (error instanceof Error
            ? error.message
            : "The storefront tool failed."
          ).slice(0, 500),
          ...(isCatalogTool(tool.name) && error instanceof CatalogRequestError
            ? { catalogError: error.code, retryAfterSeconds: error.retryAfterSeconds }
            : {}),
        };
      }
    }
    if (attempt.outcome) activeToolClaimed = attempt.durable;
    if (disposed || ending || signal.aborted || startedEpoch !== epoch) return;
    await api(`/tools/${tool.id}/result`, {
      ...attempt.claim,
      ...attempt.outcome,
    });
    toolAttempts.delete(tool.id);
    if (cartHandoff?.toolId === tool.id) clearCartHandoff();
    return true;
  }

  function hasPendingWork() {
    return (
      state.pending ||
      state.conversation?.busy ||
      !!state.conversation?.tools.length ||
      !!state.conversation?.messages.some(
        (message) => message.status === "pending",
      )
    );
  }

  function stopReplyStream() {
    const stream = replyStream;
    replyStream = undefined;
    if (compactReply?.assistantId === stream?.assistantId) compactReply = undefined;
    stream?.controller?.abort();
    window.clearTimeout(stream?.retryTimer);
  }

  function requestStreamRefresh() {
    if (polling || state.pending || state.restoring) pollAfterCurrent = true;
    else void poll();
  }

  function syncReplyStream() {
    const voice = state.conversation?.voice?.status;
    const assistantId = access && !disposed && !ending && !pageHidden && state.open &&
      !isSuspended() && !state.restoring && !voiceId && voice !== "starting" && voice !== "active" &&
      state.voice.status !== "starting" && state.voice.status !== "active" &&
      supportsReplyEvents()
      ? state.conversation?.messages.find((row) => row.role === "assistant" && row.status === "pending")?.id
      : undefined;
    if (replyStream && replyStream.assistantId !== assistantId) stopReplyStream();
    if (!assistantId || !access || state.pending) return;
    const stream = replyStream ??= { assistantId, attempt: -1, connections: 0, healthy: false };
    if (stream.controller || stream.retryTimer !== undefined || stream.connections >= 4) return;
    stream.connections++;
    const controller = new AbortController();
    stream.controller = controller;
    void followReplyEvents(access, controller, (event) => {
      if (stream !== replyStream || controller.signal.aborted) return;
      if (!stream.healthy) {
        if (event.type !== "refresh") throw new Error("Missing initial reply refresh.");
        stream.healthy = true;
        window.clearTimeout(pollTimer);
        // A retry could have retracted the preview while disconnected. The
        // subscription replays only the currently valid draft after refresh.
        if (stream.connections > 1 && state.replyDraft) update({ replyDraft: null });
      }
      if (event.type === "refresh") {
        stream.refreshPending = true;
        stream.refreshAt = replyPerformance()?.now();
        requestStreamRefresh();
        return;
      }
      if (event.assistantId !== stream.assistantId || event.attempt < stream.attempt) return;
      stream.attempt = event.attempt;
      if (!stream.sawProse && event.draft?.text.trim()) {
        stream.sawProse = true;
        // A journey browser opts in before loading Roman. Retain one receipt without content.
        const timing = replyPerformance();
        if (timing) markReply(timing, "roman:first-sse-prose", assistantId);
      }
      update({ replyDraft: event.draft && { ...event.draft, assistantId, attempt: event.attempt } });
    }).catch(() => {
      // Network/protocol errors are recoverable through the existing versioned GET.
      if (stream === replyStream) {
        compactReply = undefined;
        stream.refreshPending = false;
        update({ replyDraft: null });
      }
    }).finally(() => {
      if (stream !== replyStream) return;
      stream.controller = undefined;
      stream.healthy = false;
      if (stream.connections < 4) {
        stream.retryTimer = window.setTimeout(() => {
          stream.retryTimer = undefined;
          if (stream === replyStream) syncReplyStream();
        }, 1000 * 2 ** (stream.connections - 1));
      }
      schedulePoll();
    });
  }

  function schedulePoll(delay = hasPendingWork() ? 250 : 500) {
    window.clearTimeout(pollTimer);
    const retryTool = !processingTool && state.conversation?.tools.some((tool) => {
      const attempt = toolAttempts.get(tool.id);
      return attempt && attempt.attempts < 5;
    });
    if (pageHidden || (replyStream?.healthy && !pollFailures && !retryTool)) return;
    if (
      !disposed &&
      state.availability !== "suspended" &&
      (hasPendingWork() ||
        state.conversation?.voice?.status === "starting" ||
        state.conversation?.voice?.status === "active" ||
        voiceId)
    )
      pollTimer = window.setTimeout(() => {
        void poll();
      }, delay);
  }

  async function poll() {
    if (
      disposed ||
      polling ||
      state.pending ||
      ending ||
      state.availability === "suspended"
    )
      return;
    polling = true;
    const requestedEpoch = epoch;
    try {
      await api();
      pollFailures = 0;
      update({
        error: null,
        ...(replyStream && !replyStream.healthy && state.replyDraft ? { replyDraft: null } : {}),
      });
      schedulePoll();
    } catch (error) {
      if (requestedEpoch !== epoch || disposed) return;
      update({
        error:
          error instanceof Error
            ? error.message
            : "Roman could not refresh this conversation.",
      });
      pollFailures += 1;
      if (pollFailures < 5)
        schedulePoll(Math.min(500 * 2 ** pollFailures, 8000));
    } finally {
      polling = false;
      if (refreshAfterRecovery()) pollAfterCurrent = false;
      if (pollAfterCurrent) {
        pollAfterCurrent = false;
        if (
          pollFailures === 0 &&
          requestedEpoch === epoch &&
          !disposed &&
          !ending &&
          state.voice.status !== "stopping"
        ) {
          window.clearTimeout(pollTimer);
          void poll();
        }
      }
    }
  }

  function closeVoiceLocally(abortTool = true) {
    voiceEpoch++;
    voiceActivityVersion++;
    update({ voiceIdleWarningAt: null });
    queuedVoiceInput?.cancel?.();
    queuedVoiceInput = undefined;
    voiceConnection?.close();
    voiceConnection = undefined;
    window.clearTimeout(heartbeatTimer);
    window.clearTimeout(heartbeatTimeoutTimer);
    heartbeatController?.abort();
    heartbeatController = undefined;
    window.clearTimeout(voiceStableTimer);
    if (abortTool && !(isSuspended() && activeToolClaimed))
      toolController?.abort();
  }

  function bestEffortVoiceStop(id: string, credential = access) {
    if (!credential) return;
    // Page exit must stop microphone/playback synchronously. A keepalive stop
    // releases the server lease when possible; the lease bounds lost requests.
    void window
      .fetch(
        `${credential.apiBaseUrl}/${credential.conversationId}/voice/${id}/stop`,
        {
          method: "POST",
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          keepalive: true,
          headers: {
            Authorization: `Bearer ${credential.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ clientId }),
        },
      )
      .catch(() => undefined);
  }

  async function stopVoice(reason?: "connection_lost") {
    if (disposed) return;
    if (voiceStop) return voiceStop;
    const previous = state.conversation?.voice;
    const remote =
      previous &&
      (previous.status === "starting" || previous.status === "active")
        ? previous
        : undefined;
    const id = voiceId ?? remote?.id;
    const ownerClientId = voiceId ? clientId : remote?.clientId;
    closeVoiceLocally();
    const stoppedEpoch = epoch;
    const stoppedVoiceEpoch = voiceEpoch;
    const current = () =>
      !disposed && stoppedEpoch === epoch && stoppedVoiceEpoch === voiceEpoch;
    if (!id) {
      update({ voice: idleVoice });
      return;
    }
    update({
      voice: { ...state.voice, status: "stopping", muted: true, error: null },
    });
    const stopping = (async () => {
      try {
        await api(`/voice/${id}/stop`, {
          clientId: ownerClientId,
          ...(reason ? { reason } : {}),
        });
        if (!current()) return;
        if (voiceId === id) voiceId = undefined;
        const terminal = state.conversation?.voice;
        update({
          voice:
            terminal?.id === id && terminal.status === "failed"
              ? {
                  status: "error",
                  muted: false,
                  error:
                    terminal.error || "Voice ended. You can continue in text.",
                }
              : idleVoice,
        });
        pollFailures = 0;
        schedulePoll();
      } catch (error) {
        if (!current()) return;
        update({
          voice: {
            status: "error",
            muted: true,
            error:
              "Microphone stopped. Roman could not confirm voice ended; retry Stop voice before sending text.",
          },
        });
        schedulePoll();
        throw error;
      }
    })();
    voiceStop = stopping;
    void stopping
      .finally(() => {
        if (voiceStop === stopping) voiceStop = undefined;
      })
      .catch(() => undefined);
    return voiceStop;
  }

  async function sendVoiceAnswer(questionId: string, answer: string) {
    return sendVoiceSelection({ questionId, answer });
  }

  async function sendVoiceSelection(
    selection:
      | { questionId: string; answer: string }
      | { text: string }
      | import("../../../shared/product-choice").ProductChoice,
    requestId?: string,
  ) {
    if (disposed) throw new Error("Roman has been removed.");
    if (state.availability === "suspended")
      throw new Error(UNAVAILABLE_MESSAGE);
    let id = voiceId;
    const starting =
      "text" in selection && state.voice.status === "starting" && voiceStart;
    const startedEpoch = epoch;
    const startedVoiceEpoch = voiceEpoch;
    if (
      (!starting && (!id || !access || state.voice.status !== "active")) ||
      ending ||
      state.pending ||
      state.restoring ||
      state.conversation?.busy ||
      (!starting && state.conversation?.status !== "active")
    )
      throw new Error(
        "Wait until voice is connected here and Roman has finished replying.",
      );
    const question = state.conversation
      ? currentQuestion(state.conversation, window.location.pathname)
      : undefined;
    if (
      "questionId" in selection &&
      (question?.invocationId !== selection.questionId ||
        !isQuestionAnswer(question, selection.answer))
    )
      throw new Error("This question is no longer waiting for that answer.");
    const answer =
      "text" in selection
        ? selection.text
        : "questionId" in selection
          ? selection.answer
          : productChoiceText(selection);
    const provenance =
      "questionId" in selection && id
        ? { questionId: selection.questionId, voiceId: id }
        : undefined;
    const productProvenance =
      "carouselId" in selection && id
        ? { ...selection, voiceId: id }
        : undefined;
    const current = () =>
      !disposed &&
      !ending &&
      epoch === startedEpoch &&
      voiceEpoch === startedVoiceEpoch &&
      voiceId === id;
    const submission =
      id &&
      uncertainVoiceAnswer?.voiceId === id &&
      (requestId === undefined || uncertainVoiceAnswer.requestId === requestId) &&
      Object.entries(selection).every(
        ([key, value]) =>
          (uncertainVoiceAnswer as unknown as Record<string, unknown>)[key] ===
          value,
      )
        ? uncertainVoiceAnswer
        : {
            requestId: requestId ?? window.crypto.randomUUID(),
            voiceId: id,
            clientId,
            ...selection,
          };
    if (id) uncertainVoiceAnswer = { ...submission, voiceId: id };
    const queued: typeof queuedVoiceInput =
      starting && "text" in selection
        ? {
            requestId: submission.requestId,
            text: selection.text,
            claimed: false,
          }
        : undefined;
    if (queued) queuedVoiceInput = queued;
    const cancelled = queued
      ? new Promise<void>((_resolve, reject) => {
          queued.cancel = () =>
            reject(new Error("Voice was stopped. Please retry your message."));
        })
      : undefined;
    update({
      pending: true,
      error: null,
      optimisticMessage: pendingUserMessage(
        submission.requestId,
        answer,
        provenance,
        productProvenance,
      ),
      voiceIdleWarningAt: null,
    });
    voiceActivityVersion++;
    try {
      if (starting) {
        await Promise.race([starting, cancelled!]);
        id = voiceId;
        if (!current() || !id || state.voice.status !== "active")
          throw new Error(
            "Voice was stopped before your message could be sent. Please retry your message.",
          );
        uncertainVoiceAnswer = { ...submission, voiceId: id };
      }
      if (queued?.claimed) {
        // /ready accepted this customer input before opening Roman's voice.
        await api();
      } else {
        await api(`/voice/${id}/answers`, {
          clientId,
          requestId: submission.requestId,
          ...selection,
        });
      }
      if (!current()) return;
      uncertainVoiceAnswer = null;
      pollFailures = 0;
      schedulePoll();
    } catch (error) {
      if (queued?.claimed && !disposed && !ending && epoch === startedEpoch) {
        // A lost /ready response can stop voice after the input was saved.
        // Drain that stop and reconcile before offering a duplicate submission.
        await voiceStop?.catch(() => undefined);
        if (!disposed && !ending && epoch === startedEpoch && access) {
          const accepted = () =>
            state.conversation?.messages.some(
              (message) =>
                message.id === submission.requestId &&
                message.role === "user" &&
                message.parts.some(
                  (part) =>
                    part.type === "text" &&
                    part.text === answer &&
                    part.voiceInput?.voiceId === queued.voiceId,
                ),
            );
          if (!accepted()) {
            try {
              await api();
            } catch {
              /* Preserve the original voice error. */
            }
          }
          if (!disposed && !ending && epoch === startedEpoch && accepted()) {
            uncertainVoiceAnswer = null;
            return;
          }
        }
      }
      if (!current()) throw error;
      const message =
        error instanceof Error
          ? error.message
          : "Roman could not receive your answer. Please try again.";
      update({ error: message });
      // Reconcile accepted answers after a lost response; never replay a live cue.
      try {
        await api();
        if (current()) {
          schedulePoll();
          if (
            error instanceof SessionRequestError &&
            error.status === 0 &&
            state.conversation?.messages.some(
              (message) =>
                message.id === submission.requestId &&
                message.role === "user" &&
                message.parts.some(
                  (part) =>
                    part.type === "text" &&
                    part.text === answer &&
                    ("text" in selection
                      ? part.voiceInput?.voiceId === id
                      : "questionId" in selection
                        ? part.questionAnswer?.questionId ===
                            selection.questionId &&
                          part.questionAnswer.voiceId === id
                        : JSON.stringify(part.productChoice) ===
                          JSON.stringify(productProvenance)),
                ),
            )
          ) {
            uncertainVoiceAnswer = null;
            update({ error: null });
            return;
          }
        }
      } catch {
        /* Retain the original submission error and retry identity. */
      }
      throw new Error(message);
    } finally {
      if (queued) queued.cancel = undefined;
      if (queuedVoiceInput === queued) queuedVoiceInput = undefined;
      if (epoch === startedEpoch)
        update({
          ...(!ending ? { pending: false } : {}),
          optimisticMessage: null,
        });
    }
  }

  function cancelVoiceRecovery() {
    voiceRecoveryEnabled = false;
    voiceRecoveryAttempts = 0;
    voiceRecoveryEpoch++;
    wakeVoiceRecovery?.();
    window.clearTimeout(voiceRecoveryTimer);
    window.clearTimeout(voiceStableTimer);
    voiceRecoveryTimer = undefined;
  }

  function handleVoiceEnded(voice: VoiceSessionSnapshot) {
    closeVoiceLocally();
    voiceId = undefined;
    update({ voice: voice.status === "failed"
      ? { status: "error", muted: false, error: voice.error || "Voice ended. You can continue in text." }
      : idleVoice });
    if (canRecoverVoice(voice.closeReason)) scheduleVoiceRecovery();
    else cancelVoiceRecovery();
  }

  function scheduleVoiceRecovery() {
    if (!voiceRecoveryEnabled || disposed || ending || isSuspended() ||
        voiceRecoveryTimer !== undefined || recoveringVoice || voiceRecoveryAttempts >= 3) return;
    const recoveryEpoch = voiceRecoveryEpoch;
    const conversationEpoch = epoch;
    const current = () => voiceRecoveryEnabled && !disposed && !ending && !isSuspended() &&
      recoveryEpoch === voiceRecoveryEpoch && conversationEpoch === epoch;
    voiceRecoveryTimer = window.setTimeout(() => {
      voiceRecoveryTimer = undefined;
      if (!current()) return;
      recoveringVoice = true;
      void (async () => {
        let attempted = false;
        let waitingForWork = false;
        try {
          await voiceStart?.catch(() => undefined);
          await voiceStop?.catch(() => undefined);
          if (!current()) return;
          // Reconcile the old connection and all durable tool outcomes before
          // opening another. Never replay an input or an interrupted action.
          await api();
          if (!current()) return;
          const previous = state.conversation?.voice;
          if (previous && (previous.status === "active" || previous.status === "starting")) {
            if (previous.clientId !== clientId) { cancelVoiceRecovery(); return; }
            await stopVoice("connection_lost");
          }
          if (!current()) return;
          const terminal = state.conversation?.voice;
          if (!terminal || !canRecoverVoice(terminal.closeReason)) {
            cancelVoiceRecovery();
            return;
          }
          const pendingWork = () => activeToolClaimed || activeToolSettlement || state.pending || state.conversation?.busy;
          const waitDeadline = performance.now() + 90_000;
          while (current() && pendingWork()) {
            waitingForWork = true;
            await new Promise<void>((resolve, reject) => {
              const check = () => {
                if (current() && pendingWork()) return;
                finish();
                resolve();
              };
              const timer = window.setTimeout(() => {
                finish();
                reject(new Error("Interrupted work has not settled."));
              }, Math.max(0, waitDeadline - performance.now()));
              const finish = () => {
                window.clearTimeout(timer);
                listeners.delete(check);
                if (wakeVoiceRecovery === check) wakeVoiceRecovery = undefined;
              };
              listeners.add(check);
              wakeVoiceRecovery = check;
              void activeToolSettlement?.then(check, check);
              check();
            });
            if (!current()) return;
            await api();
          }
          waitingForWork = false;
          if (!current()) return;
          if (!canRecoverVoice(state.conversation?.voice?.closeReason)) {
            cancelVoiceRecovery();
            return;
          }
          attempted = true;
          voiceRecoveryAttempts++;
          await startVoice(true);
        } catch (error) {
          if (waitingForWork && current()) {
            cancelVoiceRecovery();
            update({ voice: { status: "error", muted: false,
              error: "Voice is waiting for interrupted work to finish. You can start voice again once it has settled." } });
            return;
          }
          if (!attempted && current()) voiceRecoveryAttempts++;
          if (error instanceof MicrophonePermissionError ||
              (error instanceof SessionRequestError && error.status === 429))
            cancelVoiceRecovery();
          if (current()) update({ voice: { status: "error", muted: false,
            error: "Voice is reconnecting. You can also continue in text." } });
        } finally {
          recoveringVoice = false;
          if (current() && state.voice.status !== "active") {
            if (voiceRecoveryAttempts < 3) scheduleVoiceRecovery();
            else update({ voice: { status: "error", muted: false,
              error: "Voice could not reconnect. You can continue in text or start voice again." } });
          }
        }
      })();
    }, [500, 1_500, 3_000][voiceRecoveryAttempts]);
  }

  function failVoice(message: string, reason: VoiceCloseReason = "error") {
    const recover = canRecoverVoice(reason) &&
      (state.voice.status === "active" || voiceRecoveryAttempts > 0);
    if (!recover) cancelVoiceRecovery();
    const failureEpoch = epoch;
    const stopping = stopVoice("connection_lost");
    const failureVoiceEpoch = voiceEpoch;
    void stopping
      .then(() => {
        if (
          !disposed &&
          epoch === failureEpoch &&
          voiceEpoch === failureVoiceEpoch
        )
          {
            const terminal = state.conversation?.voice;
            const error = terminal?.closeReason === "policy" && terminal.error
              ? terminal.error
              : message;
            update({ voice: { status: "error", muted: false, error } });
            if (recover && canRecoverVoice(terminal?.closeReason)) scheduleVoiceRecovery();
            else if (terminal?.closeReason) cancelVoiceRecovery();
          }
      })
      .catch(() => { if (recover) scheduleVoiceRecovery(); });
  }

  function scheduleHeartbeat(id: string, startedVoiceEpoch: number, retry = false) {
    window.clearTimeout(heartbeatTimer);
    const current = () => !disposed && !ending && !isSuspended() &&
      voiceId === id && startedVoiceEpoch === voiceEpoch;
    if (!current()) return;
    heartbeatTimer = window.setTimeout(() => {
      heartbeatTimer = undefined;
      if (!current()) return;
      const activityVersion = voiceActivityVersion;
      const controller = new AbortController();
      heartbeatController = controller;
      // 20s interval + two 5s attempts + 1s retry stays within the 45s lease.
      const timeout = window.setTimeout(() => controller.abort(), 5_000);
      heartbeatTimeoutTimer = timeout;
      void rawApi(`/voice/${id}/heartbeat`, { clientId }, controller.signal)
        .then((result) => {
          if (!current() || controller.signal.aborted) return;
          if (!record(result) || result.ok !== true)
            throw new Error("Voice heartbeat failed.");
          if (
            voiceId === id &&
            startedVoiceEpoch === voiceEpoch &&
            activityVersion === voiceActivityVersion
          )
            update({
              voiceIdleWarningAt: voiceIdleWarningAt(result.idleRemainingMs),
            });
          scheduleHeartbeat(id, startedVoiceEpoch);
        })
        .catch((error: unknown) => {
          if (!current()) return;
          if (error instanceof SessionRequestError && error.status === 429) {
            failVoice(error.message, "policy");
            return;
          }
          if (!retry && error instanceof SessionRequestError &&
              (error.status === 0 || error.status >= 500)) {
            scheduleHeartbeat(id, startedVoiceEpoch, true);
            return;
          }
          const message =
            "Voice lost its connection. Your microphone has stopped; start voice again to reconnect.";
          failVoice(message, "transport_lost");
        })
        .finally(() => {
          window.clearTimeout(timeout);
          if (heartbeatController === controller) {
            heartbeatController = undefined;
            heartbeatTimeoutTimer = undefined;
          }
        });
    }, retry ? 1_000 : 20_000);
  }

  function startVoice(recovery = false) {
    if (voiceStart)
      return Promise.reject(new Error("Voice is already connecting."));
    if (!recovery) { cancelVoiceRecovery(); voiceRecoveryEnabled = true; }
    const starting = connectVoice(recovery);
    voiceStart = starting;
    void starting
      .finally(() => {
        if (voiceStart === starting) voiceStart = undefined;
      })
      .catch(() => undefined);
    return starting;
  }

  async function connectVoice(recovery = false) {
    if (
      disposed ||
      ending ||
      state.availability === "suspended" ||
      state.pending ||
      state.restoring ||
      state.conversation?.busy ||
      state.conversation?.voice?.status === "starting" ||
      state.conversation?.voice?.status === "active" ||
      voiceId ||
      state.voice.status === "starting" ||
      state.voice.status === "stopping"
    )
      throw new Error("Wait for Roman's current session to finish.");
    if (!isConversationStorefront(window.location.origin)) {
      const error =
        "Voice is available on the installed development storefronts.";
      update({ voice: { status: "error", muted: false, error } });
      throw new Error(error);
    }
    const startedVoiceEpoch = ++voiceEpoch;
    const selectedVoice = state.selectedVoice;
    const startedEpoch = epoch;
    const current = () =>
      !disposed &&
      !ending &&
      epoch === startedEpoch &&
      voiceEpoch === startedVoiceEpoch;
    update({
      voice: { status: "starting", muted: microphoneMuted, error: null },
      error: null,
    });
    const connection = createVoiceConnection((message, reason) => {
      if (!current()) return;
      failVoice(message, reason);
    });
    connection.setMicrophoneMuted(microphoneMuted);
    voiceConnection = connection;
    try {
      // Permission precedes bootstrap, so denying the microphone creates no chat.
      const sdp = await connection.prepare(async () => {
        if (!current()) return;
        if (!access) await bootstrap(resumeAccess);
        if (!current()) return;
        await journeyQueue;
      });
      if (!current()) return;
      await journeyQueue;
      if (!current()) return;
      const id = window.crypto.randomUUID();
      voiceId = id;
      const result = await rawApi("/voice", {
        requestId: id,
        clientId,
        sdp,
        voice: selectedVoice,
      });
      if (!current()) {
        bestEffortVoiceStop(id);
        return;
      }
      if (
        !record(result) ||
        result.voiceId !== id ||
        typeof result.sdp !== "string" ||
        !result.sdp ||
        result.sdp.length > 65_536
      )
        throw new Error("Roman received an invalid voice connection response.");
      scheduleHeartbeat(id, startedVoiceEpoch);
      schedulePoll();
      await connection.connect(result.sdp, async () => {
        if (!current()) throw new Error("Voice was stopped.");
        const input = queuedVoiceInput;
        if (input) {
          input.claimed = true;
          input.voiceId = id;
        }
        const activityVersion = voiceActivityVersion;
        const ready = await rawApi(`/voice/${id}/ready`, {
          clientId,
          ...(input
            ? { input: { requestId: input.requestId, text: input.text } }
            : {}),
        });
        if (!current()) return;
        if (!record(ready) || ready.ok !== true)
          throw new Error("Roman could not begin voice. Please try again.");
        if (activityVersion === voiceActivityVersion)
          update({
            voiceIdleWarningAt: voiceIdleWarningAt(ready.idleRemainingMs),
          });
      });
      if (!current()) return;
      update({ voice: { status: "active", muted: microphoneMuted, error: null } });
      if (voiceRecoveryAttempts > 0)
        voiceStableTimer = window.setTimeout(() => {
          if (current()) voiceRecoveryAttempts = 0;
        }, 30_000);
      void poll();
    } catch (error) {
      connection.close();
      if (!current()) return;
      const message =
        error instanceof Error ? error.message : "Roman could not start voice.";
      const stopping = stopVoice(recovery ? "connection_lost" : undefined);
      const stoppedVoiceEpoch = voiceEpoch;
      try {
        await stopping;
      } catch {
        return;
      }
      if (
        disposed ||
        epoch !== startedEpoch ||
        voiceEpoch !== stoppedVoiceEpoch
      )
        return;
      update({
        voice: {
          status: "error",
          muted: false,
          error: message,
          ...(error instanceof MicrophonePermissionError
            ? { errorCode: "microphone_denied" as const }
            : {}),
        },
      });
      throw error instanceof Error ? error : new Error(message);
    }
  }

  function onPageHide() {
    pageHidden = true;
    stopReplyStream();
    window.clearTimeout(pollTimer);
    cancelVoiceRecovery();
    const id = voiceId;
    closeVoiceLocally();
    if (id) bestEffortVoiceStop(id);
    voiceId = undefined;
    update({ voice: idleVoice, replyDraft: null });
  }

  async function settleToolBeforeEnd() {
    const active = activeToolSettlement;
    if (active) {
      let timer: number | undefined;
      try {
        await Promise.race([
          active,
          new Promise<void>((_resolve, reject) => {
            timer = window.setTimeout(
              () => reject(new Error(
                "Roman is still confirming a storefront action. Check your cart, then retry End chat.",
              )),
              25_000,
            );
          }),
        ]);
      } finally {
        window.clearTimeout(timer);
      }
    }
    for (const [id, attempt] of toolAttempts) {
      if (!attempt.durable || !attempt.outcome) continue;
      try {
        await api(`/tools/${id}/result`, {
          ...attempt.claim,
          ...attempt.outcome,
        });
      } catch (error) {
        if (error instanceof SessionRequestError && error.status === 409) {
          try {
            await api();
            if (!state.conversation?.tools.some((tool) => tool.id === id))
              // The server has a terminal result or an uncertain failure.
              // Tell the shopper before allowing a second End attempt.
              toolAttempts.delete(id);
          } catch {
            // Keep the unconfirmed result for another End attempt.
          }
        }
        throw new Error(
          "Roman could not confirm a storefront action. Check your cart, then retry End chat.",
        );
      }
      toolAttempts.delete(id);
    }
  }

  function restore() {
    let saved: unknown;
    try {
      saved = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "null");
    } catch {
      saved = access ?? resumeAccess;
    }
    if (!credential(saved)) {
      if (access || resumeAccess || state.restoring || saved != null) reset();
      return;
    }
    toolController?.abort();
    const restoredEpoch = ++epoch;
    resumeAccess = saved;
    leavingForCartHandoff = false;
    cartHandoff = readCartHandoff(saved.conversationId);
    update({ restoring: true });
    // The signed proxy supplies the current backend origin, including tunnel changes.
    void bootstrap(saved)
      .then(async () => {
        await api();
        schedulePoll();
      })
      .catch((error: unknown) => {
        if (restoredEpoch !== epoch || disposed) return;
        if (
          error instanceof SessionRequestError &&
          [401, 404, 410].includes(error.status)
        ) {
          access = null;
          resumeAccess = null;
          clearCartHandoff();
          persist();
        }
        update({
          error:
            error instanceof Error
              ? error.message
              : "Roman could not restore this conversation.",
        });
      })
      .finally(() => {
        if (restoredEpoch === epoch) update({ restoring: false });
      });
  }
  restoreVoiceChoice();
  restore();
  function onPageShow(event: PageTransitionEvent) {
    pageHidden = false;
    if (event.persisted) {
      restoreVoiceChoice();
      restore();
    }
  }
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("pagehide", onPageHide);

  return {
    noteMediaActivity() {
      if (!voiceId || disposed || ending || state.voice.status !== "active") return;
      const version = ++voiceActivityVersion;
      update({ voiceIdleWarningAt: null });
      void rawApi(`/voice/${voiceId}/media-activity`, { clientId }).then((result) => {
        if (version === voiceActivityVersion && record(result)) update({ voiceIdleWarningAt: voiceIdleWarningAt(result.idleRemainingMs) });
      }).catch(() => {
        // The next ordinary heartbeat reconciles the deadline; no photo/job
        // failure can suspend chat or restart a voice connection.
        console.warn("[Roman] Photo activity could not renew the voice idle deadline.");
      });
    },
    async ensureMediaConversation() {
      if (disposed || ending) throw new Error("Wait for End Chat to finish.");
      if (!access) await bootstrap(resumeAccess);
      await journeyQueue;
      if (!access || ending || disposed) throw new Error("Start a chat before saving a photo.");
      return { conversationId: access.conversationId, conversationToken: access.token };
    },
    async refreshMediaContext() {
      if (!access || ending || disposed) return;
      await api();
      schedulePoll();
    },
    prepareVisualizationProduct(path, signal) {
      if (!executor || disposed) return Promise.reject(new Error("Roman has been removed."));
      return executor.prepareVisualizationProduct(path, signal);
    },
    sendVoiceAnswer,
    getSnapshot: () => state,
    loadOlderHistory,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setOpen(open) {
      if (disposed || !isConversationStorefront(window.location.origin)) return;
      if (!open) cancelVoiceRecovery();
      if (state.open !== open) update({ open });
      if (open) {
        window.clearTimeout(availabilityTimer);
        void checkAvailability();
      } else window.clearTimeout(availabilityTimer);
    },
    async sendMessage(value, selectedProduct, requestId) {
      if (state.availability === "suspended")
        throw new Error(UNAVAILABLE_MESSAGE);
      const choice = selectedProduct
        ? parseProductChoice(selectedProduct)
        : undefined;
      const text = value.trim();
      if (choice && text !== productChoiceText(choice))
        throw new Error(
          "The selected product message does not match this choice.",
        );
      if (
        choice &&
        !state.conversation?.messages.some(
          (message) =>
            message.status === "complete" &&
            (message.role === "assistant" || message.role === "context") &&
            message.parts.some(
              (part) =>
                part.type === "products" &&
                part.invocationId === choice.carouselId &&
                part.productIds.includes(choice.productId),
            ),
        )
      )
        throw new Error(
          "Choose a product shown in this conversation's completed carousel. Remove an unavailable queued choice and choose a blind from Roman's latest results.",
        );
      if (disposed) throw new Error("Roman has been removed.");
      if (
        requestId !== undefined &&
        (typeof requestId !== "string" || !UUID.test(requestId))
      )
        throw new Error("Use a valid message request identity.");
      if (!text || text.length > MAX_MESSAGE_LENGTH)
        throw new Error(
          `Enter a message of up to ${MAX_MESSAGE_LENGTH} characters.`,
        );
      if (state.voice.status === "starting" || state.voice.status === "active")
        return sendVoiceSelection(choice ?? { text }, requestId);
      cancelVoiceRecovery();
      if (
        ending ||
        voiceId ||
        state.voice.status === "stopping" ||
        state.conversation?.voice?.status === "starting" ||
        state.conversation?.voice?.status === "active" ||
        state.pending ||
        state.restoring ||
        state.conversation?.busy
      )
        throw new Error("Wait for Roman's current reply.");
      if (!isConversationStorefront(window.location.origin)) {
        const error =
          "Text chat is available on the installed development storefronts. This local preview shows the interface only.";
        update({ error });
        throw new Error(error);
      }
      const startedEpoch = epoch;
      const submission =
        uncertainSubmission?.text === text &&
        (requestId === undefined || uncertainSubmission.requestId === requestId) &&
        JSON.stringify(uncertainSubmission.productChoice) ===
          JSON.stringify(choice)
          ? uncertainSubmission
          : {
              requestId: requestId ?? window.crypto.randomUUID(),
              text,
              ...(choice ? { productChoice: choice } : {}),
            };
      uncertainSubmission = submission;
      update({
        pending: true,
        error: null,
        optimisticMessage: pendingUserMessage(
          submission.requestId,
          text,
          undefined,
          choice,
        ),
      });
      try {
        if (!access) await bootstrap(resumeAccess);
        await journeyQueue;
        if (disposed || ending || epoch !== startedEpoch)
          throw new Error("The conversation has changed.");
        await api("/messages", submission);
        if (disposed || epoch !== startedEpoch)
          throw new Error("The conversation has changed.");
        uncertainSubmission = null;
        pollFailures = 0;
        schedulePoll();
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Roman could not send your message.";
        if (epoch === startedEpoch) update({ error: message });
        // A lost POST response may still have started a turn. Reconcile without replaying it.
        if (access && !disposed && epoch === startedEpoch) {
          try {
            await api();
            schedulePoll();
            if (
              state.conversation?.messages.some(
                (row) =>
                  row.role === "user" && row.requestId === submission.requestId,
              )
            ) {
              uncertainSubmission = null;
              update({ error: null });
              return;
            }
          } catch {
            /* Preserve the original actionable error. */
          }
        }
        throw new Error(message);
      } finally {
        if (epoch === startedEpoch)
          update({ pending: false, optimisticMessage: null });
      }
    },
    recordPage(input) {
      if (
        disposed ||
        ending ||
        state.availability === "suspended" ||
        !access ||
        state.restoring ||
        state.conversation?.status !== "active"
      )
        return Promise.resolve();
      const observedEpoch = epoch;
      const observation = { ...input, requestId: window.crypto.randomUUID() };
      const task = journeyQueue.then(async () => {
        if (disposed || ending || epoch !== observedEpoch) return;
        try {
          await api("/journey", observation);
        } catch (error) {
          if (!disposed && epoch === observedEpoch)
            update({
              error:
                "Roman could not save this page visit. Chat can continue; retry the connection to refresh.",
            });
          throw error;
        }
      });
      journeyQueue = task.catch(() => undefined);
      return task;
    },
    async executeMeasurements(name, input, signal) {
      if (state.availability === "suspended")
        throw new Error(UNAVAILABLE_MESSAGE);
      const call = parseMeasurementCall(name, input);
      signal?.throwIfAborted();
      if (
        disposed ||
        ending ||
        state.pending ||
        state.restoring ||
        state.conversation?.busy
      )
        throw new Error(
          "Wait for Roman's current work before changing measurements.",
        );
      if (!isConversationStorefront(window.location.origin))
        throw new Error(
          "Persistent measurements are available on the installed development storefronts.",
        );
      const key = JSON.stringify(call);
      if (
        name === "set_measurements" &&
        uncertainMeasurement &&
        uncertainMeasurement.key !== key
      )
        throw new Error(
          "The previous measurement save is unconfirmed. Retry those same values before saving different measurements.",
        );
      const startedEpoch = epoch;
      update({ pending: true });
      try {
        if (!access) await bootstrap(resumeAccess);
        signal?.throwIfAborted();
        if (disposed || ending || epoch !== startedEpoch)
          throw new Error("The conversation changed.");
        if (name === "set_measurements")
          uncertainMeasurement ??= {
            requestId: window.crypto.randomUUID(),
            key,
          };
        const response = await rawApi(
          "/measurements",
          {
            requestId:
              name === "set_measurements"
                ? uncertainMeasurement!.requestId
                : window.crypto.randomUUID(),
            ...call,
          },
          signal,
        );
        if (disposed || ending || epoch !== startedEpoch)
          throw new Error("The conversation changed.");
        if (!record(response))
          throw new Error("Roman received an invalid measurement response.");
        const result = parseMeasurementToolResult(response.result);
        const path =
          result.status === "not_found"
            ? result.productPath
            : result.draft.productPath;
        if (
          path !== call.arguments.productPath ||
          (name === "set_measurements"
            ? result.status !== "saved"
            : result.status === "saved")
        )
          throw new Error(
            "Roman received a measurement result for a different request.",
          );
        if (name === "set_measurements") uncertainMeasurement = null;
        readVersion = undefined;
        try {
          await api();
        } catch {
          if (!disposed && !ending && epoch === startedEpoch)
            update({
              error:
                "Your measurement request completed, but the chat could not refresh. Reopen Roman to refresh it.",
            });
        }
        return result;
      } catch (error) {
        if (
          name === "set_measurements" &&
          error instanceof SessionRequestError &&
          [400, 401, 404, 409, 429].includes(error.status)
        )
          uncertainMeasurement = null;
        throw error;
      } finally {
        if (!disposed && epoch === startedEpoch) update({ pending: false });
      }
    },
    getCachedProducts(ids) {
      if (
        !executor ||
        disposed ||
        ending ||
        state.conversation?.status !== "active"
      )
        return [];
      return executor.getCachedProducts(ids);
    },
    loadProducts(ids, signal) {
      if (
        !executor ||
        disposed ||
        ending ||
        state.conversation?.status !== "active"
      )
        return Promise.reject(
          new Error("Start a chat to load these products."),
        );
      return executor.loadProducts(ids, signal);
    },
    loadProductGallery(url, signal) {
      if (
        !executor ||
        disposed ||
        ending ||
        state.conversation?.status !== "active"
      )
        return Promise.reject(
          new Error("Start a chat to load product images."),
        );
      return executor.loadProductGallery(url, signal);
    },
    startVoice() {
      if (state.availability === "suspended")
        return Promise.reject(new Error(UNAVAILABLE_MESSAGE));
      // A refused duplicate start must not unmute the existing microphone.
      if (!voiceConnection && state.voice.status !== "active")
        microphoneMuted = false;
      return startVoice();
    },
    setMicrophoneMuted(muted) {
      if (disposed || ending || isSuspended() ||
          state.voice.status !== "active" || !voiceConnection) return;
      voiceConnection.setMicrophoneMuted(muted);
      microphoneMuted = muted;
      if (state.voice.muted !== muted)
        update({ voice: { ...state.voice, muted } });
    },
    setVoice,
    stopVoice() {
      cancelVoiceRecovery();
      microphoneMuted = false;
      return stopVoice();
    },
    async end() {
      cancelVoiceRecovery();
      if (!access || disposed || ending || endingRequested) return;
      if (
        activeToolClaimed ||
        [...toolAttempts.values()].some(
          (attempt) => attempt.durable && !!attempt.outcome,
        )
      ) {
        endingRequested = true;
        try {
          await settleToolBeforeEnd();
        } finally {
          endingRequested = false;
        }
      }
      ending = true;
      closeVoiceLocally();
      microphoneMuted = false;
      const hadVoice = voiceId || state.voice.status === "starting";
      if (hadVoice)
        update({ voice: { status: "stopping", muted: true, error: null } });
      toolController?.abort();
      update({ pending: true, error: null });
      try {
        await api("/end", {});
        reset();
      } catch (error) {
        update({ error: "Roman could not end this chat. Please retry." });
        if (hadVoice)
          update({
            voice: {
              status: "error",
              muted: true,
              error:
                "Microphone stopped. Use End voice to confirm voice has ended.",
            },
          });
        throw error;
      } finally {
        ending = false;
        update({ pending: false });
      }
    },
    retryAvailability: checkAvailability,
    clearError() {
      pollFailures = 0;
      update({ error: null });
      if (access && state.availability !== "suspended") void poll();
    },
    dispose() {
      onPageHide();
      disposed = true;
      toolController?.abort();
      lifetime.abort();
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
      window.clearTimeout(pollTimer);
      window.clearTimeout(availabilityTimer);
      listeners.clear();
    },
  };
}

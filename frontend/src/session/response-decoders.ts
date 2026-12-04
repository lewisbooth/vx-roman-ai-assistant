import { parseCheckoutCall } from "../../../shared/checkout";
import { isMediaPart, isWindowPhotoDto } from "../../../shared/visualizations";
import {
  CONVERSATION_HISTORY_PAGE_SIZE,
  MAX_HISTORY_UPDATES,
  type ConversationCredential,
  type ConversationHistoryEntry,
  type ConversationHistoryPage,
  type ConversationMessage,
  type ConversationSnapshot,
  type ConversationTurnAccepted,
  type ConversationTurnFinished,
} from "../../../shared/conversation";
import { parseCatalogCall } from "../../../shared/catalog-tools";
import { parseViewCall } from "../../../shared/assistant-view";
import { parseGuideLibraryCall } from "../../../shared/guide-library";
import { parseStoreSupportCall } from "../../../shared/store-support";
import { isProductConfigurationTool, parseProductConfigurationCall } from "../../../shared/product-configuration";
import { parseGuidePart, parseProductGuidesCall } from "../../../shared/product-guides";
import { isCartTool, parseCartAddedProduct, parseCartAddedSample, parseCartCall } from "../../../shared/cart-tools";
import { parseApplyMeasurementsCommand } from "../../../shared/measurements";
import { parseNavigationCommand, parseNavigationPart } from "../../../shared/navigation-tool";
import { parseMeasurementRange, parseQuestionAnswerReference, parseQuestionPart, parseVoiceInputReference } from "../../../shared/questions";
import { isProductListPart, parseProductChoiceReference } from "../../../shared/product-choice";
import { isVoiceCloseReason, parseVoiceEventPart, parseVoiceTurnPart } from "../../../shared/voice";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function voiceSnapshot(value: unknown) {
  return (
    value == null ||
    (isRecord(value) &&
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validGuidePart(value: unknown, origin: string) {
  try {
    parseGuidePart(value, origin);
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
  if (!isRecord(value) || typeof value.questionId !== "string" || !UUID.test(value.questionId)) return false;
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

export function isConversationCredential(value: unknown): value is ConversationCredential {
  if (
    !isRecord(value) ||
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

export function isConversationSnapshot(value: unknown, origin: string): value is ConversationSnapshot {
  if (!isRecord(value) || !isConversationHistoryPage(value.history, origin)) return false;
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
        !isRecord(tool) ||
        typeof tool.id !== "string" ||
        !UUID.test(tool.id) ||
        (tool.status !== "pending" && tool.status !== "running")
      )
        return false;
      try {
        const name = String(tool.name);
        if (tool.name === "navigate") parseNavigationCommand(tool.arguments);
        else if (tool.name === "show_view") parseViewCall(tool.arguments);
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
    value.messages.every(message => validMessage(message, origin)) &&
    Array.isArray(value.historyUpdates) && value.historyUpdates.length <= MAX_HISTORY_UPDATES &&
    value.historyUpdates.every(entry => validHistoryEntry(entry, origin) && "message" in entry && entry.sequence < historyStart) &&
    new Set(value.historyUpdates.map(entry => entry.sequence)).size === value.historyUpdates.length &&
    isRecord(value.current) &&
    typeof value.current.hasCustomerReply === "boolean" &&
    (value.current.galleryEnabled === undefined || typeof value.current.galleryEnabled === "boolean") &&
    (value.current.selectedWindow === undefined || value.current.selectedWindow === null || isWindowPhotoDto(value.current.selectedWindow)) &&
    (value.current.pendingQuestion === null || validQuestionPart(value.current.pendingQuestion)) &&
    (value.current.measurementRange === undefined || validMeasurementRange(value.current.measurementRange)) &&
    (value.current.catalogueRetry === undefined || (
      isRecord(value.current.catalogueRetry) &&
      typeof value.current.catalogueRetry.at === "number" &&
      Number.isSafeInteger(value.current.catalogueRetry.at) &&
      value.current.catalogueRetry.at > 0 &&
      value.current.catalogueRetry.at <= 8.64e15 &&
      typeof value.current.catalogueRetry.automatic === "boolean"
    )) &&
    (value.current.activeProduct === null || (isRecord(value.current.activeProduct) &&
      typeof value.current.activeProduct.path === "string" && /^\/products\/[a-z0-9][a-z0-9-]*$/i.test(value.current.activeProduct.path) &&
      typeof value.current.activeProduct.title === "string"))
  );
}

function validMessage(message: unknown, origin: string): message is ConversationMessage {
  return isRecord(message) &&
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
            isRecord(part) &&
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
              (part.type === "guides" && validGuidePart(part, origin)) ||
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

function validHistoryEntry(entry: unknown, origin: string): entry is ConversationHistoryEntry {
  if (!isRecord(entry) || !Number.isSafeInteger(entry.sequence) || Number(entry.sequence) < 0) return false;
  if ("message" in entry) return validMessage(entry.message, origin);
  if (!isRecord(entry.caption)) return false;
  const caption = entry.caption;
  return typeof caption.id === "string" && typeof caption.voiceId === "string" && UUID.test(caption.voiceId) &&
    caption.sequence === entry.sequence && (caption.role === "user" || caption.role === "assistant") &&
    typeof caption.text === "string" && caption.text.length <= 2000 && typeof caption.createdAt === "string" &&
    typeof caption.startMs === "number" && Number.isFinite(caption.startMs) && caption.startMs >= 0 &&
    typeof caption.endMs === "number" && Number.isFinite(caption.endMs) && caption.endMs >= caption.startMs;
}

export function isConversationHistoryPage(value: unknown, origin: string): value is ConversationHistoryPage {
  return isRecord(value) && Number.isSafeInteger(value.start) && Number(value.start) >= 0 &&
    Number.isSafeInteger(value.end) && Number(value.end) >= Number(value.start) &&
    Number(value.end) - Number(value.start) <= CONVERSATION_HISTORY_PAGE_SIZE &&
    value.before === (value.start || null) && Array.isArray(value.entries) &&
    value.entries.length <= CONVERSATION_HISTORY_PAGE_SIZE &&
    value.entries.every(entry => validHistoryEntry(entry, origin) && entry.sequence >= Number(value.start) && entry.sequence < Number(value.end)) &&
    new Set(value.entries.map(entry => entry.sequence)).size === value.entries.length;
}

export type ReplyIdentity = Pick<ConversationTurnAccepted, "assistantId" | "requestId" | "revision">;

export function decodeTurnPatch(
  value: Record<string, unknown>,
  base: ConversationSnapshot,
  identity: Omit<ReplyIdentity, "revision">,
  kind: ConversationTurnAccepted["kind"] | ConversationTurnFinished["kind"],
  origin: string,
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
    !isConversationHistoryPage(page, origin) || page.start !== end - size || page.end !== end ||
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
  return isConversationSnapshot(patched, origin) ? patched : undefined;
}

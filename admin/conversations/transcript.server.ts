import { createHash } from "node:crypto";
import {
  type Conversation,
  type ConversationMessage as StoredMessage,
  type ToolInvocation as StoredTool,
  type VoiceSession,
  type VoiceTranscript,
  type Prisma,
} from "@prisma/client";
import type {
  ConversationHistoryEntry,
  ConversationHistoryPage,
  ConversationCurrentState,
  ConversationMessage,
  ConversationSnapshot,
  ConversationPart,
} from "../../shared/conversation";
import { CONVERSATION_HISTORY_PAGE_SIZE } from "../../shared/conversation";
import { activeProduct } from "../../shared/active-product";
import {
  latestQuestion,
  parseQuestionAnswerReference,
  parseVoiceInputReference,
  parseQuestionPart,
  type QuestionPart,
} from "../../shared/questions";
import {
  parseProductChoiceReference,
  isProductListPart,
} from "../../shared/product-choice";
import { parseNavigationPart } from "../../shared/navigation-tool";
import {
  parseCartAddedProduct,
  parseCartAddedSample,
} from "../../shared/cart-tools";
import { storefrontPageObservation } from "../../shared/journey";
import { projectConversationTimeline } from "../../shared/conversation-timeline";
import { isMediaPart } from "../../shared/visualizations";
import { parseVoiceEventPart, parseVoiceTurnPart, isVoiceCloseReason } from "../../shared/voice";
import { parseGuidePart } from "../../shared/product-guides";
import prisma from "../db.server";
import { ConversationError } from "./errors.server";
import { toolSnapshot } from "./browser-tool-record.server";

export const storedUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StoredConversation = Conversation & {
  messages: StoredMessage[];
  toolInvocations: StoredTool[];
  voiceSessions: VoiceSession[];
  voiceTranscripts: VoiceTranscript[];
};

type PhotoPickerOwner = Pick<StoredTool, "id" | "assistantId" | "providerCallId" | "name" | "status">;

export function readStoredParts(message: StoredMessage, origin: string): ConversationPart[] {
  const value: unknown = JSON.parse(message.partsJson);
  if (!Array.isArray(value) || value.length > 32)
    throw new Error("Invalid stored conversation parts.");
  for (const part of value) {
    if (!part || typeof part !== "object" || Array.isArray(part))
      throw new Error("Invalid stored conversation part.");
    if (isMediaPart(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      if (Object.keys(part).length === 2) continue;
      if (
        message.role === "user" &&
        Object.keys(part).length === 3 &&
        part.questionAnswer !== undefined
      ) {
        parseQuestionAnswerReference(part.questionAnswer);
        continue;
      }
      if (
        message.role === "user" &&
        Object.keys(part).length === 3 &&
        part.productChoice !== undefined
      ) {
        parseProductChoiceReference(part.productChoice);
        continue;
      }
      if (
        message.role === "user" &&
        Object.keys(part).length === 3 &&
        part.voiceInput !== undefined
      ) {
        parseVoiceInputReference(part.voiceInput);
        continue;
      }
    }
    if (part.type === "guides") {
      parseGuidePart(part, origin);
      continue;
    }
    if (part.type === "question") {
      parseQuestionPart(part);
      continue;
    }
    if (part.type === "voice_event" && message.role === "context") {
      parseVoiceEventPart(part);
      continue;
    }
    if (part.type === "voice_turn" && message.role === "context") {
      parseVoiceTurnPart(part);
      continue;
    }
    if (part.type === "navigation") {
      parseNavigationPart(part);
      continue;
    }
    if (
      part.type === "cart_added" &&
      part.version === 1 &&
      typeof part.invocationId === "string" &&
      storedUuidPattern.test(part.invocationId) &&
      Object.keys(part).length === 4
    ) {
      parseCartAddedProduct(part.product);
      continue;
    }
    if (
      part.type === "cart_sample_added" &&
      part.version === 1 &&
      typeof part.invocationId === "string" &&
      storedUuidPattern.test(part.invocationId) &&
      Object.keys(part).length === 4
    ) {
      parseCartAddedSample(part.sample);
      continue;
    }
    if (isProductListPart(part)) continue;
    if (
      part.type === "page_view" &&
      part.version === 1 &&
      typeof part.title === "string" &&
      part.title.length <= 200 &&
      typeof part.path === "string" &&
      part.path.length <= 2048 &&
      typeof part.occurredAt === "string" &&
      Number.isFinite(Date.parse(part.occurredAt)) &&
      Object.keys(part).length === 5
    )
      continue;
    throw new Error("Invalid stored conversation part.");
  }
  // Older observations can carry custom paths and page headings. Project only
  // approved observations with canonical labels when reading those rows.
  return (value as ConversationPart[]).flatMap<ConversationPart>((part) => {
    if (part.type !== "page_view") return [part];
    const page = storefrontPageObservation(part.path);
    return page ? [{ ...part, ...page }] : [];
  });
}

export function conversationEntries(
  conversation: Pick<StoredConversation, "origin" | "messages" | "voiceTranscripts"> &
    { toolInvocations?: readonly PhotoPickerOwner[] },
): ConversationHistoryEntry[] {
  const tools = new Map(conversation.toolInvocations?.map((tool) => [tool.id, tool]));
  const photoOwners = new Set(conversation.toolInvocations
    ?.filter((tool) => tool.status === "complete" && (tool.name === "show_windows" || tool.name === "request_photo"))
    .map((tool) => JSON.stringify([tool.assistantId, tool.providerCallId, tool.name])));
  const entries: ConversationHistoryEntry[] = conversation.messages.map((message) => {
    if (
      !["user", "assistant", "context"].includes(message.role) ||
      !["pending", "complete", "failed"].includes(message.status)
    ) {
      throw new Error("Invalid stored conversation message.");
    }
    const messageParts = readStoredParts(message, conversation.origin);
    const retiredPhotoQuestions = new Set<ConversationPart>();
    const photoReplies = new Map<ConversationPart, {voiceId: string; afterSequence: number}>();
    for (const part of messageParts) {
      if (part.type !== "question" || part.measurement) continue;
      const owner = tools.get(part.invocationId);
      if (owner?.name !== "ask_question" || owner.status !== "complete" || owner.assistantId !== message.id) continue;
      const photoCallId = `roman:photos:${createHash("sha256")
        .update(JSON.stringify([message.id, owner.providerCallId]))
        .digest("hex")}`;
      for (const photo of messageParts) {
        if (photo.type !== "media" || (photo.kind !== "windows" && photo.kind !== "upload") ||
          (photo.kind === "windows" && photo.purpose === "reference") ||
          !photoOwners.has(JSON.stringify([message.id, photoCallId, photo.kind === "windows" ? "show_windows" : "request_photo"]))) continue;
        retiredPhotoQuestions.add(part);
        if (part.voiceReply) photoReplies.set(photo, part.voiceReply);
      }
    }
    const displayParts = messageParts.flatMap((part): ConversationPart[] => {
      // Old photo terminals owned a question and picker in the same call.
      // The picker now owns selection; retain words without restoring controls.
      if (part.type === "question" && retiredPhotoQuestions.has(part))
        return part.voiceReply ? [] : [{type: "text", text: part.question}];
      const reply = photoReplies.get(part);
      if (reply && part.type === "media" && (part.kind === "windows" || part.kind === "upload")) return [{...part, voiceReply: reply}];
      return [part];
    });
    return {
      sequence: message.sequence,
      message: {
        id: message.id,
        ...(message.role === "user" && storedUuidPattern.test(message.requestId)
          ? { requestId: message.requestId }
          : {}),
        role: message.role as ConversationMessage["role"],
        status: message.status as ConversationMessage["status"],
        parts: displayParts,
        createdAt: message.createdAt.toISOString(),
        ...(message.error ? { error: message.error } : {}),
      } as ConversationMessage,
    };
  });

  for (const fragment of conversation.voiceTranscripts) {
    if (fragment.role !== "user" && fragment.role !== "assistant") throw new Error("Invalid stored voice caption role.");
    entries.push({ sequence: fragment.sequence, caption: { id: fragment.id, voiceId: fragment.voiceId, sequence: fragment.sequence, role: fragment.role, text: fragment.text, startMs: fragment.startMs, endMs: fragment.endMs, createdAt: fragment.createdAt.toISOString() } });
  }
  return entries.sort((left, right) => left.sequence - right.sequence);
}

export function conversationTimeline(
  conversation: Pick<StoredConversation, "origin" | "messages" | "voiceTranscripts"> &
    { toolInvocations?: readonly PhotoPickerOwner[] },
): ConversationMessage[] {
  return projectConversationTimeline(conversationEntries(conversation));
}

function publicQuestion(part: QuestionPart): QuestionPart {
  if (!part.measurement?.range) return part;
  const measurement = { ...part.measurement };
  delete measurement.range;
  return { ...part, measurement };
}

/** Historical question parts keep the exact installed storefront wire shape. */
export function projectPublicEntry(entry: ConversationHistoryEntry): ConversationHistoryEntry {
  if (!("message" in entry) || !entry.message.parts.some(
    (part) => part.type === "question" && part.measurement?.range,
  )) return entry;
  return { ...entry, message: { ...entry.message,
    parts: entry.message.parts.map((part) => part.type === "question" ? publicQuestion(part) : part),
  } };
}

function currentMeasurementRange(
  messages: readonly StoredMessage[],
  question: QuestionPart | null,
): ConversationCurrentState["measurementRange"] {
  const range = question?.measurement?.range;
  if (!range) return;
  // A later observed page means we no longer know that the retained
  // question's bounds apply, even if it has the same product handle.
  const source = [...messages].reverse().find(({ partsJson }) =>
    partsJson.includes('"invocationId":' + JSON.stringify(question.invocationId)));
  const completedAt = source?.completedAt;
  if (!completedAt || messages.some((row) =>
    isPageObservation(row) && row.createdAt > completedAt)) return;
  return { questionId: question.invocationId, range };
}

export async function readPhotoPickerOwners(
  id: string,
  transaction: Prisma.TransactionClient,
  messages: readonly StoredMessage[],
  origin: string,
  known: readonly PhotoPickerOwner[] = [],
): Promise<PhotoPickerOwner[]> {
  const loaded = new Set(known.map((tool) => tool.assistantId));
  const assistantIds = messages.filter((message) => {
    if (loaded.has(message.id)) return false;
    const content = readStoredParts(message, origin);
    return content.some((part) => part.type === "question" && !part.measurement) &&
      content.some((part) => part.type === "media" && (part.kind === "windows" || part.kind === "upload"));
  }).map((message) => message.id);
  if (!assistantIds.length) return [...known];
  const owners = await transaction.toolInvocation.findMany({
    where: { conversationId: id, assistantId: { in: assistantIds }, status: "complete", name: { in: ["ask_question", "show_windows", "request_photo"] } },
    select: { id: true, assistantId: true, providerCallId: true, name: true, status: true },
    take: assistantIds.length * 3,
  });
  return [...known, ...owners];
}

export function projectSnapshot(
  conversation: StoredConversation,
  current?: ConversationCurrentState,
  photoPickerOwners: readonly PhotoPickerOwner[] = [],
): ConversationSnapshot {
  const source = {...conversation, toolInvocations: [...conversation.toolInvocations, ...photoPickerOwners]};
  const internalEntries = conversationEntries(source);
  const entries = internalEntries.map(projectPublicEntry);
  const end = Math.max(conversation.nextSequence, (entries.at(-1)?.sequence ?? -1) + 1);
  const start = Math.max(0, end - CONVERSATION_HISTORY_PAGE_SIZE);
  const history: ConversationHistoryPage = {
    start,
    end,
    before: start || null,
    entries: entries.filter((entry) => entry.sequence >= start),
  };
  const historyUpdates = conversationEntries({
    ...source,
    voiceTranscripts: [],
    messages: [...conversation.messages]
      .sort((left, right) =>
        (right.completedAt ?? right.createdAt).getTime() -
        (left.completedAt ?? left.createdAt).getTime())
      .slice(0, 8)
      .filter((message) => message.sequence < start),
  }).map(projectPublicEntry);
  // Retain the source rows used by existing question and page-grounding checks,
  // even when a long uninterrupted voice exchange has moved their page away.
  for (const type of ["navigation", "page_view", "question", "voice_turn", "user", "pending"]) {
    const entry = [...entries].reverse().find((entry) => "message" in entry &&
      (type === "user" ? entry.message.role === "user" :
        type === "pending" ? entry.message.status === "pending" :
          entry.message.parts.some((part) => part.type === type)));
    if (entry && entry.sequence < start && !historyUpdates.some((update) => update.sequence === entry.sequence))
      historyUpdates.push(entry);
  }
  const voice =
    conversation.voiceSessions.find((session) =>
      ["starting", "active"].includes(session.status),
    ) ?? conversation.voiceSessions[0];
  if (
    voice &&
    !["starting", "active", "closed", "failed"].includes(voice.status)
  )
    throw new Error("Invalid stored voice status.");
  if (conversation.status !== "active" && conversation.status !== "ended")
    throw new Error("Invalid stored conversation status.");
  const projectedCurrent = current ?? (() => {
    const messages = projectConversationTimeline(internalEntries);
    return {
      activeProduct: activeProduct({ status: conversation.status, messages }) ?? null,
      pendingQuestion: latestQuestion(messages) ?? null,
      hasCustomerReply: messages.some((message) => message.role === "user"),
    };
  })();
  const pendingQuestion = projectedCurrent.pendingQuestion;
  const measurementRange = currentMeasurementRange(conversation.messages, pendingQuestion);
  return {
    id: conversation.id,
    status: conversation.status,
    revision: conversation.revision,
    history,
    historyUpdates,
    current: {
      ...projectedCurrent,
      pendingQuestion: pendingQuestion ? publicQuestion(pendingQuestion) : null,
      ...(measurementRange ? { measurementRange } : {}),
    },
    messages: projectConversationTimeline([...historyUpdates, ...history.entries]).filter(
      (message) => message.parts.length > 0 || message.status === "failed",
    ),
    busy: internalEntries.some((entry) => "message" in entry && entry.message.status === "pending"),
    tools: conversation.toolInvocations
      .filter((tool) => tool.status === "pending" || tool.status === "running")
      .map(toolSnapshot),
    ...(voice
      ? {
          voice: {
            id: voice.id,
            clientId: voice.clientId,
            status: voice.status as "starting" | "active" | "closed" | "failed",
            ...(voice.error ? { error: voice.error } : {}),
            ...(isVoiceCloseReason(voice.closeReason) ? { closeReason: voice.closeReason } : {}),
          },
        }
      : {}),
  };
}

export function isPageObservation(row: StoredMessage): boolean {
  return row.role === "context" && row.status === "complete" &&
    (row.partsJson.includes('"type":"page_view"') || row.partsJson.includes('"type":"navigation"'));
}

/** A stable exclusive sequence cursor never changes when new turns arrive. */
export async function getHistoryPage(id: string, before: number) {
  if (!Number.isSafeInteger(before) || before <= 0)
    throw new ConversationError(400, "Send a valid history cursor.");
  return prisma.$transaction(async (transaction) => {
    const conversation = await transaction.conversation.findUnique({ where: { id } });
    if (!conversation) throw new ConversationError(404, "This chat could not be found. Start a new chat.");
    if (before > conversation.nextSequence) throw new ConversationError(400, "The history cursor is ahead of this conversation.");
    const start = Math.max(0, before - CONVERSATION_HISTORY_PAGE_SIZE);
    const range = { conversationId: id, sequence: { gte: start, lt: before } };
    const [messages, voiceTranscripts] = await Promise.all([
      transaction.conversationMessage.findMany({ where: range, orderBy: { sequence: "asc" }, take: CONVERSATION_HISTORY_PAGE_SIZE }),
      transaction.voiceTranscript.findMany({ where: range, orderBy: { sequence: "asc" }, take: CONVERSATION_HISTORY_PAGE_SIZE }),
    ]);
    const photoPickerOwners = await readPhotoPickerOwners(id, transaction, messages, conversation.origin);
    return { id, revision: conversation.revision, history: {
      start,
      end: before,
      before: start || null,
      entries: conversationEntries({ ...conversation, messages, voiceTranscripts, toolInvocations: photoPickerOwners }).map(projectPublicEntry),
    } satisfies ConversationHistoryPage };
  }, { isolationLevel: "Snapshot" });
}

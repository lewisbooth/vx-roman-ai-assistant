import { parseQuestionCall } from "./questions";

/** Display-only preview of an ordinary text reply. Actionable IDs come from the committed snapshot. */
export interface ReplyDraftContent {
  productIds: string[];
  question: string;
  answers: string[];
  text: string;
}

export interface ReplyDraft extends ReplyDraftContent {
  assistantId: string;
  attempt: number;
}

export type ReplyStreamEvent =
  | { type: "refresh" }
  | { type: "draft"; assistantId: string; attempt: number; draft: ReplyDraftContent | null };

export function parseReplyStreamEvent(input: unknown): ReplyStreamEvent {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Invalid reply stream event.");
  const event = input as Record<string, unknown>;
  if (event.type === "refresh" && Object.keys(event).length === 1)
    return { type: "refresh" };
  if (event.type !== "draft" || Object.keys(event).length !== 4 ||
      typeof event.assistantId !== "string" || !event.assistantId || event.assistantId.length > 128 ||
      typeof event.attempt !== "number" || !Number.isSafeInteger(event.attempt) || event.attempt < 0)
    throw new Error("Invalid reply draft identity.");
  const identity = { assistantId: event.assistantId, attempt: event.attempt };
  if (event.draft === null) return { type: "draft", ...identity, draft: null };
  if (!event.draft || typeof event.draft !== "object" || Array.isArray(event.draft))
    throw new Error("Invalid reply draft.");
  const draft = event.draft as Record<string, unknown>;
  if (Object.keys(draft).length !== 4 || typeof draft.text !== "string")
    throw new Error("Invalid reply draft text.");
  const { productIds, question, answers } = parseQuestionCall({
    productIds: draft.productIds, question: draft.question, answers: draft.answers, message: draft.text,
  });
  return { type: "draft", ...identity, draft: { productIds, question, answers, text: draft.text } };
}

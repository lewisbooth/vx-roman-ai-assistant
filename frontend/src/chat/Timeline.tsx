import type { ConversationCurrentState, ConversationMessage } from "../../../shared/conversation";
import type { ReplyDraft } from "../../../shared/reply-stream";
import type { StorefrontNavigation } from "../navigation/shared";
import type { ConversationClient } from "../session/types";
import { ProductCards } from "./ProductCards";
import { ProductImage } from "./ProductImage";
import { RichText } from "./RichText";
import { StorefrontLink } from "./StorefrontLink";
import { Question } from "./Question";
import type { QuestionPart } from "../../../shared/questions";
import { VOICE_EVENT_LABELS } from "../../../shared/voice";
import { voiceCaptionText } from "../../../shared/voice-transcript";
import type { CatalogProduct } from "../../../shared/catalog";
import { productChoiceText } from "../../../shared/product-choice";
import { useReplyReveal } from "./useReplyReveal";
import { useMemo, type ReactNode } from "react";
import type { MediaPart } from "../../../shared/visualizations";

export function Timeline({
  messages,
  replyDraft,
  session,
  navigation,
  onContentChange,
  activeQuestionId,
  measurementRange,
  catalogueRetry,
  questionDisabled = false,
  productsDisabled = false,
  voice = false,
  onAnswer,
  onNavigate,
  onChooseProduct,
  renderMedia,
}: {
  messages: readonly ConversationMessage[];
  replyDraft?: ReplyDraft | null;
  session: ConversationClient;
  navigation: StorefrontNavigation;
  onContentChange: () => void;
  activeQuestionId?: string;
  measurementRange?: ConversationCurrentState["measurementRange"];
  catalogueRetry?: ConversationCurrentState["catalogueRetry"];
  questionDisabled?: boolean;
  productsDisabled?: boolean;
  voice?: boolean;
  onAnswer?: (part: QuestionPart, answer: string) => Promise<void>;
  onNavigate?: (view: "cart") => void;
  onChooseProduct?: (
    carouselId: string,
    product: CatalogProduct,
  ) => Promise<void>;
  renderMedia?: (part: MediaPart, messageCreatedAt: string) => ReactNode;
}) {
  const reveal = useReplyReveal(messages, onContentChange, voice ? null : replyDraft);
  const [firstProduct, secondProduct] = replyDraft?.productIds ?? [];
  const thumbnails = useMemo(() => firstProduct
    ? session.getCachedProducts(secondProduct ? [firstProduct, secondProduct] : [firstProduct])
    : [], [firstProduct, secondProduct, session]);
  // Keep the current question below every widget and later journey event.
  // Text questions stay visible as history. Voice questions own controls only: recorded
  // captions own spoken history, even when speech was interrupted or absent.
  const rows = messages.flatMap((message) => {
    const questions = message.parts.filter((part) => part.type === "question");
    const parts = message.parts
      .filter(
        (part) =>
          part.type !== "question" &&
          part.type !== "page_view" &&
          part.type !== "navigation" &&
          part.type !== "voice_turn" &&
          part.type !== "guides",
      )
      .filter((part) => part.type !== "media" || (part.kind !== "renamed" && part.kind !== "outcome"))
      .filter((part) => part.type !== "voice" || voiceCaptionText(part.text));
    const draftSlot = !voice && message.role === "assistant" && message.status === "pending" &&
      message.parts.every(part => part.type === "text" && !part.text);
    return [
      ...(parts.length || message.status === "failed" || draftSlot
        ? [{ kind: "message" as const, id: message.id, message, parts, draftSlot }]
        : []),
      ...questions.map((part) => ({
        kind: "question" as const,
        id: `${message.id}:question:${part.invocationId}`,
        message,
        part,
      })),
    ];
  });
  // Upload-started previews are accepted before their customer continuation.
  // Present that card after Roman's reply, without changing stored event order.
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row.kind !== "message" || row.message.role !== "context" ||
        row.parts.length !== 1) continue;
    const preview = row.parts[0];
    if (preview.type !== "media" || preview.kind !== "visualization" || !preview.continuationRequestId) continue;
    const customer = rows.findIndex((candidate, position) => position > index && candidate.kind === "message" && candidate.message.role === "user");
    if (customer < 0 || rows[customer].message.requestId !== preview.continuationRequestId) continue;
    for (let next = customer + 1; next < rows.length; next++) {
      const candidate = rows[next];
      if (candidate.message.role === "user") break;
      if (candidate.message.role === "assistant") {
        const insertion = candidate.kind === "message" ? next + 1 : next;
        rows.splice(index, 1);
        rows.splice(insertion - 1, 0, row);
        break;
      }
    }
  }
  const activeRow = rows.findIndex(
    (row) =>
      row.kind === "question" && row.part.invocationId === activeQuestionId,
  );
  if (activeRow >= 0) rows.push(...rows.splice(activeRow, 1));
  let lastCustomer = -1;
  rows.forEach((row, index) => {
    if (row.kind === "message" && row.message.role === "user")
      lastCustomer = index;
  });
  return (
    <ol
      className="roman-timeline"
      role="log"
      aria-label="Conversation with Roman"
      aria-live="polite"
      aria-relevant="additions text"
    >
      {rows.map((row, rowIndex) => {
        if (row.kind === "question") {
          return (
            <Question
              key={row.id}
              part={row.part}
              active={!!onAnswer && row.part.invocationId === activeQuestionId}
              measurementRange={measurementRange?.questionId === row.part.invocationId ? measurementRange.range : undefined}
              catalogueRetry={row.part.invocationId === activeQuestionId ? catalogueRetry : undefined}
              disabled={questionDisabled}
              voice={voice}
              onAnswer={onAnswer!}
              onNavigate={onNavigate}
              currentTurn={rowIndex >= lastCustomer}
              historySequence={row.message.sequence}
              historyId={row.id}
            />
          );
        }
        const { message, parts } = row;
        const draftSlot = row.draftSlot && rowIndex >= lastCustomer;
        const revealing = parts.some((part) => {
          if (part.type !== "text") return false;
          const text = reveal.parts.get(part);
          return text && text.visible < text.prepared.length;
        });
        return (
          <li
            key={row.id}
            data-history-id={row.id}
            data-history-sequence={message.sequence}
            data-history-end={message.endSequence ?? message.sequence}
            className={`roman-message roman-message-${message.role}`}
            data-current-turn={rowIndex >= lastCustomer ? "true" : undefined}
            aria-busy={
              (message.role === "assistant" &&
                (revealing || message.status === "pending")) ||
              undefined
            }
          >
            {message.role !== "context" && (
              <span className="sr-only">
                {message.role === "user" ? "You" : "Roman"}:
              </span>
            )}
            <div className="roman-message-parts">
              {draftSlot && replyDraft?.assistantId === message.id && thumbnails.length > 0 && (
                <span hidden aria-hidden="true">
                  {thumbnails.map(product => <ProductImage key={product.id} imageUrl={product.imageUrl} active />)}
                </span>
              )}
              {draftSlot ? (
                <RichText
                  key={0}
                  draft
                  onDraftVisible={reveal.onDraftVisible}
                  text=""
                  navigation={navigation}
                  prepared={reveal.opening?.assistantId === message.id ? reveal.opening.prepared : undefined}
                />
              ) : parts.map((part, index) => {
                if (part.type === "text")
                  return message.role === "assistant" ? (
                    <RichText
                      key={index}
                      text={part.text}
                      navigation={navigation}
                      pending={message.status === "pending"}
                      prepared={reveal.parts.get(part)?.prepared}
                      visibleCharacters={reveal.parts.get(part)?.visible}
                    />
                  ) : (
                    <p key={index} className="roman-message-text">
                      {part.productChoice
                        ? productChoiceText(part.productChoice)
                        : part.text}
                    </p>
                  );
                if (part.type === "cart_added")
                  return (
                    <p
                      key={index}
                      className="roman-inline-event roman-cart-added"
                    >
                      Roman added {part.product.title} to your cart
                      {part.product.measurements &&
                        ` at ${part.product.measurements.width} x ${part.product.measurements.height}${part.product.measurements.unit}`}{" "}
                      <StorefrontLink url="/cart" navigation={navigation}>
                        View Cart
                      </StorefrontLink>
                    </p>
                  );
                if (part.type === "cart_sample_added")
                  return (
                    <p
                      key={index}
                      className="roman-inline-event roman-cart-added"
                    >
                      Roman added a sample of {part.sample.title} to your cart{" "}
                      <StorefrontLink url="/cart" navigation={navigation}>
                        View Cart
                      </StorefrontLink>
                    </p>
                  );
                if (part.type === "voice_event")
                  return (
                    <p
                      key={index}
                      className="roman-inline-event roman-voice-event"
                    >
                      {VOICE_EVENT_LABELS[part.event]}
                    </p>
                  );
                if (part.type === "voice")
                  return (
                    <div key={index} className="roman-voice-caption">
                      <span className="roman-voice-label">Voice</span>
                      <p className="roman-message-text">
                        {voiceCaptionText(part.text)}
                      </p>
                    </div>
                  );
                if (part.type === "media") return <div key={index} className="roman-inline-media">{renderMedia?.(part, message.createdAt)}</div>;
                return (
                  <ProductCards
                    key={part.invocationId}
                    productIds={part.productIds}
                    carouselId={part.invocationId}
                    session={session}
                    onChoose={onChooseProduct}
                    disabled={productsDisabled || message.status === "failed"}
                    preload={
                      message.role === "assistant" &&
                      rowIndex >= lastCustomer &&
                      (revealing || message.status === "pending")
                    }
                    onContentChange={onContentChange}
                  />
                );
              })}
            </div>
            {message.status === "failed" && (
              <p className="roman-chat-error">
                {message.error ||
                  "Roman could not finish this reply. Please try again."}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}

import type { ProductChoice } from "../../../shared/product-choice";
import type {
  ConversationMessage,
  ConversationSnapshot,
  JourneyInput,
} from "../../../shared/conversation";
import type { CatalogResult, CatalogProduct } from "../../../shared/catalog";
import type { MeasurementToolResult } from "../../../shared/measurements";
import type { LiveVoice, VoiceClientState } from "../../../shared/voice";
import type { ProductGallerySnapshot } from "../tools/product-image";
import type { VisualizationPreparation } from "../../../shared/visualizations";
import type { ReplyDraft } from "../../../shared/reply-stream";

export interface ConversationClientState {
  open: boolean;
  availability: "available" | "degraded" | "suspended";
  availabilityChecked: boolean;
  galleryEnabled: boolean;
  conversation: ConversationSnapshot | null;
  /** Unacknowledged local text only; never an authoritative or persisted session. */
  optimisticMessage?: ConversationMessage | null;
  /** Ephemeral display preview. The transcript owns the final text and controls. */
  replyDraft?: ReplyDraft | null;
  pending: boolean;
  restoring: boolean;
  loadingHistory: boolean;
  historyBefore: number | null;
  historyError: string | null;
  historyVersion: number;
  error: string | null;
  voice: VoiceClientState;
  /** Monotonic time to warn about this tab's active voice connection. */
  voiceIdleWarningAt: number | null;
  selectedVoice: LiveVoice;
}

export interface ConversationClient {
  noteMediaActivity(): void;
  /** Obtains an audit identity without a customer text or advisor completion. */
  ensureMediaConversation(): Promise<{ conversationId: string; conversationToken: string }>;
  refreshMediaContext(): Promise<void>;
  /** Accepted image work survives End Chat; the executor still bounds its own lifetime. */
  prepareVisualizationProduct(path: string, signal: AbortSignal): Promise<VisualizationPreparation>;
  getSnapshot(): ConversationClientState;
  subscribe(listener: () => void): () => void;
  /** Polls public service availability while the assistant is visible. */
  setOpen(open: boolean): void;
  /** Immediately rechecks service availability; never resubmits customer input. */
  retryAvailability(): Promise<void>;
  /** Prepends the previous transcript page without changing current conversation state. */
  loadOlderHistory(): Promise<void>;
  /** Uses connected/starting voice when present, otherwise text; resolves on acceptance.
   * A supplied identity links an accepted media job to this continuation and its retries.
   */
  sendMessage(
    text: string,
    productChoice?: ProductChoice,
    requestId?: string,
  ): Promise<void>;
  /** Sends a saved suggested answer to this tab's live connection. */
  sendVoiceAnswer(questionId: string, answer: string): Promise<void>;
  recordPage(input: Omit<JourneyInput, "requestId">): Promise<void>;
  executeMeasurements(
    name: "set_measurements" | "get_measurements",
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<MeasurementToolResult>;
  loadProducts(ids: string[], signal?: AbortSignal): Promise<CatalogResult>;
  /** Fresh display-cache entries only; never starts a request or renews the cache. */
  getCachedProducts(ids: readonly string[]): CatalogProduct[];
  loadProductGallery(
    url: string,
    signal: AbortSignal,
  ): Promise<ProductGallerySnapshot | undefined>;
  startVoice(): Promise<void>;
  /** Silences local microphone capture without ending voice or Roman's audio. */
  setMicrophoneMuted(muted: boolean): void;
  setVoice(voice: LiveVoice): void;
  stopVoice(): Promise<void>;
  end(): Promise<void>;
  clearError(): void;
  dispose(): void;
}

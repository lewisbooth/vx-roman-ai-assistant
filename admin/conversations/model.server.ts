import {
  StorefrontTurn,
  cartToolDefinitions,
  isConfigurationStep,
  parseStorefrontCall,
} from "./storefront-turn.server";
import { checkoutToolDefinition } from "../../shared/checkout";
import OpenAI from "openai";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type {
  Response,
  ResponseCreateParamsStreaming,
  ResponseError,
  ResponseInput,
} from "openai/resources/responses/responses";
import { catalogToolDefinitions, isCatalogTool } from "../../shared/catalog-tools";
import type { ReplyDraftContent } from "../../shared/reply-stream";
import { QuestionDraftDecoder } from "./question-draft.server";
import type { CatalogProduct } from "../../shared/catalog";
import type { DisplayedProductReference } from "../../shared/product-choice";
import { parseProductPath, productPagePath } from "../../shared/product-path";
import { navigationToolDefinition, parseNavigationResult } from "../../shared/navigation-tool";
import type { BrowserToolOutcome } from "./browser-tools.server";
import { isCartMutation } from "../../shared/cart-tools";
import {
  productConfigurationToolDefinitions,
  type ProductConfiguration,
  type ProductConfigurationResult,
} from "../../shared/product-configuration";
import {
  measurementToolDefinitions,
  applyMeasurementsToolDefinition,
  type MeasurementToolResult,
} from "../../shared/measurements";
import type { ModelUsageRecorder, ModelUsageUpdate } from "../usage/contracts";
import {
  productGuidesToolDefinition,
  type ProductGuideKind,
} from "../../shared/product-guides";
import { ROMAN_TEXT_PROMPT } from "../prompts/text.server";
import { storefrontSureSizeTerms } from "../prompts/knowledge-base/handoff";
import { showViewToolDefinition } from "../../shared/assistant-view";
import {
  askQuestionToolDefinition,
  askMeasurementToolDefinition,
  parseMeasurementQuestionCall,
  parseQuestionCall,
  type QuestionPart,
} from "../../shared/questions";
import { ROMAN_VOICE_BRIEFING_PROMPT } from "../prompts/voice.server";
import {
  parseProductSelection,
  type ProductPresentation,
  type QuestionPresentation,
  type CachedGuideSource,
  type WindowPresentation,
} from "./presentation.server";
import {
  isVisualizationTool,
  presentPhotosToolDefinition,
  visualizationToolDefinitions,
} from "../visualizations/tool-definitions";
import type { VisualizationTurn } from "../visualizations/tools.server";
import { parsePhotoPresentation } from "../../shared/visualizations";
import { MAX_TURN_TOOL_CALLS } from "./limits.server";
import {
  FALLBACK_TEXT_MODEL,
  PRIMARY_TEXT_MODEL,
  TEXT_SERVICE_TIER,
  assertServiceAvailable,
  isServiceSuspended,
  reportFallbackUnavailable,
  reportPrimaryUnavailable,
  textModelForRequest,
} from "./availability.server";
import type { ModelMessage } from "./history.server";
import {
  COMPACT_THRESHOLD_TOKENS, MemoryCapacityError, applyMemoryUpdate, memoryUpdateSchema,
  modelMemoryInput, parseCheckpoint, parseMemoryUpdate, parseRecallHistory, shouldCompactContext,
  recallHistoryToolDefinition, type MemoryUpdate, type ModelMemory, type ContextCheckpoint,
} from "./memory.server";
import { guideLibraryToolDefinition } from "../../shared/guide-library";
import { storeSupportToolDefinition } from "../../shared/store-support";
import { readLibraryGuidesToolDefinition } from "../guides/library.server";
import { isUnbilledResponseRejection, responseInputTokenBudget, responseUsage } from "../usage/response.server";
import {
  createGuideTurn,
  isGuideTool,
  MissingMeasuringSourceError,
  type GuideReuse,
  type LibraryReuse,
} from "./guide-turn.server";

export const TEXT_MODEL = PRIMARY_TEXT_MODEL;

const isTerminalTool = (name: string) =>
  name === "ask_question" || name === "ask_measurement" || name === "present_photos";

/** Bounded phase facts only; never provider bodies, arguments or customer text. */
export type ModelTurnDiagnostic =
  | { type: "first_output_delta"; ordinal: number }
  | { type: "request"; ordinal: number; model: string; inputItems: number; durableInputBytes: number; checkpoint: boolean; compactionEnabled: boolean; allowedTools: number; cacheMode: "implicit" }
  | {
      type: "provider_incomplete";
      ordinal: number;
      usageId: string;
      reason: ReturnType<typeof classifyIncompleteReason>;
      maxOutputTokens: number;
      recovery: "none" | "initial_request_retry" | "output_budget_retry" | "terminal_repair";
      remainingDeadlineMs: number | null;
      aborted: boolean;
      priorToolResults: number;
    }
  | { type: "repair"; reason: "missing_source" | "invalid_json" | "terminal_validation" | "missing_terminal" | "incomplete_terminal" | "tool_round_limit" | "stale_post_measurement_choice" | "restored_quote_quantity" }
  | { type: "terminal_failure"; reason: "empty_output" | "invalid_answer" | "concurrent_terminal_tools" | "storefront_tool_limit" | "tool_round_limit" }
  | { type: "guide_unavailable_reply" }
  | { type: "memo_capacity"; attemptedBytes: number }
  | { type: "recall_history"; call: number; beforeSequence: number | null; returnedEntries: number; sourceSequences: number[]; nextBeforeSequence: number | null; outcome: "complete" | "failed" | "cancelled" }
  | { type: "checkpoint"; status: "valid" | "rejected"; bytes: number; throughSequence: number };

// The provider counts reasoning and structured tool arguments as output too.
const OUTPUT_TOKEN_BUDGET = 8192;
const EXPANDED_OUTPUT_TOKEN_BUDGET = 16384;
const REQUEST_TIMEOUT_MS = 90_000;
// Two verified sample targets can each need identity, navigation and native add.
const MAX_SAMPLE_TOOL_CALLS = 6;
const MAX_HISTORY_LOOKUPS = 2;

const incompleteReasons = [
  "max_output_tokens",
  "max_messages",
  "content_filter",
  "steered",
] as const satisfies readonly NonNullable<
  Response["incomplete_details"]
>["reason"][];

function classifyIncompleteReason(reason: unknown) {
  return incompleteReasons.find((known) => known === reason) ?? "unknown";
}

const responseErrorCodes = [
  "server_error",
  "rate_limit_exceeded",
  "invalid_prompt",
  "data_residency_mismatch",
  "bio_policy",
  "misalignment_policy_violation",
  "vector_store_timeout",
  "invalid_image",
  "invalid_image_format",
  "invalid_base64_image",
  "invalid_image_url",
  "image_too_large",
  "image_too_small",
  "image_parse_error",
  "image_content_policy_violation",
  "invalid_image_mode",
  "image_file_too_large",
  "unsupported_image_media_type",
  "empty_image_file",
  "failed_to_download_image",
  "image_file_not_found",
] as const satisfies readonly ResponseError["code"][];

/** Provider bodies may contain customer data; retain only known categories. */
export class ModelResponseError extends Error {
  readonly diagnostics: {
    providerStatus: "incomplete" | "failed" | "error" | "stream_ended";
    incompleteReason?: ReturnType<typeof classifyIncompleteReason>;
    providerCode?: (typeof responseErrorCodes)[number] | "unknown";
  };

  constructor(
    status: ModelResponseError["diagnostics"]["providerStatus"],
    response?: Response,
    eventCode?: string | null,
  ) {
    super("The model did not complete its reply.");
    this.name = "ModelResponseError";
    const reason = response?.incomplete_details?.reason;
    const code = response?.error?.code ?? eventCode;
    this.diagnostics = {
      providerStatus: status,
      ...(status === "incomplete"
        ? { incompleteReason: classifyIncompleteReason(reason) }
        : {}),
      ...(code != null || status === "failed" || status === "error"
        ? {
            providerCode:
              responseErrorCodes.find((known) => known === code) ?? "unknown",
          }
        : {}),
    };
  }
}

const providerErrorCodes = [
  "model_not_found",
  "rate_limit_exceeded",
  "insufficient_quota",
] as const;

/** SDK error messages and bodies may contain request data; log only safe fields. */
export function providerFailureDiagnostics(error: unknown) {
  if (error instanceof ModelResponseError) return error.diagnostics;
  if (!(error instanceof OpenAI.APIError)) return {};
  return {
    providerHttpStatus: error.status ?? null,
    providerCode:
      providerErrorCodes.find((code) => code === error.code) ?? "unknown",
  };
}

function isProviderThrottle(error: unknown): boolean {
  if (error instanceof ModelResponseError)
    return error.diagnostics.providerCode === "rate_limit_exceeded";
  return error instanceof OpenAI.APIError && error.status === 429 && error.code !== "insufficient_quota";
}

function isProviderAvailabilityFailure(error: unknown): boolean {
  if (error instanceof ModelResponseError) {
    if (error.diagnostics.providerStatus === "stream_ended") return true;
    return (
      error.diagnostics.providerStatus !== "incomplete" &&
      ["server_error", "vector_store_timeout"].includes(
        error.diagnostics.providerCode ?? "",
      )
    );
  }
  if (!(error instanceof OpenAI.APIError)) return false;
  const policyCode = [
    "invalid_prompt",
    "content_policy_violation",
    "bio_policy",
    "misalignment_policy_violation",
  ].includes(error.code ?? "");
  return (
    error instanceof OpenAI.APIConnectionError ||
    error.status === 401 ||
    (error.status === 403 && !policyCode) ||
    (error.status === 404 && error.code === "model_not_found") ||
    (error.status === 429 && error.code === "insufficient_quota") ||
    [408, 500, 502, 503, 504].includes(error.status ?? -1)
  );
}

type ModelToolOutcome =
  BrowserToolOutcome | MeasurementToolResult | ProductConfigurationResult;

export interface ModelReply {
  text: string;
  model: string;
  /** Requested alias owns opaque context; model retains provider billing identity. */
  requestedModel?: string;
  serviceTier?: string;
  presentation?: ProductPresentation;
  questionPresentation?: QuestionPresentation;
  photoPresentation?: WindowPresentation;
  cachedGuideSource?: CachedGuideSource;
  memoryUpdate?: MemoryUpdate;
  memoCheckpoint?: number;
  contextCheckpoint?: ContextCheckpoint;
}

let client: OpenAI | undefined;

function displayedProduct(
  { id, title, url }: CatalogProduct,
  storefrontOrigin?: string,
): DisplayedProductReference {
  const reference = { id, title };
  if (!storefrontOrigin) return reference;
  try {
    const target = new URL(url);
    if (target.origin !== storefrontOrigin || target.username || target.password ||
        target.search || target.hash) return reference;
    return { ...reference, productPath: parseProductPath(target.pathname) };
  } catch {
    return reference;
  }
}

type GenerateReplyOptions = {
  history: ModelMessage[];
  onText: (text: string) => void;
  signal: AbortSignal;
  execute?: (
    callId: string,
    name: string,
    input: unknown,
  ) => Promise<ModelToolOutcome>;
  mode?: "text" | "voice";
  onUsage?: ModelUsageRecorder;
  storefrontOrigin?: string;
  resumeQuestion?: QuestionPart;
  onGuideReading?: (kinds: ProductGuideKind[] | undefined) => void;
  guideReuse?: GuideReuse;
  libraryReuse?: LibraryReuse;
  onToolActivity?: (name: string, active: boolean) => void;
  reasoningEffort?: "low" | "medium";
  memory?: ModelMemory;
  recallHistory?: ModelMemory["recall"];
  visualizations?: VisualizationTurn | "upload-only";
  onDiagnostic?: (event: ModelTurnDiagnostic) => void;
  deadlineAtMonotonicMs?: number;
  onDraft?: (draft: ReplyDraftContent | null) => void;
  requestedQuoteWasDisclosed?: (configuration: ProductConfiguration) => Promise<boolean>;
  chosenProductPath?: string;
};

export async function generateReply({
  history,
  onText,
  signal,
  execute,
  mode = "text",
  onUsage,
  storefrontOrigin,
  resumeQuestion,
  onGuideReading,
  guideReuse,
  libraryReuse,
  onToolActivity,
  reasoningEffort = "medium",
  memory,
  recallHistory,
  visualizations,
  onDiagnostic,
  deadlineAtMonotonicMs,
  onDraft,
  requestedQuoteWasDisclosed,
  chosenProductPath,
}: GenerateReplyOptions): Promise<ModelReply> {
  const savedPhotos = visualizations === "upload-only" ? undefined : visualizations;
  const trackTool = async <T>(name: string, action: () => Promise<T>) => {
    onToolActivity?.(name, true);
    try {
      return await action();
    } finally {
      onToolActivity?.(name, false);
    }
  };
  let turnModel = await textModelForRequest();
  client ??= new OpenAI({ maxRetries: 0, timeout: REQUEST_TIMEOUT_MS });
  // Provider checkpoints are model-specific; this turn's verified results are
  // separately retained so failover never replays actions or uses foreign state.
  const input: ResponseInput = [];
  const replay: ResponseInput = [];
  const histories = new Map<string, ModelMessage[]>();
  let compactedThisTurn = false;
  let recallCalls = 0;
  let requestOrdinal = 0;
  const appendInput = (...items: ResponseInput) => {
    input.push(...items);
    replay.push(...items.filter((item) => item.type !== "compaction"));
  };
  const appendOutput = (output: Response["output"]) => {
    const items = output.filter(
      (item) =>
        item.type === "message" ||
        item.type === "reasoning" ||
        item.type === "function_call" ||
        item.type === "compaction",
    );
    // Fallback needs every raw call and result, including calls emitted before
    // a compaction item in this response. Only the owning model uses that item.
    replay.push(...items.filter((item) => item.type !== "compaction"));
    const compactIndex = items.reduce(
      (latest, item, index) => (item.type === "compaction" ? index : latest),
      -1,
    );
    if (compactIndex >= 0) {
      compactedThisTurn = true;
      input.splice(0, input.length, ...items.slice(compactIndex));
    } else input.push(...items);
  };
  const checkpoint = (model: string): ContextCheckpoint | undefined => {
    if (!memory || !compactedThisTurn) return undefined;
    const candidate = { model, throughSequence: memory.throughSequence, input: [...input] };
    const bytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    try {
      const parsed = parseCheckpoint(candidate);
      onDiagnostic?.({ type: "checkpoint", status: "valid", bytes, throughSequence: memory.throughSequence });
      return parsed;
    } catch {
      // A provider-sized checkpoint must never turn a completed shopping action
      // into a failed reply. The original transcript still supplies the next call.
      onDiagnostic?.({ type: "checkpoint", status: "rejected", bytes, throughSequence: memory.throughSequence });
      console.warn("[Roman] Context checkpoint was not persisted.", { bytes, throughSequence: memory.throughSequence });
      return undefined;
    }
  };
  let browserCalls = 0;
  const applicationState = [...history].reverse().find(({ source }) => source === "application_state");
  const backgroundPath = applicationState?.backgroundPath;
  const backgroundProduct = productPagePath(backgroundPath ?? "");
  const pendingProduct = applicationState?.pendingQuestion?.measurement?.productPath ??
    applicationState?.activeProductPath ?? applicationState?.measurementObservation?.productPath;
  const actions = new StorefrontTurn(
    applicationState?.measurementObservation,
    mode === "text" && !chosenProductPath && !resumeQuestion && applicationState?.pendingQuestion &&
      pendingProduct === backgroundProduct ? backgroundProduct : undefined,
  );
  let sampleReturnGuidanceSent = false;
  const withinToolBudget = (name: string) =>
    browserCalls < 4 ||
    (actions.isSampleContinuation(name) && browserCalls < MAX_SAMPLE_TOOL_CALLS && browserCalls < MAX_TURN_TOOL_CALLS) ||
    (actions.configurationMode && !actions.sampleAttempted &&
      (isConfigurationStep(name) || isGuideTool(name) || actions.isConfigurationCompletion(name)) &&
      browserCalls < MAX_TURN_TOOL_CALLS);
  let answerRepair = false;
  let sourceRecovery = false;
  let sourceRecoveryReads = 0;
  let outputTokenBudget = OUTPUT_TOKEN_BUDGET;
  let initialRequestFailure: ModelResponseError | undefined;
  const availableProducts = new Map<string, DisplayedProductReference>();
  const verifiedProductIds = (productIds: string[]) => {
    const ids = productIds.length ? parseProductSelection({ productIds }) : [];
    if (ids.some((id) => !availableProducts.has(id)))
      throw new Error("Select only product IDs verified by successful catalogue results in this turn.");
    return ids;
  };
  let draftEligible = !!onDraft && mode === "text" && !resumeQuestion;
  let sawProviderOutput = false;
  let draft: ReplyDraftContent | undefined;
  const discardDraft = () => {
    if (draft) onDraft?.(null);
    draft = undefined;
  };
  const guides = createGuideTurn({
    execute,
    signal,
    storefrontOrigin,
    onGuideReading,
    onConfiguration: (configuration) =>
      actions.observeConfiguration(configuration),
    settledMeasurementProductPath: () => actions.settledMeasurementQuote?.productPath,
    guideReuse,
    libraryReuse,
    resumeQuestion,
    trackTool,
    beforeAdditionalBrowserRead: () => {
      if (!(withinToolBudget("discover_guides") ||
        (sourceRecovery && sourceRecoveryReads < 2 && browserCalls < MAX_TURN_TOOL_CALLS)))
        return false;
      browserCalls++;
      if (sourceRecovery) sourceRecoveryReads++;
      return true;
    },
  });
  const failAnswer = (reason: Extract<ModelTurnDiagnostic, { type: "terminal_failure" }>["reason"], message: string): never => {
    onDiagnostic?.({ type: "terminal_failure", reason });
    throw new Error(message);
  };
  const guideUnavailableReply = (response: Response): ModelReply => {
    onDiagnostic?.({ type: "guide_unavailable_reply" });
    const text = "I couldn’t verify the measuring guide for this blind. Please hold off on measuring until we can confirm the right method.";
    onText(text);
    return { text, model: response.model, serviceTier: response.service_tier ?? undefined };
  };
  const resumePresentation = resumeQuestion?.measurement
    ? "ask_measurement"
    : "ask_question";
  const terminalRepairGuidance = "Answer the customer's current request in message using ask_question, or ask_measurement for a needed reading." +
    (visualizations && !resumeQuestion ? " Use present_photos only if the current task still needs image selection, review or image-based clarification." : "");
  // Stable schemas preserve cached prefixes; allowed_tools narrows each round.
  // Existing runtime budgets and read-only guards remain the authority.
  const allTools = [
    ...(execute
      ? [
          ...catalogToolDefinitions,
          navigationToolDefinition,
          showViewToolDefinition,
          checkoutToolDefinition,
          productGuidesToolDefinition,
          ...(libraryReuse
            ? [guideLibraryToolDefinition, readLibraryGuidesToolDefinition]
            : []),
          storeSupportToolDefinition,
          ...measurementToolDefinitions,
          ...cartToolDefinitions,
          ...productConfigurationToolDefinitions,
          applyMeasurementsToolDefinition,
        ]
      : []),
    ...(recallHistory ? [recallHistoryToolDefinition] : []),
    ...(savedPhotos ? visualizationToolDefinitions : []),
    ...[
      askQuestionToolDefinition,
      ...(execute ? [askMeasurementToolDefinition] : []),
      ...(visualizations ? [presentPhotosToolDefinition(!!savedPhotos)] : []),
    ].map((tool) => ({
      ...tool,
      parameters: {
        ...tool.parameters,
        properties: {
          ...tool.parameters.properties,
          ...(memory ? { memoryUpdate: memoryUpdateSchema } : {}),
        },
        required: [
          ...tool.parameters.required,
          ...(memory ? ["memoryUpdate"] : []),
        ],
      },
    })),
  ];
  const stableTools = resumeQuestion
    ? allTools.filter(
        (tool) => isGuideTool(tool.name) || tool.name === resumePresentation,
      )
    : allTools;
  const sureSizeTerms = storefrontSureSizeTerms(storefrontOrigin);
  const prefix: ResponseInput = [
    {
      role: "developer",
      content: [
        {
          type: "input_text",
          text: sureSizeTerms
            ? `Roman runtime references follow.\n\n${sureSizeTerms}`
            : "Roman runtime references follow.",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ],
    },
  ];
  const resumeInput: ResponseInput = resumeQuestion
    ? [
        {
          role: "developer",
          content: `Read-only resume of the saved question${history.some((message) => message.source === "application_state" && message.pendingQuestion) ? " in application state" : `: ${JSON.stringify({ question: resumeQuestion.question, answers: resumeQuestion.answers, navigationActions: resumeQuestion.navigationActions ?? [], ...(resumeQuestion.measurement ? { measurement: resumeQuestion.measurement } : {}) })}`}. Preserve its question, answers, navigation actions and measurement identity. Read only missing source evidence; no actions or new product cards.`,
        },
      ]
    : [];
  const actionRoundLimit = () => (actions.configurationMode ? 16 : 8) + (sourceRecovery ? 3 : 0);
  replyRounds: for (let round = 0; round <= actionRoundLimit(); round++) {
    signal.throwIfAborted();
    await assertServiceAvailable();
    if (round === actionRoundLimit() && !answerRepair && !actions.checkoutHandoff) {
      answerRepair = true;
      onDiagnostic?.({ type: "repair", reason: "tool_round_limit" });
      appendInput({
        role: "developer",
        content: "Finish with what the conversation and completed tool results support. State any remaining gap briefly. Only an answer request is available. " + terminalRepairGuidance,
      });
    }
    const tools = stableTools.filter(({ name }) => {
      if (
        actions.checkoutHandoff ||
        (name === "open_checkout" && actions.checkoutAttempted)
      )
        return false;
      if (isTerminalTool(name)) return true;
      if (answerRepair) return false;
      if (isGuideTool(name) && !guides.allows(name)) return false;
      if (sourceRecovery)
        return isGuideTool(name) && sourceRecoveryReads < 2 && browserCalls < MAX_TURN_TOOL_CALLS;
      // A priced apply already verified the form. A guide refresh can still
      // inspect the live form when either the source or native state changes.
      if (name === "get_product_configuration" && actions.settledMeasurementQuote)
        return false;
      if (name === "recall_history") return recallCalls < MAX_HISTORY_LOOKUPS;
      if (isVisualizationTool(name)) return !!savedPhotos?.allows();
      return withinToolBudget(name) && actions.allows(name);
    });
    let model = turnModel;
    let fallbackAttempted = false;
    let text = "";
    let completed: Response | undefined;
    let repairIncompleteAnswer = false;
    let streamedQuestion: QuestionDraftDecoder | undefined;
    for (;;) {
      signal.throwIfAborted();
      if (round === 0 && initialRequestFailure && deadlineAtMonotonicMs !== undefined &&
          performance.now() >= deadlineAtMonotonicMs)
        throw initialRequestFailure;
      if (!histories.has(model)) {
        histories.set(
          model,
          (await memory?.historyForModel?.(model)) ?? history,
        );
        signal.throwIfAborted();
      }
      const durableInput: ResponseInput = [
        ...(compactedThisTurn
          ? []
          : modelMemoryInput(histories.get(model)!, model, memory)),
        ...input,
      ];
      const usageId = randomUUID();
      const attempt = responseUsage(usageId, "pending", undefined, model);
      const attemptOutputBudget = outputTokenBudget;
      const ordinal = requestOrdinal + 1;
      let incompleteReason: ReturnType<typeof classifyIncompleteReason> | undefined;
      let recovery: "none" | "initial_request_retry" | "output_budget_retry" | "terminal_repair" = "none";
      let terminalReceived = false;
      let usageRegistered = false;
      let dispatchStarted = false;
      let streamOpened = false;
      let rejectedBeforeStream = false;
      text = "";
      streamedQuestion = draftEligible && !sourceRecovery && !actions.checkoutHandoff && !actions.pendingSampleReturn
        ? new QuestionDraftDecoder(verifiedProductIds) : undefined;
      try {
        signal.throwIfAborted();
        if (round === 0 && initialRequestFailure && deadlineAtMonotonicMs !== undefined &&
            performance.now() >= deadlineAtMonotonicMs)
          throw initialRequestFailure;
        const { input: guideInput, carriesSummaries } = guides.context();
        // Guide files and notes expire with their source binding. Keep both
        // out of checkpoints that could outlive it.
        const compactionEnabled = !!memory && (memory.memoThroughSequence ?? -1) < 0 &&
          !guides.hasOriginals() && !carriesSummaries &&
          shouldCompactContext(durableInput);
        onDiagnostic?.({
          type: "request", ordinal, model,
          inputItems: durableInput.length,
          durableInputBytes: Buffer.byteLength(JSON.stringify(durableInput), "utf8"),
          checkpoint: durableInput.some((item) => item.type === "compaction"),
          compactionEnabled,
          allowedTools: tools.length, cacheMode: "implicit",
        });
        const request: ResponseCreateParamsStreaming = {
          model,
          service_tier: model === PRIMARY_TEXT_MODEL ? TEXT_SERVICE_TIER : "default",
          reasoning: { effort: reasoningEffort },
          instructions:
            mode === "voice"
              ? ROMAN_VOICE_BRIEFING_PROMPT
              : ROMAN_TEXT_PROMPT,
          input: [
            ...prefix,
            ...guideInput,
            ...resumeInput,
            ...durableInput,
          ],
          ...(compactionEnabled
            ? {
                context_management: [
                  {
                    type: "compaction" as const,
                    compact_threshold: COMPACT_THRESHOLD_TOKENS,
                  },
                ],
              }
            : {}),
          prompt_cache_key: createHash("sha256")
            .update(
              JSON.stringify([
                "roman-guides-v1",
                storefrontOrigin ?? "no-store",
                mode,
                resumeQuestion ? resumePresentation : "regular",
                model,
              ]),
            )
            .digest("hex"),
          // Keep explicit stable/PDF prefixes while permitting reuse at
          // immutable history/tool endings before changing notes/state.
          prompt_cache_options: { mode: "implicit", ttl: "30m" },
          include: ["reasoning.encrypted_content"],
          ...(stableTools.length
            ? {
                tools: stableTools,
                parallel_tool_calls: false,
                tool_choice: tools.length
                  ? {
                      type: "allowed_tools" as const,
                      mode: "required" as const,
                      tools: tools.map(({ name }) => ({
                        type: "function" as const,
                        name,
                      })),
                    }
                  : ("none" as const),
              }
            : {}),
          max_output_tokens: attemptOutputBudget,
          store: false,
          stream: true,
        };
        // Register this physical attempt before dispatch for usage accounting.
        await onUsage?.(attempt, {
          ...responseInputTokenBudget(request),
          maxOutputTokens: attemptOutputBudget,
        });
        usageRegistered = true;
        requestOrdinal = ordinal;
        signal.throwIfAborted();
        dispatchStarted = true;
        const stream = await client.responses.create(request, { signal });
        streamOpened = true;
        for await (const event of stream) {
          if (!sawProviderOutput &&
              (event.type === "response.function_call_arguments.delta" || event.type === "response.output_text.delta") &&
              event.delta.length > 0) {
            sawProviderOutput = true;
            onDiagnostic?.({ type: "first_output_delta", ordinal });
          }
          const nextDraft = streamedQuestion?.read(event);
          if (nextDraft === null) discardDraft();
          else if (nextDraft) {
            draft = nextDraft;
            onDraft?.(nextDraft);
          }
          if (
            event.type === "response.completed" ||
            event.type === "response.failed" ||
            event.type === "response.incomplete"
          ) {
            guides.finishReading();
            terminalReceived = true;
            if (event.type !== "response.completed") discardDraft();
            if (event.type === "response.incomplete") {
              incompleteReason = classifyIncompleteReason(event.response?.incomplete_details?.reason);
            }
            await onUsage?.(
              responseUsage(
                usageId,
                event.type.slice(
                  "response.".length,
                ) as ModelUsageUpdate["status"],
                event.response,
                model,
              ),
            );
          }
          if (event.type === "response.output_text.delta") {
            if (event.delta.trim()) guides.finishReading();
            text += event.delta;
          } else if (event.type === "response.completed") {
            // Refusals are displayable responses too, without exposing reasoning items.
            text = event.response.output
              .flatMap((item) => (item.type === "message" ? item.content : []))
              .map((part) =>
                part.type === "output_text" ? part.text : part.refusal,
              )
              .join("");
            completed = event.response;
            break;
          } else if (event.type === "error") {
            throw new ModelResponseError("error", undefined, event.code);
          } else if (
            event.type === "response.incomplete" &&
            event.response?.incomplete_details?.reason === "max_messages" &&
            !answerRepair &&
            !actions.checkoutHandoff &&
            input.some((item) => item.type === "function_call_output")
          ) {
            // A finished tool round may still need its terminal customer reply.
            // Never retain or execute an incomplete response's output.
            repairIncompleteAnswer = true;
            recovery = "terminal_repair";
            break;
          } else if (
            event.type === "response.failed" ||
            event.type === "response.incomplete"
          ) {
            throw new ModelResponseError(
              event.type === "response.failed" ? "failed" : "incomplete",
              event.response,
            );
          }
        }
        if (!completed && !repairIncompleteAnswer)
          throw new ModelResponseError("stream_ended");
      } catch (error) {
        discardDraft();
        rejectedBeforeStream = !streamOpened && isUnbilledResponseRejection(error);
        if (
          error instanceof ModelResponseError &&
          error.diagnostics.incompleteReason === "max_messages" &&
          round === 0 && !initialRequestFailure && !answerRepair && !actions.checkoutHandoff
        ) {
          signal.throwIfAborted();
          await assertServiceAvailable();
          signal.throwIfAborted();
          if (deadlineAtMonotonicMs !== undefined && performance.now() >= deadlineAtMonotonicMs)
            throw error;
          // The initial round has executed nothing. Retry its unchanged input
          // and permitted tools once, without retaining any incomplete output.
          initialRequestFailure = error;
          recovery = "initial_request_retry";
          continue;
        }
        if (
          error instanceof ModelResponseError &&
          error.diagnostics.incompleteReason === "max_output_tokens" &&
          outputTokenBudget === OUTPUT_TOKEN_BUDGET
        ) {
          signal.throwIfAborted();
          await assertServiceAvailable();
          // Retry this provider round once per turn, with its unchanged validated
          // input. No partial text, tool calls or checkpoints have been retained.
          outputTokenBudget = EXPANDED_OUTPUT_TOKEN_BUDGET;
          recovery = "output_budget_retry";
          console.warn("[Roman] Retrying truncated model response.", {
            providerStatus: "incomplete",
            incompleteReason: "max_output_tokens",
            maxOutputTokens: outputTokenBudget,
          });
          continue;
        }
        const throttled = isProviderThrottle(error);
        if (!signal.aborted && (throttled || isProviderAvailabilityFailure(error))) {
          if (model === PRIMARY_TEXT_MODEL) {
            // A temporary rate limit may use the fallback for this turn,
            // without changing the fleet's preferred model or availability.
            if (!throttled) await reportPrimaryUnavailable();
            // Provisional text has been retracted and no calls from the failed
            // round were dispatched. Prior outcomes are already in its input.
            if (FALLBACK_TEXT_MODEL && !fallbackAttempted && !isServiceSuspended()) {
              fallbackAttempted = true;
              model = FALLBACK_TEXT_MODEL;
              turnModel = model;
              // Encrypted reasoning is owned by the model that produced it.
              // Function calls and confirmed results remain valid turn input.
              compactedThisTurn = false;
              input.splice(
                0,
                input.length,
                ...replay.filter(
                  (item) =>
                    item.type !== "reasoning" && item.type !== "compaction",
                ),
              );
              continue;
            }
          } else if (!throttled) await reportFallbackUnavailable();
        }
        throw error;
      } finally {
        if (incompleteReason) {
          onDiagnostic?.({
            type: "provider_incomplete",
            ordinal,
            usageId,
            reason: incompleteReason,
            maxOutputTokens: attemptOutputBudget,
            recovery,
            remainingDeadlineMs: deadlineAtMonotonicMs === undefined
              ? null
              : Math.max(0, Math.round(deadlineAtMonotonicMs - performance.now())),
            aborted: signal.aborted,
            priorToolResults: input.filter((item) => item.type === "function_call_output").length,
          });
        }
        if (usageRegistered && !terminalReceived)
          await onUsage?.({ ...attempt, status: "unavailable" },
            !dispatchStarted || rejectedBeforeStream ? "no_charge" : undefined);
      }
      break;
    }
    signal.throwIfAborted();
    await assertServiceAvailable();
    if (repairIncompleteAnswer) {
      answerRepair = true;
      onDiagnostic?.({ type: "repair", reason: "incomplete_terminal" });
      console.warn("[Roman] Repairing incomplete reply.", {
        providerStatus: "incomplete",
        incompleteReason: "max_messages",
      });
      appendInput({
        role: "developer",
        content:
          "The previous response ended before producing a complete answer request; none of its output was displayed or executed. Use the completed tool results already in this turn to finish once. " + terminalRepairGuidance + " Preserve the confirmed outcome in message. Do not repeat completed work or claim that unfinished work happened; only an answer request is available.",
      });
      continue;
    }
    if (!completed) throw new ModelResponseError("stream_ended");
    appendOutput(completed.output);
    const toolCalls = completed.output.filter(
      (item) => item.type === "function_call",
    );
    if (toolCalls.length !== 1 || toolCalls[0].name !== "ask_question" || toolCalls[0].call_id !== streamedQuestion?.callId)
      discardDraft();
    if (
      toolCalls.length > 1 &&
      toolCalls.some(
        (call) =>
          isTerminalTool(call.name),
      )
    )
      failAnswer("concurrent_terminal_tools",
        "Roman returned concurrent tool calls despite sequential execution being required.",
      );
    if (!toolCalls.length) {
      const refused = completed.output.some(
        (item) =>
          item.type === "message" &&
          item.content.some((part) => part.type === "refusal"),
      );
      if (refused || (actions.checkoutHandoff && text.trim())) {
        const contextCheckpoint = checkpoint(model);
        onText(text);
        return {
          text,
          model: completed.model,
          serviceTier: completed.service_tier ?? undefined,
          ...(contextCheckpoint
            ? { contextCheckpoint, requestedModel: model }
            : {}),
        };
      }
      if (!text.trim() || answerRepair) {
        if (guides.measurementSourceUnavailable()) return guideUnavailableReply(completed);
        if (!text.trim()) failAnswer("empty_output", "The model returned an empty reply.");
        failAnswer("invalid_answer", "Roman did not finish with a valid answer request.");
      }
      answerRepair = true;
      onDiagnostic?.({ type: "repair", reason: "missing_terminal" });
      appendInput({
        role: "developer",
        content:
          "Finish this reply. " + terminalRepairGuidance + " Put the useful overview or confirmed outcome in message. No answer was displayed. Do not repeat completed work; only an answer request is available.",
      });
      continue;
    }
    for (const call of toolCalls) {
      signal.throwIfAborted();
      if (actions.checkoutHandoff)
        throw new Error(
          "Checkout handoff is complete; no further tools are allowed in this reply.",
        );
      // The advertised subset is not authorization: reject even an unsolicited
      // provider call before parsing or dispatching any privileged action.
      if (
        resumeQuestion &&
        !isGuideTool(call.name) &&
        call.name !== resumePresentation
      )
        throw new Error("Only read-only question resume tools are allowed.");
      if (isTerminalTool(call.name)) {
        const sampleReturn = actions.takeSampleReturn();
        if (sampleReturn && execute) {
          discardDraft();
          guides.invalidateForNavigation();
          try {
            const outcome = await trackTool("navigate", () =>
              execute(randomUUID(), "navigate", sampleReturn),
            );
            signal.throwIfAborted();
            if (parseNavigationResult(outcome).path !== sampleReturn.path)
              throw new Error("Sample return was not confirmed.");
          } catch {
            signal.throwIfAborted();
            const text = "The storefront confirmed your sample, but I couldn't confirm a return to the fitting page. Open the fitting product again to continue.";
            onText(text);
            return { text, model: completed.model, serviceTier: completed.service_tier ?? undefined };
          }
        }
        try {
          const argumentsValue: unknown = JSON.parse(call.arguments);
          if (
            !argumentsValue ||
            typeof argumentsValue !== "object" ||
            Array.isArray(argumentsValue)
          )
            throw new Error("Invalid answer request.");
          const {
            memoryUpdate: rawMemoryUpdate,
            ...publicAnswer
          } = argumentsValue as Record<string, unknown>;
          let memoryUpdate = parseMemoryUpdate(rawMemoryUpdate);
          if (memory && !Object.hasOwn(argumentsValue, "memoryUpdate"))
            throw new Error("Review private memory in the terminal answer; use null when unchanged.");
          if (memoryUpdate && !memory)
            throw new Error("Private memory is not available for this reply.");
          if (resumeQuestion && memoryUpdate)
            throw new Error(
              "Read-only question resumption cannot change private memory.",
            );
          let memoCapacityExceeded = false;
          if (memory) {
            try {
              applyMemoryUpdate(memory.memo, memoryUpdate);
            } catch (error) {
              if (!(error instanceof MemoryCapacityError)) throw error;
              // Retain the original exchange when the memo could not absorb it.
              memoryUpdate = undefined;
              memoCapacityExceeded = true;
              onDiagnostic?.({ type: "memo_capacity", attemptedBytes: error.bytes });
            }
          }
          if (!call.call_id || call.call_id.length > 200)
            throw new Error("Invalid terminal presentation call ID.");
          if (call.name === "present_photos") {
            if (!visualizations || resumeQuestion)
              throw new Error("Photo presentation is not available for this reply.");
            if (
              Object.keys(publicAnswer).length !== 3 ||
              !Object.hasOwn(publicAnswer, "photoPresentation") ||
              !Object.hasOwn(publicAnswer, "clarification") ||
              typeof publicAnswer.message !== "string" ||
              !publicAnswer.message.trim() ||
              publicAnswer.message.length > 1000 ||
              /(?![\n\r\t])\p{Cc}/u.test(publicAnswer.message)
            )
              throw new Error("Present photos with message, photoPresentation and clarification; no separate question, answers or measurement. Pickers require clarification:null.");
            const photoSelection = savedPhotos
              ? await savedPhotos.validatePresentation(publicAnswer.photoPresentation)
              : parsePhotoPresentation(publicAnswer.photoPresentation);
            if (!photoSelection) throw new Error("A photo presentation is required.");
            if (!savedPhotos && photoSelection.kind !== "upload")
              throw new Error("There are no saved photos. Offer the upload picker.");
            let questionPresentation: QuestionPresentation | undefined;
            if (publicAnswer.clarification !== null) {
              const clarification = publicAnswer.clarification;
              if (
                photoSelection.kind !== "windows" ||
                photoSelection.purpose !== "reference" ||
                !clarification ||
                typeof clarification !== "object" ||
                Array.isArray(clarification) ||
                Object.keys(clarification).length !== 2 ||
                !Object.hasOwn(clarification, "question") ||
                !Object.hasOwn(clarification, "answers")
              )
                throw new Error("Only read-only reference photos may include clarification with question and answers.");
              const { question, answers } = parseQuestionCall({
                message: publicAnswer.message,
                productIds: [],
                ...clarification,
              });
              questionPresentation = { callId: call.call_id, question, answers };
            }
            const answer = [
              publicAnswer.message.trim(),
              ...(mode === "voice" && questionPresentation
                ? [questionPresentation.question]
                : []),
            ].join(" ");
            if (mode === "voice" && answer.length > 1000)
              throw new Error("The complete spoken reply exceeds 1000 characters. Shorten message while preserving the clarification question.");
            signal.throwIfAborted();
            appendInput({
              type: "function_call_output",
              call_id: call.call_id,
              output: JSON.stringify({ displayed: true, photoPresentation: photoSelection, ...(questionPresentation ? { question: questionPresentation.question } : {}) }),
            });
            const contextCheckpoint = memoCapacityExceeded ? undefined : checkpoint(model);
            onText(answer);
            return {
              text: answer,
              model: completed.model,
              serviceTier: completed.service_tier ?? undefined,
              photoPresentation: { ...photoSelection, callId: call.call_id },
              ...(questionPresentation ? { questionPresentation } : {}),
              ...(memoryUpdate ? { memoryUpdate } : {}),
              ...(memory && !resumeQuestion && !memoCapacityExceeded ? { memoCheckpoint: memory.throughSequence } : {}),
              ...(contextCheckpoint ? { contextCheckpoint, requestedModel: model } : {}),
            };
          }
          const { message, productIds, orderAxis, ...selection } =
            call.name === "ask_measurement"
              ? parseMeasurementQuestionCall(publicAnswer)
              : { ...parseQuestionCall(publicAnswer), orderAxis: undefined };
          const selectedIds = verifiedProductIds(productIds);
          if (resumeQuestion && selectedIds.length)
            throw new Error(
              "A question resume cannot introduce product cards.",
            );
          const presentation: ProductPresentation | undefined =
            selectedIds.length
              ? {
                  callId: call.call_id,
                  productIds: selectedIds,
                  productRefs: selectedIds.map((id) => availableProducts.get(id)!),
                }
              : undefined;
          if (
            resumeQuestion &&
            (selection.question !== resumeQuestion.question ||
              JSON.stringify(selection.answers) !==
                JSON.stringify(resumeQuestion.answers) ||
              JSON.stringify(selection.navigationActions ?? []) !==
                JSON.stringify(resumeQuestion.navigationActions ?? []) ||
              selection.measurement?.productPath !==
                resumeQuestion.measurement?.productPath ||
              selection.measurement?.label !==
                resumeQuestion.measurement?.label ||
              (selection.measurement?.unit ?? "mm") !== (resumeQuestion.measurement?.unit ?? "mm"))
          )
            throw new Error("Resume only the saved unanswered question.");
          const source = await guides.questionSource(
            selection.measurement?.productPath,
          );
          if (selection.measurement) {
            const measurement = selection.measurement;
            const range = resumeQuestion
              ? resumeQuestion.measurement?.range
              : orderAxis ? actions.measurementRange(measurement.productPath, orderAxis) : undefined;
            selection.measurement = {
              ...measurement,
              unit: resumeQuestion?.measurement ? resumeQuestion.measurement.unit : measurement.unit ?? "mm",
              ...(range ? { range } : {}),
            };
          }
          const spoken = [
            message,
            selection.measurement?.instructions,
            selection.question,
          ]
            .filter(Boolean)
            .join(" ");
          if (mode === "voice" && spoken.length > 1_000)
            throw new Error(
              "The complete spoken reply exceeds 1000 characters. Shorten message while preserving the exact question and all fit-critical instructions.",
            );
          const questionPresentation: QuestionPresentation = {
            callId: call.call_id,
            ...selection,
            ...source,
          };
          signal.throwIfAborted();
          const cachedGuideSource = guides.cachedSource();
          const answer = mode === "voice" ? spoken : message;
          if (draft && (!answer.startsWith(draft.text) || draft.question !== selection.question ||
              JSON.stringify(draft.answers) !== JSON.stringify(selection.answers) ||
              JSON.stringify(draft.productIds) !== JSON.stringify(selectedIds))) discardDraft();
          appendInput({
            type: "function_call_output",
            call_id: call.call_id,
            output: JSON.stringify({
              displayed: true,
              question: selection.question,
            }),
          });
          const contextCheckpoint = memoCapacityExceeded ? undefined : checkpoint(model);
          onText(answer);
          return {
            text: answer,
            model: completed.model,
            serviceTier: completed.service_tier ?? undefined,
            ...(presentation ? { presentation } : {}),
            questionPresentation,
            ...(cachedGuideSource ? { cachedGuideSource } : {}),
            ...(memoryUpdate ? { memoryUpdate } : {}),
            ...(memory && !resumeQuestion && !memoCapacityExceeded ? { memoCheckpoint: memory.throughSequence } : {}),
            ...(contextCheckpoint
              ? { contextCheckpoint, requestedModel: model }
              : {}),
          };
        } catch (error) {
          discardDraft();
          signal.throwIfAborted();
          if (error instanceof MissingMeasuringSourceError && guides.measurementSourceUnavailable(error.productPath))
            return guideUnavailableReply(completed);
          if (answerRepair)
            failAnswer("invalid_answer",
              "Roman did not finish with a valid answer request.",
            );
          const recoverSource = error instanceof MissingMeasuringSourceError && !sourceRecovery;
          if (recoverSource) sourceRecovery = true;
          else answerRepair = true;
          onDiagnostic?.({ type: "repair", reason: recoverSource ? "missing_source" : error instanceof SyntaxError ? "invalid_json" : "terminal_validation" });
          appendInput({
            type: "function_call_output",
            call_id: call.call_id,
            output: JSON.stringify({
              error:
                error instanceof SyntaxError
                  ? "Invalid answer request JSON."
                  : error instanceof Error
                    ? error.message
                    : "Invalid answer request.",
              instruction:
                recoverSource
                  ? "No answer was displayed. Read only the missing applicable guide evidence (at most two source operations), then finish with ask_question or ask_measurement. Research is already authorized. Preserve completed actions; do not repeat them. If no applicable source can be verified, explain the limitation without physical instructions."
                  : "No answer request was displayed. Correct it once. " + terminalRepairGuidance + " Keep the confirmed outcome in message. Do not repeat completed work; only an answer request is available.",
            }),
          });
          continue;
        }
      }
      // A failed read, mutation, measurement or guide operation can produce a
      // server-authored replacement. Wait for the durable reply in those turns.
      const previouslyEligible = draftEligible;
      draftEligible = false;
      const guideCall = isGuideTool(call.name);
      if (guideCall && guides.measurementSourceUnavailable() &&
        (answerRepair || !guides.allows(call.name) || (sourceRecovery && sourceRecoveryReads >= 2)))
        return guideUnavailableReply(completed);
      if (answerRepair)
        throw new Error(
          "Only an answer request can repair the completed work's reply.",
        );
      if (sourceRecovery && (!guideCall || sourceRecoveryReads >= 2))
        throw new Error("Only bounded missing-source reads can recover this answer.");
      if (call.name === "recall_history") {
        if (!recallHistory || ++recallCalls > MAX_HISTORY_LOOKUPS)
          throw new Error(
            "Roman reached the history retrieval budget for this reply.",
          );
        const recallInput = parseRecallHistory(JSON.parse(call.arguments));
        const diagnostic: Extract<ModelTurnDiagnostic, { type: "recall_history" }> = {
          type: "recall_history", call: recallCalls, beforeSequence: recallInput.beforeSequence,
          returnedEntries: 0, sourceSequences: [], nextBeforeSequence: null, outcome: "failed",
        };
        let result: unknown;
        try {
          // A first lookup may start at the recent-history boundary. A later
          // cursor pages through matches without repeating the opening exchange.
          const includeOpening = recallCalls === 1 || recallInput.beforeSequence === null;
          result = await recallHistory(recallInput, signal, includeOpening);
          signal.throwIfAborted();
          if (result && typeof result === "object" && !Array.isArray(result)) {
            const page = result as Record<string, unknown>;
            if (Array.isArray(page.entries)) {
              diagnostic.returnedEntries = page.entries.length;
              diagnostic.sourceSequences = page.entries.slice(0, 21).flatMap((entry: unknown) => {
                if (!entry || typeof entry !== "object" || !("sequence" in entry)) return [];
                const sequence = entry.sequence;
                return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0 ? [sequence] : [];
              });
            }
            if (typeof page.nextBeforeSequence === "number" && Number.isSafeInteger(page.nextBeforeSequence) && page.nextBeforeSequence >= 0)
              diagnostic.nextBeforeSequence = page.nextBeforeSequence;
          }
          diagnostic.outcome = "complete";
        } finally {
          if (signal.aborted) diagnostic.outcome = "cancelled";
          onDiagnostic?.(diagnostic);
        }
        signal.throwIfAborted();
        if (recallCalls === MAX_HISTORY_LOOKUPS && result && typeof result === "object" && !Array.isArray(result)) {
          result = {
            ...result,
            nextBeforeSequence: null,
            note: "Final history lookup for this reply. Answer the history part from the available evidence and state any remaining gap.",
          };
        }
        appendInput({
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result),
        });
        continue;
      }
      if (isVisualizationTool(call.name)) {
        if (!savedPhotos)
          throw new Error("Photo tools are unavailable for this reply.");
        const result = await trackTool(call.name, () =>
          savedPhotos.execute(
            call.call_id,
            call.name,
            JSON.parse(call.arguments),
          ),
        );
        signal.throwIfAborted();
        appendInput({
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result),
        });
        continue;
      }
      if (!execute || !(withinToolBudget(call.name) || (sourceRecovery && guideCall && sourceRecoveryReads < 2 && browserCalls < MAX_TURN_TOOL_CALLS))) {
        if (guideCall && guides.measurementSourceUnavailable()) return guideUnavailableReply(completed);
        return failAnswer("storefront_tool_limit", "Roman reached the storefront tool limit for this reply.");
      }
      browserCalls++;
      if (guideCall) {
        if (sourceRecovery) sourceRecoveryReads++;
        const result = await guides.read(call);
        if (result.resumeFailure)
          return {
            text: result.resumeFailure,
            model: completed.model,
            serviceTier: completed.service_tier ?? undefined,
          };
        appendInput({
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result.output),
        });
        if (result.stopBatch) {
          for (const queued of toolCalls.slice(toolCalls.indexOf(call) + 1))
            appendInput({
              type: "function_call_output",
              call_id: queued.call_id,
              output: JSON.stringify({
                error:
                  "Not executed: the preceding guide read failed. Resolve relevant source evidence before continuing.",
              }),
            });
          continue replyRounds;
        }
        continue;
      }
      if (call.name === "navigate") guides.invalidateForNavigation();
      let outcome: ModelToolOutcome;
      try {
        const parsed = parseStorefrontCall(
          call.name,
          JSON.parse(call.arguments),
          backgroundPath,
          // A confirmed first sample can continue to the other requested layer.
          actions.isSampleContinuation(call.name) ? undefined : chosenProductPath,
          mode,
        );
        const repair = actions.before(parsed);
        if (repair) {
          onDiagnostic?.({ type: "repair", reason: repair });
          appendInput({
            type: "function_call_output", call_id: call.call_id,
            output: JSON.stringify({ error: repair === "restored_quote_quantity"
              ? "No cart addition was submitted. The restored quote covers one blind. Give the shopper the total for the requested quantity and ask for their priced decision."
              : "No option change was submitted. Read this product's current configuration and use its exact IDs once for the already authorized choice if it is still available." }),
          });
          continue;
        }
        signal.throwIfAborted();
        guides.beforeOperation(parsed.name);
        outcome = await trackTool(parsed.name, () =>
          execute(call.call_id, parsed.name, parsed.arguments),
        );
        signal.throwIfAborted();
        let previouslyDisclosed = false;
        if (parsed.name === "configure_product" && "priceReviewRequired" in outcome &&
            outcome.priceReviewRequired && outcome.status === "applied" && outcome.configuration &&
            requestedQuoteWasDisclosed) {
          try {
            previouslyDisclosed = await requestedQuoteWasDisclosed(outcome.configuration);
          } catch {
            // The native change already succeeded. Keep its price review in place.
            signal.throwIfAborted();
            console.warn("[Roman] Previous price disclosure could not be verified.");
          }
          signal.throwIfAborted();
        }
        actions.after(parsed, outcome, previouslyDisclosed);
        if (previouslyDisclosed && actions.isConfigurationCompletion("add_to_cart") && "priceReviewRequired" in outcome) {
          const receipt = { ...outcome };
          delete receipt.priceReviewRequired;
          receipt.message += " The exact previously quoted setup and price referenced by the shopper have been restored.";
          outcome = receipt;
        }
        if ("products" in outcome)
          for (const product of outcome.products)
            availableProducts.set(product.id, displayedProduct(product, storefrontOrigin));
      } catch {
        signal.throwIfAborted();
        actions.failed(call.name);
        outcome = {
          error:
            isCartMutation(call.name) ||
            call.name === "apply_measurements" ||
            call.name === "configure_product"
              ? "The storefront change was not confirmed. Do not claim it succeeded or repeat it automatically. Check the current cart/form and ask the shopper before requesting a new change."
              : call.name === "get_cart"
                ? "The current cart could not be read. Do not infer its contents or claim it is empty."
                : call.name === "get_measurements" ||
                    call.name === "set_measurements"
                  ? "The measurement draft could not be read or saved. Do not claim dimensions were saved or applied."
                  : call.name === "open_checkout"
                    ? "Checkout opening could not be confirmed. Do not claim it opened, infer the cart contents or retry automatically. Offer to help the customer check Roman's Cart."
                    : call.name === "show_view"
                      ? "Roman's requested view could not be confirmed. Do not claim the view changed or navigate the storefront as a substitute."
                      : call.name === "navigate"
                        ? "Storefront navigation could not be confirmed. Do not claim the page changed or repeat the navigation automatically."
                        : "The store lookup could not be completed. Do not claim product availability or invent the missing details.",
        };
      }

      draftEligible = previouslyEligible && (
        (isCatalogTool(call.name) && "products" in outcome && !outcome.queries?.some((query) => query.status === "failed")) ||
        (call.name === "get_store_support" && "status" in outcome && outcome.status === "found") ||
        (call.name === "get_product_configuration" && "status" in outcome && outcome.status === "available")
      );
      const output = JSON.stringify(outcome);
      appendInput({
        type: "function_call_output",
        call_id: call.call_id,
        output,
      });
      if (!sampleReturnGuidanceSent && call.name === "add_sample_to_cart" && actions.pendingSampleReturn) {
        sampleReturnGuidanceSent = true;
        appendInput({
          role: "developer",
          content: "For this sample detour, Roman will verify any required return to the pending product page before displaying your answer. Do not claim its native measurements or options were retained or reapplied. Keep the recorded fitting intent and readings separate from the sample.",
        });
      }
    }
  }
  return failAnswer("tool_round_limit", "Roman reached the tool limit for this reply.");
}

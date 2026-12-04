import OpenAI from "openai";
import type { Response, ResponseCreateParams } from "openai/resources/responses/responses";
import type { ModelRequestBudget, ModelUsageUpdate } from "./contracts";

// Both deployed text models expose this context limit. Use it for requests
// that can contain a PDF, encrypted context, or provider-rendered tool framing.
export const TEXT_MODEL_CONTEXT_TOKENS = 1_050_000;

/** Meter known text separately from the ceiling used to book ambiguous charges. */
export function responseInputTokenBudget({
  input, instructions, tools, tool_choice, context_management,
}: ResponseCreateParams): Pick<ModelRequestBudget, "maxInputTokens" | "estimatedInputTokens"> {
  const opaque = Array.isArray(input) && input.some((item) => {
    // Function arguments and text results are sent inline. Only their media
    // parts can introduce content not accounted for by the serialized bytes.
    if (item.type === "function_call") return typeof item.arguments !== "string";
    if (item.type === "function_call_output")
      return Array.isArray(item.output)
        ? item.output.some((part) => part.type !== "input_text")
        : typeof item.output !== "string";
    return (item.type !== undefined && item.type !== "message") ||
      !("content" in item) ||
      (Array.isArray(item.content) && item.content.some((part) =>
        part.type !== "input_text" && part.type !== "output_text" && part.type !== "refusal"));
  });
  if (opaque || context_management?.length) return { maxInputTokens: TEXT_MODEL_CONTEXT_TOKENS };
  // Text encodings can consume up to one token per byte. Reserve extra for
  // server framing and tool-schema rendering that the byte count cannot see.
  const bytes = Buffer.byteLength(JSON.stringify({ input, instructions, tools, tool_choice }), "utf8");
  const maxInputTokens = Math.min(TEXT_MODEL_CONTEXT_TOKENS, 2 * bytes + 8_192);
  // The text gate is an approximate backstop rather than an authorization
  // for every possible token. Allow roughly one token per three UTF-8 bytes,
  // plus the same framing margin. Opaque inputs never take this path.
  return { maxInputTokens, estimatedInputTokens: Math.min(maxInputTokens, Math.ceil(bytes / 3) + 8_192) };
}

/** Call only before receiving any response stream or completed response. */
export function isUnbilledResponseRejection(error: unknown): boolean {
  return typeof OpenAI.APIError === "function" &&
    error instanceof OpenAI.APIError &&
    [400, 401, 403, 404, 413, 415, 422, 429].includes(error.status ?? 0);
}

function reportedTokens(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2_147_483_647
    ? value
    : null;
}

export function responseUsage(
  id: string,
  status: ModelUsageUpdate["status"],
  response: Response | undefined,
  requestedModel: string,
): ModelUsageUpdate {
  const usage = response?.usage;
  const inputTokens = reportedTokens(usage?.input_tokens);
  const outputTokens = reportedTokens(usage?.output_tokens);
  const cachedInputTokens = reportedTokens(
    usage?.input_tokens_details?.cached_tokens,
  );
  const cacheWriteInputTokens = reportedTokens(
    usage?.input_tokens_details?.cache_write_tokens,
  );
  const reasoningTokens = reportedTokens(
    usage?.output_tokens_details?.reasoning_tokens,
  );
  return {
    id,
    status,
    model:
      response?.model && /^[a-zA-Z0-9._:-]{1,100}$/.test(response.model)
        ? response.model
        : requestedModel,
    serviceTier:
      response?.service_tier && /^[a-z0-9_-]{1,40}$/.test(response.service_tier)
        ? response.service_tier
        : null,
    inputTokens,
    cachedInputTokens:
      cachedInputTokens !== null &&
      inputTokens !== null &&
      cachedInputTokens > inputTokens
        ? null
        : cachedInputTokens,
    cacheWriteInputTokens:
      cacheWriteInputTokens !== null &&
      inputTokens !== null &&
      cacheWriteInputTokens + (cachedInputTokens ?? 0) > inputTokens
        ? null
        : cacheWriteInputTokens,
    outputTokens,
    reasoningTokens:
      reasoningTokens !== null &&
      outputTokens !== null &&
      reasoningTokens > outputTokens
        ? null
        : reasoningTokens,
    totalTokens: reportedTokens(usage?.total_tokens),
  };
}

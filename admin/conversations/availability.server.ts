import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  claimApiProbe,
  finishApiProbe,
  getApiAvailability,
  setApiAvailability,
  type ApiAvailability,
} from "../api-errors/repository.server";
import { ServiceUnavailableError } from "./errors.server";
import { estimateModelUsage } from "../pricing/estimate.server";
import { estimateTokenReservationUsd } from "../quota/reservation-prices.server";
import { releaseUnsentProviderSpend, reserveProviderSpend, settleProbeSpend } from "../quota/reservation.server";
import { isUnbilledResponseRejection, responseInputTokenBudget, responseUsage } from "../usage/response.server";

export const PRIMARY_TEXT_MODEL = "gpt-6.1-terra";
export const TEXT_SERVICE_TIER = "fast";
export const FALLBACK_TEXT_MODEL: string | null = "gpt-6-luna";
export const UNAVAILABLE_MESSAGE = "Roman is currently unavailable";

export type AvailabilityStatus = "available" | "degraded" | "suspended";

let status: AvailabilityStatus = "available";
const refreshIntervalMs = 3_000;
let refreshAt = 0;
let refreshing: Promise<void> | undefined;
let statusWork: Promise<void> = Promise.resolve();
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let storeUnavailable = false;
let probeTimer: ReturnType<typeof setTimeout> | undefined;
let probing = false;
let probeDelayMs = 1_000;
let probeClient: OpenAI | undefined;

function scheduleProbe() {
  if (status === "available" || probeTimer || probing) return;
  probeTimer = setTimeout(() => {
    probeTimer = undefined;
    void probeModels();
  }, probeDelayMs);
  probeTimer.unref?.();
}

async function checkModel(model: string): Promise<boolean> {
  const usageId = randomUUID();
  const maxOutputTokens = 1_024;
  const timeoutMs = 10_000;
  const createdAt = new Date();
  let reserved = false;
  let streamOpened = false;
  try {
    probeClient ??= new OpenAI({ maxRetries: 0, timeout: timeoutMs });
    const healthTool = "report_api_health";
    const request: ResponseCreateParamsStreaming = {
      model,
      service_tier: model === PRIMARY_TEXT_MODEL ? TEXT_SERVICE_TIER : "default",
      reasoning: { effort: "medium" },
      input: "Call report_api_health with ok set to true.",
      tools: [{
        type: "function",
        name: healthTool,
        description: "Report API readiness without performing any action.",
        strict: true,
        parameters: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      }],
      tool_choice: {
        type: "allowed_tools",
        mode: "required",
        tools: [{ type: "function", name: healthTool }],
      },
      parallel_tool_calls: false,
      prompt_cache_key: `roman-api-health-${model}`,
      prompt_cache_options: { mode: "implicit", ttl: "30m" },
      include: ["reasoning.encrypted_content"],
      max_output_tokens: maxOutputTokens,
      store: false,
      stream: true,
    };
    await reserveProviderSpend({
      id: usageId,
      kind: "probe",
      usd: estimateTokenReservationUsd(model, responseInputTokenBudget(request).maxInputTokens, maxOutputTokens, createdAt),
      maxDurationMs: timeoutMs,
    });
    reserved = true;
    const stream = await probeClient.responses.create(request, { signal: AbortSignal.timeout(timeoutMs) });
    streamOpened = true;
    for await (const event of stream) {
      if (event.type === "error") return false;
      if (event.type !== "response.completed" && event.type !== "response.failed" && event.type !== "response.incomplete") continue;
      const reported = responseUsage(usageId, event.type === "response.completed" ? "completed" : "failed", event.response, model);
      const usd = estimateModelUsage({ ...reported, createdAt }).usd;
      await settleProbeSpend(usageId, usd ?? (reported.model === model && reported.inputTokens !== null && reported.outputTokens !== null
        ? estimateTokenReservationUsd(model, reported.inputTokens, reported.outputTokens, createdAt)
        : undefined));
      if (event.type !== "response.completed") return false;
      const calls = event.response.output.filter((item) => item.type === "function_call");
      // Plain text readiness does not prove the advisor's streamed, strict
      // function path works. This synthetic call is validated, never executed.
      return event.response.status === "completed" &&
        event.response.model === model && calls.length === 1 &&
        calls[0].name === healthTool && /^\{\s*"ok"\s*:\s*true\s*\}$/.test(calls[0].arguments.trim());
    }
    return false;
  } catch (error) {
    if (reserved && !streamOpened && isUnbilledResponseRejection(error))
      await releaseUnsentProviderSpend(usageId);
    // Probe failures are represented by the open incident, not a log entry
    // containing a provider error body every few seconds.
    return false;
  }
}

async function probeModels() {
  if (probing || status === "available") return;
  probing = true;
  try {
    const claim = await claimApiProbe();
    if (!claim) {
      probeDelayMs = refreshIntervalMs;
      await initialize(true);
      return;
    }
    let recovery: "healthy" | "fallback" | null = null;
    if (await checkModel(PRIMARY_TEXT_MODEL)) recovery = "healthy";
    else if (claim.kind === "outage" && FALLBACK_TEXT_MODEL && await checkModel(FALLBACK_TEXT_MODEL))
      recovery = "fallback";
    await serializeStatus(async () => {
      const result = await finishApiProbe(claim, recovery);
      applyStatus(result.state);
      probeDelayMs = result.delayMs;
    });
  } catch {
    probeDelayMs = Math.min(30_000, 2 * probeDelayMs);
    markStoreUnavailable();
  } finally {
    probing = false;
    scheduleProbe();
  }
}

function applyStatus(state: ApiAvailability) {
  const next = state === "healthy" ? "available" : state === "fallback" ? "degraded" : "suspended";
  if (status !== next) {
    status = next;
    probeDelayMs = 1_000;
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = undefined;
    }
    console.warn("[Roman] Text advisor availability changed.", { status: next });
  }
  scheduleProbe();
}

function markStoreUnavailable() {
  if (!storeUnavailable) console.error("[Roman] API availability incident store unavailable.");
  storeUnavailable = true;
  applyStatus("outage");
}

function serializeStatus(work: () => Promise<void>) {
  const pending = statusWork.then(work);
  // Later refreshes and transitions must still run if this caller fails.
  statusWork = pending.catch(() => {});
  return pending;
}

function initialize(force = false): Promise<void> {
  if (refreshing) return refreshing;
  if (!force && Date.now() < refreshAt) return statusWork;
  refreshing = serializeStatus(async () => {
    try {
      let saved = await getApiAvailability();
      if (saved === "fallback" && !FALLBACK_TEXT_MODEL)
        saved = await setApiAvailability("outage", "fallback");
      storeUnavailable = false;
      applyStatus(saved);
    } catch {
      markStoreUnavailable();
    }
    refreshAt = Date.now() + refreshIntervalMs;
  }).finally(() => { refreshing = undefined; });
  return refreshing;
}

/** Refresh even on idle hosts so any replica can pick up recovery probes. */
export function startAvailabilityProbes(): void {
  void initialize();
  if (!refreshTimer) {
    refreshTimer = setInterval(() => { void initialize(true); }, refreshIntervalMs);
    refreshTimer.unref?.();
  }
}

export async function getAvailabilityStatus(): Promise<AvailabilityStatus> {
  await initialize();
  return status;
}

export async function textModelForRequest(): Promise<string> {
  await initialize();
  if (status === "suspended")
    throw new ServiceUnavailableError();
  if (status === "degraded") {
    if (!FALLBACK_TEXT_MODEL) throw new ServiceUnavailableError();
    return FALLBACK_TEXT_MODEL;
  }
  return PRIMARY_TEXT_MODEL;
}

export async function assertServiceAvailable(): Promise<void> {
  await textModelForRequest();
}

export function isServiceSuspended(): boolean {
  return status === "suspended";
}

export async function reportPrimaryUnavailable(): Promise<void> {
  await initialize();
  if (status === "available")
    await reportFailure(FALLBACK_TEXT_MODEL ? "fallback" : "outage", "healthy");
  else scheduleProbe();
}

export async function reportFallbackUnavailable(): Promise<void> {
  await initialize();
  // A concurrent successful primary probe already restored the service.
  if (status === "degraded") await reportFailure("outage", "fallback");
}

function reportFailure(state: ApiAvailability, expected: ApiAvailability) {
  return serializeStatus(async () => {
    try {
      const actual = await setApiAvailability(state, expected);
      storeUnavailable = false;
      applyStatus(actual);
    } catch {
      markStoreUnavailable();
    }
  });
}

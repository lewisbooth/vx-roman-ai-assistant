import { ConversationError, QuotaError, prismaRequestErrorCode } from "./errors.server";

type Operation = "chat_start" | "chat_resume" | "gallery_start" | "gallery_resume" | "text_turn" | "voice_start" | "preview";

// Counts describe concurrent HTTP admission attempts in this process. Durable
// receipts remain authoritative for sessions, spend and successful provider work.
const active = new Map<Operation, number>();

function failureReason(error: unknown) {
  if (prismaRequestErrorCode(error)) return "database";
  if (!(error instanceof ConversationError)) return "internal";
  if (error instanceof QuotaError) return error.reason;
  if (error.cause instanceof Error && error.cause.name === "VoiceProviderError")
    return error.status === 429 ? "provider_capacity" : "provider_failure";
  switch (error.status) {
    case 400: return "invalid_request";
    case 401: case 403: return "authorization";
    case 404: return "not_found";
    case 409: return "conflict";
    case 429: return "capacity";
    case 503: return "unavailable";
    default: return "internal";
  }
}

export async function measureAdmission<T>(operation: Operation, shop: string, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const inFlight = (active.get(operation) ?? 0) + 1;
  active.set(operation, inFlight);
  let outcome = "admitted";
  let reason: string | undefined;
  try {
    return await run();
  } catch (error) {
    outcome = error instanceof ConversationError && error.status < 500 ? "refused" : "failed";
    reason = failureReason(error);
    throw error;
  } finally {
    active.set(operation, (active.get(operation) ?? 1) - 1);
    console.info("[Roman] Admission.", JSON.stringify({
      operation, shop, outcome, reason, elapsedMs: Date.now() - started, inFlight,
      instance: process.env.WEBSITE_INSTANCE_ID || process.env.HOSTNAME || String(process.pid),
      release: process.env.ROMAN_RELEASE_ID || null,
      environment: process.env.WEBSITE_SLOT_NAME || process.env.NODE_ENV,
    }));
  }
}

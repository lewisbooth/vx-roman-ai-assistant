import { GALLERY_UPLOAD_BUSY_CODE } from "../../shared/visualizations";

export function prismaRequestErrorCode(error: unknown): string | undefined {
  if (
    error && typeof error === "object" &&
    "name" in error && error.name === "PrismaClientKnownRequestError" &&
    "code" in error && typeof error.code === "string" && /^P\d{4}$/.test(error.code)
  ) return error.code;
  return undefined;
}

/** SQL Server aborts the deadlock victim's transaction. Do not retry an ambiguous timeout. */
export function prismaWriteConflictCode(error: unknown): "P2034" | "P2010" | undefined {
  const code = prismaRequestErrorCode(error);
  if (code === "P2034") return code;
  if (
    code === "P2010" && error && typeof error === "object" && "meta" in error &&
    error.meta && typeof error.meta === "object" && "code" in error.meta &&
    (error.meta.code === "1205" || error.meta.code === 1205)
  ) return code;
  return undefined;
}

export class ConversationError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ConversationError";
  }
}

export class ServiceUnavailableError extends ConversationError {
  constructor() {
    super(503, "Roman is currently unavailable");
    this.name = "ServiceUnavailableError";
  }
}

export class UnlinkedShopperError extends ConversationError {
  constructor() {
    super(410, "Please start a new chat to continue with Roman.");
  }
}

export class ClosedGalleryError extends ConversationError {
  readonly code = "gallery_closed";

  constructor() {
    super(410, "This Gallery was closed.");
    this.name = "ClosedGalleryError";
  }
}

export class GalleryUploadBusyError extends ConversationError {
  readonly code = GALLERY_UPLOAD_BUSY_CODE;

  constructor() {
    super(429, "The gallery is busy. Please try again in a moment.");
    this.name = "GalleryUploadBusyError";
  }
}

type QuotaReason = "hourly_sessions" | "soft_spend" | "hard_spend" | "session_spend";

export class QuotaError extends ConversationError {
  readonly code: "session_rate_limit" | "service_spend_limit" | "session_spend_limit";

  constructor(readonly reason: QuotaReason) {
    super(429, reason === "session_spend"
      ? "Please come back later to continue using Roman."
      : "Roman is busy. Please try again later.");
    this.name = "QuotaError";
    if (reason === "hourly_sessions") this.code = "session_rate_limit";
    else if (reason === "session_spend") this.code = "session_spend_limit";
    else this.code = "service_spend_limit";
  }
}

export class StaleMeasurementGuideError extends ConversationError {
  constructor(public readonly reason: "product_visit_changed" | "guide_unavailable", message: string) {
    super(400, message);
    this.name = "StaleMeasurementGuideError";
  }
}

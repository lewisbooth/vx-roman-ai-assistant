export function prismaRequestErrorCode(error: unknown): string | undefined {
  if (
    error && typeof error === "object" &&
    "name" in error && error.name === "PrismaClientKnownRequestError" &&
    "code" in error && typeof error.code === "string" && /^P\d{4}$/.test(error.code)
  ) return error.code;
  return undefined;
}

/** Prisma wraps SQLite's raw-statement SQLITE_BUSY (5) in P2010. */
export function prismaSqliteBusyCode(error: unknown): "P1008" | "P2010" | undefined {
  const code = prismaRequestErrorCode(error);
  if (code === "P1008") return code;
  if (
    code === "P2010" && error && typeof error === "object" && "meta" in error &&
    error.meta && typeof error.meta === "object" && "code" in error.meta &&
    (error.meta.code === "5" || error.meta.code === 5)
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

export class StaleMeasurementGuideError extends ConversationError {
  constructor(public readonly reason: "product_visit_changed" | "guide_unavailable", message: string) {
    super(400, message);
    this.name = "StaleMeasurementGuideError";
  }
}

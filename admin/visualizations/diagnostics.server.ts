import { ConversationError, prismaRequestErrorCode } from "../conversations/errors.server";
import { SqlResourceLockError } from "../sql-lock.server";

/** Native messages can contain photo paths, URLs, or SQL inputs. */
export function safeMediaFailure(error: unknown) {
  if (error instanceof SqlResourceLockError) {
    const { lockClass, lockResult, lockElapsedMs } = error;
    return { code: "sql_app_lock", lockClass, lockResult, lockElapsedMs };
  }
  const prismaCode = prismaRequestErrorCode(error);
  if (prismaCode) {
    const meta = prismaCode === "P2010" && error && typeof error === "object" && "meta" in error
      ? error.meta : undefined;
    const nativeCode = meta && typeof meta === "object" && "code" in meta ? meta.code : undefined;
    const sqlCode = typeof nativeCode === "number" || typeof nativeCode === "string" ? String(nativeCode) : "";
    return { code: prismaCode, ...(/^(1205|1222|2601|2627)$/.test(sqlCode) && { sqlCode }) };
  }
  if (error instanceof ConversationError) return { code: "request_refused", status: error.status };
  const nativeCode = error instanceof Error && "code" in error ? error.code : undefined;
  return { code: typeof nativeCode === "string" && /^(ENOENT|EACCES|ENOSPC|EIO)$/.test(nativeCode)
    ? nativeCode : "unexpected_error" };
}

export function mediaStageProgress(initialStage: string) {
  const started = performance.now();
  let stage = initialStage;
  let stageStarted = started;
  return {
    enter(next: string) {
      stage = next;
      stageStarted = performance.now();
    },
    snapshot() {
      const now = performance.now();
      return {
        stage, elapsedMs: Math.round(now - started), stageElapsedMs: Math.round(now - stageStarted),
      };
    },
  };
}

export function mediaRequestDiagnostics(operation: "gallery_upload" | "preview_admission", requestId: string) {
  const progress = mediaStageProgress("request_lookup");
  const report = (error: unknown) => {
    if (error instanceof ConversationError && error.status < 500) return;
    console.warn("[Roman] Media request encountered an error.", {
      operation, requestId, ...progress.snapshot(), ...safeMediaFailure(error),
    });
  };
  return {
    enter: progress.enter,
    report,
    rethrow(error: unknown): never {
      report(error);
      throw error;
    },
  };
}

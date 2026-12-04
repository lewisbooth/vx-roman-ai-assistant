import { estimateModelUsage } from "../pricing/estimate.server";
import { estimateTokenReservationUsd, tokenChargeCeilingUsd } from "../quota/reservation-prices.server";
import { recordModelUsage, recordReplyModelUsage } from "./repository.server";
import type { ModelRequestBudget, ModelUsageReceipt, ModelUsageUpdate } from "./contracts";

type SpendWrite = <T>(
  operation: "textSpendSettlement" | "modelUsageLate",
  write: () => Promise<T>,
) => Promise<T>;

/** Track physical attempts in memory and post the reply's total once. */
export function createReplyUsageRecorder(
  { id, conversationId, sessionId, signal }: {
    id: string;
    conversationId: string;
    sessionId: string;
    signal: AbortSignal;
  },
  write: SpendWrite,
) {
  const attempts = new Map<string, {
    usd: number | null;
    requestedModel: string;
    budget: ModelRequestBudget;
    receipt: ModelUsageReceipt;
  }>();
  let closed = false;
  let settlement: Promise<{ quotaUsd: number; estimatedAttempts: number }> | undefined;

  return {
    prepare(usage: ModelUsageUpdate, budget: ModelRequestBudget) {
      signal.throwIfAborted();
      if (closed) throw new Error("The reply usage recorder has closed.");
      if (attempts.has(usage.id)) throw new Error("The model attempt is already registered.");
      const startedAt = new Date();
      attempts.set(usage.id, {
        usd: null, requestedModel: usage.model, budget,
        receipt: { usage, createdAt: startedAt, completedAt: null },
      });
    },

    observe(usage: ModelUsageUpdate, noCharge: boolean) {
      const attempt = attempts.get(usage.id);
      if (!attempt || attempt.receipt.completedAt) return;
      const createdAt = attempt.receipt.createdAt;
      attempt.receipt = { usage, createdAt, completedAt: new Date() };
      // A PDF request cancelled by its shopper can resolve after the owning
      // reply has closed. Its physical receipt may still refine "unavailable".
      if (settlement) {
        if (usage.inputTokens === null && usage.outputTokens === null && usage.totalTokens === null) return;
        return settlement.catch(() => {}).then(() => write("modelUsageLate", () =>
          recordModelUsage(conversationId, id, usage, { createdAt, settleUnavailable: true })));
      }
      const priced = noCharge ? 0 : estimateModelUsage({ ...usage, createdAt }).usd ??
        (usage.inputTokens !== null && usage.outputTokens !== null
          ? tokenChargeCeilingUsd(usage.model, usage.inputTokens, usage.outputTokens, createdAt)
          : null);
      attempt.usd = priced;
    },

    async close() {
      if (settlement) return settlement;
      closed = true;
      if (!attempts.size) return;
      // Unresolved calls may have dispatched. Include their bounded estimates
      // in quota only. Late physical receipts remain independently recordable.
      const estimates = [...attempts.values()];
      const quotaUsd = Number(estimates.reduce((total, attempt) => total + (attempt.usd ??
        estimateTokenReservationUsd(attempt.requestedModel, attempt.budget.maxInputTokens,
          attempt.budget.maxOutputTokens, attempt.receipt.createdAt)), 0).toFixed(9));
      const completedAt = new Date();
      const receipts = estimates.map(({ receipt }) => receipt.completedAt ? receipt : {
        ...receipt, usage: { ...receipt.usage, status: "unavailable" as const }, completedAt,
      });
      settlement = (async () => {
        await write("textSpendSettlement", () => recordReplyModelUsage(conversationId, id, sessionId, receipts, quotaUsd));
        return { quotaUsd, estimatedAttempts: estimates.filter(attempt => attempt.usd === null).length };
      })();
      return settlement;
    },
  };
}

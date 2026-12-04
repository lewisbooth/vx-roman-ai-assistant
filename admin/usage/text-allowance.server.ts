import { estimateModelUsage } from "../pricing/estimate.server";
import { estimateTokenReservationUsd, tokenChargeCeilingUsd } from "../quota/reservation-prices.server";
import { createTextSpendGuard } from "../quota/text-spend.server";
import { recordModelUsage, recordReplyModelUsage } from "./repository.server";
import type { ModelRequestBudget, ModelUsageReceipt, ModelUsageUpdate } from "./contracts";

type SpendWrite = <T>(
  operation: "textSpendSettlement" | "modelUsageLate",
  write: () => Promise<T>,
) => Promise<T>;

/** Track physical attempts in memory and post the reply's total once. */
export function createTextSpendAllowance(
  { id, conversationId, sessionId, sessionUsd, sessionSpendReadAt, signal }: {
    id: string;
    conversationId: string;
    sessionId: string;
    sessionUsd: number;
    sessionSpendReadAt: number;
    signal: AbortSignal;
  },
  write: SpendWrite,
) {
  const attempts = new Map<string, { usd: number; projectedUsd: number; estimated: boolean; receipt: ModelUsageReceipt }>();
  const totalUsd = (field: "usd" | "projectedUsd") => [...attempts.values()].reduce((total, attempt) => total + attempt[field], 0);
  const guard = createTextSpendGuard({ id, sessionId, sessionUsd, sessionSpendReadAt });
  let closed = false;
  let settlement: Promise<{ quotaUsd: number; estimatedAttempts: number }> | undefined;

  return {
    prepare(usage: ModelUsageUpdate, budget: ModelRequestBudget) {
      signal.throwIfAborted();
      if (closed) throw new Error("The reply allowance has closed.");
      const startedAt = new Date();
      const usd = estimateTokenReservationUsd(usage.model, budget.maxInputTokens, budget.maxOutputTokens, startedAt);
      const projectedUsd = budget.estimatedInputTokens === undefined ? usd
        : estimateTokenReservationUsd(usage.model, budget.estimatedInputTokens, budget.maxOutputTokens, startedAt);
      // There is no await between checking and registering this attempt, so
      // concurrent guide calls also account for one another's projected costs.
      guard.check(Number((totalUsd("projectedUsd") + projectedUsd).toFixed(9)));
      attempts.set(usage.id, {
        usd, projectedUsd, estimated: true, receipt: { usage, createdAt: startedAt, completedAt: null },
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
      if (priced !== null) {
        attempt.usd = priced;
        attempt.estimated = false;
      }
      attempt.projectedUsd = attempt.usd;
    },

    async close() {
      if (settlement) return settlement;
      closed = true;
      if (!attempts.size) return;
      // Unresolved calls may have dispatched. Include their bounded estimates
      // in quota only. Late physical receipts remain independently recordable.
      const quotaUsd = Number(totalUsd("usd").toFixed(9));
      const estimates = [...attempts.values()];
      const completedAt = new Date();
      const receipts = estimates.map(({ receipt }) => receipt.completedAt ? receipt : {
        ...receipt, usage: { ...receipt.usage, status: "unavailable" as const }, completedAt,
      });
      settlement = (async () => {
        try {
          await write("textSpendSettlement", () => recordReplyModelUsage(conversationId, id, sessionId, receipts, quotaUsd));
        } catch (error) {
          guard.unconfirmed(quotaUsd);
          throw error;
        }
        guard.committed(quotaUsd);
        return { quotaUsd, estimatedAttempts: estimates.filter(attempt => attempt.estimated).length };
      })();
      return settlement;
    },
  };
}

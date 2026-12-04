import { QuotaError } from "../conversations/errors.server";
import { estimateModelUsage } from "../pricing/estimate.server";
import { reserveTextSpend } from "../quota/reservation.server";
import { estimateTokenReservationUsd, tokenChargeCeilingUsd } from "../quota/reservation-prices.server";
import { recordModelUsage, recordReplyModelUsage } from "./repository.server";
import type { ModelRequestBudget, ModelUsageReceipt, ModelUsageUpdate } from "./contracts";

// Leave room for ordinary tool follow-ups without blocking small requests
// near a cap. SQL grants the cushion only when it fits.
const allowanceCushionUsd = 0.25;

type SpendWrite = <T>(
  operation: "textSpendAdmission" | "textSpendSettlement" | "modelUsageLate",
  write: () => Promise<T>,
) => Promise<T>;

/** One quota allowance per advisor reply. Physical receipts remain independent. */
export function createTextSpendAllowance(
  { id, conversationId, maxDurationMs, signal }: {
    id: string;
    conversationId: string;
    maxDurationMs: number;
    signal: AbortSignal;
  },
  write: SpendWrite,
) {
  const attempts = new Map<string, { usd: number; estimated: boolean; receipt: ModelUsageReceipt }>();
  const projectedUsd = () => [...attempts.values()].reduce((total, attempt) => total + attempt.usd, 0);
  let reservedUsd = 0;
  let needsSettlement = false;
  let closed = false;
  let preparations = Promise.resolve();
  let settlement: Promise<void> | undefined;

  return {
    prepare(usage: ModelUsageUpdate, budget: ModelRequestBudget) {
      // Guide reads can prepare multiple calls concurrently. Only serialize
      // their allowance checks, never provider requests.
      const prepared = preparations.then(async () => {
        signal.throwIfAborted();
        if (closed) throw new Error("The reply allowance has closed.");
        const startedAt = new Date();
        const usd = estimateTokenReservationUsd(usage.model, budget.maxInputTokens, budget.maxOutputTokens, startedAt);
        const requiredUsd = Number((projectedUsd() + usd).toFixed(9));
        if (requiredUsd > reservedUsd) {
          const hadReservation = needsSettlement;
          // If SQL commits but fails to acknowledge, this callback still
          // won't dispatch, and close can settle the same durable ID.
          needsSettlement = true;
          try {
            reservedUsd = await write("textSpendAdmission", () => reserveTextSpend({
              id, conversationId, maxDurationMs, usd: requiredUsd,
              preferredUsd: requiredUsd + allowanceCushionUsd,
            }));
          } catch (error) {
            if (error instanceof QuotaError) needsSettlement = hadReservation;
            throw error;
          }
        }
        signal.throwIfAborted();
        attempts.set(usage.id, {
          usd, estimated: true, receipt: { usage, createdAt: startedAt, completedAt: null },
        });
      });
      preparations = prepared.then(() => {}, () => {});
      return prepared;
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
    },

    async close() {
      closed = true;
      await preparations;
      if (!needsSettlement) return;
      // Unresolved calls may have dispatched. Include their bounded estimates
      // in quota only. Late physical receipts remain independently recordable.
      const quotaUsd = Number(projectedUsd().toFixed(9));
      const estimates = [...attempts.values()];
      const completedAt = new Date();
      const receipts = estimates.map(({ receipt }) => receipt.completedAt ? receipt : {
        ...receipt, usage: { ...receipt.usage, status: "unavailable" as const }, completedAt,
      });
      settlement = write("textSpendSettlement", () => recordReplyModelUsage(conversationId, id, receipts, quotaUsd));
      await settlement;
      return { quotaUsd, estimatedAttempts: estimates.filter(attempt => attempt.estimated).length };
    },
  };
}

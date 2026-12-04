import { ServiceUnavailableError } from "../conversations/errors.server";
import { MODEL_PRICES } from "../pricing/rates.server";

/** Price the full authorized request at the highest active token rates. */
export function estimateTokenReservationUsd(
  model: string, maxInputTokens: number, maxOutputTokens: number, at = new Date(),
) {
  const usd = tokenChargeCeilingUsd(model, maxInputTokens, maxOutputTokens, at);
  if (usd === null) throw new ServiceUnavailableError();
  return usd;
}

/** Upper-bound a real token receipt when its cache breakdown is incomplete. */
export function tokenChargeCeilingUsd(
  model: string, inputTokens: number, outputTokens: number, at: Date,
): number | null {
  if (![inputTokens, outputTokens].every(count => Number.isSafeInteger(count) && count >= 0))
    return null;
  const rates = MODEL_PRICES.flatMap(price => {
    if (price.kind !== "tokens" || price.model !== model ||
        Date.parse(price.effectiveFrom) > at.getTime() ||
        (price.effectiveTo && Date.parse(price.effectiveTo) <= at.getTime())) return [];
    return price.longContext && inputTokens > price.longContext.aboveInputTokens
      ? [price.prices, price.longContext.prices] : [price.prices];
  });
  if (!rates.length) return null;
  const inputRate = Math.max(...rates.map(rate => Math.max(
    rate.inputPerMillion, rate.cachedInputPerMillion, rate.cacheWriteInputPerMillion,
  )));
  const outputRate = Math.max(...rates.map(rate => rate.outputPerMillion));
  return (inputTokens * inputRate + outputTokens * outputRate) / 1_000_000;
}

const MIN_DWELL_MS = 4_500;
const MAX_DWELL_MS = 7_000;

export const CART_NOTICE_OBSERVATION_MS = MAX_DWELL_MS + 450;

export function cartNoticeStatus(observation) {
  if (!observation?.appearedUtc || !observation?.dismissedUtc) return "BLOCKED";
  const { durationMs } = observation;
  return durationMs >= MIN_DWELL_MS && durationMs <= MAX_DWELL_MS ? "PASS" : "FAIL";
}

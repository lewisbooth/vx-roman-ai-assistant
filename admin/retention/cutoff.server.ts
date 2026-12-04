const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const retentionSetting = process.env.ROMAN_CUSTOMER_CONTENT_RETENTION_DAYS?.trim() ?? "90";
const retentionDays = Number(retentionSetting);
const retentionDuration = retentionDays * MILLISECONDS_PER_DAY;
const earliestSqlDate = Date.parse("0001-01-01T00:00:00.000Z");

if (!/^\d+$/.test(retentionSetting) || !Number.isSafeInteger(retentionDays) || retentionDays < 1 ||
    Date.now() - retentionDuration < earliestSqlDate) {
  throw new Error("ROMAN_CUSTOMER_CONTENT_RETENTION_DAYS must be a positive whole number of days within the SQL date range.");
}

export function customerContentCutoff(now = new Date()) {
  return new Date(now.getTime() - retentionDuration);
}

export function customerContentExpiresAt(createdAt: Date) {
  return new Date(createdAt.getTime() + retentionDuration);
}

export function unexpiredMedia(cutoff = customerContentCutoff()) {
  return { createdAt: { gt: cutoff } };
}

export function unexpiredPreview(cutoff = customerContentCutoff()) {
  const source = unexpiredMedia(cutoff);
  return { ...source, window: source };
}

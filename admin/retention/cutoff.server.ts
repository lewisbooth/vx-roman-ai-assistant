export const CUSTOMER_CONTENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export function customerContentCutoff(now = new Date()) {
  return new Date(now.getTime() - CUSTOMER_CONTENT_RETENTION_MS);
}

export function unexpiredMedia(cutoff = customerContentCutoff()) {
  return { createdAt: { gt: cutoff } };
}

export function unexpiredPreview(cutoff = customerContentCutoff()) {
  const source = unexpiredMedia(cutoff);
  return { ...source, window: source };
}

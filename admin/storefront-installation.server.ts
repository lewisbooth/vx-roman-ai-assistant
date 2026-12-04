// Shopify's app proxy uses the offline installation keyed by permanent shop.
export const OFFLINE_SESSION_ID_PREFIX = "offline_";

export function hasStorefrontAccess(
  hasAccessToken: boolean | null,
  scope: string | null | undefined,
): boolean {
  return Boolean(hasAccessToken && scope?.split(",").some((entry) => entry.trim() === "write_app_proxy"));
}

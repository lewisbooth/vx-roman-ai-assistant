const productPathPattern = /^\/products\/[a-z0-9][a-z0-9-]*$/;

export const productPathSchema = {
  type: "string",
  pattern: productPathPattern.source,
  maxLength: 255,
} as const;

export function parseProductPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 255 ||
    !productPathPattern.test(value)
  )
    throw new Error("Use a canonical /products/handle path.");
  return value;
}

/** Canonical identity from a storefront page path, including localized and collection URLs. */
export function productPagePath(path: string): string | undefined {
  const match =
    /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?(?:\/collections\/[^/]+)?\/products\/([a-z0-9][a-z0-9-]*)\/?$/i.exec(
      path,
    );
  if (!match) return;
  try {
    return parseProductPath(`/products/${match[1]}`);
  } catch {
    return;
  }
}

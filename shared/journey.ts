import { productPagePath } from "./product-path";

const storefrontHandle = /^[a-z0-9][a-z0-9-]{0,244}$/;
const localeSegment = /^[a-z]{2}(?:-[a-z]{2})?$/i;

/** Retain native public storefront paths without collecting theme-rendered titles. */
export function storefrontPageObservation(path: string): { path: string; title: string } | undefined {
  if (path.length > 1024 || !path.startsWith("/") || path.includes("//") || /[^a-z0-9/-]/i.test(path))
    return;

  const segments = path.split("/").slice(1);
  if (segments.at(-1) === "") segments.pop();
  if (localeSegment.test(segments[0] ?? "")) segments.shift();
  const [section, collection] = segments;
  if (!segments.length) return { path, title: "Home" };
  if (segments.length === 1 && section === "cart") return { path, title: "Cart" };
  if (segments.length === 1 && section === "search") return { path, title: "Search" };

  if (section === "collections" && !storefrontHandle.test(collection ?? "")) return;
  const product = productPagePath(path);
  const handle = product?.slice("/products/".length) ??
    (section === "collections" && segments.length === 2 ? collection : undefined);
  if (!handle || !storefrontHandle.test(handle)) return;
  const title = handle.replace(/-+/g, " ").trim();
  return { path, title: (title.charAt(0).toUpperCase() + title.slice(1)).slice(0, 200) };
}

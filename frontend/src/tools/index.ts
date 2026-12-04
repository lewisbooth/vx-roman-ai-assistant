import { parseCheckoutCall } from "../../../shared/checkout";
import { parseCartCall } from "../../../shared/cart-tools";
import { openCheckout } from "./checkout";
import type { StorefrontNavigation } from "../navigation/shared";
import { selectStore } from "../navigation/themes";
import { cartPagePath, getCart } from "./cart";
import {
  clearCart,
  removeFromCart,
  setCartQuantity,
  type CartActionResult,
  type ConfirmClearCart,
} from "./cart-actions";
import { getProduct, lookupCatalog, searchProducts } from "./catalog";
import { isCatalogTool, parseCatalogCall } from "../../../shared/catalog-tools";
import { addConfiguredProduct } from "./product";
import { addProductSample } from "./product-sample";
import { createProductConfigurationTools } from "./product-configuration";
import { parseProductConfigurationCall } from "../../../shared/product-configuration";
import { getProductGuides } from "./product-guides";
import { discoverGuides } from "./guide-library";
import { getStoreSupport } from "./store-support";
import { parseGuideLibraryCall } from "../../../shared/guide-library";
import { parseStoreSupportCall } from "../../../shared/store-support";
import { parseProductGuidesCall } from "../../../shared/product-guides";
import {
  parseViewCall,
  type AssistantView,
} from "../../../shared/assistant-view";
import {
  parseMeasurementCall,
  type MeasurementToolResult,
} from "../../../shared/measurements";

export type MeasurementAccess = (
  name: "set_measurements" | "get_measurements",
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<MeasurementToolResult>;

function argumentsObject(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !keys.includes(key))
  )
    throw new Error(
      `Expected an object containing only: ${keys.join(", ") || "no arguments"}.`,
    );
  return input as Record<string, unknown>;
}

function textArgument(
  input: Record<string, unknown>,
  key: string,
  maxLength = 500,
): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim() || value.length > maxLength)
    throw new Error(
      `${key} must be a non-empty string of at most ${maxLength} characters.`,
    );
  return value.trim();
}

export function createAssistantTools(
  host: HTMLElement,
  navigation: StorefrontNavigation,
  accessMeasurements?: MeasurementAccess,
  showView?: (view: AssistantView) => Promise<void>,
  confirmClearCart?: ConfirmClearCart,
) {
  let active: AbortController | undefined;
  let disposed = false;
  const productConfiguration = createProductConfigurationTools();

  function productPath() {
    const path = new URL(navigation.getSnapshot().url).pathname;
    const match =
      /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?(?:\/collections\/[^/]+)?\/products\/([^/]+)\/?$/i.exec(
        path,
      );
    if (!match) throw new Error("Open a product before using this tool.");
    return `/products/${match[1]}`;
  }

  return {
    async execute(
      name: string,
      input: unknown,
      signal?: AbortSignal,
      options?: { navigationSource?: "model"; currentProduct?: true; cartHandoffProduct?: string; sampleReturnFrom?: string },
    ): Promise<unknown> {
      if (disposed) throw new Error("Roman tools have been disposed.");
      signal?.throwIfAborted();
      if (active) throw new Error("Another tool is still running.");
      if (!selectStore(host.dataset.shop))
        throw new Error("Roman tools are not configured for this storefront.");
      const request = new AbortController();
      active = request;
      const abort = () => request.abort(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      // Cart preparation and native changes share one deadline and executor slot.
      const cartChange = [
        "remove_from_cart", "set_cart_quantity", "clear_cart",
      ].includes(name);
      const timer =
        name === "navigate" || name === "search_products"
          ? undefined
          : window.setTimeout(
              () =>
                request.abort(
                  new Error(
                    "The tool timed out. Check the storefront before retrying a cart action.",
                  ),
                ),
              cartChange ? 35000 : 20000,
            );
      async function runCartAction(action: () => Promise<CartActionResult>) {
        const initialUrl = window.location.href;
        const result = await action();
        // This outcome guarantees no submission. Never replay a partial,
        // handed-off, timed-out or failed mutation after navigation.
        if (result.status !== "needs_cart_page") return result;
        request.signal.throwIfAborted();
        if (window.location.href !== initialUrl || navigation.getSnapshot().pending) {
          if (name === "remove_from_cart")
            console.warn("[Roman] Native cart preparation unavailable.", { reason: "storefront_changed" });
          return { ...result, message: "The storefront changed before cart preparation. No cart change was submitted." };
        }
        const path = cartPagePath();
        const outcome = await navigation.navigate(path, request.signal, {
          source: "model",
        });
        request.signal.throwIfAborted();
        const page = navigation.getSnapshot();
        const loadedUrl = new URL(page.url);
        const destination = new URL(path, window.location.origin);
        // The navigation owner may retain the current theme-preview query.
        if (
          outcome !== "navigated" || page.pending || page.error ||
          loadedUrl.origin !== destination.origin ||
          loadedUrl.pathname !== destination.pathname ||
          window.location.href !== page.url
        ) {
          if (name === "remove_from_cart")
            console.warn("[Roman] Native cart preparation unavailable.", {
              reason: outcome === "navigated" ? "cart_page_not_ready" : outcome,
            });
          return {
            ...result,
            message: "Roman could not prepare the storefront cart controls. No cart change was submitted.",
          };
        }
        // Native owners reread the cart and revalidate exact keys before writing.
        return action();
      }
      try {
        const result = await (async () => {
          const catalogTool = isCatalogTool(name);
          if (
            (catalogTool ||
              [
                "get_product_guides",
                "discover_guides",
                "get_store_support",
                "get_cart",
                "add_to_cart",
                "add_sample_to_cart",
                "get_product_configuration",
                "configure_product",
                "remove_from_cart",
                "set_cart_quantity",
                "clear_cart",
              ].includes(name)) &&
            ["localhost", "127.0.0.1", "[::1]"].includes(
              window.location.hostname,
            )
          )
            throw new Error(
              "Live Shopify tools run on the installed storefront. The local preview has no Shopify session.",
            );
          if (catalogTool) {
            const call = parseCatalogCall(name, input);
            const context = {
              country: host.dataset.shopifyCountry,
              language: host.dataset.shopifyLanguage,
            };
            switch (call.name) {
              case "search_products":
                return searchProducts(
                  call.arguments.queries,
                  request.signal,
                  context,
                );
              case "get_product":
                return getProduct(call.arguments.id, request.signal, context);
              case "lookup_catalog":
                return lookupCatalog(
                  call.arguments.ids,
                  request.signal,
                  context,
                );
            }
          }
          switch (name) {
            case "open_checkout": {
              parseCheckoutCall(input);
              if (!showView)
                throw new Error("Roman's Cart view is unavailable.");
              return openCheckout(request.signal, () => showView("cart"));
            }
            case "show_view": {
              const { view } = parseViewCall(input);
              if (!showView)
                throw new Error("Roman's view navigation is unavailable.");
              await showView(view);
              return { status: "shown", view };
            }
            case "discover_guides": {
              const call = parseGuideLibraryCall(input);
              return discoverGuides(call.library, request.signal);
            }
            case "get_store_support":
              parseStoreSupportCall(input);
              return getStoreSupport(request.signal);
            case "get_product_guides": {
              const args = argumentsObject(input, ["productPath"]);
              const call = parseProductGuidesCall({
                productPath: args.productPath ?? productPath(),
              });
              if (navigation.getSnapshot().pending)
                throw new Error(
                  "Wait for storefront navigation to finish before reading product guides.",
                );
              const guides = await getProductGuides(
                call.productPath,
                request.signal,
              );
              // Both DOM reads share this operation's guard and cancellation.
              // No second executor admission or PDF fetch is needed.
              const configuration =
                productConfiguration.getProductConfiguration(
                  call.productPath,
                  request.signal,
                );
              request.signal.throwIfAborted();
              return { ...guides, configuration };
            }
            case "get_cart":
              argumentsObject(input, []);
              return getCart(request.signal);
            case "add_to_cart": {
              const args = argumentsObject(input, ["quantity"]);
              const call = parseCartCall(name, {
                ...args,
                productPath: productPath(),
              });
              if (navigation.getSnapshot().pending)
                throw new Error(
                  "Wait for storefront navigation to finish before adding a product.",
                );
              return addConfiguredProduct(
                request.signal,
                call.arguments.quantity as number,
              );
            }
            case "add_sample_to_cart": {
              const args = argumentsObject(input, ["productPath"]);
              if (navigation.getSnapshot().pending)
                throw new Error(
                  "Wait for storefront navigation to finish before adding a sample.",
                );
              return addProductSample(
                args.productPath === undefined
                  ? productPath()
                  : textArgument(args, "productPath", 2048),
                request.signal,
              );
            }
            case "get_product_configuration":
            case "configure_product": {
              const args = argumentsObject(
                input,
                name === "get_product_configuration"
                  ? ["productPath"]
                  : ["productPath", "configurationId", "controlId", "optionId"],
              );
              const call = parseProductConfigurationCall(name, {
                ...args,
                productPath: args.productPath ?? productPath(),
              });
              if (navigation.getSnapshot().pending)
                throw new Error(
                  "Wait for storefront navigation to finish before using product controls.",
                );
              return call.name === "get_product_configuration"
                ? productConfiguration.getProductConfiguration(
                    call.arguments.productPath,
                    request.signal,
                  )
                : productConfiguration.configureProduct(
                    call.arguments,
                    request.signal,
                  );
            }
            case "remove_from_cart": {
              const call = parseCartCall(name, input);
              if (navigation.getSnapshot().pending)
                throw new Error(
                  "Wait for storefront navigation to finish before changing the cart.",
                );
              return runCartAction(() =>
                removeFromCart(call.arguments.lineKeys as string[], request.signal, confirmClearCart),
              );
            }
            case "set_cart_quantity": {
              const args = argumentsObject(input, ["lineKey", "quantity"]);
              const lineKey = textArgument(args, "lineKey");
              if (
                typeof args.quantity !== "number" ||
                !Number.isSafeInteger(args.quantity) ||
                args.quantity < 1
              )
                throw new Error(
                  "Provide a positive whole-number quantity. Use remove_from_cart to remove an item.",
                );
              if (navigation.getSnapshot().pending)
                throw new Error(
                  "Wait for storefront navigation to finish before changing the cart.",
                );
              const quantity = args.quantity;
              return runCartAction(() =>
                setCartQuantity(lineKey, quantity, request.signal),
              );
            }
            case "clear_cart":
              argumentsObject(input, []);
              if (navigation.getSnapshot().pending)
                throw new Error(
                  "Wait for storefront navigation to finish before changing the cart.",
                );
              return runCartAction(() => clearCart(request.signal, confirmClearCart));
            case "set_measurements": {
              const args = argumentsObject(input, [
                "width",
                "height",
                "unit",
                "kind",
                "mount",
              ]);
              const { width, height, unit } = args;
              if (
                typeof width !== "number" ||
                !Number.isFinite(width) ||
                width <= 0 ||
                typeof height !== "number" ||
                !Number.isFinite(height) ||
                height <= 0 ||
                (unit !== "mm" && unit !== "cm" && unit !== "in")
              )
                throw new Error(
                  "Provide positive numeric width and height and a unit of mm, cm or in.",
                );
              const path = productPath();
              const call = parseMeasurementCall(name, {
                productPath: path,
                width,
                height,
                unit,
                kind: args.kind ?? "window",
                mount: args.mount ?? "unknown",
              });
              if (!accessMeasurements)
                throw new Error(
                  "Measurement storage requires a Roman conversation connection.",
                );
              return accessMeasurements(name, call.arguments, request.signal);
            }
            case "get_measurements": {
              argumentsObject(input, []);
              const path = productPath();
              const call = parseMeasurementCall(name, { productPath: path });
              if (!accessMeasurements)
                throw new Error(
                  "Measurement storage requires a Roman conversation connection.",
                );
              return accessMeasurements(name, call.arguments, request.signal);
            }
            case "navigate": {
              const args = argumentsObject(input, ["path"]);
              const path = textArgument(args, "path", 2048);
              const status = await navigation.navigate(
                path,
                request.signal,
                options?.navigationSource === "model"
                  ? {
                      source: "model",
                      currentProduct: options.currentProduct,
                      cartHandoffProduct: options.cartHandoffProduct,
                      sampleReturnFrom: options.sampleReturnFrom,
                    }
                  : undefined,
              );
              if (typeof status === "object") return status;
              const state = navigation.getSnapshot();
              if (state.error) throw new Error(state.error);
              return { status, url: state.url, pending: state.pending };
            }
            default:
              throw new Error(`Unknown Roman tool: ${name}.`);
          }
        })();
        // A theme request already submitted cannot be undone by aborting Roman.
        // Preserve that explicit outcome; reads and pre-submission work abort.
        const handedOff =
          [
            "add_to_cart",
            "add_sample_to_cart",
            "remove_from_cart",
            "set_cart_quantity",
            "clear_cart",
          ].includes(name) &&
          result !== null &&
          typeof result === "object" &&
          "status" in result &&
          result.status === "handed_off";
        if (!handedOff) request.signal.throwIfAborted();
        return result;
      } catch (error) {
        throw request.signal.aborted ? request.signal.reason : error;
      } finally {
        signal?.removeEventListener("abort", abort);
        window.clearTimeout(timer);
        if (active === request) active = undefined;
      }
    },
    dispose() {
      disposed = true;
      active?.abort(new DOMException("Roman was removed.", "AbortError"));
      productConfiguration.dispose();
    },
  };
}

export type AssistantTools = ReturnType<typeof createAssistantTools>;

import {
  parseCheckoutCall,
  parseCheckoutResult,
  type CheckoutResult,
} from "../../shared/checkout";
import {
  assertCatalogQueryProvenance,
  isCatalogQueryError,
  isCatalogRetryAfterSeconds,
  parseCatalogResult,
  type CatalogQueryError,
  type CatalogResult,
} from "../../shared/catalog";
import { isCatalogTool, parseCatalogCall } from "../../shared/catalog-tools";
import {
  parseViewCall,
  parseViewResult,
  type ViewResult,
} from "../../shared/assistant-view";
import {
  parseNavigationCommand,
  parseNavigationResult,
  type NavigationResult,
} from "../../shared/navigation-tool";
import { productPagePath } from "../../shared/product-path";
import type { ToolClaim } from "../../shared/conversation";
import {
  readStorefrontGuideLibrary,
  verifyProductGuideDiscovery,
  type VerifiedProductGuideDiscovery,
} from "../guides/storefront-source.server";
import {
  isCartTool,
  parseCartCall,
  parseCartResult,
  isCartMutation,
  interruptedCartResult,
  type CartToolResult,
} from "../../shared/cart-tools";
import {
  isProductConfigurationTool,
  parseProductConfigurationCall,
  parseProductConfigurationResult,
  type ProductConfigurationResult,
} from "../../shared/product-configuration";
import {
  parseApplyMeasurementsCall,
  parseApplyMeasurementsCommand,
  parseApplyMeasurementsResult,
  type ApplyMeasurementsResult,
} from "../../shared/measurements";
import {
  parseProductGuidesCall,
  parseProductGuidesResult,
  type ProductGuidesResult,
} from "../../shared/product-guides";
import { ConversationError } from "./errors.server";
import {
  parseGuideLibraryCall,
  parseGuideLibraryResult,
  type GuideLibraryResult,
} from "../../shared/guide-library";
import {
  parseStoreSupportCall,
  parseStoreSupportResult,
  type StoreSupportResult,
} from "../../shared/store-support";
import {
  completeToolInvocation,
  createToolInvocation,
  failToolInvocation,
  getBrowserToolContext,
  takeBrowserToolDelivery,
  claimToolInvocation,
} from "./repository.server";

export type BrowserToolOutcome =
  | CatalogResult
  | NavigationResult
  | ViewResult
  | CheckoutResult
  | CartToolResult
  | ApplyMeasurementsResult
  | VerifiedProductGuideDiscovery
  | GuideLibraryResult
  | StoreSupportResult
  | ProductConfigurationResult
  | { error: string; catalogError?: CatalogQueryError; retryAfterSeconds?: number };
interface BrowserWaiter {
  invocationId?: string;
  wake?: () => void;
}
const waiting = new Map<string, BrowserWaiter>();

export async function requestBrowserTool(
  conversationId: string,
  assistantId: string,
  providerCallId: string,
  name: string,
  input: unknown,
  signal: AbortSignal,
  onUpdate?: () => void,
): Promise<BrowserToolOutcome> {
  const call =
    name === "open_checkout"
      ? { name: "open_checkout" as const, arguments: parseCheckoutCall(input) }
      : name === "show_view"
        ? { name: "show_view" as const, arguments: parseViewCall(input) }
        : name === "discover_guides"
          ? {
              name: "discover_guides" as const,
              arguments: parseGuideLibraryCall(input),
            }
          : name === "get_store_support"
            ? {
                name: "get_store_support" as const,
                arguments: parseStoreSupportCall(input),
              }
            : name === "get_product_guides"
              ? {
                  name: "get_product_guides" as const,
                  arguments: parseProductGuidesCall(input),
                }
              : name === "apply_measurements"
                ? { name: "apply_measurements" as const, arguments: parseApplyMeasurementsCall(input) }
                : name === "navigate"
                  ? {
                      name: "navigate" as const,
                      arguments: parseNavigationCommand(input),
                    }
                  : isCartTool(name)
                    ? parseCartCall(name, input)
                    : isProductConfigurationTool(name)
                      ? parseProductConfigurationCall(name, input)
                      : parseCatalogCall(name, input);
  signal.throwIfAborted();
  if (waiting.has(conversationId))
    throw new Error("A storefront action is already running.");
  // Reserve before the database await. A cancelled turn can still be settling
  // its invocation while the runner accepts a replacement turn.
  const waiter: BrowserWaiter = {};
  waiting.set(conversationId, waiter);
  try {
    const invocation = await createToolInvocation(conversationId, assistantId, {
      providerCallId,
      ...call,
    });
    waiter.invocationId = invocation.id;
    const actionDeadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(45_000),
    ]);
    if (!actionDeadline.aborted) onUpdate?.();
    while (!actionDeadline.aborted) {
      // Arm the wake before reading. A submission on this process wakes the
      // owner immediately; another replica commits the same SQL delivery.
      let wake!: () => void;
      const notified = new Promise<void>((resolve) => { wake = resolve; });
      waiter.wake = wake;
      const timer = setTimeout(wake, 350);
      actionDeadline.addEventListener("abort", wake, { once: true });
      try {
        const delivery = await takeBrowserToolDelivery(conversationId, invocation.id);
        if (delivery && !signal.aborted) return delivery;
        await notified;
      } finally {
        clearTimeout(timer);
        actionDeadline.removeEventListener("abort", wake);
        waiter.wake = undefined;
      }
    }
    throw new Error(
      "The storefront action did not finish. A full page load may have interrupted confirmation; check the current page before retrying.",
    );
  } catch (error) {
    if (waiter.invocationId) {
      const outcome = await failToolInvocation(
        conversationId,
        waiter.invocationId,
        "The storefront action was interrupted or timed out.",
      );
      if (outcome && !signal.aborted) return outcome;
    }
    throw error;
  } finally {
    if (waiting.get(conversationId) === waiter) waiting.delete(conversationId);
    if (waiter.invocationId) onUpdate?.();
  }
}

export async function claimBrowserTool(
  conversationId: string,
  invocationId: string,
  claim: ToolClaim,
) {
  const decision = await claimToolInvocation(
    conversationId,
    invocationId,
    claim,
  );
  return { claimed: decision.claimed };
}

export async function submitBrowserToolResult(
  conversationId: string,
  invocationId: string,
  claim: ToolClaim,
  result: unknown,
  error?: string,
  catalogError?: CatalogQueryError,
  retryAfterSeconds?: number,
  signal?: AbortSignal,
): Promise<void> {
  let outcome: BrowserToolOutcome;
  let verifiedGuideDelivery: VerifiedProductGuideDiscovery | undefined;
  const context = await getBrowserToolContext(conversationId, invocationId, claim);
  if (
    (catalogError !== undefined &&
      (error === undefined || !isCatalogTool(context.name) || !isCatalogQueryError(catalogError))) ||
    (retryAfterSeconds !== undefined &&
      (catalogError !== "rate_limited" || !isCatalogRetryAfterSeconds(retryAfterSeconds)))
  )
    throw new ConversationError(400, "Invalid storefront catalog error.");
  if (error !== undefined) {
    if (typeof error !== "string" || !error.trim() || error.length > 500)
      throw new ConversationError(400, "Invalid storefront action error.");
    if (context.name === "apply_measurements") {
      const command = parseApplyMeasurementsCommand(context.arguments);
      outcome = {
        status: "uncertain",
        productPath: command.productPath,
        draftUpdatedAt: command.draft.updatedAt,
        message:
          "The product fields may have changed, but application was not confirmed. Check the form before requesting another change.",
      };
    } else if (context.name === "configure_product") {
      const call = parseProductConfigurationCall(
        context.name,
        context.arguments,
      );
      outcome = {
        status: "uncertain",
        productPath: call.arguments.productPath,
        message:
          "The product option may have changed, but application was not confirmed. Check the form before requesting another change.",
      };
    } else
      outcome = isCartMutation(context.name)
        ? interruptedCartResult(true)
        : {
            error,
            ...(catalogError === undefined ? {} : { catalogError }),
            ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
          };
  } else {
    try {
      if (context.name === "open_checkout") {
        outcome = parseCheckoutResult(result);
      } else if (context.name === "show_view") {
        outcome = parseViewResult(result);
        if (outcome.view !== context.arguments.view)
          throw new Error("The browser showed a different Roman view.");
      } else if (context.name === "discover_guides") {
        const observed = parseGuideLibraryResult(result, context.origin);
        if (observed.library !== context.arguments.library)
          throw new Error("The guide library belongs to another page.");
        try {
          outcome = await readStorefrontGuideLibrary(observed.library, context.origin, signal ?? AbortSignal.timeout(10_000));
        } catch {
          signal?.throwIfAborted();
          outcome = { error: "The store's guide library could not be verified." };
        }
      } else if (context.name === "get_store_support") {
        outcome = parseStoreSupportResult(result, context.origin);
      } else if (context.name === "get_product_guides") {
        const guides = parseProductGuidesResult(result, context.origin);
        if (guides.productPath !== context.arguments.productPath)
          throw new Error("Guide links belong to another product.");
        verifiedGuideDelivery = await verifyProductGuideDiscovery(
          guides, context.origin, signal ?? AbortSignal.timeout(10_000),
        );
        // The marker belongs only to this turn's delivery. The persisted guide
        // evidence retains its existing schema and the browser cannot set it.
        const { guideSourceUnavailable: sourceDenied, ...verifiedGuides } = verifiedGuideDelivery;
        outcome = sourceDenied ? verifiedGuides : verifiedGuideDelivery;
      } else if (context.name === "navigate") {
        outcome = parseNavigationResult(result);
        if (
          (context.arguments?.currentProduct === true && outcome.path !== context.arguments.path) ||
          (context.arguments?.allowCartHandoff === true &&
            productPagePath(outcome.path.split(/[?#]/, 1)[0]) !== context.arguments.path)
        )
          throw new Error("The browser confirmed a different product page.");
      } else if (context.name === "apply_measurements") {
        outcome = parseApplyMeasurementsResult(result);
      } else if (isCartTool(context.name)) {
        outcome = parseCartResult(context.name, result);
      } else if (isProductConfigurationTool(context.name)) {
        outcome = parseProductConfigurationResult(context.name, result);
        if (outcome.productPath !== context.arguments.productPath)
          throw new Error("Product configuration belongs to another product.");
      } else {
        outcome = parseCatalogResult(result, context.origin);
        if (context.name === "search_products") {
          const call = parseCatalogCall(context.name, context.arguments);
          if (call.name === "search_products")
            assertCatalogQueryProvenance(outcome, call.arguments.queries);
        } else if (outcome.queries !== undefined)
          throw new Error("Query provenance is only valid for search results.");
      }
    } catch {
      throw new ConversationError(
        400,
        "The storefront returned an invalid tool result.",
      );
    }
  }
  await completeToolInvocation(
    conversationId,
    invocationId,
    claim,
    "error" in outcome
      ? { productIds: [], ...outcome }
      : {
          productIds:
            "products" in outcome
              ? outcome.products.map((product) => product.id)
              : [],
          ...(context.name === "search_products" && "products" in outcome
            ? { catalogQueries: outcome.queries }
            : {}),
          ...(context.name === "get_product_guides" || context.name === "discover_guides"
            ? { catalogSourceVerified: true }
            : {}),
          ...(isCartTool(context.name) ||
          context.name === "navigate" ||
          context.name === "show_view" ||
          context.name === "open_checkout" ||
          context.name === "apply_measurements" ||
          context.name === "get_product_guides" ||
          context.name === "discover_guides" ||
          context.name === "get_store_support" ||
          isProductConfigurationTool(context.name)
            ? {
                outcome: outcome as
                  | CartToolResult
                  | ApplyMeasurementsResult
                  | NavigationResult
                  | ViewResult
                  | CheckoutResult
                  | ProductGuidesResult
                  | GuideLibraryResult
                  | StoreSupportResult
                  | ProductConfigurationResult,
              }
            : {}),
        },
    verifiedGuideDelivery ?? outcome,
  );
  const pending = waiting.get(conversationId);
  if (pending?.invocationId === invocationId) pending.wake?.();
}

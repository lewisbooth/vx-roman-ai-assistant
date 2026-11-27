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
import type { ToolClaim } from "../../shared/conversation";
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
  parseMeasurementCall,
  parseApplyMeasurementsCommand,
  parseApplyMeasurementsResult,
  type ApplyMeasurementsResult,
} from "../../shared/measurements";
import { getMeasurementDraft } from "../measurements/service.server";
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
  claimToolInvocation,
} from "./repository.server";

export type BrowserToolOutcome =
  | CatalogResult
  | NavigationResult
  | ViewResult
  | CheckoutResult
  | CartToolResult
  | ApplyMeasurementsResult
  | ProductGuidesResult
  | GuideLibraryResult
  | StoreSupportResult
  | ProductConfigurationResult
  | { error: string; catalogError?: CatalogQueryError; retryAfterSeconds?: number };
interface BrowserWaiter {
  invocationId?: string;
  resolve?: (result: BrowserToolOutcome) => void;
}
const waiting = new Map<string, BrowserWaiter>();

async function resolveMeasurements(conversationId: string, input: unknown) {
  const call = parseMeasurementCall("get_measurements", input);
  const draft = await getMeasurementDraft(
    conversationId,
    call.arguments.productPath,
  );
  if (!draft)
    throw new ConversationError(
      409,
      "Save explicit order dimensions before applying measurements.",
    );
  return {
    name: "apply_measurements" as const,
    arguments: {
      ...parseApplyMeasurementsCommand({
        productPath: call.arguments.productPath,
        draft,
      }),
    },
  };
}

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
                ? await resolveMeasurements(conversationId, input)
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
  let deadline: AbortSignal | undefined;
  let onAbort: (() => void) | undefined;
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
    deadline = actionDeadline;
    return await new Promise<BrowserToolOutcome>((resolve, reject) => {
      onAbort = () =>
        reject(
          new Error(
            "The storefront action did not finish. A full page load may have interrupted confirmation; check the current page before retrying.",
          ),
        );
      waiter.resolve = resolve;
      actionDeadline.addEventListener("abort", onAbort, { once: true });
      if (actionDeadline.aborted) onAbort();
      else onUpdate?.();
    });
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
    if (deadline && onAbort) deadline.removeEventListener("abort", onAbort);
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
): Promise<void> {
  let outcome: BrowserToolOutcome;
  const context = await getBrowserToolContext(conversationId, invocationId);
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
        outcome = parseGuideLibraryResult(result, context.origin);
        if (outcome.library !== context.arguments.library)
          throw new Error("The guide library belongs to another page.");
      } else if (context.name === "get_store_support") {
        outcome = parseStoreSupportResult(result, context.origin);
      } else if (context.name === "get_product_guides") {
        const guides = parseProductGuidesResult(result, context.origin);
        if (guides.productPath !== context.arguments.productPath)
          throw new Error("Guide links belong to another product.");
        outcome = guides;
      } else if (context.name === "navigate") {
        outcome = parseNavigationResult(result);
        if (context.arguments?.currentProduct === true && outcome.path !== context.arguments.path)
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
  );
  const pending = waiting.get(conversationId);
  if (pending?.invocationId === invocationId) pending.resolve?.(outcome);
}

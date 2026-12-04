import { parseCheckoutCall } from "../../shared/checkout";
import { parseGuideLibraryCall } from "../../shared/guide-library";
import { parseStoreSupportCall } from "../../shared/store-support";
import type { ToolInvocation as StoredTool } from "@prisma/client";
import type {
  BrowserToolInvocation,
  BrowserToolName,
} from "../../shared/conversation";
import { parseCatalogCall } from "../../shared/catalog-tools";
import { parseViewCall } from "../../shared/assistant-view";
import { parseNavigationCommand } from "../../shared/navigation-tool";
import {
  isCartTool,
  parseCartCall,
} from "../../shared/cart-tools";
import {
  isProductConfigurationTool,
  parseProductConfigurationCall,
} from "../../shared/product-configuration";
import { parseApplyMeasurementsCommand } from "../../shared/measurements";
import { parseProductGuidesCall } from "../../shared/product-guides";

export function storedBrowserCall(
  name: string,
  input: unknown,
): { name: BrowserToolName; arguments: Record<string, unknown> } {
  if (name === "navigate")
    return { name, arguments: parseNavigationCommand(input) };
  if (name === "show_view") return { name, arguments: parseViewCall(input) };
  if (name === "open_checkout") return { name, arguments: parseCheckoutCall(input) };
  if (name === "get_product_guides")
    return { name, arguments: parseProductGuidesCall(input) };
  if (name === "discover_guides")
    return { name, arguments: parseGuideLibraryCall(input) };
  if (name === "get_store_support")
    return { name, arguments: parseStoreSupportCall(input) };
  if (name === "apply_measurements")
    return { name, arguments: { ...parseApplyMeasurementsCommand(input) } };
  if (isProductConfigurationTool(name))
    return parseProductConfigurationCall(name, input);
  return isCartTool(name)
    ? parseCartCall(name, input)
    : parseCatalogCall(name, input);
}

export function toolSnapshot(tool: StoredTool): BrowserToolInvocation {
  if (tool.status !== "pending" && tool.status !== "running")
    throw new Error("Invalid pending tool status.");
  const call = storedBrowserCall(tool.name, JSON.parse(tool.argumentsJson));
  return { id: tool.id, ...call, status: tool.status };
}

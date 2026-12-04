import { parseCheckoutCall, parseCheckoutResult } from "../../shared/checkout";
import { parseViewCall, parseViewResult } from "../../shared/assistant-view";
import { parseStoreSupportCall } from "../../shared/store-support";
import { parseNavigationResult, resolveModelNavigationCall } from "../../shared/navigation-tool";
import {
  isCartMutation,
  isCartTool,
  lineKeyPattern,
  parseCartCall,
  parseCartResult,
} from "../../shared/cart-tools";
import {
  isProductConfigurationTool,
  parseProductConfigurationCall,
  parseProductConfigurationResult,
  type ProductConfiguration,
} from "../../shared/product-configuration";
import { parseApplyMeasurementsCall, parseMeasurementCall } from "../../shared/measurements";
import type { MeasurementOrderAxis, MeasurementQuestionRange } from "../../shared/questions";
import { parseCatalogCall } from "../../shared/catalog-tools";
import type { BrowserToolOutcome } from "./browser-tools.server";
import type { MeasurementToolResult } from "../../shared/measurements";
import { hasCompleteQuotedConfiguration, sameQuotedConfiguration } from "./quoted-configuration";
import { productPagePath } from "../../shared/product-path";

const lineKeySchema = { type: "string", pattern: lineKeyPattern.source };
const definitions = [
  [
    "get_cart",
    "Read the current cart with exact line keys, store-supplied productType, quantities, currency, totals and supplied discount allocations. Insurance/Warranty types are linked extras, not independent blind selections; parent linkage is not inferred. Prices are minor units; linePriceMinorUnits is after line discounts, before basket discounts. totalPriceMinorUnits includes discounts. Omitted metadata is unknown. Does not display Cart.",
    {},
  ],
  [
    "add_to_cart",
    "Add quantity identical copies of the chosen configured product on its verified current productPath after an explicit add request and fresh valid, priced native configuration. quantity is the requested additional count, not a final cart total; use 1 for one product. One native submission handles the count and linked extras. Requires resolved paid-choice consent; successful same-product form changes may be followed by this add after a fresh valid, priced native readback. One cart mutation per reply; failed or uncertain changes block it. Theme validation is authoritative. No additional review panel, payment or checkout.",
    {
      productPath: { type: "string", minLength: 1, maxLength: 2048 },
      quantity: { type: "integer", minimum: 1, maximum: 999 },
    },
  ],
  [
    "add_sample_to_cart",
    "Add only the explicitly requested sample from its verified current productPath, without query/hash. Theme verifies current product identity and sample availability. At most two distinct product samples per reply, serially; a second requires the first added or already_in_cart. Failed or uncertain results stop further writes; never repeat an attempted sample or mix sample additions with other cart mutations. No product configuration or extra approval needed; cannot fall back to adding the full product.",
    { productPath: { type: "string", minLength: 1, maxLength: 2048 } },
  ],
  [
    "remove_from_cart",
    "Remove the explicitly requested cart lines in one operation using exact current lineKeys from get_cart. The browser requires separate confirmation if the change could empty the basket. One line uses a one-element array. Removes whole lines; the theme owns linked items. Never infer line keys or linked insurance from variant IDs, titles or order.",
    {
      lineKeys: {
        type: "array",
        items: lineKeySchema,
        minItems: 1,
        maxItems: 100,
      },
    },
  ],
  [
    "set_cart_quantity",
    "Set an exact current cart lineKey to a positive whole-number quantity when the shopper asks. Use remove_from_cart for removal. The theme owns linked items and allowed quantity ranges.",
    {
      lineKey: lineKeySchema,
      quantity: { type: "integer", minimum: 1, maximum: 999 },
    },
  ],
  [
    "clear_cart",
    "Request to empty the entire current cart, including linked items, when the shopper asks to clear the whole cart. The browser requires a separate on-screen confirmation bound to the current basket before it makes the native change.",
    {},
  ],
] as const;

export const cartToolDefinitions = definitions.map(
  ([name, description, properties]) => ({
    type: "function" as const,
    name,
    description,
    strict: true,
    parameters: {
      type: "object",
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  }),
);

/** Domain parsing stays beside its execution preconditions, outside the model loop. */
export function parseStorefrontCall(
  name: string,
  input: unknown,
  backgroundPath?: string,
  chosenProductPath?: string,
  mode?: "text" | "voice",
) {
  switch (name) {
    case "open_checkout":
      return { name, arguments: parseCheckoutCall(input) };
    case "show_view":
      return { name, arguments: parseViewCall(input) };
    case "get_store_support":
      return { name, arguments: parseStoreSupportCall(input) };
    case "navigate":
      return { name, arguments: resolveModelNavigationCall(input, backgroundPath, chosenProductPath, mode) };
    case "apply_measurements": {
      const { productPath, readings } = parseApplyMeasurementsCall(input);
      return { name, arguments: { productPath, ...(readings ? { readings } : {}) } };
    }
    case "get_measurements":
    case "set_measurements":
      return parseMeasurementCall(name, input);
    default:
      if (isCartTool(name)) return parseCartCall(name, input);
      if (isProductConfigurationTool(name))
        return parseProductConfigurationCall(name, input);
      return parseCatalogCall(name, input);
  }
}

export function isConfigurationStep(name: string) {
  return (
    isProductConfigurationTool(name) ||
    name === "set_measurements" ||
    name === "get_measurements" ||
    name === "apply_measurements"
  );
}

/** One turn's mutation permission; a model's tool choice is never authorization. */
export class StorefrontTurn {
  private cartAttempted = false;
  private readonly samplePaths = new Set<string>();
  private sampleConfirmed = false;
  private samplePage?: string;
  private lastNavigation?: string;
  private sampleJourney = false;
  private formProductPath?: string;
  private formBlocked = false;
  private priceReviewRequired = false;
  private restoredQuote?: ProductConfiguration;
  private configurationAttempts = 0;
  private measurementAttempted = false;
  private choiceRepair: "unused" | "pending" | "used" = "unused";
  private currentConfiguration?: ProductConfiguration;
  private appliedMeasurementQuote?: ProductConfiguration;
  configurationMode = false;
  checkoutAttempted = false;
  checkoutHandoff = false;

  constructor(
    private measurementObservation?: ProductConfiguration,
    private readonly sampleReturnProduct?: string,
  ) {
    this.lastNavigation = sampleReturnProduct;
  }

  get pendingSampleReturn() {
    if (this.samplePage && this.sampleReturnProduct && this.samplePage === this.lastNavigation)
      return { path: this.sampleReturnProduct, returnFromSample: this.samplePage };
  }

  takeSampleReturn() {
    const command = this.pendingSampleReturn;
    this.samplePage = undefined;
    return command;
  }

  get sampleAttempted() {
    return this.samplePaths.size > 0;
  }

  /** A confirmed first sample may finish one other requested product sample. */
  isSampleContinuation(name: string): boolean {
    return (
      this.sampleConfirmed &&
      this.samplePaths.size < 2 &&
      !this.checkoutHandoff &&
      !this.formBlocked &&
      !this.formProductPath &&
      ["get_product", "lookup_catalog", "navigate", "add_sample_to_cart"].includes(name)
    );
  }

  /** Only a newly validated browser read can establish a mutable capability. */
  observeConfiguration(configuration: ProductConfiguration) {
    if (this.appliedMeasurementQuote && !sameQuotedConfiguration(this.appliedMeasurementQuote, configuration))
      this.appliedMeasurementQuote = undefined;
    this.currentConfiguration = undefined;
    this.measurementObservation = undefined;
    if (configuration.status === "available") {
      this.currentConfiguration = configuration;
      this.configurationMode = true;
    }
  }

  get settledMeasurementQuote() {
    return this.appliedMeasurementQuote;
  }

  /** Read-only display evidence cannot authorize native form changes. */
  measurementRange(
    productPath: string,
    axis: MeasurementOrderAxis,
  ): MeasurementQuestionRange | undefined {
    const configuration = this.currentConfiguration ?? this.measurementObservation;
    const measurements = configuration?.measurements;
    if (configuration?.status !== "available" || configuration.productPath !== productPath ||
      measurements?.entry !== "single_pair") return;
    const dimension = axis === "width" ? "width" : "height";
    for (const unit of ["mm", "cm", "in"] as const) {
      const limits = measurements.constraints?.find((constraint) => constraint.unit === unit);
      // Separate fractional-inch controls do not establish a combined range.
      if (!limits || (unit === "in" && limits.fractions)) continue;
      const constraint = limits[dimension];
      const min = constraint.kind === "number" ? constraint.min : Math.min(...constraint.values);
      const max = constraint.kind === "number" ? constraint.max : Math.max(...constraint.values);
      if (min !== null && max !== null && Number.isFinite(min) && Number.isFinite(max) &&
        min >= 0 && max > 0 && min <= max) return { min, max, unit };
    }
  }

  /** Complete the same product after verified form work; native validation still owns submission. */
  isConfigurationCompletion(name: string): boolean {
    const configuration = this.currentConfiguration;
    const measurements = configuration?.measurements;
    return (
      name === "add_to_cart" &&
      !this.checkoutHandoff &&
      !this.cartAttempted &&
      !this.formBlocked &&
      !this.priceReviewRequired &&
      (!this.restoredQuote || (!!configuration && sameQuotedConfiguration(this.restoredQuote, configuration))) &&
      this.choiceRepair !== "pending" &&
      !!this.formProductPath &&
      configuration?.productPath === this.formProductPath &&
      !!configuration.configuredPrice &&
      !!measurements?.unit &&
      measurements.availableUnits.includes(measurements.unit) &&
      measurements.width !== null &&
      measurements.width > 0 &&
      measurements.height !== null &&
      measurements.height > 0
    );
  }

  allows(name: string): boolean {
    if (
      this.checkoutHandoff ||
      (name === "open_checkout" && this.checkoutAttempted)
    )
      return false;
    if (name === "add_sample_to_cart")
      return (
        !this.formBlocked &&
        !this.formProductPath &&
        (!this.cartAttempted || this.isSampleContinuation(name))
      );
    if (isCartMutation(name))
      return (
        !this.cartAttempted &&
        !this.formBlocked &&
        (!this.formProductPath || this.isConfigurationCompletion(name))
      );
    if (name === "configure_product")
      return (
        !this.cartAttempted &&
        !this.formBlocked &&
        this.configurationAttempts < 3 &&
        !!this.currentConfiguration
      );
    if (name === "apply_measurements")
      return (
        !this.cartAttempted &&
        !this.formBlocked &&
        !this.measurementAttempted &&
        (this.configurationAttempts === 0 || !!this.currentConfiguration)
      );
    return true;
  }

  before(call: ReturnType<typeof parseStorefrontCall>): "stale_post_measurement_choice" | "restored_quote_quantity" | void {
    if (!this.allows(call.name))
      throw new Error("This storefront change is not available in this reply.");
    // Inspecting the saved draft cannot change the applied native quote.
    if (call.name !== "get_measurements") this.appliedMeasurementQuote = undefined;
    if (
      call.name === "add_to_cart" &&
      this.formProductPath &&
      (!("productPath" in call.arguments) ||
        call.arguments.productPath !== this.formProductPath)
    )
      throw new Error("The configured addition must stay on the same product.");
    if (call.name === "add_to_cart" && this.restoredQuote && call.arguments.quantity !== 1) {
      this.priceReviewRequired = true;
      return "restored_quote_quantity";
    }
    if (call.name === "navigate") {
      this.currentConfiguration = undefined;
      this.measurementObservation = undefined;
      if (this.formProductPath) this.formBlocked = true;
    }
    if (call.name === "open_checkout") this.checkoutAttempted = true;
    if (call.name === "add_sample_to_cart") {
      const path = call.arguments.productPath as string;
      if (this.samplePaths.has(path))
        throw new Error("This product's sample has already been attempted in this reply.");
      // Reserve before dispatch. Until confirmed, no other sample may run.
      this.samplePaths.add(path);
      this.sampleConfirmed = false;
    }
    if (isCartMutation(call.name)) this.cartAttempted = true;
    if (
      call.name === "configure_product" ||
      call.name === "apply_measurements"
    ) {
      const args = call.arguments as {
        productPath: string;
        configurationId?: string;
        controlId?: string;
        optionId?: string;
      };
      if (this.formProductPath && this.formProductPath !== args.productPath)
        throw new Error("Configuration changes must stay on the same product.");
      if (call.name === "configure_product") {
        const snapshot = this.currentConfiguration;
        this.currentConfiguration = undefined;
        const option = snapshot?.controls
          .find(({ id }) => id === args.controlId)
          ?.options.find(({ id }) => id === args.optionId);
        if (
          snapshot?.productPath !== args.productPath ||
          snapshot?.configurationId !== args.configurationId ||
          !option?.available
        ) {
          if (
            this.measurementAttempted &&
            this.choiceRepair === "unused" &&
            snapshot?.productPath === args.productPath &&
            (snapshot.configurationId !== args.configurationId || !option)
          ) {
            this.choiceRepair = "pending";
            return "stale_post_measurement_choice";
          }
          throw new Error(
            "Read the available product choices before each change.",
          );
        }
        if (this.choiceRepair === "pending") this.choiceRepair = "used";
        this.configurationAttempts++;
      } else {
        if (
          this.configurationAttempts &&
          this.currentConfiguration?.productPath !== args.productPath
        )
          throw new Error(
            "Read the changed product before applying measurements.",
          );
        this.measurementAttempted = true;
        this.currentConfiguration = undefined;
      }
      this.formProductPath = args.productPath;
      this.formBlocked = true;
      this.measurementObservation = undefined;
    }
    if (call.name === "get_product_configuration") {
      this.currentConfiguration = undefined;
      this.measurementObservation = undefined;
    }
  }

  after(
    call: ReturnType<typeof parseStorefrontCall>,
    outcome: BrowserToolOutcome | MeasurementToolResult,
    previouslyDisclosed = false,
  ) {
    if (this.sampleReturnProduct && call.name === "navigate" && !("error" in outcome)) {
      const { path } = parseNavigationResult(outcome);
      const destination = productPagePath(path.split(/[?#]/, 1)[0]);
      if (destination !== this.lastNavigation) {
        this.sampleJourney = this.lastNavigation === this.sampleReturnProduct ||
          (this.sampleJourney && this.lastNavigation === this.samplePage);
        this.lastNavigation = destination;
      }
    }
    if (this.isSampleContinuation(call.name)) {
      if ("error" in outcome ||
          ((call.name === "get_product" || call.name === "lookup_catalog") &&
            (!("products" in outcome) || outcome.products.length === 0)))
        this.sampleConfirmed = false;
      else if (call.name === "navigate" &&
          parseNavigationResult(outcome).path !== call.arguments.path)
        throw new Error("Sample preparation returned a different product page.");
    }
    if (call.name === "add_sample_to_cart") {
      const result = parseCartResult(call.name, outcome);
      if ("status" in result && result.status === "added" &&
          result.addedSample?.productPath !== call.arguments.productPath)
        throw new Error("The added sample returned a different product.");
      this.sampleConfirmed =
        "status" in result &&
        (result.status === "already_in_cart" ||
          (result.status === "added" &&
            result.addedSample?.productPath === call.arguments.productPath));
      const sample = call.arguments.productPath as string;
      if (this.sampleJourney && this.sampleReturnProduct && this.sampleConfirmed &&
          sample !== this.sampleReturnProduct && this.lastNavigation === sample)
        this.samplePage = sample;
    }
    if (call.name === "get_product_configuration") {
      const configuration = parseProductConfigurationResult(call.name, outcome);
      if (
        !("productPath" in call.arguments) ||
        configuration.productPath !== call.arguments.productPath
      )
        throw new Error("Configuration returned a different product.");
      this.observeConfiguration(configuration);
    }
    if (call.name === "configure_product" || call.name === "apply_measurements") {
      // A fresh read cannot clear a hold for newly discovered costs.
      if (
        call.name === "configure_product" &&
        "priceReviewRequired" in outcome &&
        outcome.priceReviewRequired
      ) {
        if (previouslyDisclosed && outcome.configuration)
          this.restoredQuote = outcome.configuration;
        else
          this.priceReviewRequired = true;
      }
      this.formBlocked = !(
        "status" in outcome &&
        outcome.status === "applied" &&
        "productPath" in outcome &&
        outcome.productPath === this.formProductPath
      );
      if (!this.formBlocked && "configuration" in outcome && outcome.configuration) {
        const configuration = parseProductConfigurationResult("get_product_configuration", outcome.configuration);
        if (configuration.productPath !== this.formProductPath)
          throw new Error("Configuration returned a different applied product.");
        this.observeConfiguration(configuration);
        if (call.name === "apply_measurements" && hasCompleteQuotedConfiguration(configuration))
          this.appliedMeasurementQuote = configuration;
      }
    }
    if (call.name === "open_checkout" && !("error" in outcome)) {
      const { status } = parseCheckoutResult(outcome);
      this.checkoutHandoff = status === "opened" || status === "blocked";
    }
    if (
      call.name === "show_view" &&
      !("error" in outcome) &&
      parseViewResult(outcome).view !== parseViewCall(call.arguments).view
    )
      throw new Error("The browser showed a different Roman view.");
  }

  failed(name: string) {
    if (name === "add_sample_to_cart" || this.isSampleContinuation(name))
      this.sampleConfirmed = false;
    if (name === "configure_product" || name === "apply_measurements") {
      this.formBlocked = true;
      this.currentConfiguration = undefined;
    }
  }
}

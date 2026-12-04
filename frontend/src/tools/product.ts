import {
  parseCartCall,
  type CartAddedProduct,
  type CartSnapshot,
} from "../../../shared/cart-tools";
import { cartVariantQuantity, getStoreCart, StoreCartHttpError, summarizeCart, validateStoreCart, type StoreCart } from "./cart";

type PricingElement = HTMLElement & { variantId?: unknown; cart?: unknown };
type ProductActionResult = {
  status: "added" | "needs_configuration" | "handed_off";
  message: string;
  quantityAdded?: number;
  addedProduct?: CartAddedProduct;
};

const pendingProducts = new WeakSet<Element>();

export function inspectProductPage(productPath?: string) {
  if (
    productPath !== undefined &&
    window.location.pathname.replace(/\/$/, "") !== productPath
  )
    throw new Error(
      "Open the requested product and configure it before adding to cart.",
    );
  if (!document.body.classList.contains("template-product"))
    throw new Error(
      "Open and configure a product before adding it to the cart.",
    );
  if (new URL(window.location.href).searchParams.has("line"))
    throw new Error(
      "This page is editing an existing cart item. Finish that edit in the storefront first.",
    );
}

export function inspectConfiguredProduct(productPath?: string) {
  inspectProductPage(productPath);
  const forms = document.querySelectorAll<HTMLFormElement>(
    "app-provider > main#main dynamic-pricing > form[data-dynamic-pricing-form]",
  );
  if (forms.length !== 1)
    throw new Error(
      "The current product has no unambiguous supported purchase form.",
    );
  return forms[0];
}

function submittedMeasurements(
  form: HTMLFormElement,
): CartAddedProduct["measurements"] {
  const components = form.querySelectorAll("dynamic-pricing-measurements");
  if (components.length !== 1) return;
  const units = components[0].querySelectorAll<HTMLSelectElement>(
    "select[data-measurement-select]",
  );
  const groups = components[0].querySelectorAll(
    "[data-active-input-measurement]",
  );
  if (
    units.length !== 1 ||
    units[0].disabled ||
    units[0].form !== form ||
    groups.length !== 1 ||
    groups[0].getAttribute("data-input-measurement-group") !== units[0].value
  )
    return;
  const selectedUnit = units[0].value;
  if (!["mm", "cm", "in", "inches"].includes(selectedUnit)) return;
  const unit = selectedUnit === "inches" ? "in" : selectedUnit;
  function value(selector: string) {
    const fields = groups[0].querySelectorAll(selector);
    if (fields.length !== 1) return;
    const input = fields[0];
    if (
      !(
        input instanceof HTMLSelectElement ||
        (input instanceof HTMLInputElement && input.type === "number")
      ) ||
      input.disabled ||
      input.form !== form ||
      !input.value.trim()
    )
      return;
    const number = Number(input.value);
    return Number.isFinite(number) && number >= 0 ? number : undefined;
  }
  function dimension(axis: "width" | "drop") {
    const whole = value(`[data-${axis}-input]`);
    if (whole === undefined) return;
    if (unit !== "in") return whole;
    const fraction = value(`[data-${axis}-inches-input]`);
    // The theme represents inches as a whole-number select and eighths.
    if (
      !Number.isSafeInteger(whole) ||
      fraction === undefined ||
      fraction >= 1 ||
      !Number.isInteger(fraction * 8)
    )
      return;
    return whole + fraction;
  }
  const width = dimension("width");
  const height = dimension("drop");
  if (
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0 ||
    width > Number.MAX_SAFE_INTEGER ||
    height > Number.MAX_SAFE_INTEGER
  )
    return;
  return { width, height, unit: unit as "mm" | "cm" | "in" };
}

function submittedProduct(form: HTMLFormElement): CartAddedProduct | undefined {
  const title = document
    .querySelector("app-provider > main#main h1")
    ?.textContent?.replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  if (!title) return;
  let productPath: string;
  try {
    productPath = parseCartCall("add_to_cart", {
      productPath: window.location.pathname,
    }).arguments.productPath as string;
  } catch {
    // An unsupported URL cannot supply trustworthy product context.
    return;
  }
  const measurements = submittedMeasurements(form);
  return { productPath, title, ...(measurements ? { measurements } : {}) };
}

function cartIdentitySnapshot(input: unknown): CartSnapshot | undefined {
  try {
    // Copy validated public fields now: the theme may mutate its cart in place.
    return summarizeCart(validateStoreCart(input));
  } catch {
    // A quantity-only theme event can confirm an add, but cannot identify its line.
    return;
  }
}

function addedLineKey(
  before: CartSnapshot | undefined,
  after: CartSnapshot | undefined,
  variantId: string,
  quantityAdded: number,
): string | undefined {
  if (!before || !after) return;
  const previous = new Map(before.items.map((item) => [item.lineKey, item]));
  const increases = [];
  for (const item of after.items) {
    if (String(item.variantId) !== variantId) continue;
    const prior = previous.get(item.lineKey);
    if (prior && prior.variantId !== item.variantId) return;
    const delta = item.quantity - (prior?.quantity ?? 0);
    if (delta > 0) increases.push({ lineKey: item.lineKey, delta });
  }
  // Multiple configured lines can share a variant. Never choose by variant alone,
  // or mistake a removed/rotated line plus an increase for this submitted line.
  if (increases.length === 1 && increases[0].delta === quantityAdded)
    return increases[0].lineKey;
}

function submittedConfiguration(
  form: HTMLFormElement,
  fields: FormData,
  measurements: CartAddedProduct["measurements"],
) {
  if (!measurements) return;
  const selected = [...form.querySelectorAll<HTMLInputElement | HTMLOptionElement>(
    "input[data-feature-option]:checked, option[data-feature-option]:checked",
  )].filter((choice) => {
    const control = choice instanceof HTMLInputElement ? choice : choice.closest("select");
    return control?.form === form &&
      fields.getAll(control.name).includes(choice.value);
  });
  const features = selected.map((choice) => choice.getAttribute("data-feature-option") ?? "");
  if (!features.length || features.some((feature) => !/^\d+##\d+$/.test(feature)) ||
      new Set(features).size !== features.length) return;
  const cover = fields.getAll("properties[ProductLevelInsurance]");
  if (cover.length > 1 || cover.some((value) => value !== "true" && value !== "false")) return;
  const pricing = form.parentElement as PricingElement & { productLevelInsuranceVariantId?: unknown };
  const coverVariant = cover[0] === "true" ? String(pricing.productLevelInsuranceVariantId ?? "") : null;
  if (coverVariant !== null && !/^\d+$/.test(coverVariant)) return;
  return { measurements, features: features.sort().join(","), coverVariant };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function matchesConfiguration(
  item: StoreCart["items"][number],
  configuration: NonNullable<ReturnType<typeof submittedConfiguration>>,
) {
  const properties = record(item.properties);
  if (!properties || item.product_type !== "Product" || item.parent_relationship != null ||
      item.selling_plan_allocation != null || properties._unit !== "mm") return false;
  const { width, height, unit } = configuration.measurements;
  const factor = unit === "cm" ? 10 : unit === "in" ? 25.4 : 1;
  const matches = (value: unknown, expected: number) =>
    (typeof value === "number" || typeof value === "string") &&
    /^\d+(?:\.\d+)?$/.test(String(value)) &&
    Math.abs(Number(value) - expected * factor) < 0.00001;
  if (!matches(properties._width, width) || !matches(properties._drop, height) ||
      typeof properties._selected_features_data !== "string" ||
      properties._selected_features_data.length > 50_000) return false;
  try {
    const features: unknown = JSON.parse(properties._selected_features_data);
    if (!Array.isArray(features) || features.length > 50) return false;
    return features.filter((entry) => record(entry)?.feature_label !== "Measurement Placeholder")
      .map((entry) => {
        const feature = record(entry);
        const id = String(feature?.feature_id ?? "");
        const option = String(feature?.feature_option_id ?? "");
        // A custom value is not captured by the option ID alone.
        return feature?.selected_value != null || !/^\d+$/.test(id) || !/^\d+$/.test(option)
          ? "" : `${id}##${option}`;
      }).sort().join(",") === configuration.features;
  } catch {
    return false;
  }
}

function reconciledLineKey(
  before: CartSnapshot,
  after: StoreCart,
  variantId: string,
  quantity: number,
  configuration: NonNullable<ReturnType<typeof submittedConfiguration>>,
) {
  const previous = new Map(before.items.map((item) => [item.lineKey, item]));
  const current = new Map(after.items.map((item) => [item.key, item]));
  if (previous.size !== before.items.length || current.size !== after.items.length) return;
  for (const [key, prior] of previous) {
    const line = current.get(key);
    if (!line || line.variant_id !== prior.variantId || line.quantity < prior.quantity) return;
  }
  const delta = (line: StoreCart["items"][number]) =>
    line.quantity - (previous.get(line.key)?.quantity ?? 0);
  const changed = after.items.filter((line) => delta(line) !== 0);
  const candidates = changed.filter((line) => String(line.variant_id) === variantId);
  if (candidates.length !== 1) return;
  const [blind] = candidates;
  if (delta(blind) !== quantity || !matchesConfiguration(blind, configuration)) return;
  const extras = changed.filter((line) => line !== blind);
  if (configuration.coverVariant === null) return extras.length === 0 ? blind.key : undefined;
  if (extras.length !== 1) return;
  const [cover] = extras;
  const blindProperties = record(blind.properties);
  const coverProperties = record(cover.properties);
  const shared = (key: string) => typeof blindProperties?.[key] === "string" &&
    !!blindProperties[key].trim() && blindProperties[key] === coverProperties?.[key];
  if (String(cover.variant_id) === configuration.coverVariant &&
      cover.product_type === "Insurance" && delta(cover) === quantity &&
      cover.quantity === blind.quantity && coverProperties?._insurance_type === "product" &&
      String(coverProperties._associated_product_id) === variantId &&
      record(cover.parent_relationship)?.parent_key === blind.key &&
      shared("_group_id") && shared("_insurance_group"))
    return blind.key;
}

function nativeQuantityControl(form: HTMLFormElement, quantity: number) {
  const controls = Array.from(form.elements).filter(
    (element) => element.getAttribute("name") === "quantity",
  );
  if (controls.length !== 1) return;
  const control = controls[0];
  if (
    !(
      control instanceof HTMLSelectElement ||
      (control instanceof HTMLInputElement && control.type === "number")
    ) ||
    control.form !== form ||
    !form.contains(control) ||
    control.matches(":disabled") ||
    control.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], .hidden')
  )
    return;
  if (control instanceof HTMLSelectElement) {
    const options = Array.from(control.options).filter(
      (option) => option.value === String(quantity),
    );
    if (
      control.multiple ||
      options.length !== 1 ||
      options[0].disabled ||
      options[0].closest('optgroup:disabled, [hidden], [aria-disabled="true"]')
    )
      return;
  } else if (control.readOnly) return;
  const candidate = control.cloneNode(true) as typeof control;
  candidate.value = String(quantity);
  return candidate.checkValidity() ? control : undefined;
}

export async function addConfiguredProduct(
  signal: AbortSignal,
  quantity = 1,
): Promise<ProductActionResult> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999)
    throw new Error("Product quantity must be a positive whole number up to 999.");
  const form = inspectConfiguredProduct();
  const product = form.parentElement as PricingElement;
  const definition = customElements.get("dynamic-pricing");
  if (!definition || !(product instanceof definition) || !form.assignedSlot)
    throw new Error(
      "The product configuration is still initializing. Wait for the storefront to finish loading.",
    );
  if (pendingProducts.has(product))
    throw new Error("This product is already being submitted.");
  const buttons = form.querySelectorAll<HTMLButtonElement>(
    'button[data-price-box-atc][data-atc-button][type="submit"]',
  );
  if (buttons.length !== 1 || buttons[0].form !== form)
    throw new Error(
      "The theme's configured-product submit button is unavailable.",
    );
  const button = buttons[0];
  const needsConfiguration: ProductActionResult = {
    status: "needs_configuration",
    message:
      "Complete the product options and measurements, wait for its price, then add it again.",
  };
  if (
    button.matches(':disabled, [aria-disabled="true"]') ||
    button.closest('[hidden], [inert], [aria-hidden="true"], .hidden') ||
    form.matches(
      ".loading, .adding, .blocking, .adding-sample, .variant-loading",
    ) ||
    product.classList.contains("loading")
  )
    return needsConfiguration;
  const unavailableQuantity: ProductActionResult = {
    status: "needs_configuration",
    message:
      "The requested quantity is unavailable in this product's native quantity control. No product was added.",
  };
  const quantityControl = nativeQuantityControl(form, quantity);
  if (!quantityControl) return unavailableQuantity;
  signal.throwIfAborted();

  pendingProducts.add(product);

  return new Promise((resolve, reject) => {
    let settled = false;
    let submitted = false;
    let captured = false;
    let addedProduct: CartAddedProduct | undefined;
    let variantId = "";
    let previousQuantity: number | null = null;
    let previousCart: CartSnapshot | undefined;
    let configuration: ReturnType<typeof submittedConfiguration>;
    const verification = new AbortController();
    let verificationTimer: number | undefined;
    let reconciling = false;
    const handedOff: ProductActionResult = {
      status: "handed_off",
      message:
        "The request was handed to the storefront, but completion was not confirmed. Check the cart before trying again.",
    };
    const cleanup = () => {
      verification.abort();
      window.clearTimeout(verificationTimer);
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onLeave);
      window.removeEventListener("pagehide", onLeave);
      document.removeEventListener("roman:navigation", onLeave);
      document.removeEventListener("submit", onSubmit);
      form.removeEventListener("submit", captureSubmission, true);
      product.removeEventListener("cart:updated", onCartUpdated);
      product.removeEventListener("cart:error", onCartError);
      pendingProducts.delete(product);
    };
    const finish = (result: ProductActionResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onLeave = () => finish(handedOff);
    const captureSubmission = (event: SubmitEvent) => {
      if (event.target !== form || captured) return;
      const control = nativeQuantityControl(form, quantity);
      const fields = new FormData(form);
      const values = fields.getAll("quantity");
      if (
        !control ||
        control.value !== String(quantity) ||
        values.length !== 1 ||
        values[0] !== String(quantity)
      ) {
        // A click/change handler may have replaced or reset the quantity. Stop
        // before the theme's slot handler can submit a different amount.
        event.preventDefault();
        event.stopImmediatePropagation();
        finish(unavailableQuantity);
        return;
      }
      captured = true;
      // Snapshot the fields before the theme's slot handler submits them.
      // Later edits or pricing updates must not rewrite the recorded add.
      addedProduct = submittedProduct(form);
      configuration = submittedConfiguration(form, fields, addedProduct?.measurements);
      variantId = String(product.variantId ?? "");
      previousQuantity = /^\d+$/.test(variantId)
        ? cartVariantQuantity(product.cart, variantId)
        : null;
      previousCart = cartIdentitySnapshot(product.cart);
    };
    const onSubmit = (event: SubmitEvent) => {
      if (event.target !== form) return;
      submitted = true;
      // The theme handles this event on the form's assigned slot. Never allow
      // an unhandled form submission to turn this action into native navigation.
      if (!event.defaultPrevented) {
        event.preventDefault();
        finish({
          status: "needs_configuration",
          message:
            "The theme did not accept the product submission. Use its product controls before trying again.",
        });
      }
    };
    const onCartUpdated = (event: Event) => {
      if (
        event.target !== product ||
        reconciling ||
        !captured ||
        !product.isConnected ||
        previousQuantity === null
      )
        return;
      const cart = (event as CustomEvent<unknown>).detail;
      const currentQuantity = cartVariantQuantity(cart, variantId);
      if (currentQuantity !== null && currentQuantity > previousQuantity) {
        const quantityAdded = currentQuantity - previousQuantity;
        const lineKey = addedLineKey(
          previousCart,
          cartIdentitySnapshot(cart),
          variantId,
          quantityAdded,
        );
        finish({
          status: "added",
          quantityAdded,
          ...(addedProduct
            ? { addedProduct: { ...addedProduct, ...(lineKey ? { lineKey } : {}) } }
            : {}),
          message:
            quantityAdded === quantity
              ? "The storefront confirmed the configured product was added to the cart."
              : `The storefront confirmed ${quantityAdded} added, but ${quantity} were requested. Check the cart before another add; do not repeat this request automatically.`,
        });
      }
    };
    const reconcile = async (reason: "theme-error" | "confirmation-timeout") => {
      if (reconciling || settled) return;
      reconciling = true;
      // A synchronous theme error can arrive before the submit bubbles to us.
      await Promise.resolve();
      if (settled) return;
      let outcome = "no-exact-baseline-or-submission";
      let httpStatus: number | undefined;
      if (submitted && captured && product.isConnected && addedProduct && configuration &&
          previousCart && /^\d+$/.test(variantId)) {
        verificationTimer = window.setTimeout(() => verification.abort(), 2500);
        try {
          const result = await getStoreCart(verification.signal);
          if (settled) return;
          if (!product.isConnected || window.location.pathname.replace(/\/$/, "") !== addedProduct.productPath) {
            finish(handedOff);
            return;
          }
          const lineKey = reconciledLineKey(previousCart, result, variantId, quantity, configuration);
          if (lineKey) {
            console.warn("[Roman] Native cart add verification recovered.", { reason });
            finish({
              status: "added",
              quantityAdded: quantity,
              addedProduct: { ...addedProduct, lineKey },
              message: "A fresh storefront cart confirmed the configured product was added.",
            });
            return;
          }
          outcome = "no-exact-delta";
        } catch (error) {
          if (settled) return;
          outcome = "cart-read-unavailable";
          if (error instanceof StoreCartHttpError) httpStatus = error.status;
        }
      }
      console.warn("[Roman] Native cart add verification unavailable.", { reason, outcome, httpStatus });
      if (reason === "confirmation-timeout") finish(handedOff);
      else {
        settled = true;
        cleanup();
        reject(new Error(
          "The storefront could not add the product or confirm its outcome. Check the cart before trying again.",
        ));
      }
    };
    const onCartError = (event: Event) => {
      if (event.target === product && captured) void reconcile("theme-error");
    };
    const timer = window.setTimeout(() => void reconcile("confirmation-timeout"), 15000);
    signal.addEventListener("abort", onLeave, { once: true });
    window.addEventListener("pagehide", onLeave, { once: true });
    document.addEventListener("roman:navigation", onLeave, { once: true });
    document.addEventListener("submit", onSubmit);
    form.addEventListener("submit", captureSubmission, true);
    product.addEventListener("cart:updated", onCartUpdated);
    product.addEventListener("cart:error", onCartError);
    try {
      if (quantityControl.value !== String(quantity)) {
        quantityControl.value = String(quantity);
        quantityControl.dispatchEvent(new Event("input", { bubbles: true }));
        quantityControl.dispatchEvent(new Event("change", { bubbles: true }));
      }
      signal.throwIfAborted();
      if (
        settled ||
        !form.isConnected ||
        button.matches(':disabled, [aria-disabled="true"]') ||
        button.closest('[hidden], [inert], [aria-hidden="true"], .hidden') ||
        form.matches(".loading, .adding, .blocking, .adding-sample, .variant-loading") ||
        product.classList.contains("loading") ||
        !form.reportValidity()
      ) {
        if (!settled) finish(needsConfiguration);
        return;
      }
      // Clicking preserves native constraint validation and the exact submitter
      // the theme uses to distinguish pricing from a configured-product add.
      button.click();
      if (!submitted && !settled) finish(needsConfiguration);
    } catch {
      finish(handedOff);
    }
  });
}

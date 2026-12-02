import {
  displayedAmountPattern,
  type ConfigureProductResult,
  type ProductMeasurements,
} from "../../../shared/product-configuration";
import {
  controlVisible,
  currentProductForm,
  findCurrentProductForm,
  isProductFormUpdating,
} from "./product-controls";

type PriceRejection = "needs_configuration" | "uncertain";
type PriceOutcome = "ready" | PriceRejection;
type PricingElement = HTMLElement & {
  _instantPriceButton?: unknown;
  _addToCartButtons?: unknown;
  _features?: unknown;
};
export function displayedPrice(element: Element): string | null {
  if (element.querySelector(".text-error,[role=alert]")) return null;
  const sales = [...element.querySelectorAll(".sale-price")].filter(
    controlVisible,
  );
  if (
    sales.length > 1 ||
    (!sales.length && element.querySelector("s,del,.regular-price"))
  )
    return null;
  const value = (sales[0] ?? element).textContent?.replace(/\s+/gu, " ").trim();
  return value && value.length <= 120 && displayedAmountPattern.test(value)
    ? value
    : null;
}

// Only compare the same displayed currency. Keep the integer and fraction exact.
function priceParts(price: string | null | undefined) {
  if (!price || !displayedAmountPattern.test(price)) return;
  const match = /^([+\-−]?)\s*([^\d]*?)(\d(?:[\d., ]*\d)?)([^\d]*)$/u.exec(price);
  if (!match) return;
  const [, sign, prefix, number, suffix] = match;
  const currency = (prefix + suffix).trim();
  const fraction = /([.,])(\d{1,2})$/.exec(number);
  // On Roman's UK, Irish and US stores, £1,234 and 1.234 € are whole amounts.
  // An unfamiliar currency such as BHD may use three decimal places.
  if (!fraction && /[.,]/.test(number) && !/^(?:£|€|\$|US\$|GBP|EUR|USD)$/u.test(currency))
    return;
  const whole = number.slice(0, fraction?.index ?? number.length).replace(/[., ]/g, "");
  const cents = BigInt(whole + (fraction?.[2] ?? "").padEnd(2, "0"));
  return {
    currency,
    cents: sign === "-" || sign === "−" ? -cents : cents,
    prefix, suffix, decimal: fraction?.[1] ?? ".",
  };
}

export function compareOptionPrices(
  before: string | null,
  after: string | null,
  priceLabel: string | undefined,
): Pick<ConfigureProductResult, "message" | "priceReviewRequired"> {
  const prices = `Configured price before: ${before ?? "unknown"}. After: ${after ?? "unknown"}. Original option surcharge: ${priceLabel ?? "unlabelled"}.`;
  if (before !== null && before === after)
    return { message: `Configured price stayed at ${after}.` };
  const previous = priceParts(before), current = priceParts(after);
  if (!previous || !current || previous.currency !== current.currency)
    return { message: `${prices} The change could not be verified.`, priceReviewRequired: true };

  const change = current.cents - previous.cents;
  if (change === 0n) return { message: `Configured price stayed at ${after}.` };
  const magnitude = change < 0n ? -change : change;
  const amount = `${current.prefix}${magnitude / 100n}${current.decimal}${String(magnitude % 100n).padStart(2, "0")}${current.suffix}`;
  const label = priceParts(priceLabel);
  const needsReview = change > 0n && (!label || label.currency !== current.currency || change > label.cents);
  return {
    message: `${prices} Actual ${change < 0n ? "decrease" : "increase"}: ${amount}.`,
    ...(needsReview ? { priceReviewRequired: true } : {}),
  };
}

/** The theme's displayed configured price includes its own extras and discounts. */
export function readConfiguredProductPrice(
  form: HTMLFormElement,
  productPath: string,
  measurements: ProductMeasurements | null,
): string | null {
  try {
    const product = form.parentElement;
    const definition = customElements.get("dynamic-pricing");
    if (
      currentProductForm(productPath) !== form ||
      !product ||
      !definition ||
      !(product instanceof definition) ||
      !form.assignedSlot ||
      form.matches(
        ".loading,.adding,.adding-sample,.variant-loading,.blocking,.has-error",
      ) ||
      product.matches(".loading,.variant-loading,.blocking,.has-error") ||
      !form.checkValidity() ||
      !measurements?.unit ||
      measurements.width === null ||
      measurements.height === null ||
      !Number.isFinite(measurements.width) ||
      !Number.isFinite(measurements.height) ||
      measurements.width <= 0 ||
      measurements.height <= 0 ||
      (product.dataset.multistep === "true" &&
        ![
          ...product.querySelectorAll('[data-pdp-form-screen="post-price"]'),
        ].some(controlVisible))
    )
      return null;
    const prices = [...product.querySelectorAll("[data-dynamic-price]")].filter(
      (element) =>
        element.closest("dynamic-pricing") === product &&
        controlVisible(element),
    );
    if (!prices.length || prices.length > 4) return null;
    const values = prices.map(displayedPrice);
    return values[0] && values.every((value) => value === values[0])
      ? values[0]
      : null;
  } catch {
    return null;
  }
}

/** Read visible native surcharges independently of the configured product total. */
export function readProductOptionPrice(
  form: HTMLFormElement,
  control: HTMLInputElement | HTMLSelectElement,
  marker: string,
  configuredPrice: string | null,
): string | undefined {
  if (
    !/^\d{1,12}##\d{1,12}$/.test(marker) ||
    control.form !== form
  )
    return;
  const product = form.parentElement as PricingElement;
  const [featureId, optionId] = marker.split("##");
  const features = product._features;
  const matching = (Array.isArray(features) && features.length <= 160 ? features : []).filter(
    (feature) =>
      feature &&
      typeof feature === "object" &&
      String(feature.featureId) === featureId,
  );
  const options = (
    matching.length === 1 &&
    Array.isArray(matching[0].featureOptions) &&
    matching[0].featureOptions.length <= 160
      ? matching[0].featureOptions
      : []
  ).filter(
    (option: { featureOptionId?: unknown } | null) =>
      option && String(option.featureOptionId) === optionId,
  );
  const amount =
    options.length === 1 ? options[0].priceInfo?.retailPrice : undefined;
  // The theme does not clear old labels when the refreshed option price is zero.
  // Only a settled quote and unique native evidence establish that exception;
  // missing private metadata must not hide a displayed surcharge.
  if (configuredPrice && amount === 0) return;
  const fieldset = control.closest("fieldset[data-feature]");
  if (!fieldset) return;
  const labels = [
    ...form.querySelectorAll(`[data-second-label="${marker}"]`),
  ].filter(
    (element) =>
      element.closest("dynamic-pricing") === product &&
      element.closest("fieldset[data-feature]") === fieldset &&
      controlVisible(element) &&
      (!!element.textContent?.trim() ||
        !!element.querySelector(".text-error,[role=alert]")),
  );
  if (!labels.length) return;
  if (labels.length > 4)
    throw new Error("Visible native option pricing is ambiguous.");
  const values = labels.map(displayedPrice);
  if (!values[0] || !values.every((value) => value === values[0]))
    throw new Error("Visible native option pricing is ambiguous.");
  return values[0];
}

/** Advance only the theme's verified quote submitter, never its cart submitter. */
export async function settleProductPrice(
  form: HTMLFormElement,
  productPath: string,
  signal: AbortSignal,
): Promise<PriceOutcome> {
  const product = form.parentElement as PricingElement | null;
  if (!product) return "needs_configuration";
  const multistep = product.dataset.multistep === "true";
  const definition = customElements.get("dynamic-pricing");
  if (!definition || !(product instanceof definition) || !form.assignedSlot)
    return "needs_configuration";
  const buttons = form.querySelectorAll<HTMLButtonElement>(
    'button[data-instant-price-button][type="submit"]',
  );
  if (
    multistep &&
    (buttons.length !== 1 ||
      buttons[0].form !== form ||
      buttons[0].hasAttribute("data-atc-button") ||
      product._instantPriceButton !== buttons[0] ||
      (Array.isArray(product._addToCartButtons) &&
        product._addToCartButtons.includes(buttons[0])))
  )
    return "needs_configuration";
  const button = buttons[0];
  const postPrice = () =>
    [...product.querySelectorAll('[data-pdp-form-screen="post-price"]')].some(
      (screen) => screen.closest("dynamic-pricing") === product &&
        controlVisible(screen),
    );
  if (
    multistep &&
    !postPrice() &&
    (button.matches(':disabled,[aria-disabled="true"]') ||
      !controlVisible(button) ||
      !form.checkValidity())
  )
    return "needs_configuration";
  if (signal.aborted) return "uncertain";
  return new Promise((resolve) => {
    const perf = window.performance;
    const timing = perf?.getEntriesByName?.("roman:measure-replies", "mark").length
      ? {
          started: perf.now(),
          submittedMs: null as number | null,
          busyMs: null as number | null,
          idleMs: null as number | null,
          postPriceMs: null as number | null,
        }
      : undefined;
    let settled = false;
    let submitted = false;
    let debounceElapsed = false;
    const rejection = (): PriceRejection | null => {
      if (form.classList.contains("has-error") || product.classList.contains("has-error"))
        return "uncertain";
      if (form.classList.contains("blocking") || product.classList.contains("blocking"))
        return "needs_configuration";
      return null;
    };
    let previousRejection = rejection();
    const finish = (outcome: PriceOutcome) => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      window.clearTimeout(timeout);
      window.clearTimeout(debounce);
      signal.removeEventListener("abort", onLeave);
      window.removeEventListener("pagehide", onLeave);
      document.removeEventListener("roman:navigation", onLeave);
      resolve(outcome);
      if (timing) {
        const { started, ...detail } = timing;
        perf.clearMarks?.("roman:native-quote");
        perf.mark?.("roman:native-quote", {
          detail: { ...detail, outcome, settledMs: perf.now() - started },
        });
      }
    };
    const onLeave = () => finish("uncertain");
    const check = () => {
      if (
        form.parentElement !== product ||
        findCurrentProductForm(productPath) !== form ||
        signal.aborted
      )
        return finish("uncertain");
      const loading = form.classList.contains("loading") ||
        product.classList.contains("loading");
      const rejected = rejection();
      if (loading || rejected !== previousRejection) previousRejection = null;
      if (timing) {
        const elapsed = perf.now() - timing.started;
        if (loading) {
          timing.busyMs ??= elapsed;
          timing.idleMs = null;
        } else if (timing.busyMs !== null) {
          timing.idleMs ??= elapsed;
        }
        if (multistep && timing.postPriceMs === null && postPrice())
          timing.postPriceMs = elapsed;
      }
      // Theme input handling schedules pricing after 150 ms. Do not mistake the
      // brief gap before that request for a settled quote.
      if (!debounceElapsed || isProductFormUpdating(form)) return;
      if (rejected) {
        // A fresh terminal error can leave variant-loading set. An old error or
        // block, still visible after a new submit, proves nothing about that submit.
        if (!previousRejection || (!submitted && rejected === "needs_configuration"))
          finish(rejected);
        return;
      }
      if (
        (!multistep || postPrice()) &&
        !form.classList.contains("variant-loading") &&
        !product.classList.contains("variant-loading")
      )
        finish("ready");
    };
    const observer = new MutationObserver(check);
    const timeout = window.setTimeout(onLeave, 15_000);
    const debounce = window.setTimeout(() => {
      debounceElapsed = true;
      check();
    }, 250);
    observer.observe(product, {
      subtree: true,
      childList: true,
      attributes: true,
    });
    signal.addEventListener("abort", onLeave, { once: true });
    window.addEventListener("pagehide", onLeave, { once: true });
    document.addEventListener("roman:navigation", onLeave, { once: true });
    if (multistep && !postPrice()) {
      const guard = (event: SubmitEvent) => {
        if (event.target !== form) return;
        // The inspected theme handler always handles this event, including when
        // default is prevented. Block native navigation before it sees the event.
        event.preventDefault();
        if (event.submitter !== button) {
          event.stopImmediatePropagation();
          finish("uncertain");
          return;
        }
        submitted = true;
        if (timing) timing.submittedMs = perf.now() - timing.started;
      };
      let failed = false;
      const onError = () => {
        failed = true;
      };
      form.addEventListener("submit", guard, true);
      window.addEventListener("error", onError);
      try {
        button.click();
      } catch {
        failed = true;
      } finally {
        form.removeEventListener("submit", guard, true);
        window.removeEventListener("error", onError);
      }
      if (failed) finish("uncertain");
      else if (!submitted) finish("needs_configuration");
      // The native handler may reveal its post-price screen asynchronously.
      // Only the observer can confirm completion after an accepted submit.
    }
    check();
  });
}

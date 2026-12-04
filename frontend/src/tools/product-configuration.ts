import {
  MAX_PRODUCT_PAGE_TEXT_LENGTH,
  dispatchEstimatePattern,
  parseProductConfigurationCall,
  parseProductConfigurationResult,
  type ConfigureProductResult,
  type ProductConfiguration,
  type ProductConfigurationCall,
  type ProductConfigurationControl,
} from "../../../shared/product-configuration";
import { readProductMeasurements } from "./measurements";
import { isSampleAvailable } from "./product-sample";
import { productAccordionRegion } from "./product-guides";
import {
  measurementGuaranteeSelected,
  readBasketMeasurementGuarantee,
  readMeasurementGuarantee,
  selectMeasurementGuarantee,
  type MeasurementGuarantee,
} from "./product-measurement-guarantee";
import {
  compareOptionPrices,
  readConfiguredProductPrice,
  readProductOptionPrice,
  settleProductPrice,
} from "./product-pricing";
import {
  controlVisible,
  currentProductForm,
  findCurrentProductForm,
  isCurrentProduct,
  isProductFormUpdating,
  notifyProductControl,
} from "./product-controls";

type NativeControl = HTMLInputElement | HTMLSelectElement;
type Choice = {
  control: NativeControl;
  value: string;
  checked?: boolean;
  guarantee?: MeasurementGuarantee;
};
type Inspection = {
  form: HTMLFormElement;
  controls: ProductConfigurationControl[];
  choices: Choice[][];
  elements: Element[];
  fingerprint: string;
  measurements: ProductConfiguration["measurements"];
  configuredPrice: string | null;
};
const unavailable =
  "Only the current product's supported native choices can be changed. Finish any required product-page steps, then read its configuration again.";
type ReadFailureReason =
  | "native_form_unavailable"
  | "pricing_owner_unavailable"
  | "invalid_native_label"
  | "feature_control_limit"
  | "configuration_control_limit"
  | "configuration_choice_limit"
  | "cyclic_control_dependency"
  | "native_element_limit"
  | "configuration_change_pending"
  | "native_inspection_failed"
  | "snapshot_validation_failed";
class ConfigurationReadError extends Error {
  constructor(readonly reason: ReadFailureReason) {
    super(unavailable);
  }
}

function label(value: string) {
  const result = value.replace(/\s+/gu, " ").trim();
  if (!result || result.length > 160)
    throw new ConfigurationReadError("invalid_native_label");
  return result;
}
function controlEnabled(control: NativeControl) {
  return (
    !control.matches(":disabled") &&
    !control.hasAttribute("data-screen-disabled") &&
    !control.closest('[aria-disabled="true"]')
  );
}

function readProductAccordionText(region: Element | null | undefined) {
  if (!region || region.closest('[hidden],[inert],[aria-hidden="true"]')) return;

  // The theme retains the authored copy while the accordion is collapsed.
  const walker = document.createTreeWalker(
    region,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        return node instanceof Element &&
          node.matches('script,style,template,noscript,main-product,[hidden],[inert],[aria-hidden="true"]')
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  // Bound authored whitespace as well as the normalized receipt. An oversize
  // section is omitted so its qualifiers cannot be lost to truncation.
  const maxSourceLength = MAX_PRODUCT_PAGE_TEXT_LENGTH * 4;
  let source = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const part = node.nodeType === Node.TEXT_NODE
      ? node.textContent ?? ""
      : node instanceof Element && node.matches("p,li,br") ? " " : "";
    if (source.length + part.length > maxSourceLength) return;
    source += part;
  }
  const text = source.replace(/\s+/gu, " ").trim();
  if (text && text.length <= MAX_PRODUCT_PAGE_TEXT_LENGTH) return text;
}

function readProductPageEvidence(
  productPath: string,
  form: HTMLFormElement | null,
): Pick<ProductConfiguration, "dispatchEstimate" | "productDescription" | "productSpecifications" | "basketMeasurementGuarantee"> {
  if (!isCurrentProduct(productPath)) return {};
  const roots = document.querySelectorAll(
    'app-provider > main#main main-product[update-url="true"]:not([data-product-card]):not([section-id="product-card"])',
  );
  const root = roots[0];
  if (roots.length !== 1 || root.getAttribute("product-url") !== productPath) return {};

  const estimates = new Set<string>();
  // The theme prints the dispatch notice in its own block below the primary gallery.
  for (const notice of root.querySelectorAll('[after-media="true"] > div > span')) {
    if (notice.closest("main-product") !== root || notice.childElementCount) continue;
    const estimate = notice.textContent?.replace(/\s+/g, " ").trim();
    if (estimate && dispatchEstimatePattern.test(estimate) && controlVisible(notice))
      estimates.add(estimate);
  }
  const [dispatchEstimate] = estimates;
  const descriptions = [...root.querySelectorAll(
    '[id="accordion-content-description"][role="region"][aria-labelledby="accordion-title-description"]',
  )].filter((region) => region.closest("main-product") === root);
  const productDescription = descriptions.length === 1
    ? readProductAccordionText(descriptions[0])
    : undefined;
  const specificationsHeading = /^specifications$/i;
  let specifications = productAccordionRegion(root, specificationsHeading);
  if (specifications === null) {
    const standalone = [...document.querySelectorAll("app-provider > main#main product-accordions")]
      .filter((accordion) => !accordion.closest("main-product"));
    if (standalone.length === 1)
      specifications = productAccordionRegion(standalone[0], specificationsHeading);
  }
  const productSpecifications = readProductAccordionText(specifications);
  const basketMeasurementGuarantee =
    form?.closest("main-product") === root && !isProductFormUpdating(form)
      ? readBasketMeasurementGuarantee(form)
      : undefined;
  return {
    ...(estimates.size === 1 ? { dispatchEstimate } : {}),
    ...(productDescription ? { productDescription } : {}),
    ...(productSpecifications ? { productSpecifications } : {}),
    ...(basketMeasurementGuarantee ? { basketMeasurementGuarantee } : {}),
  };
}

function inspect(productPath: string): Inspection {
  let form: HTMLFormElement;
  try {
    form = currentProductForm(productPath);
  } catch {
    throw new ConfigurationReadError("native_form_unavailable");
  }
  const pricing = form.parentElement!;
  const definition = customElements.get(pricing.localName);
  if (
    !definition ||
    !(pricing instanceof definition) ||
    !pricing.shadowRoot?.querySelector("slot")
  )
    throw new ConfigurationReadError("pricing_owner_unavailable");
  // This marker is consumed by the theme's feature-selection handler. Native
  // labels alone are not authorization to mutate arbitrary product-page fields.
  const candidates = [
    ...form.querySelectorAll(
      "input[data-feature-option],select:has(option[data-feature-option])",
    ),
  ];
  if (candidates.length > 160)
    throw new ConfigurationReadError("feature_control_limit");
  const controls: ProductConfigurationControl[] = [],
    choices: Choice[][] = [];
  const bindings: {
    parentId?: string;
    fieldset: Element | null;
    ambiguous: boolean;
  }[] = [];
  const radioGroups = new Map<string, number>();
  for (const element of candidates) {
    if (
      !(
        element instanceof HTMLInputElement ||
        element instanceof HTMLSelectElement
      ) ||
      element.form !== form ||
      element.closest(
        "dynamic-pricing-measurements,product-level-insurance,cart-level-insurance,dynamic-pricing-sample-option",
      )
    )
      continue;
    const parts = element.name.split("##");
    if (
      parts.length < 2 ||
      parts.length > 3 ||
      !parts.slice(1).every((id) => /^\d{1,12}$/.test(id))
    )
      continue;
    const feature = parts[1];
    const matchingValue = (value: string, marker: string | null) => {
      const split = value.split("##");
      return split.length === 2 &&
        /^\d{1,12}$/.test(split[1]) &&
        marker === `${feature}##${split[1]}`
        ? label(split[0])
        : null;
    };
    let index: number;
    const addControl = (
      kind: ProductConfigurationControl["kind"],
      title: string,
    ) => {
      if (controls.length === 24)
        throw new ConfigurationReadError("configuration_control_limit");
      const index = controls.length;
      controls.push({
        id: `c${index}`,
        label: label(title),
        kind,
        options: [],
      });
      choices.push([]);
      bindings.push({
        parentId: parts[2],
        fieldset: element.closest("fieldset[data-feature]"),
        ambiguous: false,
      });
      return index;
    };
    const addChoice = (
      index: number,
      title: string,
      choice: Choice,
      selected: boolean,
      visible: boolean,
      enabled: boolean,
    ) => {
      const list = controls[index].options;
      if (
        bindings[index].fieldset !== element.closest("fieldset[data-feature]")
      )
        bindings[index].ambiguous = true;
      if (list.length === 32)
        throw new ConfigurationReadError("configuration_choice_limit");
      list.push({
        id: `o${list.length}`,
        label: title,
        selected,
        available: visible && enabled,
        visible,
      });
      choices[index].push(choice);
    };
    if (element instanceof HTMLSelectElement) {
      if (element.multiple) continue;
      const options = [...element.options]
        .map((option) => ({
          option,
          title: matchingValue(
            option.value,
            option.getAttribute("data-feature-option"),
          ),
        }))
        .filter((entry) => entry.title !== null);
      if (
        !options.length ||
        options.length !==
          [...element.options].filter((option) => option.value !== "").length
      )
        continue;
      index = addControl("select", parts[0]);
      const enabled = controlEnabled(element);
      for (const { option, title } of options)
        addChoice(
          index,
          title!,
          { control: element, value: option.value },
          option.selected,
          controlVisible(option),
          enabled &&
            !option.disabled &&
            !option.closest("optgroup[disabled]"),
        );
    } else if (element.type === "radio" || element.type === "checkbox") {
      const title = matchingValue(
        element.value,
        element.getAttribute("data-feature-option"),
      );
      if (!title) continue;
      const visible = controlVisible(element);
      const enabled = controlEnabled(element);
      if (element.type === "checkbox") {
        index = addControl("checkbox", `${parts[0]}: ${title}`);
        for (const checked of [false, true])
          addChoice(
            index,
            checked ? "Selected" : "Not selected",
            { control: element, value: element.value, checked },
            element.checked === checked,
            visible,
            enabled,
          );
      } else {
        index = radioGroups.get(element.name) ?? addControl("radio", parts[0]);
        radioGroups.set(element.name, index);
        addChoice(
          index,
          title,
          { control: element, value: element.value, checked: true },
          element.checked,
          visible,
          enabled,
        );
      }
    }
  }
  // The theme encodes a nested choice's parent option in the third name
  // segment. Resolve only unique native parents in the same feature fieldset.
  const resolved = new Set<number>(),
    resolving = new Set<number>();
  const resolveParent = (index: number) => {
    if (resolved.has(index)) return;
    if (resolving.has(index))
      throw new ConfigurationReadError("cyclic_control_dependency");
    resolving.add(index);
    const binding = bindings[index];
    if (binding.parentId !== undefined) {
      const parents = choices.flatMap((options, controlIndex) =>
        options.flatMap((choice, optionIndex) =>
          choice.control instanceof HTMLInputElement &&
          choice.checked === true &&
          choice.value.split("##")[1] === binding.parentId &&
          binding.fieldset !== null &&
          choice.control.closest("fieldset[data-feature]") ===
            binding.fieldset &&
          (choice.control.name.split("##").length === 3 ||
            choice.control.name.split("##")[1] ===
              binding.fieldset.getAttribute("data-feature"))
            ? [{ controlIndex, optionIndex }]
            : [],
        ),
      );
      if (binding.ambiguous || parents.length !== 1) {
        controls[index].options.forEach((option) => {
          option.available = false;
        });
      } else {
        const parent = parents[0];
        resolveParent(parent.controlIndex);
        controls[index].parent = {
          controlId: controls[parent.controlIndex].id,
          optionId:
            controls[parent.controlIndex].options[parent.optionIndex].id,
        };
        const option =
          controls[parent.controlIndex].options[parent.optionIndex];
        controls[index].options.forEach((child) => {
          child.available &&= option.selected && option.available;
        });
      }
    }
    resolving.delete(index);
    resolved.add(index);
  };
  controls.forEach((_, index) => resolveParent(index));
  let guarantee: MeasurementGuarantee | undefined;
  try {
    guarantee = readMeasurementGuarantee(form);
  } catch {
    // An unsupported guarantee never hides the product's ordinary choices.
  }
  if (guarantee && controls.length < 24) {
    controls.push({
      id: `c${controls.length}`,
      label: guarantee.title,
      kind: "radio",
      purpose: "measurement_guarantee",
      description: guarantee.description,
      feeBasis: "per_item",
      options: guarantee.options.map((option, index) => ({
        id: `o${index}`,
        label: option.label,
        selected: option.selected,
        available: true,
        visible: true,
        ...(option.priceLabel ? { priceLabel: option.priceLabel } : {}),
      })),
    });
    choices.push(
      guarantee.options.map(({ input }) => ({
        control: input,
        value: input.value,
        checked: true,
        guarantee,
      })),
    );
  }
  const elements = [
    ...form.querySelectorAll("input:not([type=hidden]),select"),
    ...(guarantee?.elements ?? []),
  ];
  if (elements.length > 200)
    throw new ConfigurationReadError("native_element_limit");
  const measurements = readProductMeasurements(form);
  const configuredPrice = readConfiguredProductPrice(
    form,
    productPath,
    measurements,
  );
  controls.forEach((control, index) =>
    control.options.forEach((option, optionIndex) => {
      if (!option.available) return;
      const choice = choices[index][optionIndex];
      if (choice.guarantee) return;
      if (
        choice.control instanceof HTMLInputElement &&
        choice.control.type === "checkbox" &&
        choice.checked !== true
      )
        return;
      const feature = choice.control.name.split("##")[1];
      const priceLabel = readProductOptionPrice(
        form,
        choice.control,
        `${feature}##${choice.value.split("##")[1]}`,
        configuredPrice,
      );
      if (priceLabel) option.priceLabel = priceLabel;
    }),
  );
  // Availability and dependencies already cover mutation authority. A display
  // change to an unavailable choice does not invalidate other choices.
  const fingerprint = JSON.stringify([
    controls,
    measurements,
    configuredPrice,
    guarantee?.fingerprint,
    elements.map((element) => {
      const control = element as NativeControl;
      return [
        control.name,
        control.type,
        control.value,
        control instanceof HTMLInputElement ? control.checked : null,
        control.disabled,
        control.getAttribute("data-feature-option"),
        control.getAttribute("min"),
        control.getAttribute("max"),
        control.getAttribute("step"),
      ];
    }),
  ], (key, value: unknown) => key === "visible" ? undefined : value);
  return {
    form,
    controls,
    choices,
    elements,
    measurements,
    configuredPrice,
    fingerprint,
  };
}

/** Display-only inspection never creates or invalidates a tool capability. */
export function readProductConfigurationDisplay(productPath: string): Pick<
  ProductConfiguration,
  "controls" | "measurements" | "configuredPrice"
> | null {
  try {
    const { controls, measurements, configuredPrice } = inspect(productPath);
    return { controls, measurements, configuredPrice };
  } catch {
    // A theme mid-update or an unsupported form has no verified display state.
    return null;
  }
}

/** One bounded, expiring DOM capability per mounted Roman runtime. */
export function createProductConfigurationTools() {
  let snapshot:
    | (Inspection & { id: string; productPath: string; createdAt: number })
    | null = null;
  let disposed = false;
  let pending: AbortController | undefined;
  const capture = (productPath: string, current: Inspection): ProductConfiguration => {
    const id = crypto.randomUUID();
    const configuration = parseProductConfigurationResult("get_product_configuration", {
      status: "available", productPath, configurationId: id,
      controls: current.controls, measurements: current.measurements,
      configuredPrice: current.configuredPrice,
      ...readProductPageEvidence(productPath, current.form),
      actions: { sampleAvailable: isSampleAvailable(productPath) },
      message: "Current native configuration.",
    });
    snapshot = { ...current, id, productPath, createdAt: Date.now() };
    return configuration;
  };
  return {
    getProductConfiguration(
      productPath: string,
      signal: AbortSignal,
    ): ProductConfiguration {
      signal.throwIfAborted();
      if (disposed) throw new Error("Roman product configuration is closed.");
      parseProductConfigurationCall("get_product_configuration", {
        productPath,
      });
      const actions = { sampleAvailable: isSampleAvailable(productPath) };
      snapshot = null;
      let reason: ReadFailureReason = "native_inspection_failed";
      try {
        if (pending)
          throw new ConfigurationReadError("configuration_change_pending");
        const current = inspect(productPath);
        reason = "snapshot_validation_failed";
        return capture(productPath, current);
      } catch (error) {
        snapshot = null;
        // Fixed codes only: native labels, values, URLs and thrown errors can
        // contain customer data. Display reads stay silent while views poll.
        console.warn("[Roman] Product configuration read unavailable.", {
          reason:
            error instanceof ConfigurationReadError ? error.reason : reason,
        });
        return {
          status: "unavailable",
          productPath,
          configurationId: null,
          controls: [],
          measurements: null,
          configuredPrice: null,
          ...readProductPageEvidence(productPath, pending ? null : findCurrentProductForm(productPath)),
          actions,
          message: unavailable,
        };
      }
    },
    async configureProduct(
      input: Extract<
        ProductConfigurationCall,
        { name: "configure_product" }
      >["arguments"],
      signal: AbortSignal,
    ): Promise<ConfigureProductResult> {
      const call = parseProductConfigurationCall("configure_product", input);
      if (call.name !== "configure_product") throw new Error(unavailable);
      const saved = snapshot;
      snapshot = null; // Consume before validation or dispatch; never replay an uncertain action.
      signal.throwIfAborted();
      const result = (
        status: ConfigureProductResult["status"],
        message: string,
        configuration?: ProductConfiguration,
      ): ConfigureProductResult => ({
        status,
        productPath: input.productPath,
        message,
        ...(configuration ? { configuration } : {}),
      });
      if (
        disposed ||
        pending ||
        !saved ||
        saved.id !== input.configurationId ||
        saved.productPath !== input.productPath ||
        Date.now() - saved.createdAt > 120_000
      )
        return result(
          "unsupported",
          "Read this product's current configuration again before changing a choice.",
        );
      let current: Inspection;
      try {
        current = inspect(input.productPath);
      } catch {
        return result("unsupported", unavailable);
      }
      if (
        current.form !== saved.form ||
        current.fingerprint !== saved.fingerprint ||
        current.elements.length !== saved.elements.length ||
        current.elements.some(
          (element, index) => element !== saved.elements[index],
        )
      )
        return result(
          "unsupported",
          "The product controls changed. Read the current configuration again before choosing an option.",
        );
      const c = Number(input.controlId.slice(1)),
        o = Number(input.optionId.slice(1));
      const choice = saved.choices[c]?.[o],
        option = saved.controls[c]?.options[o];
      if (!choice || !option?.available)
        return result("unsupported", unavailable);
      signal.throwIfAborted();
      const controller = new AbortController();
      pending = controller;
      const controlName = choice.control.name;
      const featureOption = choice.control.getAttribute("data-feature-option");
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      const selected = () =>
        !disposed &&
        !signal.aborted &&
        !controller.signal.aborted &&
        isCurrentProduct(input.productPath) &&
        saved.form.isConnected &&
        choice.control.isConnected &&
        choice.control.form === saved.form &&
        choice.control.name === controlName &&
        choice.control.getAttribute("data-feature-option") === featureOption &&
        choice.control.value === choice.value &&
        (!choice.guarantee ||
          measurementGuaranteeSelected(
            choice.guarantee,
            choice.control as HTMLInputElement,
          )) &&
        (!(choice.control instanceof HTMLInputElement) ||
          choice.control.checked === choice.checked);
      try {
        if (choice.guarantee) {
          selectMeasurementGuarantee(
            choice.guarantee,
            choice.control as HTMLInputElement,
          );
        } else if (!option.selected) {
          if (choice.control instanceof HTMLInputElement)
            choice.control.checked = choice.checked!;
          else choice.control.value = choice.value;
          notifyProductControl(choice.control);
        }
        const price = selected()
          ? await settleProductPrice(
              saved.form,
              input.productPath,
              controller.signal,
            )
          : "uncertain";
        const settled =
          price !== "uncertain" && selected()
            ? inspect(input.productPath)
            : undefined;
        if (
          price === "uncertain" ||
          !selected() ||
          settled?.form !== saved.form ||
          !settled.choices.some((choices, controlIndex) =>
            choices.some(
              (candidate, optionIndex) =>
                candidate.control === choice.control &&
                candidate.value === choice.value &&
                candidate.checked === choice.checked &&
                settled.controls[controlIndex].options[optionIndex].selected &&
                settled.controls[controlIndex].options[optionIndex].available,
            ),
          )
        )
          return result(
            "uncertain",
            "The theme changed while applying this option. Review the product controls and price before continuing; nothing was added to the cart.",
          );
        if (price === "needs_configuration") settled.configuredPrice = null;
        const configuration = capture(input.productPath, settled);
        const pricing = !choice.guarantee && !option.selected
          ? compareOptionPrices(saved.configuredPrice, settled.configuredPrice, option.priceLabel)
          : { message: choice.guarantee
            ? "The measurement guarantee selection was verified. Its fee is separate from the configured product price."
            : "This option was already selected." };
        return { status: "applied", productPath: input.productPath, configuration, ...pricing };
      } catch {
        return result(
          "uncertain",
          "The theme could not confirm this option. Review its product controls before repeating a change; nothing was added to the cart.",
        );
      } finally {
        signal.removeEventListener("abort", abort);
        if (pending === controller) pending = undefined;
      }
    },
    dispose() {
      disposed = true;
      pending?.abort();
      snapshot = null;
    },
  };
}

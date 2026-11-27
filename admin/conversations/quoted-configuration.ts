import { displayedAmountPattern, type ProductConfiguration } from "../../shared/product-configuration";

function quotedTerms(configuration: ProductConfiguration): string | null {
  const { configuredPrice, controls, measurements } = configuration;
  if (configuration.status !== "available" || !configuredPrice || !displayedAmountPattern.test(configuredPrice) ||
      !measurements?.unit || !measurements.availableUnits.includes(measurements.unit) ||
      !Number.isFinite(measurements.width) || !Number.isFinite(measurements.height) ||
      !(Number(measurements.width) > 0 && Number(measurements.height) > 0) || !controls.length ||
      new Set(controls.map(control => control.label)).size !== controls.length) return null;
  const choices: string[] = [];
  for (const control of controls) {
    const selected = control.options.filter(option => option.selected);
    if (new Set(control.options.map(option => option.label)).size !== control.options.length ||
        (control.kind !== "checkbox" && (selected.length > 1 || (!selected.length && control.options.some(option => option.available)))) ||
        (control.purpose === "measurement_guarantee" && (control.feeBasis !== "per_item" || !control.description))) return null;
    const parent = control.parent && controls.find(candidate => candidate.id === control.parent?.controlId);
    const dependency = parent?.options.find(option => option.id === control.parent?.optionId);
    if (control.parent && (!parent || !dependency)) return null;
    choices.push(JSON.stringify([control.label, control.kind, parent?.label, dependency?.label,
      control.purpose, control.description, control.feeBasis,
      selected.map(option => JSON.stringify([option.label, option.available, option.priceLabel])).sort()]));
  }
  return JSON.stringify([configuration.productPath, configuredPrice, measurements.unit, measurements.width,
    measurements.height, choices.sort()]);
}

/** Native purchase terms are stable across snapshots whose capability and option IDs can change. */
export function sameQuotedConfiguration(left: ProductConfiguration, right: ProductConfiguration): boolean {
  const terms = quotedTerms(left);
  return terms !== null && terms === quotedTerms(right);
}

export function hasCompleteQuotedConfiguration(configuration: ProductConfiguration): boolean {
  return quotedTerms(configuration) !== null;
}

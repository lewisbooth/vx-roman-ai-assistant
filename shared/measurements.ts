import { parseProductPath, productPathSchema } from "./product-path";
import { parseProductConfigurationResult, type ProductConfiguration } from "./product-configuration";

export type MeasurementToolName = "set_measurements" | "get_measurements";

export type MeasurementInput = {
  productPath: string;
  width: number;
  height: number;
  unit: "mm" | "cm" | "in";
  kind: "window" | "order";
  mount: "recess" | "exact" | "unknown";
};

export interface MeasurementDraft extends MeasurementInput {
  updatedAt: string;
}

/** Submitted dimensions. Keep the saved reading intact and respect native inch fractions. */
export function orderEntryDimensions(draft: MeasurementDraft): MeasurementDraft {
  if (draft.unit === "in") return draft;
  const millimetresPerUnit = draft.unit === "cm" ? 10 : 1;
  const floorReading = (value: number) => {
    if (Number.isInteger(value)) return value;
    const mm = Math.floor(value * millimetresPerUnit);
    const entered = mm / millimetresPerUnit;
    // Multiplication can round a centimetre value just below a boundary up to
    // that boundary (e.g. 51.599999999999994 * 10 === 516).
    return entered > value ? (mm - 1) / millimetresPerUnit : entered;
  };
  return { ...draft, width: floorReading(draft.width), height: floorReading(draft.height) };
}

export type MeasurementCall =
  | { name: "set_measurements"; arguments: MeasurementInput }
  | { name: "get_measurements"; arguments: { productPath: string } };

export type MeasurementToolResult =
  | { status: "saved" | "found"; draft: MeasurementDraft }
  | { status: "not_found"; productPath: string };

export interface ApplyMeasurementsResult {
  status:
    | "applied"
    | "unsupported"
    | "needs_configuration"
    | "invalid_measurements"
    | "cancelled"
    | "uncertain";
  productPath: string;
  draftUpdatedAt: string;
  message: string;
  /** Settled native state, distinct from this conversation's saved draft. */
  configuration?: ProductConfiguration;
}

export interface ApplyMeasurementsCommand {
  productPath: string;
  draft: MeasurementDraft;
}

const dimensionSchema = {
  type: "number",
  exclusiveMinimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;

const readingProperties = {
  width: dimensionSchema,
  height: dimensionSchema,
  unit: { type: "string", enum: ["mm", "cm", "in"] },
  mount: { type: "string", enum: ["recess", "exact", "unknown"] },
} as const;

export const measurementToolDefinitions = [
  {
    type: "function",
    name: "set_measurements",
    description:
      "Save a new or changed draft for a verified productPath. kind window is customer notes; kind order requires a clear customer-supplied pair intended for this product's form, without a separate confirmation turn. unknown mount is supported. Supply the exact width and drop in one common unit. Saving preserves the readings without entering the form or adding allowances.",
    strict: true,
    parameters: {
      type: "object",
      properties: {
        productPath: productPathSchema,
        ...readingProperties,
        kind: { type: "string", enum: ["window", "order"] },
      },
      required: ["productPath", "width", "height", "unit", "kind", "mount"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "get_measurements",
    description:
      "Read the saved draft for one verified productPath. This is not the live form: a next-pane draft may differ from the previous pane still configured there. Saving does not apply it or establish price/fit. No draft means unknown dimensions.",
    strict: true,
    parameters: {
      type: "object",
      properties: { productPath: productPathSchema },
      required: ["productPath"],
      additionalProperties: false,
    },
  },
] as const;

export const applyMeasurementsToolDefinition = {
  type: "function",
  name: "apply_measurements",
  description:
    "For authorized native entry, supply new or corrected order readings to save and apply together. Use readings:null to apply the existing order draft unchanged. Metric entry rounds down to whole millimetres; native inch fractions stay exact. Returns verified native dimensions, options and settled quote. Native limits still apply. No cart addition.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      productPath: productPathSchema,
      readings: {
        anyOf: [
          { type: "null" },
          {
            type: "object",
            properties: readingProperties,
            required: ["width", "height", "unit", "mount"],
            additionalProperties: false,
          },
        ],
      },
    },
    required: ["productPath", "readings"],
    additionalProperties: false,
  },
} as const;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Measurements must be an object.");
  return value as Record<string, unknown>;
}

export function parseMeasurementCall(
  name: string,
  input: unknown,
): MeasurementCall {
  const value = object(input);
  const productPath = parseProductPath(value.productPath);
  if (name === "get_measurements" && Object.keys(value).length === 1)
    return { name, arguments: { productPath } };
  if (
    name !== "set_measurements" ||
    Object.keys(value).length !== 6 ||
    typeof value.width !== "number" ||
    !Number.isFinite(value.width) ||
    value.width <= 0 ||
    value.width > Number.MAX_SAFE_INTEGER ||
    typeof value.height !== "number" ||
    !Number.isFinite(value.height) ||
    value.height <= 0 ||
    value.height > Number.MAX_SAFE_INTEGER ||
    !["mm", "cm", "in"].includes(value.unit as string) ||
    !["window", "order"].includes(value.kind as string) ||
    !["recess", "exact", "unknown"].includes(value.mount as string)
  )
    throw new Error(
      "Supply positive width and height, unit, kind and mount explicitly.",
    );
  return {
    name,
    arguments: {
      productPath,
      width: value.width,
      height: value.height,
      unit: value.unit as MeasurementInput["unit"],
      kind: value.kind as MeasurementInput["kind"],
      mount: value.mount as MeasurementInput["mount"],
    },
  };
}

function timestamp(value: unknown): string {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    throw new Error("Measurements require a valid saved timestamp.");
  return value;
}

export function parseMeasurementDraft(input: unknown): MeasurementDraft {
  const value = object(input);
  const { updatedAt, ...measurements } = value;
  const call = parseMeasurementCall("set_measurements", measurements);
  if (call.name !== "set_measurements")
    throw new Error("Invalid measurement draft.");
  return { ...call.arguments, updatedAt: timestamp(updatedAt) };
}

export function parseApplyMeasurementsCall(input: unknown): {
  productPath: string;
  readings: Omit<MeasurementInput, "productPath" | "kind"> | null;
} {
  const value = object(input);
  const productPath = parseProductPath(value.productPath);
  if (Object.keys(value).length === 1 || (Object.keys(value).length === 2 && value.readings === null))
    return { productPath, readings: null };
  const readings = object(value.readings);
  if (Object.keys(value).length !== 2 ||
      Object.keys(readings).length !== 4 ||
      !["width", "height", "unit", "mount"].every(key => Object.hasOwn(readings, key)))
    throw new Error("Supply one complete order pair or use the saved order draft.");
  const call = parseMeasurementCall("set_measurements", {
    productPath, ...readings, kind: "order",
  });
  if (call.name !== "set_measurements") throw new Error("Invalid order dimensions.");
  const { width, height, unit, mount } = call.arguments;
  return { productPath, readings: { width, height, unit, mount } };
}

export function parseApplyMeasurementsCommand(
  input: unknown,
): ApplyMeasurementsCommand {
  const value = object(input);
  const productPath = parseProductPath(value.productPath);
  const draft = parseMeasurementDraft(value.draft);
  if (
    Object.keys(value).length !== 2 ||
    draft.productPath !== productPath ||
    draft.kind !== "order"
  )
    throw new Error(
      "Applying measurements requires the saved order dimensions for this product.",
    );
  return { productPath, draft };
}

export function parseMeasurementToolResult(
  input: unknown,
): MeasurementToolResult {
  const value = object(input);
  if (Object.keys(value).length === 2) {
    if (value.status === "not_found")
      return {
        status: value.status,
        productPath: parseProductPath(value.productPath),
      };
    if (value.status === "saved" || value.status === "found")
      return {
        status: value.status,
        draft: parseMeasurementDraft(value.draft),
      };
  }
  throw new Error("Invalid measurement result.");
}

export function parseApplyMeasurementsResult(
  input: unknown,
): ApplyMeasurementsResult {
  const value = object(input);
  if (
    Object.keys(value).length !== (value.configuration === undefined ? 4 : 5) ||
    ![
      "applied",
      "unsupported",
      "needs_configuration",
      "invalid_measurements",
      "cancelled",
      "uncertain",
    ].includes(value.status as string) ||
    typeof value.message !== "string" ||
    !value.message.trim() ||
    value.message.length > 500
  )
    throw new Error("Invalid measurement application result.");
  const configuration = value.configuration === undefined ? undefined :
    parseProductConfigurationResult("get_product_configuration", value.configuration);
  const productPath = parseProductPath(value.productPath);
  if (configuration && (value.status !== "applied" || configuration.productPath !== productPath))
    throw new Error("Fresh configuration must belong to the applied measurements.");
  return {
    status: value.status as ApplyMeasurementsResult["status"],
    productPath,
    draftUpdatedAt: timestamp(value.draftUpdatedAt),
    message: value.message.trim(),
    ...(configuration ? { configuration } : {}),
  };
}

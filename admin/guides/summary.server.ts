import { Buffer } from "node:buffer";

/** Change when a new document prompt or format should rebuild stored summaries. */
export const GUIDE_SUMMARY_FORMAT_VERSION = 1;

export interface GuideSummary {
  document: string;
  branches: { appliesTo: string; pages: number[]; steps: string[] }[];
  limitations: string[];
}

const maxSummaryBytes = 8_192;
const maxLabel = 220;
const maxBranches = 8;
const maxPages = 8;
const maxPageNumber = 300;
const maxSteps = 9;
const maxStepLength = 320;
const maxLimitations = 8;
const maxLimitationLength = 240;

const label = { type: "string", minLength: 1, maxLength: maxLabel } as const;
export const guideSummarySchema = {
  type: "object",
  properties: {
    document: label,
    branches: {
      type: "array",
      minItems: 1,
      maxItems: maxBranches,
      items: {
        type: "object",
        properties: {
          appliesTo: label,
          pages: {
            type: "array",
            minItems: 1,
            maxItems: maxPages,
            items: { type: "integer", minimum: 1, maximum: maxPageNumber },
          },
          steps: {
            type: "array",
            minItems: 1,
            maxItems: maxSteps,
            items: { type: "string", minLength: 1, maxLength: maxStepLength },
          },
        },
        required: ["appliesTo", "pages", "steps"],
        additionalProperties: false,
      },
    },
    limitations: {
      type: "array",
      maxItems: maxLimitations,
      items: { type: "string", minLength: 1, maxLength: maxLimitationLength },
    },
  },
  required: ["document", "branches", "limitations"],
  additionalProperties: false,
} as const;

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      keys.some((key) => !Object.hasOwn(value, key)))
    throw new Error("Invalid PDF guide summary.");
  return value as Record<string, unknown>;
}

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength &&
    Boolean(value.trim()) && !/\p{Cc}/u.test(value);
}

/** Validate provider output and the same payload when it returns from storage. */
export function parseGuideSummary(input: unknown): GuideSummary {
  const { document, branches, limitations } = record(input, ["document", "branches", "limitations"]);
  if (!validText(document, maxLabel) || !Array.isArray(branches) ||
      branches.length < 1 || branches.length > maxBranches ||
      !Array.isArray(limitations) || limitations.length > maxLimitations ||
      !limitations.every((item) => validText(item, maxLimitationLength)))
    throw new Error("Invalid PDF guide summary.");

  const summary: GuideSummary = {
    document,
    branches: branches.map((branch) => {
      const { appliesTo, pages, steps } = record(branch, ["appliesTo", "pages", "steps"]);
      if (!validText(appliesTo, maxLabel) ||
          !Array.isArray(pages) || pages.length < 1 || pages.length > maxPages ||
          !pages.every((page) => Number.isInteger(page) && page > 0 && page <= maxPageNumber) ||
          !Array.isArray(steps) || steps.length < 1 || steps.length > maxSteps ||
          !steps.every((step) => validText(step, maxStepLength)))
        throw new Error("Invalid PDF guide branch.");
      return { appliesTo, pages, steps };
    }),
    limitations,
  };
  if (Buffer.byteLength(JSON.stringify(summary)) > maxSummaryBytes)
    throw new Error("PDF guide summary exceeds its storage budget.");
  return summary;
}

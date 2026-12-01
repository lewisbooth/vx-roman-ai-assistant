import { createHash } from "node:crypto";
import type { ResponseInputFile } from "openai/resources/responses/responses";

interface NoteText {
  url: string;
  context: string;
  notes: string;
}

export interface GuideNote extends NoteText {
  fingerprint: string;
}

type Original = { url: string; file: ResponseInputFile };

const maxNotes = 3;
const maxContextLength = 240;
const maxNotesLength = 1_800;

export const guideNotesSchema = {
  type: ["array", "null"],
  description:
    "Private guide notes for the current measuring or fitting task. For each applicable attached PDF, record its exact source URL, the product type, opening shape and fitting method it applies to, and the remaining instructions in order. Keep exact endpoints, readings to take, thresholds, allowances, and any diagram relationships the original clearly verifies. Include only facts from that PDF, without shopper readings, native configuration, prices or consent. Use null when no original applies.",
  maxItems: maxNotes,
  items: {
    type: "object",
    properties: {
      url: { type: "string" },
      context: { type: "string", maxLength: maxContextLength },
      notes: { type: "string", maxLength: maxNotesLength },
    },
    required: ["url", "context", "notes"],
    additionalProperties: false,
  },
} as const;

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength &&
    Boolean(value.trim()) && !/(?![\n\r\t])\p{Cc}/u.test(value);
}

function fingerprints(originals: readonly Original[]) {
  const keys = new Map<string, string | null>();
  for (const { url, file } of originals) {
    if (!file.file_data) continue;
    const key = createHash("sha256").update(file.file_data).digest("hex");
    // A URL without a unique version in this request cannot identify a note.
    keys.set(url, keys.has(url) && keys.get(url) !== key ? null : key);
  }
  return keys;
}

/** Bind model notes to exact attached bytes, without accepting model provenance. */
export function captureGuideNotes(
  value: unknown, originals: readonly Original[],
): GuideNote[] {
  if (!Array.isArray(value) || value.length > maxNotes) return [];
  const remaining = fingerprints(originals);
  const notes: GuideNote[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Object.keys(item).length !== 3)
      continue;
    const { url, context, notes: text } = item as Record<string, unknown>;
    const fingerprint = typeof url === "string" ? remaining.get(url) : undefined;
    if (
      typeof url === "string" && fingerprint && validText(context, maxContextLength) &&
      validText(text, maxNotesLength)
    ) {
      remaining.delete(url);
      notes.push({ url, context: context.trim(), notes: text.trim(), fingerprint });
    }
  }
  return notes;
}

export function matchGuideNotes(
  notes: readonly GuideNote[] | undefined, originals: readonly Original[],
): GuideNote[] {
  if (!notes?.length) return [];
  const keys = fingerprints(originals);
  return notes.filter(({ url, fingerprint }) => {
    const key = keys.get(url);
    return Boolean(key) && key === fingerprint;
  });
}

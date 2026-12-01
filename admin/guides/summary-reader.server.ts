import { performance } from "node:perf_hooks";
import { parseProductGuideUrl } from "../../shared/product-guides";
import type { ModelUsageUpdate } from "../usage/contracts";
import { readGuideFile } from "./files.server";
import {
  claimGuideSummary,
  completeGuideSummary,
  forgetGuideRevision,
  getGuideSummary,
  lookupGuideSummaries,
  recordGuideRevision,
  releaseGuideSummary,
  type GuideSummaryRecord,
} from "./summary-repository.server";
import { GUIDE_SUMMARY_FORMAT_VERSION, parseGuideSummary, type GuideSummary } from "./summary.server";
import { summarizeGuidePdf } from "./summarizer.server";

const verificationMs = 30 * 60_000;
const inFlight = new Map<string, Promise<GuideSummary | undefined>>();
type GuideFileRead = Awaited<ReturnType<typeof readGuideFile>>;
type Stage = "guide_summary_lookup" | "guide_pdf_download" | "guide_summary_generation" | "guide_revision_write";

export interface GuideSummaryEvidence {
  url: string;
  sha256: string;
  expiresAt: number;
  summary: GuideSummary;
}

export interface GuideSummaryReader {
  lookup(urls: readonly string[], signal: AbortSignal): Promise<Map<string, GuideSummaryEvidence>>;
  read(url: string, signal: AbortSignal, options?: {
    original?: boolean; refresh?: boolean; filename?: string;
  }): Promise<GuideFileRead | { status: "summary"; evidence: GuideSummaryEvidence }>;
}

function parsed(record: GuideSummaryRecord): GuideSummary {
  return parseGuideSummary(JSON.parse(record.summaryJson));
}

function waitForSummary(pending: Promise<GuideSummary | undefined>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<GuideSummary | undefined>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Public document summaries are independent of a conversation's guide authority. */
export function createGuideSummaryReader(
  origin: string,
  onUsage?: (usage: ModelUsageUpdate) => void | Promise<void>,
  onStage?: (stage: Stage, durationMs: number) => void,
): GuideSummaryReader {
  // Share the cheap availability result between discovery and selected reads in one reply.
  const known = new Map<string, GuideSummaryEvidence | undefined>();
  const measure = async <T>(stage: Stage, work: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    try {
      return await work();
    } finally {
      onStage?.(stage, performance.now() - started);
    }
  };
  const lookup: GuideSummaryReader["lookup"] = async (inputs, signal) => {
    signal.throwIfAborted();
    const urls = [...new Set(inputs.map((url) => parseProductGuideUrl(url, origin)))];
    const now = Date.now();
    const unknown = urls.filter((url) => !known.has(url) || (known.get(url)?.expiresAt ?? Infinity) <= now);
    if (unknown.length) {
      try {
        const rows = await measure("guide_summary_lookup", () => lookupGuideSummaries(
          unknown, GUIDE_SUMMARY_FORMAT_VERSION, new Date(now - verificationMs),
        ));
        for (const url of unknown) {
          const row = rows.get(url);
          known.set(url, row && {
            url, sha256: row.sha256, expiresAt: +row.verifiedAt + verificationMs,
            summary: parsed(row),
          });
        }
      } catch (error) {
        console.warn("[Roman] Guide summary lookup unavailable.", { category: error instanceof Error ? error.name : "UnknownError" });
      }
    }
    signal.throwIfAborted();
    return new Map(urls.flatMap((url) => {
      const evidence = known.get(url);
      return evidence && evidence.expiresAt > now ? [[url, evidence] as const] : [];
    }));
  };

  const read: GuideSummaryReader["read"] = async (input, signal, options = {}) => {
    signal.throwIfAborted();
    const url = parseProductGuideUrl(input, origin);
    if (!options.original && !options.refresh) {
      const evidence = (await lookup([url], signal)).get(url);
      if (evidence) return { status: "summary", evidence };
    }
    const refreshStartedAt = new Date();
    const loaded = await measure("guide_pdf_download", () => readGuideFile(url, origin, signal, options));
    if (options.refresh || loaded.status === "ready") known.delete(url);
    try {
      if (loaded.status !== "ready") {
        if (options.refresh) await forgetGuideRevision(url, refreshStartedAt);
        return loaded;
      }
      const { revision, file } = loaded;
      await measure("guide_revision_write", () => recordGuideRevision(revision));
      signal.throwIfAborted();
      if (options.original) return loaded;
      let pending = inFlight.get(revision.sha256);
      if (!pending) {
        pending = (async () => {
          const existing = await measure("guide_summary_lookup", () =>
            getGuideSummary(revision.sha256, GUIDE_SUMMARY_FORMAT_VERSION));
          if (existing) return parsed(existing);
          signal.throwIfAborted();
          const claim = await claimGuideSummary(revision.sha256, GUIDE_SUMMARY_FORMAT_VERSION);
          if (!claim) return undefined;
          try {
            const { summary, model } = await measure("guide_summary_generation", () =>
              summarizeGuidePdf(file, signal, onUsage));
            return await completeGuideSummary(claim, { summaryJson: JSON.stringify(summary), model })
              ? summary : undefined;
          } catch (error) {
            await releaseGuideSummary(claim);
            throw error;
          }
        })();
        inFlight.set(revision.sha256, pending);
        const task = pending;
        void task.finally(() => {
          if (inFlight.get(revision.sha256) === task) inFlight.delete(revision.sha256);
        }).catch(() => undefined);
      }
      const summary = await waitForSummary(pending, signal);
      if (!summary) return loaded;
      const evidence = { url, sha256: revision.sha256, expiresAt: +revision.verifiedAt + verificationMs, summary };
      known.set(url, evidence);
      return { status: "summary", evidence };
    } catch (error) {
      signal.throwIfAborted();
      console.warn("[Roman] Guide summary unavailable.", { category: error instanceof Error ? error.name : "UnknownError" });
      return loaded;
    }
  };
  return { lookup, read };
}

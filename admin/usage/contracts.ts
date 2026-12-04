export type ModelUsageStatus =
  "pending" | "completed" | "failed" | "incomplete" | "unavailable";

/** Provider-reported counts; null is unknown, including older conversations. */
export interface ModelUsageUpdate {
  id: string;
  model: string;
  serviceTier: string | null;
  status: ModelUsageStatus;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export interface ModelUsageReceipt {
  usage: ModelUsageUpdate;
  createdAt: Date;
  completedAt: Date | null;
}

export interface ModelRequestBudget {
  maxInputTokens: number;
  estimatedInputTokens?: number;
  maxOutputTokens: number;
}

/** A pending call needs enough spend allowance. "no_charge" means it was not billed. */
export type ModelUsageRecorder = (
  usage: ModelUsageUpdate,
  dispatch?: ModelRequestBudget | "no_charge",
) => void | Promise<void>;

export interface VoiceUsage {
  model: string;
  seconds: number | null;
  /** Present together when Live supplies the active/standby billing split. */
  activeSeconds?: number;
  pausedSeconds?: number;
}

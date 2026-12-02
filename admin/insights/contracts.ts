import type { ConversationMessage } from "../../shared/conversation";
import type {
  CostEstimate,
  CostSummary,
  ImageCostEstimate,
  ImageTokenUsage,
  ModelPrice,
} from "../pricing/contracts";

export interface UsageSummary {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  modelCalls: number;
  reportedModelCalls: number;
  voiceSeconds: number | null;
  voiceSessions: number;
  reportedVoiceSessions: number;
}

export interface ConversationListItem {
  id: string;
  status: "active" | "ended";
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  voiceSessions: number;
  cost: CostSummary;
}

export interface ConversationOverview {
  page: number;
  hasNextPage: boolean;
  summary: {
    conversations: number;
    endedConversations: number;
    failedReplies: number;
    usage: UsageSummary;
    cost: CostSummary;
  };
  conversations: ConversationListItem[];
  prices: readonly ModelPrice[];
}

export interface InspectedModelUsage {
  id: string;
  assistantId: string;
  model: string;
  serviceTier: string | null;
  status: string;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  createdAt: string;
  completedAt: string | null;
  cost: CostEstimate;
}

export interface InspectedVoiceSession {
  id: string;
  model: string | null;
  status: string;
  createdAt: string;
  closedAt: string | null;
  usageSeconds: number | null;
  usageActiveSeconds: number | null;
  usagePausedSeconds: number | null;
  error: string | null;
  cost: CostEstimate;
}

export interface ConversationInspection {
  conversation: ConversationListItem & { origin: string };
  messages: ConversationMessage[];
  tools: {
    id: string;
    name: string;
    status: string;
    createdAt: string;
    completedAt: string | null;
    error: string | null;
  }[];
  modelUsage: InspectedModelUsage[];
  voiceSessions: InspectedVoiceSession[];
  imageAttempts: InspectedImageAttempt[];
  windows: InspectedWindow[];
  visualizations: InspectedVisualization[];
  usage: UsageSummary;
  cost: CostSummary;
}

export interface InspectedWindow {
  id: string;
  title: string;
  width: number;
  height: number;
  available: boolean;
  deletable: boolean;
}
export interface InspectedVisualization {
  id: string;
  windowTitle: string;
  productTitle: string;
  width: number;
  height: number;
  status: string;
  error: string | null;
  available: boolean;
  deleted: boolean;
}

export interface InspectedImageAttempt extends ImageTokenUsage {
  id: string;
  jobId: string;
  ordinal: number;
  model: string;
  status: string;
  createdAt: string;
  completedAt: string | null;
  errorCode: string | null;
  cost: ImageCostEstimate;
}

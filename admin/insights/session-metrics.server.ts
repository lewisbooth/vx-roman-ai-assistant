import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { readSpendRange, type SessionMetrics, type SpendRange } from "./spend";

interface SessionTotals {
  sessions: bigint;
  voiceSessions: bigint;
  visualizerSessions: bigint;
  sampleCartSessions: bigint;
  productCartSessions: bigint;
}

/** Creation-date cohort, counting each confirmed activity at most once per
 * conversation. Existing durable receipts are authoritative, including actions
 * completed after the range and previews later deleted or failed. */
export async function getSessionMetrics(
  shop: string,
  requestedRange: SpendRange,
): Promise<SessionMetrics> {
  const range = readSpendRange(
    new URLSearchParams({
      from: requestedRange.from,
      to: requestedRange.to,
    }),
  );
  const from = new Date(`${range.from}T00:00:00.000Z`);
  const toExclusive = new Date(
    new Date(`${range.to}T00:00:00.000Z`).getTime() + 86_400_000,
  );
  const [total] = await prisma.$queryRaw<SessionTotals[]>(Prisma.sql`
    WITH sessionActivity AS (
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM [VoiceSession] v
        WHERE v.[conversationId] = c.[id] AND (
          EXISTS (
            SELECT 1 FROM [ConversationMessage] m
            WHERE m.[conversationId] = c.[id] AND m.[role] = 'context'
              AND m.[requestId] = CONCAT('voice:', v.[id], ':started')
              AND m.[status] = 'complete'
          ) OR EXISTS (
            SELECT 1 FROM [VoiceTranscript] x WHERE x.[voiceId] = v.[id]
          )
        )
      ) THEN 1 ELSE 0 END AS voiceStarted,
      CASE WHEN EXISTS (
        SELECT 1 FROM [VisualizationJob] j
        WHERE j.[conversationId] = c.[id]
      ) THEN 1 ELSE 0 END AS visualizationStarted,
      CASE WHEN ${addedToCart("add_sample_to_cart")} THEN 1 ELSE 0 END AS sampleAdded,
      CASE WHEN ${addedToCart("add_to_cart")} THEN 1 ELSE 0 END AS productAdded
      FROM [Conversation] c
      WHERE c.[shop] = ${shop}
        AND c.[createdAt] >= ${from} AND c.[createdAt] < ${toExclusive}
    )
    SELECT COUNT_BIG(*) AS sessions,
      COALESCE(SUM(CAST(voiceStarted AS bigint)), 0) AS voiceSessions,
      COALESCE(SUM(CAST(visualizationStarted AS bigint)), 0) AS visualizerSessions,
      COALESCE(SUM(CAST(sampleAdded AS bigint)), 0) AS sampleCartSessions,
      COALESCE(SUM(CAST(productAdded AS bigint)), 0) AS productCartSessions
    FROM sessionActivity`);
  const sessions = Number(total.sessions);
  const voiceSessions = Number(total.voiceSessions);
  return {
    sessions,
    voiceSessions,
    textSessions: sessions - voiceSessions,
    visualizerSessions: Number(total.visualizerSessions),
    sampleCartSessions: Number(total.sampleCartSessions),
    productCartSessions: Number(total.productCartSessions),
  };
}

function addedToCart(name: "add_to_cart" | "add_sample_to_cart") {
  // SQL Server pads string comparisons. The suffix keeps the receipt status exact.
  return Prisma.sql`EXISTS (
    SELECT 1 FROM [ToolInvocation] t
    WHERE t.[conversationId] = c.[id] AND t.[name] = ${name}
      AND t.[status] = 'complete' AND t.[error] IS NULL
      AND CONCAT(JSON_VALUE(CASE WHEN ISJSON(t.[resultJson]) = 1
        THEN t.[resultJson] ELSE '{}' END, '$.status'), '|') = 'added|'
  )`;
}

import { Prisma, type ConversationMessage } from "@prisma/client";

type MessageFact = "navigation" | "page" | "question" | "customer" | "speech" | "mediaIntent";

const pageEvidence = Prisma.sql`
  [status] = N'complete'
  AND ([partsJson] LIKE N'%"type":"navigation"%' OR [partsJson] LIKE N'%"type":"page_view"%')
`;

/** Scan only completed context page events when reconstructing a guide visit. */
export function readPageObservationRows(
  transaction: Prisma.TransactionClient,
  id: string,
  before: number | undefined,
  limit: number,
) {
  return transaction.$queryRaw<ConversationMessage[]>(Prisma.sql`
    SELECT TOP (${limit}) * FROM [ConversationMessage]
    WHERE [conversationId] = ${id} AND [role] = N'context' AND ${pageEvidence}
      ${before === undefined ? Prisma.empty : Prisma.sql`AND [sequence] < ${before}`}
    ORDER BY [sequence] DESC
  `);
}

/** Read only this conversation and return the original latest row for each fact. */
export async function readCurrentEvidence(
  transaction: Prisma.TransactionClient,
  id: string,
  includeMediaIntent: boolean,
) {
  const mediaSequence = includeMediaIntent
    ? Prisma.sql`MAX(CASE WHEN [status] = N'complete' AND [partsJson] LIKE N'%"customerIntent":true%'
                THEN [sequence] END)`
    : Prisma.sql`CAST(NULL AS int)`;
  // Azure SQL cannot filter an index with LIKE. Evaluate all predicates in one
  // conversation-scoped pass and project only their original timeline rows.
  const [messages, caption] = await Promise.all([
    transaction.$queryRaw<Array<ConversationMessage & { fact: MessageFact }>>(Prisma.sql`
      WITH latest AS (
        SELECT [conversationId],
          MAX(CASE WHEN [status] = N'complete' AND [partsJson] LIKE N'%"type":"navigation"%'
              THEN [sequence] END) AS [navigation],
          MAX(CASE WHEN ${pageEvidence} THEN [sequence] END) AS [page],
          MAX(CASE WHEN [status] = N'complete' AND [partsJson] LIKE N'%"type":"question"%'
              THEN [sequence] END) AS [question],
          MAX(CASE WHEN [role] = N'user' THEN [sequence] END) AS [customer],
          MAX(CASE WHEN [role] = N'context' AND [partsJson] LIKE N'%"type":"voice_turn"%'
              THEN [sequence] END) AS [speech],
          ${mediaSequence} AS [mediaIntent]
        FROM [ConversationMessage]
        WHERE [conversationId] = ${id}
        GROUP BY [conversationId]
      )
      SELECT evidence.[fact], message.*
      FROM latest
      CROSS APPLY (VALUES
        (N'navigation', latest.[navigation]), (N'page', latest.[page]),
        (N'question', latest.[question]), (N'customer', latest.[customer]),
        (N'speech', latest.[speech]), (N'mediaIntent', latest.[mediaIntent])
      ) AS evidence ([fact], [sequence])
      JOIN [ConversationMessage] AS message
        ON message.[conversationId] = latest.[conversationId]
        AND message.[sequence] = evidence.[sequence]
    `),
    transaction.voiceTranscript.findFirst({
      where: { conversationId: id, role: "user" },
      orderBy: { sequence: "desc" },
    }),
  ]);
  const evidence: Record<MessageFact, ConversationMessage | null> = {
    navigation: null,
    page: null,
    question: null,
    customer: null,
    speech: null,
    mediaIntent: null,
  };
  for (const { fact, ...message } of messages) evidence[fact] = message;
  return { ...evidence, caption };
}

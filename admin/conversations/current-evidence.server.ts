import { Prisma, type ConversationMessage } from "@prisma/client";

type MessageFact = "navigation" | "page" | "question" | "customer" | "speech" | "mediaIntent";

const pageEvidence = Prisma.sql`
  "status" = 'complete'
  AND ("partsJson" LIKE '%"type":"navigation"%' OR "partsJson" LIKE '%"type":"page_view"%')
`;
const indexedPageMessages = Prisma.sql`
  "ConversationMessage" INDEXED BY "ConversationMessage_current_page_idx"
`;

/** Scan only completed context page events when reconstructing a guide visit. */
export function readPageObservationRows(
  transaction: Prisma.TransactionClient,
  id: string,
  before: number | undefined,
  limit: number,
) {
  return transaction.$queryRaw<ConversationMessage[]>(Prisma.sql`
    SELECT * FROM ${indexedPageMessages}
    WHERE "conversationId" = ${id} AND "role" = 'context' AND ${pageEvidence}
      ${before === undefined ? Prisma.empty : Prisma.sql`AND "sequence" < ${before}`}
    ORDER BY "sequence" DESC LIMIT ${limit}
  `);
}

/** Find the latest source row for each fact without scanning or rewriting the timeline. */
export async function readCurrentEvidence(
  transaction: Prisma.TransactionClient,
  id: string,
  includeMediaIntent: boolean,
) {
  // The literal LIKE predicates match the previous Prisma contains lookups and
  // the partial indexes in the current conversation evidence migration. Pin
  // those indexes so SQLite cannot choose a full conversation scan when stats
  // are absent. The caller still validates and projects the original parts.
  const [messages, caption] = await Promise.all([
    transaction.$queryRaw<Array<ConversationMessage & { fact: MessageFact }>>(Prisma.sql`
      WITH evidence(fact, id) AS (
        VALUES ('navigation', (
          SELECT "id" FROM "ConversationMessage" INDEXED BY "ConversationMessage_current_navigation_idx"
          WHERE "conversationId" = ${id} AND "status" = 'complete'
            AND "partsJson" LIKE '%"type":"navigation"%'
          ORDER BY "sequence" DESC LIMIT 1
        )), ('page', (
          SELECT "id" FROM ${indexedPageMessages}
          WHERE "conversationId" = ${id} AND ${pageEvidence}
          ORDER BY "sequence" DESC LIMIT 1
        )), ('question', (
          SELECT "id" FROM "ConversationMessage" INDEXED BY "ConversationMessage_current_question_idx"
          WHERE "conversationId" = ${id} AND "status" = 'complete'
            AND "partsJson" LIKE '%"type":"question"%'
          ORDER BY "sequence" DESC LIMIT 1
        )), ('customer', (
          SELECT "id" FROM "ConversationMessage"
          WHERE "conversationId" = ${id} AND "role" = 'user'
          ORDER BY "sequence" DESC LIMIT 1
        )), ('speech', (
          SELECT "id" FROM "ConversationMessage" INDEXED BY "ConversationMessage_current_speech_idx"
          WHERE "conversationId" = ${id} AND "role" = 'context'
            AND "partsJson" LIKE '%"type":"voice_turn"%'
          ORDER BY "sequence" DESC LIMIT 1
        )), ('mediaIntent', CASE WHEN ${includeMediaIntent} THEN (
          SELECT "id" FROM "ConversationMessage" INDEXED BY "ConversationMessage_current_media_intent_idx"
          WHERE "conversationId" = ${id} AND "status" = 'complete'
            AND "partsJson" LIKE '%"customerIntent":true%'
          ORDER BY "sequence" DESC LIMIT 1
        ) END)
      )
      SELECT evidence.fact, message.*
      FROM evidence JOIN "ConversationMessage" message ON message."id" = evidence.id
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

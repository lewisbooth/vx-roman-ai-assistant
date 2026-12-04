import { Prisma, type ConversationMessage } from "@prisma/client";

const factColumns = {
  navigation: "evidenceNavigation",
  page: "evidencePage",
  question: "evidenceQuestion",
  customer: "role",
  speech: "evidenceSpeech",
  mediaIntent: "evidenceMediaIntent",
} as const;
type MessageFact = keyof typeof factColumns;

// SQL owns the derived flags. Project only the public Prisma message shape.
const messageColumns = Prisma.raw(
  Object.values(Prisma.ConversationMessageScalarFieldEnum).map((column) => `message.[${column}]`).join(", "),
);

/** Seek completed context page events when reconstructing a guide visit. */
export function readPageObservationRows(
  transaction: Prisma.TransactionClient,
  id: string,
  before: number | undefined,
  limit: number,
) {
  return transaction.$queryRaw<ConversationMessage[]>(Prisma.sql`
    SELECT TOP (${limit}) ${messageColumns}
    FROM [dbo].[ConversationMessage] AS message
      WITH (FORCESEEK ([ConversationMessage_conversationId_evidenceGuidePage_sequence_idx] ([conversationId], [evidenceGuidePage])))
    WHERE [conversationId] = ${id} AND [evidenceGuidePage] = CONVERT(bit, 1)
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
  const facts = (Object.keys(factColumns) as MessageFact[]).filter(
    (fact) => fact !== "mediaIntent" || includeMediaIntent,
  );
  // Each fact seeks to one ordered key. Keep the message results in one
  // statement so concurrent writes cannot mix them across SQL snapshots.
  const latest = facts.map((fact) => {
    const column = Prisma.raw(`[${factColumns[fact]}]`);
    const index = Prisma.raw(`[ConversationMessage_conversationId_${factColumns[fact]}_sequence_idx]`);
    const match = fact === "customer" ? Prisma.sql`N'user'` : Prisma.sql`CONVERT(bit, 1)`;
    return Prisma.sql`
      SELECT ${fact} AS [fact], evidence.*
      FROM (
        SELECT TOP (1) ${messageColumns}
        FROM [dbo].[ConversationMessage] AS message
          WITH (FORCESEEK (${index} ([conversationId], ${column})))
        WHERE [conversationId] = ${id} AND ${column} = ${match}
        ORDER BY [sequence] DESC
      ) AS evidence
    `;
  });
  const [messages, caption] = await Promise.all([
    transaction.$queryRaw<Array<ConversationMessage & { fact: MessageFact }>>(Prisma.sql`
      ${Prisma.join(latest, " UNION ALL ")}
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

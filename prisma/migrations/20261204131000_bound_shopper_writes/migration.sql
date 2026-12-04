BEGIN TRANSACTION;

ALTER TABLE [dbo].[Conversation] ADD [journeyEventCount] INT NOT NULL
    CONSTRAINT [Conversation_journeyEventCount_df] DEFAULT 0;

-- Include observations written by existing releases.
EXEC(N'
  UPDATE c SET [journeyEventCount] = j.[events]
  FROM [dbo].[Conversation] AS c
  JOIN (
    SELECT [conversationId], COUNT(*) AS [events]
    FROM [dbo].[ConversationMessage]
    WHERE [role] = N''context'' AND LEFT([partsJson], 21) = N''[{"type":"page_view",''
    GROUP BY [conversationId]
  ) AS j ON j.[conversationId] = c.[id];
');

CREATE INDEX [Conversation_romanProfileId_createdAt_idx]
    ON [dbo].[Conversation]([romanProfileId], [createdAt]);
DROP INDEX [Conversation_romanProfileId_idx] ON [dbo].[Conversation];

CREATE TABLE [dbo].[ConversationJourneyBudget] (
    [scope] NVARCHAR(300) NOT NULL,
    [windowStartedAt] DATETIME2 NOT NULL,
    [events] INT NOT NULL,
    CONSTRAINT [ConversationJourneyBudget_pkey] PRIMARY KEY ([scope])
);

COMMIT TRANSACTION;

BEGIN TRANSACTION;

ALTER TABLE [dbo].[Conversation] ADD [pendingTurnExpiresAt] DATETIME2;
ALTER TABLE [dbo].[ConversationMessage] ADD [streamStateJson] NVARCHAR(MAX);
ALTER TABLE [dbo].[ToolInvocation] ADD [deliveryJson] NVARCHAR(MAX);

CREATE TABLE [dbo].[ReplyStreamSubscription] (
  [id] NVARCHAR(36) NOT NULL,
  [assistantId] NVARCHAR(128) NOT NULL,
  [expiresAt] DATETIME2 NOT NULL,
  CONSTRAINT [ReplyStreamSubscription_pkey] PRIMARY KEY ([id]),
  CONSTRAINT [ReplyStreamSubscription_assistantId_fkey] FOREIGN KEY ([assistantId])
    REFERENCES [dbo].[ConversationMessage] ([id]) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX [ReplyStreamSubscription_assistantId_expiresAt_idx]
  ON [dbo].[ReplyStreamSubscription] ([assistantId], [expiresAt]);
CREATE INDEX [ReplyStreamSubscription_expiresAt_idx]
  ON [dbo].[ReplyStreamSubscription] ([expiresAt]);

COMMIT TRANSACTION;

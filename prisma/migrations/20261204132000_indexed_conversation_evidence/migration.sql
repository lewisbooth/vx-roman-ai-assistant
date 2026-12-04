SET ANSI_NULLS ON;
SET ANSI_PADDING ON;
SET ANSI_WARNINGS ON;
SET ARITHABORT ON;
SET CONCAT_NULL_YIELDS_NULL ON;
SET QUOTED_IDENTIFIER ON;
SET NUMERIC_ROUNDABORT OFF;
SET XACT_ABORT ON;
BEGIN TRANSACTION;

-- Derived fields follow the canonical durable parts and status on every write.
ALTER TABLE [dbo].[ConversationMessage] ADD
  [evidenceNavigation] AS CONVERT(bit, CASE
    WHEN [status] = N'complete' AND [partsJson] LIKE N'%"type":"navigation"%' THEN 1 ELSE 0 END) PERSISTED,
  [evidencePage] AS CONVERT(bit, CASE
    WHEN [status] = N'complete'
      AND ([partsJson] LIKE N'%"type":"navigation"%' OR [partsJson] LIKE N'%"type":"page_view"%')
    THEN 1 ELSE 0 END) PERSISTED,
  [evidenceQuestion] AS CONVERT(bit, CASE
    WHEN [status] = N'complete' AND [partsJson] LIKE N'%"type":"question"%' THEN 1 ELSE 0 END) PERSISTED,
  [evidenceSpeech] AS CONVERT(bit, CASE
    WHEN [role] = N'context' AND [partsJson] LIKE N'%"type":"voice_turn"%' THEN 1 ELSE 0 END) PERSISTED,
  [evidenceMediaIntent] AS CONVERT(bit, CASE
    WHEN [status] = N'complete' AND [partsJson] LIKE N'%"customerIntent":true%' THEN 1 ELSE 0 END) PERSISTED,
  [evidenceGuidePage] AS CONVERT(bit, CASE
    WHEN [status] = N'complete' AND [role] = N'context'
      AND ([partsJson] LIKE N'%"type":"navigation"%' OR [partsJson] LIKE N'%"type":"page_view"%')
    THEN 1 ELSE 0 END) PERSISTED;

CREATE INDEX [ConversationMessage_conversationId_evidenceNavigation_sequence_idx]
  ON [dbo].[ConversationMessage]([conversationId], [evidenceNavigation], [sequence] DESC);
CREATE INDEX [ConversationMessage_conversationId_evidencePage_sequence_idx]
  ON [dbo].[ConversationMessage]([conversationId], [evidencePage], [sequence] DESC);
CREATE INDEX [ConversationMessage_conversationId_evidenceQuestion_sequence_idx]
  ON [dbo].[ConversationMessage]([conversationId], [evidenceQuestion], [sequence] DESC);
CREATE INDEX [ConversationMessage_conversationId_role_sequence_idx]
  ON [dbo].[ConversationMessage]([conversationId], [role], [sequence] DESC);
CREATE INDEX [ConversationMessage_conversationId_evidenceSpeech_sequence_idx]
  ON [dbo].[ConversationMessage]([conversationId], [evidenceSpeech], [sequence] DESC);
CREATE INDEX [ConversationMessage_conversationId_evidenceMediaIntent_sequence_idx]
  ON [dbo].[ConversationMessage]([conversationId], [evidenceMediaIntent], [sequence] DESC);
CREATE INDEX [ConversationMessage_conversationId_evidenceGuidePage_sequence_idx]
  ON [dbo].[ConversationMessage]([conversationId], [evidenceGuidePage], [sequence] DESC);

COMMIT TRANSACTION;

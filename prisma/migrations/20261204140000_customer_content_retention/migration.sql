BEGIN TRY
    BEGIN TRAN;

    ALTER TABLE [dbo].[Conversation] ADD [customerContentPurgedAt] DATETIME2;
    ALTER TABLE [dbo].[ConversationMessage] ADD [customerContentPurgedAt] DATETIME2;
    ALTER TABLE [dbo].[ToolInvocation] ADD [customerContentPurgedAt] DATETIME2;
    ALTER TABLE [dbo].[VoiceSession] ADD [customerContentPurgedAt] DATETIME2;
    ALTER TABLE [dbo].[VoiceTranscript] ADD [customerContentPurgedAt] DATETIME2;
    ALTER TABLE [dbo].[WindowPhoto] ADD [customerContentPurgedAt] DATETIME2;
    ALTER TABLE [dbo].[VisualizationJob] ADD [customerContentPurgedAt] DATETIME2;

    CREATE NONCLUSTERED INDEX [Conversation_content_retention_idx]
        ON [dbo].[Conversation]([customerContentPurgedAt], [createdAt], [id]);
    CREATE NONCLUSTERED INDEX [Conversation_selectedWindowPhotoId_idx]
        ON [dbo].[Conversation]([selectedWindowPhotoId]);
    CREATE NONCLUSTERED INDEX [ConversationMessage_content_retention_idx]
        ON [dbo].[ConversationMessage]([conversationId], [customerContentPurgedAt]);
    CREATE NONCLUSTERED INDEX [ToolInvocation_content_retention_idx]
        ON [dbo].[ToolInvocation]([conversationId], [customerContentPurgedAt]);
    CREATE NONCLUSTERED INDEX [VoiceSession_content_retention_idx]
        ON [dbo].[VoiceSession]([conversationId], [customerContentPurgedAt]);
    CREATE NONCLUSTERED INDEX [VoiceTranscript_content_retention_idx]
        ON [dbo].[VoiceTranscript]([conversationId], [customerContentPurgedAt]);
    CREATE NONCLUSTERED INDEX [WindowPhoto_content_retention_idx]
        ON [dbo].[WindowPhoto]([customerContentPurgedAt], [createdAt], [id]);
    CREATE NONCLUSTERED INDEX [VisualizationJob_content_retention_idx]
        ON [dbo].[VisualizationJob]([customerContentPurgedAt], [createdAt], [id]);
    CREATE NONCLUSTERED INDEX [VisualizationJob_source_retention_idx]
        ON [dbo].[VisualizationJob]([windowId], [customerContentPurgedAt]);

    COMMIT TRAN;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRAN;
    THROW;
END CATCH;

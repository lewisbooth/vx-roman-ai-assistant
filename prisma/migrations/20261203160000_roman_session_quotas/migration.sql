BEGIN TRY
BEGIN TRAN;

CREATE TABLE [dbo].[RomanQuotaSettings] (
    [id] INT NOT NULL,
    [sessionsPerHour] INT NOT NULL,
    [softSpendUsd] DECIMAL(11,2) NOT NULL,
    [hardSpendUsd] DECIMAL(11,2) NOT NULL,
    [sessionSpendUsd] DECIMAL(11,2) NOT NULL,
    [revision] INT NOT NULL CONSTRAINT [RomanQuotaSettings_revision_df] DEFAULT 1,
    CONSTRAINT [RomanQuotaSettings_pkey] PRIMARY KEY ([id]),
    CONSTRAINT [RomanQuotaSettings_limits_check] CHECK (
        [id] = 1 AND [sessionsPerHour] >= 0 AND [softSpendUsd] >= 0
        AND [hardSpendUsd] >= [softSpendUsd] AND [sessionSpendUsd] >= 0 AND [revision] > 0
    )
);
INSERT INTO [dbo].[RomanQuotaSettings]
    ([id], [sessionsPerHour], [softSpendUsd], [hardSpendUsd], [sessionSpendUsd])
VALUES (1, 200, 1000, 1100, 10);

CREATE TABLE [dbo].[RomanProfile] (
    [id] NVARCHAR(36) NOT NULL,
    [shop] NVARCHAR(255) NOT NULL,
    [origin] NVARCHAR(max) NOT NULL,
    [tokenHash] NVARCHAR(64) NOT NULL,
    CONSTRAINT [RomanProfile_pkey] PRIMARY KEY ([id]),
    CONSTRAINT [RomanProfile_tokenHash_key] UNIQUE NONCLUSTERED ([tokenHash])
);
CREATE TABLE [dbo].[RomanSession] (
    [id] NVARCHAR(36) NOT NULL,
    [profileId] NVARCHAR(36) NOT NULL,
    [startedAt] DATETIME2 NOT NULL,
    [lastActivityAt] DATETIME2 NOT NULL,
    CONSTRAINT [RomanSession_pkey] PRIMARY KEY ([id]),
    CONSTRAINT [RomanSession_profileId_fkey] FOREIGN KEY ([profileId]) REFERENCES [dbo].[RomanProfile]([id]),
    CONSTRAINT [RomanSession_activity_check] CHECK ([lastActivityAt] >= [startedAt])
);
CREATE INDEX [RomanSession_profileId_startedAt_idx] ON [dbo].[RomanSession]([profileId], [startedAt]);
CREATE INDEX [RomanSession_startedAt_idx] ON [dbo].[RomanSession]([startedAt]);

ALTER TABLE [dbo].[Conversation] ADD [romanProfileId] NVARCHAR(36);
ALTER TABLE [dbo].[Conversation] ADD CONSTRAINT [Conversation_romanProfileId_fkey]
    FOREIGN KEY ([romanProfileId]) REFERENCES [dbo].[RomanProfile]([id]) ON DELETE SET NULL;
CREATE INDEX [Conversation_romanProfileId_idx] ON [dbo].[Conversation]([romanProfileId]);
-- Seek the initiating chat messages and their priced attempts for a returning shopper.
CREATE INDEX [ConversationMessage_conversationId_createdAt_idx] ON [dbo].[ConversationMessage]([conversationId], [createdAt]);
CREATE INDEX [ModelUsage_assistantId_createdAt_idx] ON [dbo].[ModelUsage]([assistantId], [createdAt])
    INCLUDE ([conversationId], [model], [serviceTier], [inputTokens], [cachedInputTokens], [cacheWriteInputTokens], [outputTokens]);
-- Cover the service-wide pricing aggregate without looking up each receipt.
CREATE INDEX [ModelUsage_createdAt_conversationId_idx] ON [dbo].[ModelUsage]([createdAt], [conversationId])
    INCLUDE ([assistantId], [model], [serviceTier], [inputTokens], [cachedInputTokens], [cacheWriteInputTokens], [outputTokens]);
CREATE INDEX [ImageGenerationAttempt_createdAt_conversationId_idx] ON [dbo].[ImageGenerationAttempt]([createdAt], [conversationId]);
CREATE INDEX [VoiceSession_createdAt_conversationId_idx] ON [dbo].[VoiceSession]([createdAt], [conversationId]);
CREATE INDEX [VoiceSession_conversationId_createdAt_idx] ON [dbo].[VoiceSession]([conversationId], [createdAt]);

COMMIT TRAN;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRAN;
    THROW;
END CATCH
